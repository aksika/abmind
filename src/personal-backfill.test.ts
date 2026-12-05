import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { MemoryManager, getMemoryDb } from "./memory-manager.js";
import { makeMemoryTestConfig } from "./test-helpers.js";
import { storeDurable } from "./personal-durable.js";
import { applyLegacyBackfill, inspectLegacyBackfill } from "./personal-backfill.js";

const OWNER = "owner";

describe("#1980 legacy metadata backfill", () => {
  let tmpDir: string;
  let mm: MemoryManager;
  let db: Database.Database;
  let legacy: Database.Database;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "backfill-1980-"));
    mm = new MemoryManager(makeMemoryTestConfig(join(tmpDir, "memory")));
    await mm.initialize({ skipEmbeddingCheck: true });
    db = getMemoryDb(mm)!;
    legacy = new Database(join(tmpDir, "legacy.db"));
    legacy.exec(`
      CREATE TABLE extracted_memories (
        id INTEGER PRIMARY KEY,
        user_id TEXT,
        emotion_score INTEGER,
        emotion_tags TEXT,
        emotion_context TEXT,
        confidence INTEGER,
        importance_flags TEXT,
        topic TEXT,
        preserved_keyword TEXT,
        created_by TEXT,
        edited_by TEXT,
        edited_at INTEGER,
        tier TEXT
      );
    `);
  });

  afterEach(() => {
    legacy.close();
    mm.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("inspects mapped fields, applies only empty fields, and is idempotent", () => {
    legacy.prepare(
      `INSERT INTO extracted_memories
       (id, user_id, emotion_score, emotion_tags, emotion_context, confidence,
        importance_flags, topic, preserved_keyword, created_by, edited_by, edited_at, tier)
       VALUES (1, ?, 4, 'pride,joy', 'shipped it', 5, 'technical', 'coding',
               'typescript,strict', 'legacy:writer', 'legacy:editor', 1234, 'core')`,
    ).run(OWNER);
    const stored = storeDurable(db, {
      userId: OWNER,
      memoryType: "fact",
      content: "shipped the release",
      authority: "inference",
      authorityBasis: "source",
      classification: 1,
      provenance: { legacyId: 1 },
      evidence: [{ kind: "direct", ref: "direct", excerpt: "shipped the release", classification: 1 }],
      actorId: "sleep:test",
    });
    const inspection = inspectLegacyBackfill(db, legacy);
    expect(inspection.mapped).toBe(1);
    expect(inspection.unmappedLegacyIds).toEqual([]);
    expect(inspection.perField.emotion_score).toBe(1);
    expect(inspection.perField.preserved_keyword).toBe(1);

    const first = applyLegacyBackfill(db, legacy);
    expect(first.updated).toBe(1);
    const row = db.prepare(
      `SELECT emotion_score, emotion_tags, confidence, importance_flags, topic, keywords,
              created_by, edited_by, edited_at
       FROM long_term_memories WHERE id = ?`,
    ).get(stored.id) as Record<string, unknown>;
    expect(row).toMatchObject({
      emotion_score: 4,
      confidence: 5,
      topic: "coding",
      // The new write path already recorded origin; backfill never overwrites it.
      created_by: "sleep:test",
      edited_by: "legacy:editor",
      edited_at: 1234,
    });
    expect(JSON.parse(row["emotion_tags"] as string)).toEqual(["pride", "joy"]);
    expect(JSON.parse(row["importance_flags"] as string)).toEqual(["technical", "core"]);
    expect(JSON.parse(row["keywords"] as string)).toEqual(["typescript", "strict"]);

    const second = applyLegacyBackfill(db, legacy);
    expect(second.updated).toBe(0);
    expect(second.skipped).toBe(1);
  });

  it("matches a re-owned row through the reviewed reownedFrom owner object", () => {
    legacy.prepare(
      "INSERT INTO extracted_memories (id, user_id, topic, preserved_keyword) VALUES (2, 'legacy-owner', 'coding', 'release')",
    ).run();
    db.prepare(
      `INSERT INTO long_term_memories
        (user_id, memory_type, content, authority, applicability_scope, provenance, evidence,
         classification, created_at, updated_at)
       VALUES (?, 'fact', 're-owned fact', 'inference', '{"scope":"general"}', ?, '[]', 1, ?, ?)`,
    ).run(
      OWNER,
      JSON.stringify({ legacyId: 2, reownedFrom: { owner: "legacy-owner", to: OWNER } }),
      Date.now(),
      Date.now(),
    );
    const inspection = inspectLegacyBackfill(db, legacy);
    expect(inspection.mapped).toBe(1);
    expect(inspection.unmappedLegacyIds).toEqual([]);
  });

  it("fills topic and origin of a pre-#1980 new-model row from its own provenance", () => {
    // Post-conversion rows written before #1980 carried topic/actor only in
    // provenance; the backfill restores them without a legacy source row.
    const stored = db.prepare(
      `INSERT INTO long_term_memories
        (user_id, memory_type, content, authority, applicability_scope, provenance, evidence,
         classification, created_at, updated_at)
       VALUES (?, 'fact', 'post-conversion fact', 'inference', '{"scope":"general"}',
               '{"topic":"coding","actor":"post:writer"}', '[]', 1, ?, ?)`,
    ).run(OWNER, Date.now(), Date.now());
    const applied = applyLegacyBackfill(db, legacy);
    expect(applied.newModelUpdated).toBe(1);
    const row = db.prepare("SELECT topic, created_by FROM long_term_memories WHERE id = ?").get(Number(stored.lastInsertRowid)) as {
      topic: string; created_by: string;
    };
    expect(row).toEqual({ topic: "coding", created_by: "post:writer" });
  });
});
