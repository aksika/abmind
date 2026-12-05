/**
 * ensure-initialized.ts — lazy runtime init for abmind (#427).
 *
 * Called on every MemoryManager.initialize(). Idempotent:
 * 1. Seeds missing core files from bundled templates
 * 2. Runs versioned schema migrations (additive only)
 *
 * Fast path (everything current): 1 SELECT + N existsSync = <1ms.
 * Pattern: idempotent seed + versioned migrations.
 *
 * Note (#1323, #1324): SOUL.md is personalized and owned by `soul-seeder`.
 * Lazy-init seed of the OTHER core files (agent_notes, memory-tools, etc.)
 * remains this module's job; SOUL.md is explicitly skipped to avoid
 * clobbering the personalized copy on every MemoryManager.initialize().
 */

import { existsSync, mkdirSync, copyFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { ensurePersonalSchema, ensureRecallProjectionSchema, seedPersonalReadiness } from "./personal-schema.js";
import { ensureMemoryActionSchema } from "./memory-action-schema.js";
import { requireNativeDep } from "../cli/lib/native-dep.js";

function ensureSemanticRevisionColumn(db: Database.Database): void {
  const columns = db.prepare("PRAGMA table_info(extracted_memories)").all() as Array<{ name: string }>;
  // #1939 stage 3: fresh installs never create the legacy table (existing
  // databases keep it until the drop migration below runs).
  if (columns.length === 0 || columns.some((column) => column.name === "semantic_revision")) return;
  db.exec("ALTER TABLE extracted_memories ADD COLUMN semantic_revision INTEGER NOT NULL DEFAULT 1");
}

const ABMIND_SERVICE_REQUESTS_TABLE = "abmind_service_requests";
const ABMIND_SERVICE_REQUEST_STATES = [
  "reserved",
  "dispatch_started",
  "in_flight",
  "completed",
  "outcome_unknown",
] as const;

/**
 * SQLite versions with DQS disabled reject legacy CHECK constraints that used
 * double-quoted string literals. The old ledger table was created with that
 * spelling on some hosts, so normalize only the known state literals before
 * attempting any ALTER TABLE operation.
 */
function normalizeLedgerSchemaSql(sql: string): string {
  return ABMIND_SERVICE_REQUEST_STATES.reduce(
    (normalized, state) => normalized.replaceAll(`"${state}"`, `'${state}'`),
    sql,
  );
}

/**
 * Update one known legacy table definition while SQLite's defensive mode is
 * temporarily disabled. Direct sqlite_master edits are narrowly scoped here:
 * ALTER TABLE cannot parse the legacy definition until its literals are
 * normalized. The schema cookie forces the connection to reload the repaired
 * definition before normal DDL resumes.
 */
function rewriteLedgerSchemaSql(db: Database.Database, sql: string): void {
  const schemaVersion = db.pragma("schema_version", { simple: true });
  if (typeof schemaVersion !== "number") {
    throw new Error("Could not read SQLite schema version while repairing abmind_service_requests");
  }

  db.unsafeMode(true);
  try {
    db.pragma("writable_schema = ON");
    const result = db.prepare(
      "UPDATE sqlite_master SET sql = ? WHERE type = 'table' AND name = ?",
    ).run(sql, ABMIND_SERVICE_REQUESTS_TABLE);
    if (result.changes !== 1) {
      throw new Error("Could not update abmind_service_requests schema definition");
    }
    db.pragma(`schema_version = ${schemaVersion + 1}`);
  } finally {
    try {
      db.pragma("writable_schema = OFF");
    } finally {
      db.unsafeMode(false);
    }
  }
}

/**
 * #1939 stage 3: drop the legacy-model tables. Fresh installs never create
 * them (memory-db.ts); this heals existing databases. The drop is idempotent
 * and also runs after the versioned migration chain so a database that already
 * advanced its schema version but still carries a table (for example a vec0
 * index dropped while sqlite-vec was unavailable) converges on the next boot.
 *
 * The vec0 virtual table can only be dropped with its module loaded; loading
 * is best-effort and retried on later boots when the extension is missing.
 */
function dropLegacyModelTables(db: Database.Database): void {
  const drop = (sql: string): void => {
    try { db.exec(sql); } catch { /* already gone or module unavailable */ }
  };
  for (const trigger of [
    "extracted_memories_ai",
    "extracted_memories_ad",
    "extracted_memories_au",
    "content_en_trigram_ai",
    "content_en_trigram_ad",
    "content_en_trigram_au",
    "content_original_trigram_ai",
    "content_original_trigram_ad",
    "content_original_trigram_au",
  ]) {
    drop(`DROP TRIGGER IF EXISTS ${trigger}`);
  }
  for (const table of [
    "extracted_memories_fts",
    "content_en_trigram",
    "content_original_trigram",
    "extracted_memories",
    "entity_graph",
    "ingested_documents",
  ]) {
    drop(`DROP TABLE IF EXISTS ${table}`);
  }
  for (const index of [
    "idx_extracted_memories_chat_ts",
    "idx_extracted_memories_preserve",
    "idx_extracted_memories_chat_created",
    "idx_em_topic",
    "idx_em_tier",
    "idx_em_valid",
    "idx_ingested_docs_chat",
    "idx_eg_owner_a",
    "idx_eg_owner_b",
  ]) {
    drop(`DROP INDEX IF EXISTS ${index}`);
  }
  // vec0 requires its extension to be loaded before SQLite can drop the
  // virtual table. Retry with the extension only when the table survived.
  const vecTablePresent = (): boolean =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','virtual') AND name = 'vec_memories'").get() !== undefined;
  drop("DROP TABLE IF EXISTS vec_memories");
  if (vecTablePresent()) {
    try {
      const sqliteVec = requireNativeDep("sqlite-vec") as { load: (target: Database.Database) => void };
      sqliteVec.load(db);
      db.exec("DROP TABLE IF EXISTS vec_memories");
    } catch { /* extension unavailable: no reader remains; retry next boot */ }
  }
}

/**
 * #1980: durable metadata columns. Appended as a new chain entry, never
 * edited into an executed one; column existence keeps it idempotent.
 */
function ensureDurableMetadataColumns(db: Database.Database): void {
  const columns = db.prepare("PRAGMA table_info(long_term_memories)").all() as Array<{ name: string }>;
  if (columns.length === 0) return;
  const present = new Set(columns.map((column) => column.name));
  const additions: ReadonlyArray<readonly [string, string]> = [
    ["emotion_score", "INTEGER"],
    ["emotion_tags", "TEXT"],
    ["emotion_context", "TEXT"],
    ["confidence", "INTEGER"],
    ["importance_flags", "TEXT"],
    ["topic", "TEXT"],
    ["keywords", "TEXT"],
    ["created_by", "TEXT"],
    ["edited_by", "TEXT"],
    ["edited_at", "INTEGER"],
  ];
  for (const [name, type] of additions) {
    if (present.has(name)) continue;
    db.exec(`ALTER TABLE long_term_memories ADD COLUMN ${name} ${type}`);
  }
}

/**
 * #1820: nullable usage/relevance columns and the episode delivery/decay
 * markers. Appended as a new chain entry, never edited into an executed one;
 * column existence keeps it idempotent. Existing durable projection documents
 * are refreshed once so a topic populated by #1980 becomes lexical evidence.
 */
function ensureLearningColumns(db: Database.Database): void {
  const add = (table: string, additions: ReadonlyArray<readonly [string, string]>): void => {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (columns.length === 0) return;
    const present = new Set(columns.map((column) => column.name));
    for (const [name, type] of additions) {
      if (present.has(name)) continue;
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
  };
  add("long_term_memories", [
    ["recall_count", "INTEGER"],
    ["last_recalled_at", "INTEGER"],
    ["recall_timestamps", "TEXT"],
    ["cited_count", "INTEGER"],
    ["rejected_count", "INTEGER"],
    ["relevance_score", "INTEGER"],
  ]);
  add("short_term_memories", [
    ["last_delivered_at", "INTEGER"],
    ["prominence_decayed_run_at", "INTEGER"],
  ]);
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'recall_documents'").get()) {
    try {
      const rows = db.prepare(
        `SELECT d.id AS doc_id, d.keywords, ltm.topic
         FROM recall_documents d
         JOIN long_term_memories ltm ON ltm.id = d.record_id AND ltm.user_id = d.owner
         WHERE d.layer = 'durable' AND ltm.topic IS NOT NULL AND trim(ltm.topic) != ''`,
      ).all() as Array<{ doc_id: number; keywords: string; topic: string }>;
      const update = db.prepare("UPDATE recall_documents SET keywords = ? WHERE id = ?");
      for (const row of rows) {
        let keywords: string[];
        try {
          const parsed: unknown = JSON.parse(row.keywords);
          keywords = Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
        } catch {
          keywords = row.keywords.split(",").map((v) => v.trim()).filter(Boolean);
        }
        if (keywords.includes(row.topic)) continue;
        update.run(JSON.stringify([row.topic, ...keywords]), row.doc_id);
      }
    } catch {
      // Derived surface repair never blocks boot; a later build indexes topics.
    }
  }
}

const MIGRATIONS: Array<(db: Database.Database) => void> = [
  // #824: recall quality feedback columns
  (db) => {
    try { db.exec("ALTER TABLE extracted_memories ADD COLUMN cited_count INTEGER DEFAULT 0"); } catch { /* exists */ }
    try { db.exec("ALTER TABLE extracted_memories ADD COLUMN rejected_count INTEGER DEFAULT 0"); } catch { /* exists */ }
  },
  // #1371: operational memory domain tables (idempotent safety net)
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS operational_lesson_drafts (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('draft', 'promoted', 'rejected')),
        lesson TEXT NOT NULL,
        problem TEXT,
        recommendation TEXT,
        evidence_json TEXT NOT NULL DEFAULT '[]',
        suggested_scope_level TEXT NOT NULL CHECK (suggested_scope_level IN ('global','platform','host','workspace','repository','task_environment')),
        suggested_platform TEXT,
        suggested_host TEXT,
        suggested_workspace TEXT,
        suggested_repository TEXT,
        suggested_task_environment TEXT,
        confidence INTEGER NOT NULL CHECK (confidence BETWEEN 0 AND 100),
        source_task_id TEXT,
        source_session_id TEXT,
        source_executor TEXT,
        source_host TEXT,
        provenance_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        promoted_memory_id TEXT REFERENCES operational_memories(id),
        rejected_by TEXT,
        rejected_at INTEGER,
        rejection_reason TEXT,
        CHECK ((suggested_scope_level = 'global' AND suggested_platform IS NULL AND suggested_host IS NULL AND suggested_workspace IS NULL AND suggested_repository IS NULL AND suggested_task_environment IS NULL) OR
               (suggested_scope_level = 'platform' AND suggested_platform IS NOT NULL AND suggested_host IS NULL AND suggested_workspace IS NULL AND suggested_repository IS NULL AND suggested_task_environment IS NULL) OR
               (suggested_scope_level = 'host' AND suggested_platform IS NULL AND suggested_host IS NOT NULL AND suggested_workspace IS NULL AND suggested_repository IS NULL AND suggested_task_environment IS NULL) OR
               (suggested_scope_level = 'workspace' AND suggested_platform IS NULL AND suggested_host IS NULL AND suggested_workspace IS NOT NULL AND suggested_repository IS NULL AND suggested_task_environment IS NULL) OR
               (suggested_scope_level = 'repository' AND suggested_platform IS NULL AND suggested_host IS NULL AND suggested_workspace IS NULL AND suggested_repository IS NOT NULL AND suggested_task_environment IS NULL) OR
               (suggested_scope_level = 'task_environment' AND suggested_platform IS NULL AND suggested_host IS NULL AND suggested_workspace IS NULL AND suggested_repository IS NULL AND suggested_task_environment IS NOT NULL)),
        CHECK ((status = 'draft' AND promoted_memory_id IS NULL AND rejected_by IS NULL AND rejected_at IS NULL AND rejection_reason IS NULL) OR
               (status = 'promoted' AND promoted_memory_id IS NOT NULL AND rejected_by IS NULL AND rejected_at IS NULL AND rejection_reason IS NULL) OR
               (status = 'rejected' AND promoted_memory_id IS NULL AND rejected_by IS NOT NULL AND rejected_at IS NOT NULL AND rejection_reason IS NOT NULL))
      );
      CREATE INDEX IF NOT EXISTS idx_op_drafts_status ON operational_lesson_drafts(status, created_at);

      CREATE TABLE IF NOT EXISTS operational_memories (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('active', 'retired')),
        scope_level TEXT NOT NULL CHECK (scope_level IN ('global','platform','host','workspace','repository','task_environment')),
        platform TEXT, host TEXT, workspace TEXT, repository TEXT, task_environment TEXT,
        content_hash TEXT NOT NULL,
        current_version_id TEXT NOT NULL UNIQUE,
        confidence INTEGER NOT NULL CHECK (confidence BETWEEN 0 AND 100),
        provenance_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        CHECK ((scope_level = 'global' AND platform IS NULL AND host IS NULL AND workspace IS NULL AND repository IS NULL AND task_environment IS NULL) OR
               (scope_level = 'platform' AND platform IS NOT NULL AND host IS NULL AND workspace IS NULL AND repository IS NULL AND task_environment IS NULL) OR
               (scope_level = 'host' AND platform IS NULL AND host IS NOT NULL AND workspace IS NULL AND repository IS NULL AND task_environment IS NULL) OR
               (scope_level = 'workspace' AND platform IS NULL AND host IS NULL AND workspace IS NOT NULL AND repository IS NULL AND task_environment IS NULL) OR
               (scope_level = 'repository' AND platform IS NULL AND host IS NULL AND workspace IS NULL AND repository IS NOT NULL AND task_environment IS NULL) OR
               (scope_level = 'task_environment' AND platform IS NULL AND host IS NULL AND workspace IS NULL AND repository IS NULL AND task_environment IS NOT NULL)),
        FOREIGN KEY (id, current_version_id) REFERENCES operational_memory_versions(memory_id, id) DEFERRABLE INITIALLY DEFERRED
      );
      CREATE INDEX IF NOT EXISTS idx_op_memories_active ON operational_memories(status, scope_level);

      CREATE TABLE IF NOT EXISTS operational_memory_versions (
        id TEXT PRIMARY KEY,
        memory_id TEXT NOT NULL REFERENCES operational_memories(id),
        previous_version_id TEXT,
        status TEXT NOT NULL CHECK (status IN ('active', 'retired')),
        scope_level TEXT NOT NULL CHECK (scope_level IN ('global','platform','host','workspace','repository','task_environment')),
        platform TEXT, host TEXT, workspace TEXT, repository TEXT, task_environment TEXT,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        confidence INTEGER NOT NULL CHECK (confidence BETWEEN 0 AND 100),
        provenance_json TEXT NOT NULL DEFAULT '{}',
        evidence_json TEXT NOT NULL DEFAULT '[]',
        mutation_reason TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE (memory_id, id),
        CHECK ((scope_level = 'global' AND platform IS NULL AND host IS NULL AND workspace IS NULL AND repository IS NULL AND task_environment IS NULL) OR
               (scope_level = 'platform' AND platform IS NOT NULL AND host IS NULL AND workspace IS NULL AND repository IS NULL AND task_environment IS NULL) OR
               (scope_level = 'host' AND platform IS NULL AND host IS NOT NULL AND workspace IS NULL AND repository IS NULL AND task_environment IS NULL) OR
               (scope_level = 'workspace' AND platform IS NULL AND host IS NULL AND workspace IS NOT NULL AND repository IS NULL AND task_environment IS NULL) OR
               (scope_level = 'repository' AND platform IS NULL AND host IS NULL AND workspace IS NULL AND repository IS NOT NULL AND task_environment IS NULL) OR
               (scope_level = 'task_environment' AND platform IS NULL AND host IS NULL AND workspace IS NULL AND repository IS NULL AND task_environment IS NOT NULL)),
        FOREIGN KEY (memory_id, previous_version_id) REFERENCES operational_memory_versions(memory_id, id) DEFERRABLE INITIALLY DEFERRED
      );
      CREATE INDEX IF NOT EXISTS idx_op_versions_lineage ON operational_memory_versions(memory_id, created_at);
    `);
  },
  // #1379: AbmindService request idempotency ledger
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS abmind_service_requests (
        principal_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        method TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('reserved','dispatch_started','in_flight','completed','outcome_unknown')),
        response_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (principal_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS idx_abmind_service_requests_retention
        ON abmind_service_requests(state, updated_at);
    `);
  },
  // #1659: add the 'in_flight' ledger state to existing databases by rebuilding
  // the table when the old CHECK constraint lacks it. Preserves all rows.
  (db) => {
    ensureInflightLedgerState(db);
  },
  // #1449: semantic revision for CAS private mutations
  (db) => {
    ensureSemanticRevisionColumn(db);
  },
  // #1477: preserve Discord snowflake message IDs losslessly.
  (db) => {
    const column = db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string; type: string }>;
    const platformId = column.find((entry) => entry.name === "platform_message_id");
    if (!platformId || platformId.type.toUpperCase() === "TEXT") return;

    db.transaction(() => {
      db.exec("DROP INDEX IF EXISTS idx_messages_platform_id");
      db.exec("ALTER TABLE messages RENAME TO messages_platform_id_legacy");
      db.exec(`
        CREATE TABLE messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, session_id TEXT NOT NULL,
          role TEXT NOT NULL, content TEXT NOT NULL, timestamp INTEGER NOT NULL,
          platform_message_id TEXT, emotion_score INTEGER DEFAULT 0,
          type_hint TEXT, topic_hint TEXT, emotion_hint TEXT
        )
      `);
      db.exec(`
        INSERT INTO messages
          (id, user_id, session_id, role, content, timestamp, platform_message_id, emotion_score, type_hint, topic_hint, emotion_hint)
        SELECT id, user_id, session_id, role, content, timestamp,
          CASE WHEN platform_message_id IS NULL THEN NULL ELSE CAST(platform_message_id AS TEXT) END,
          emotion_score, type_hint, topic_hint, emotion_hint
        FROM messages_platform_id_legacy
      `);
      db.exec("DROP TABLE messages_platform_id_legacy");
      db.exec("CREATE INDEX idx_messages_platform_id ON messages(user_id, platform_message_id)");
    })();
  },
  // #1513: repair databases that already recorded the pre-#1449 schema version.
  (db) => {
    ensureSemanticRevisionColumn(db);
  },
  // #1940: conversation compaction is retired — legacy context_summaries /
  // context_watermarks rows stay inert in their tables (no DDL, no data
  // migration). This step preserves the versioned migration chain length so
  // older databases still reach every later repair; nothing reads the
  // legacy rows, continuity comes from session hydration, not checkpoints.
  () => {},
  // #1515: durable Dreamy clarification questions table (idempotent safety net
  // — the canonical DDL also lives in memory-db.ts ensureSchema for fresh DBs).
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS dream_questions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        memory_a_id INTEGER NOT NULL,
        memory_b_id INTEGER NOT NULL,
        memory_a_revision INTEGER NOT NULL,
        memory_b_revision INTEGER NOT NULL,
        question TEXT NOT NULL,
        status TEXT NOT NULL CHECK (
          status IN ('pending','asked','resolved','expired','dismissed')
        ),
        source_run_id TEXT NOT NULL,
        source_step TEXT NOT NULL CHECK (source_step = 'contradiction-and-graph'),
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        asked_at INTEGER,
        resolved_at INTEGER,
        dismissed_at INTEGER,
        delivery_key TEXT,
        CHECK (memory_a_id < memory_b_id),
        CHECK (
          (status = 'pending' AND asked_at IS NULL AND resolved_at IS NULL
            AND dismissed_at IS NULL AND delivery_key IS NULL) OR
          (status = 'asked' AND asked_at IS NOT NULL AND resolved_at IS NULL
            AND dismissed_at IS NULL AND delivery_key IS NOT NULL) OR
          (status = 'resolved' AND resolved_at IS NOT NULL AND dismissed_at IS NULL) OR
          (status = 'expired' AND resolved_at IS NULL AND dismissed_at IS NULL) OR
          (status = 'dismissed' AND resolved_at IS NULL AND dismissed_at IS NOT NULL)
        )
      );
      CREATE INDEX IF NOT EXISTS idx_dream_questions_user_status_created
        ON dream_questions(user_id, status, created_at, id);
      CREATE INDEX IF NOT EXISTS idx_dream_questions_user_pair
        ON dream_questions(user_id, memory_a_id, memory_b_id, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_dream_questions_active_pair
        ON dream_questions(user_id, memory_a_id, memory_b_id)
        WHERE status IN ('pending','asked');
    `);
  },
  // #1660: versioned sealed-row format + secrets key generation singleton.
  // Existing rows and old backup shapes remain format 0; the singleton is
  // seeded to generation 1 without rewriting any row.
  (db) => {
    const columns = db.prepare("PRAGMA table_info(extracted_memories)").all() as Array<{ name: string }>;
    // #1939 stage 3: skip on fresh installs (no legacy table); existing
    // databases keep it until the drop migration below runs.
    if (columns.length !== 0 && !columns.some((column) => column.name === "sealed_format_version")) {
      db.exec("ALTER TABLE extracted_memories ADD COLUMN sealed_format_version INTEGER NOT NULL DEFAULT 0");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS secret_key_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        active_generation INTEGER NOT NULL
      );
    `);
    db.prepare("INSERT OR IGNORE INTO secret_key_state (singleton, active_generation) VALUES (1, 1)").run();
  },
  // #1659 regression: the original 'in_flight' CHECK rebuild was appended to
  // the migration list WITHOUT a version bump in releases that shipped it,
  // so databases whose schema_version had already reached the old list length
  // skipped the rebuild permanently — every ledger mutation then failed with
  // "Could not durably claim mutation dispatch" (markStarted wrote a state the
  // CHECK constraint rejected). Idempotent re-entry heals those databases on
  // the next boot; already-correct tables are untouched.
  (db) => {
    ensureInflightLedgerState(db);
  },
  // #1930 M5 structural: personal episode/durable/readiness/forgetting
  // tables + readiness bookkeeping. Structural only — no reinterpretation of
  // legacy general/core, no episode derivation, no classification change.
  // Conversion inspect/apply is retired (#1939 stage 3). Legacy context
  // summaries stay inert in their
  // tables (no checkpoint lineage anymore) — never personal
  // episodes/durable knowledge.
  (db) => {
    ensurePersonalSchema(db);
  },
  // #1930 forgetting key lifecycle: per-owner/generation ring holding the
  // HMAC keys for forget digests, wrapped under the master-derived ring key.
  // Structural only — no row reinterpretation. Lets key rotation re-wrap the
  // ring (preserving digest verifiability) instead of losing it.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS forget_key_ring (
        owner TEXT NOT NULL,
        generation INTEGER NOT NULL,
        wrapped_key BLOB NOT NULL,
        nonce BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (owner, generation)
      );
    `);
  },
  // #1939 stage 3: drop legacy-model tables (no backward compatibility —
  // unconverted datasets are unconvertible). This entry preserves the schema
  // version step; dropLegacyModelTables also runs after the chain so databases
  // already at this version converge.
  (db) => {
    dropLegacyModelTables(db);
  },
  // #1957: the recall projection DDL was added to the already-executed #1930
  // personal-schema step (#1928 M2), so databases past that step never created
  // the projection surfaces. They are derived, empty surfaces: create them
  // under a new chain position, idempotently, and write no rows.
  (db) => {
    ensureRecallProjectionSchema(db);
  },
  // #1925: generic memory-action store for open-loop continuity. Structural
  // only; the fresh schema executes the same shared constant.
  (db) => {
    ensureMemoryActionSchema(db);
  },
  // #1980: restored durable metadata columns (emotion, confidence,
  // importance, topic, keywords, origin/edit attribution). Nullable; no
  // backfill happens here. Idempotent column existence check.
  (db) => {
    ensureDurableMetadataColumns(db);
  },
  // #1820: usage feedback, relevance and episode delivery/decay markers.
  (db) => {
    ensureLearningColumns(db);
  },
];

/** Current migration-chain length; also the value recorded in `_meta`. */
export const SCHEMA_VERSION = MIGRATIONS.length;

/**
 * #1659 — idempotent rebuild of `abmind_service_requests` when its CHECK
 * constraint lacks the `in_flight` state (the state markStarted() writes).
 * Preserves all rows; a no-op when the constraint is already correct.
 */
function ensureInflightLedgerState(db: Database.Database): void {
  const row = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(ABMIND_SERVICE_REQUESTS_TABLE) as { sql: string } | undefined;
  if (!row) return;

  const normalizedSql = normalizeLedgerSchemaSql(row.sql);
  if (normalizedSql !== row.sql) {
    rewriteLedgerSchemaSql(db, normalizedSql);
  }

  if (!normalizedSql.includes("'in_flight'")) {
    db.exec(`
      ALTER TABLE abmind_service_requests RENAME TO abmind_service_requests_old;
      CREATE TABLE abmind_service_requests (
        principal_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        method TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('reserved','dispatch_started','in_flight','completed','outcome_unknown')),
        response_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (principal_id, idempotency_key)
      );
      INSERT INTO abmind_service_requests (principal_id, idempotency_key, method, payload_hash, state, response_json, created_at, updated_at)
        SELECT principal_id, idempotency_key, method, payload_hash, state, response_json, created_at, updated_at FROM abmind_service_requests_old;
      DROP TABLE abmind_service_requests_old;
      CREATE INDEX IF NOT EXISTS idx_abmind_service_requests_retention
        ON abmind_service_requests(state, updated_at);
    `);
  }
}

/** Resolve bundled templates/memory/core/ dir (works from src/ and dist/). */
function templatesDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // src/ → up 1 to pkg root → templates/memory/core
  const srcSide = join(here, "..", "templates", "memory", "core");
  if (existsSync(srcSide)) return srcSide;
  // dist/src/ → up 2 to pkg root → templates/memory/core
  return join(here, "..", "..", "templates", "memory", "core");
}

/** Files in templates/memory/core/ that lazy-init must NOT seed. */
const LAZY_INIT_SKIP: ReadonlySet<string> = new Set([
  "SOUL.md", // personalized at install time via soul-seeder
]);

function ensureCoreFiles(dataDir: string): void {
  const tplDir = templatesDir();
  if (!existsSync(tplDir)) return;
  const coreDir = join(dataDir, "core");
  mkdirSync(coreDir, { recursive: true });

  for (const file of readdirSync(tplDir)) {
    if (LAZY_INIT_SKIP.has(file)) continue;
    const dst = join(coreDir, file);
    if (!existsSync(dst)) {
      copyFileSync(join(tplDir, file), dst);
    }
  }
}

function ensureSchema(db: Database.Database): void {
  db.exec("CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value)");
  const row = db.prepare("SELECT value FROM _meta WHERE key = 'schema_version'").get() as { value: string } | undefined;
  const current = parseInt(row?.value ?? "0", 10);
  const migrate = db.transaction(() => {
    if (current < SCHEMA_VERSION) {
      for (let i = current; i < SCHEMA_VERSION; i++) {
        MIGRATIONS[i]!(db);
      }
    }
    db.prepare("INSERT OR REPLACE INTO _meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
  });
  migrate();
  // Always heal surviving legacy tables: a database that already advanced
  // schema_version past the #1939 entry can still carry a table whose drop
  // failed earlier (for example vec0 while sqlite-vec was unavailable).
  dropLegacyModelTables(db);
  // #1940: no legacy summary convergence — conversation compaction is
  // retired. Legacy rows stay inert; nothing reads them.
}

export function ensureInitialized(db: Database.Database, dataDir: string): void {
  ensureSchema(db);
  seedPersonalReadiness(db, dataDir);
  ensureCoreFiles(dataDir);
}
