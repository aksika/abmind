/**
 * personal-learning-1820.test.ts — strength, forget candidates, ranking,
 * topic indexing and usage backfill over real SQLite (#1820 B1/B2/B4/B7/B14).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { initializeDatabase } from "./memory-db.js";
import { ensureInitialized, SCHEMA_VERSION } from "./ensure-initialized.js";
import { setPersonalState } from "./personal-schema.js";
import { storeDurable, fillDurableUsage, fillDurableMetadata } from "./personal-durable.js";
import { buildRecallProjection, getProjectionState } from "./recall-projection-build.js";
import { runOwnedPipeline } from "./owned-pipeline.js";
import type { OwnedPipelineRequest } from "./owned-pipeline.js";
import { durableStrength, listForgetCandidates } from "./personal-strength.js";
import { SleepDataAccess } from "./sleep-data-access.js";
import { loadLearningCandidates } from "./sleep/learning-candidates.js";
import { inspectLegacyBackfill, applyLegacyBackfill } from "./personal-backfill.js";

const OWNER = "learning-owner";
let tmpDir: string;
let db: Database.Database;

function message(content: string): number {
  return Number(db.prepare(
    "INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES (?, 's1', 'user', ?, 1000)",
  ).run(OWNER, content).lastInsertRowid);
}

function seed(content: string, opts: {
  memoryType?: string;
  topic?: string;
  keywords?: string[];
  emotionScore?: number;
  emotionTags?: string[];
  importanceFlags?: string[];
  confidence?: number;
} = {}): number {
  const id = message(content);
  return storeDurable(db, {
    userId: OWNER,
    memoryType: opts.memoryType ?? "fact",
    content,
    authority: "user_statement",
    authorityBasis: "test",
    evidence: [{ kind: "user_message", ref: `messages:${id}`, excerpt: content, classification: 1 }],
    ...opts,
    actorId: "test",
  }).id;
}

function build(): void {
  expect(buildRecallProjection(db, OWNER, { verifiedBackup: true }).ok).toBe(true);
}

function req(overrides?: Partial<OwnedPipelineRequest>): OwnedPipelineRequest {
  return {
    db,
    owner: OWNER,
    profile: "recall_normal",
    anchorText: "harbor ferry",
    keywords: ["harbor", "ferry"],
    contextTerms: [],
    filters: {},
    generation: 1,
    maxItems: 15,
    deadlineAt: Date.now() + 10_000,
    memoryDir: null,
    embeddingProvider: null,
    ...overrides,
  };
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "learning-1820-"));
  db = initializeDatabase(join(tmpDir, "memory.db"));
  ensureInitialized(db, tmpDir);
  setPersonalState(db, "ready", { reason: "learning-1820" });
});

afterEach(() => {
  db.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("strength and forget candidates", () => {
  it("keeps prescribed types and protects flashbulb/core/emotion/recalls", () => {
    const now = Date.now();
    const old = now - 100 * 86_400_000;
    expect(durableStrength({ memory_type: "fact", confidence: 3, created_at: old }, now).rank).toBe(3);
    expect(durableStrength({ memory_type: "goal", confidence: 3, created_at: old }, now).rank).toBe(3);
    const faded = durableStrength({ memory_type: "observation", confidence: 3, created_at: old }, now);
    expect(faded.raw).toBeLessThan(1);
    expect(faded.rank).toBe(1);
    expect(faded.fadeEligible).toBe(true);
    expect(durableStrength({ memory_type: "observation", confidence: 3, created_at: old, emotion_score: 4 }, now).fadeEligible).toBe(false);
    expect(durableStrength({ memory_type: "observation", confidence: 3, created_at: old, recall_count: 3 }, now).fadeEligible).toBe(false);
    expect(durableStrength({ memory_type: "observation", confidence: 3, created_at: old, importance_flags: '["core"]' }, now).fadeEligible).toBe(false);
    expect(durableStrength({ memory_type: "observation", confidence: 3, created_at: old, emotion_score: 4, importance_flags: '["pivot"]' }, now).protected).toBe(true);
    expect(durableStrength({ memory_type: "preference", confidence: 3, created_at: old }, now).fadeEligible).toBe(false);
    const boundary = now - 80 * 86_400_000;
    expect(durableStrength({ memory_type: "observation", confidence: 3, created_at: boundary }, now).fadeEligible).toBe(false);
    expect(durableStrength({ memory_type: "observation", confidence: 3, created_at: boundary - 1 }, now).fadeEligible).toBe(true);
  });

  it("omits a faded observation from fast recall but keeps it in normal recall", async () => {
    const id = seed("harbor ferry observation from long ago", { memoryType: "observation" });
    const old = Date.now() - 100 * 86_400_000;
    db.prepare("UPDATE long_term_memories SET created_at = ?, confidence = 3 WHERE id = ?").run(old, id);
    build();

    const fast = await runOwnedPipeline(req({ profile: "recall_fast", anchorText: "harbor ferry" }));
    expect(fast.items.some((item) => item.ref.kind === "db" && item.ref.recordId === id)).toBe(false);

    const normal = await runOwnedPipeline(req());
    expect(normal.items.some((item) => item.ref.kind === "db" && item.ref.recordId === id)).toBe(true);

    const candidates = listForgetCandidates(db, OWNER);
    expect(candidates.map((candidate) => candidate.id)).toContain(id);
  });
});

describe("topic indexing and ranking", () => {
  it("finds a topic-only match and honors the explicit topic filter", async () => {
    const topicOnly = seed("ships software on Fridays", { topic: "coding", keywords: ["release"] });
    seed("buys groceries on Saturdays", { topic: "errands", keywords: ["market"] });
    build();

    const found = await runOwnedPipeline(req({ anchorText: "coding", keywords: ["coding"] }));
    const hit = found.items.find((item) => item.ref.kind === "db" && item.ref.recordId === topicOnly);
    expect(hit).toBeDefined();

    const filtered = await runOwnedPipeline(req({
      anchorText: "coding",
      keywords: ["coding"],
      filters: { topic: "coding" },
    }));
    expect(filtered.items.length).toBe(1);
    expect(filtered.items[0]?.ref.kind).toBe("db");
    expect(filtered.items[0]?.ref.kind === "db" ? filtered.items[0].ref.recordId : -1).toBe(topicOnly);
  });

  it("upgrades an existing projection so a #1980 topic becomes findable", async () => {
    const id = seed("metadata arrived before this ticket", { topic: "legacy-topic" });
    build();
    const gen = getProjectionState(db).servingGeneration;
    expect(gen).not.toBeNull();
    const doc = db.prepare(
      "SELECT id, keywords FROM recall_documents WHERE owner = ? AND generation = ? AND layer = 'durable' AND record_id = ?",
    ).get(OWNER, gen, id) as { id: number; keywords: string };
    expect(JSON.parse(doc.keywords)).toContain("legacy-topic");

    // Simulate a pre-ticket document with no topic in projection keywords,
    // then re-run the upgrade migration.
    db.prepare("UPDATE recall_documents SET keywords = '[\"release\"]' WHERE id = ?").run(doc.id);
    db.prepare("UPDATE _meta SET value = ? WHERE key = 'schema_version'").run(String(SCHEMA_VERSION - 1));
    ensureInitialized(db, tmpDir);
    const upgraded = db.prepare("SELECT keywords FROM recall_documents WHERE id = ?").get(doc.id) as { keywords: string };
    expect(JSON.parse(upgraded.keywords)).toContain("legacy-topic");

    const found = await runOwnedPipeline(req({ anchorText: "legacy-topic", keywords: ["legacy-topic"] }));
    expect(found.items.some((item) => item.ref.kind === "db" && item.ref.recordId === id)).toBe(true);
  });

  it("reindexes a topic filled by scoring without changing the revision", async () => {
    const id = seed("ships software on Fridays", { keywords: ["release"] });
    build();
    const vector = Buffer.from(new Float32Array([1]).buffer);
    db.prepare(`INSERT INTO recall_vectors (doc_id, model, dim, vector, source_version)
      SELECT id, 'fixture', 1, ?, source_version FROM recall_documents WHERE record_id = ? AND layer = 'durable'`)
      .run(vector, id);
    fillDurableMetadata(db, {
      userId: OWNER,
      memoryId: id,
      metadata: { topic: "scored-topic" },
    });
    const found = await runOwnedPipeline(req({ anchorText: "scored-topic", keywords: ["scored-topic"] }));
    const hit = found.items.find((item) => item.ref.kind === "db" && item.ref.recordId === id);
    expect(hit).toBeDefined();
    const row = db.prepare("SELECT revision FROM long_term_memories WHERE id = ?").get(id) as { revision: number };
    expect(row.revision).toBe(1);
    expect(db.prepare("SELECT vector FROM recall_vectors").get()).toEqual({ vector });
  });

  it("ranks comparable lexical matches by citation quality", async () => {
    const quiet = seed("harbor ferry schedule", { topic: "travel" });
    const cited = seed("harbor ferry schedule copy", { topic: "travel" });
    build();
    db.prepare("UPDATE long_term_memories SET cited_count = 8, relevance_score = 5 WHERE id = ?").run(cited);
    const out = await runOwnedPipeline(req());
    const order = out.items.map((item) => item.ref.kind === "db" ? item.ref.recordId : -1);
    expect(order.indexOf(cited)).toBeGreaterThanOrEqual(0);
    expect(order.indexOf(quiet)).toBeGreaterThanOrEqual(0);
    expect(order.indexOf(cited)).toBeLessThan(order.indexOf(quiet));
  });
});

describe("learning candidates", () => {
  it("nominates a direct store with an original change marker among more than 500 older durables", () => {
    const insert = db.prepare(
      `INSERT INTO long_term_memories
         (user_id, memory_type, content, authority, applicability_scope, valid_from, revision,
          provenance, evidence, classification, encrypted, topic, created_at, updated_at)
       VALUES (?, 'fact', ?, 'user_statement', '{"scope":"general"}', '2020-01-01', 1,
               '{}', '[]', 1, 0, 'work', ?, ?)`,
    );
    for (let index = 0; index < 520; index++) {
      insert.run(OWNER, `Old work claim ${index}`, 1000 + index, 1000 + index);
    }
    const id = seed("The user works at Beta", { topic: "work" });
    db.prepare(`UPDATE long_term_memories SET authority = 'inference',
      content_original = 'I no longer work at Acme and now work at Beta' WHERE id = ?`).run(id);
    const candidates = loadLearningCandidates(
      db,
      new SleepDataAccess(db, OWNER),
      OWNER,
      Date.now() - 1000,
      0,
    );
    expect(candidates.changeSection).toContain(`new=${id}`);
  });

  it("offers an unrecent goal when a new owner message matches its topic", () => {
    const id = seed("Ship the harbor release", { memoryType: "goal", topic: "release" });
    const other = seed("Different goal", { memoryType: "goal", topic: "unrelated" });
    db.prepare("UPDATE long_term_memories SET created_at = 0 WHERE id = ?").run(id);
    db.prepare(`INSERT INTO long_term_memories
      (user_id, memory_type, content, topic, authority, applicability_scope, provenance,
       evidence, classification, created_at, updated_at)
      SELECT user_id, memory_type, content || ' ' || seq.value, topic, authority, applicability_scope, provenance,
             evidence, classification, created_at, updated_at FROM long_term_memories
      CROSS JOIN json_each(?) AS seq WHERE long_term_memories.id = ?`)
      .run(JSON.stringify(Array.from({ length: 205 }, (_, i) => i)), other);
    db.prepare(
      "INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES (?, 's1', 'user', 'The release shipped yesterday', ?)",
    ).run(OWNER, Date.now());
    const candidates = loadLearningCandidates(db, new SleepDataAccess(db, OWNER), OWNER, 1000, 0);
    expect(candidates.outcomeSection).toContain(`[id=${id}]`);
    expect(candidates.shownIds).toContain(id);
  });
});

describe("backfill", () => {
  it("fills only NULL usage fields, preserves known zero, and truncates timestamps", () => {
    const id = seed("legacy usage carrier");
    const legacy = new Database(":memory:");
    legacy.exec("CREATE TABLE extracted_memories (id INTEGER PRIMARY KEY, content_en TEXT, recall_count INTEGER, last_recalled_at INTEGER, recall_timestamps TEXT, cited_count INTEGER, rejected_count INTEGER, relevance_score INTEGER)");
    legacy.prepare(
      "INSERT INTO extracted_memories (id, content_en, recall_count, last_recalled_at, recall_timestamps, cited_count, rejected_count, relevance_score) VALUES (1, 'legacy usage carrier', 0, 1234, ?, 0, 2, 99)",
    ).run(JSON.stringify(Array.from({ length: 25 }, (_, i) => 25 - i)));
    db.prepare("UPDATE long_term_memories SET provenance = ? WHERE id = ?").run(JSON.stringify({ legacyId: 1 }), id);

    const inspect = inspectLegacyBackfill(db, legacy);
    expect(inspect.mapped).toBe(1);
    const applied = applyLegacyBackfill(db, legacy);
    expect(applied.updated).toBe(1);
    const row = db.prepare(
      "SELECT recall_count, last_recalled_at, recall_timestamps, cited_count, rejected_count, relevance_score FROM long_term_memories WHERE id = ?",
    ).get(id) as {
      recall_count: number; last_recalled_at: number; recall_timestamps: string;
      cited_count: number; rejected_count: number; relevance_score: number;
    };
    expect(row).toMatchObject({
      recall_count: 0,
      last_recalled_at: 1234,
      cited_count: 0,
      rejected_count: 2,
      relevance_score: 99,
    });
    expect(JSON.parse(row.recall_timestamps)).toHaveLength(20);
    expect(JSON.parse(row.recall_timestamps).at(-1)).toBe(25);

    // A second apply never overwrites the now-known values.
    fillDurableUsage(db, { userId: OWNER, memoryId: id, usage: { citedCount: 10 } });
    applyLegacyBackfill(db, legacy);
    const after = db.prepare("SELECT cited_count FROM long_term_memories WHERE id = ?").get(id) as { cited_count: number };
    expect(after.cited_count).toBe(0);
    legacy.close();
  });
});
