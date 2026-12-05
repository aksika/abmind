import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initializeDatabase } from "../src/memory-db.js";
import { createBackup, restoreBackup } from "../src/backup.js";
import { OperationalMemoryStore } from "../src/operational-memory-store.js";
import { MemoryActionStore } from "../src/memory-action-store.js";
import { setPersonalState } from "../src/personal-schema.js";
import { forgetPersonal } from "../src/personal-forget.js";
import type Database from "better-sqlite3";

describe("backup/restore", () => {
  let tmpDir: string;
  let db: Database.Database;
  let memoryDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "abmind-backup-test-"));
    memoryDir = join(tmpDir, "memory");
    mkdirSync(memoryDir, { recursive: true });
    db = initializeDatabase(join(memoryDir, "memory.db"));

    // Seed data (#1939 stage 3: durables, not legacy extracted_memories)
    db.prepare(`INSERT INTO long_term_memories (user_id, memory_type, content, created_at, updated_at)
      VALUES ('user1', 'fact', 'english content', 1000, 1000)`).run();
    db.prepare(`INSERT INTO long_term_memories (user_id, memory_type, content, created_at, updated_at)
      VALUES ('user1', 'decision', 'second memory', 2000, 2000)`).run();

    // Seed .md file
    mkdirSync(join(memoryDir, "daily"), { recursive: true });
    writeFileSync(join(memoryDir, "daily", "daily_20260428.md"), "# Daily\nSome content");
  });

  afterEach(() => { db.close(); rmSync(tmpDir, { recursive: true, force: true }); });

  it("backup creates encrypted file", () => {
    const outPath = join(tmpDir, "test.abm");
    const result = createBackup(db, memoryDir, "testpass123", outPath);
    expect(result.memories).toBe(2);
    expect(result.files).toBe(1);
    expect(existsSync(outPath)).toBe(true);
    expect(result.sizeBytes).toBeGreaterThan(100);
  });

  it("restore --replace recovers all data", () => {
    const outPath = join(tmpDir, "test.abm");
    createBackup(db, memoryDir, "testpass123", outPath);

    // Wipe
    db.exec("DELETE FROM long_term_memories");
    expect((db.prepare("SELECT COUNT(*) as c FROM long_term_memories").get() as any).c).toBe(0);

    // Restore
    const result = restoreBackup(db, memoryDir, "testpass123", outPath, "replace");
    expect(result.restored).toBe(2);
    expect((db.prepare("SELECT COUNT(*) as c FROM long_term_memories").get() as any).c).toBe(2);
  });

  it("round-trips #1820 usage and episode delivery fields", () => {
    setPersonalState(db, "ready", { reason: "backup-learning" });
    db.prepare(
      `UPDATE long_term_memories SET recall_count = 4, last_recalled_at = 5000,
         recall_timestamps = '[1000,2000,3000,4000,5000]', cited_count = 2,
         rejected_count = 1, relevance_score = -3 WHERE id = 1`,
    ).run();
    db.prepare(
      `INSERT INTO short_term_memories
        (user_id, topic, start_ts, end_ts, session_ids, source_message_ids, grouping_hash,
         evidence_excerpts, prominence, classification, encrypted, created_at, updated_at,
         last_delivered_at, prominence_decayed_run_at)
       VALUES ('user1', 'work', 10, 20, '[]', '[1]', 'hash-learning',
               '[]', 0.85, 1, 0, 1000, 1000, 4500, 4000)`,
    ).run();

    const outPath = join(tmpDir, "learning.abm");
    createBackup(db, memoryDir, "testpass123", outPath);
    db.exec("DELETE FROM long_term_memories");
    db.exec("DELETE FROM short_term_memories");
    restoreBackup(db, memoryDir, "testpass123", outPath, "replace");

    const durable = db.prepare(
      "SELECT recall_count, last_recalled_at, recall_timestamps, cited_count, rejected_count, relevance_score FROM long_term_memories WHERE id = 1",
    ).get() as {
      recall_count: number; last_recalled_at: number; recall_timestamps: string;
      cited_count: number; rejected_count: number; relevance_score: number;
    };
    expect(durable).toMatchObject({
      recall_count: 4, last_recalled_at: 5000, cited_count: 2, rejected_count: 1, relevance_score: -3,
    });
    expect(JSON.parse(durable.recall_timestamps)).toEqual([1000, 2000, 3000, 4000, 5000]);
    const episode = db.prepare(
      "SELECT last_delivered_at, prominence_decayed_run_at, prominence FROM short_term_memories WHERE grouping_hash = 'hash-learning'",
    ).get() as { last_delivered_at: number; prominence_decayed_run_at: number; prominence: number };
    expect(episode).toMatchObject({ last_delivered_at: 4500, prominence_decayed_run_at: 4000, prominence: 0.85 });
  });

  it("restore --merge skips duplicates", () => {
    const outPath = join(tmpDir, "test.abm");
    createBackup(db, memoryDir, "testpass123", outPath);

    // Restore on top of existing data
    const result = restoreBackup(db, memoryDir, "testpass123", outPath, "merge");
    expect(result.skipped).toBe(2); // both already exist (same IDs)
    expect(result.restored).toBe(0);
  });

  it("wrong passphrase throws", () => {
    const outPath = join(tmpDir, "test.abm");
    createBackup(db, memoryDir, "correct", outPath);
    expect(() => restoreBackup(db, memoryDir, "wrong", outPath, "merge")).toThrow("Decryption failed");
  });

  it("restores .md files", () => {
    const outPath = join(tmpDir, "test.abm");
    createBackup(db, memoryDir, "pass", outPath);

    // Delete the file
    rmSync(join(memoryDir, "daily", "daily_20260428.md"));
    expect(existsSync(join(memoryDir, "daily", "daily_20260428.md"))).toBe(false);

    restoreBackup(db, memoryDir, "pass", outPath, "replace");
    expect(existsSync(join(memoryDir, "daily", "daily_20260428.md"))).toBe(true);
  });

  it("preserves restored owners exactly", () => {
    // Write a manifest with a canonical primary identity, then back up a
    // database that contains a foreign owner.
    const manifestPath = join(tmpDir, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ encryptionUser: "primary-user" }));
    const outPath = join(tmpDir, "test.abm");
    createBackup(db, memoryDir, "testpass123", outPath);

    const targetDir = join(tmpDir, "target-memory");
    mkdirSync(targetDir, { recursive: true });
    const target = initializeDatabase(join(targetDir, "memory.db"));
    try {
      const result = restoreBackup(target, targetDir, "testpass123", outPath, "replace");
      expect(result.restoredOwners).toEqual(["user1"]);
      expect((target.prepare("SELECT COUNT(*) as c FROM long_term_memories").get() as { c: number }).c).toBe(2);
    } finally {
      target.close();
    }
  });

  it("preserves memory actions and refs across replace and merge restore", () => {
    setPersonalState(db, "ready", { reason: "backup-actions" });
    const messageId = Number(db.prepare(
      "INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES ('user1', 's1', 'user', 'revisit the sidecar installer', 1000)",
    ).run().lastInsertRowid);
    const store = new MemoryActionStore(db, { now: () => 1000, idGen: () => "loop-backup" });
    expect(store.open({
      userId: "user1",
      kind: "intention",
      authority: "user_statement",
      text: "revisit the sidecar installer after the migration",
      condition: "the migration is complete and verified",
      sourceRunId: "run-1",
      sourceStep: "open-loops",
      refs: [{ kind: "raw", id: messageId }],
    }).status).toBe("opened");

    const outPath = join(tmpDir, "actions.abm");
    createBackup(db, memoryDir, "testpass123", outPath);

    const targetDir = join(tmpDir, "actions-target");
    mkdirSync(targetDir, { recursive: true });
    const target = initializeDatabase(join(targetDir, "memory.db"));
    try {
      const replaced = restoreBackup(target, targetDir, "testpass123", outPath, "replace");
      expect(replaced.restored).toBeGreaterThanOrEqual(2);
      const row = target.prepare("SELECT state, text FROM memory_actions WHERE id = 'loop-backup'").get() as { state: string; text: string };
      expect(row).toEqual({ state: "open", text: "revisit the sidecar installer after the migration" });
      expect((target.prepare("SELECT COUNT(*) AS c FROM memory_action_refs WHERE action_id = 'loop-backup'").get() as { c: number }).c).toBe(1);
    } finally {
      target.close();
    }

    // Merge over the still-present live row skips it and changes nothing.
    const merged = restoreBackup(db, memoryDir, "testpass123", outPath, "merge");
    expect(merged.restored).toBe(0);
    expect(store.get("user1", "loop-backup")?.state).toBe("open");
  });

  it("redacts a forgotten loop source and re-applies the marker after replace and merge restore", () => {
    setPersonalState(db, "ready", { reason: "backup-forget-actions" });
    const messageId = Number(db.prepare(
      "INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES ('user1', 's1', 'user', 'revisit the sidecar installer', 1000)",
    ).run().lastInsertRowid);
    const store = new MemoryActionStore(db, { now: () => 1000, idGen: () => "loop-forget" });
    store.open({
      userId: "user1",
      kind: "intention",
      authority: "user_statement",
      text: "revisit the sidecar installer after the migration",
      condition: "the migration is complete and verified",
      sourceRunId: "run-1",
      sourceStep: "open-loops",
      refs: [{ kind: "raw", id: messageId }],
    });
    const outPath = join(tmpDir, "before-forget.abm");
    createBackup(db, memoryDir, "testpass123", outPath);

    const op = forgetPersonal(db, {
      owner: "user1", callerOwner: "user1",
      targets: [{ kind: "raw", messageIds: [messageId] }], memoryDir, actorId: "test",
    });
    expect(op.state).toBe("complete");
    const forgotten = db.prepare("SELECT state, text, close_reason FROM memory_actions WHERE id = 'loop-forget'").get() as {
      state: string; text: string; close_reason: string;
    };
    expect(forgotten).toEqual({ state: "dismissed", text: "[forgotten]", close_reason: "forgotten" });
    expect((db.prepare("SELECT COUNT(*) AS c FROM memory_action_refs WHERE action_id = 'loop-forget'").get() as { c: number }).c).toBe(1);

    // Replace restores the pre-forget row, then the live marker redacts it.
    restoreBackup(db, memoryDir, "testpass123", outPath, "replace");
    const afterReplace = db.prepare("SELECT state, text, close_reason FROM memory_actions WHERE id = 'loop-forget'").get() as {
      state: string; text: string; close_reason: string;
    };
    expect(afterReplace).toEqual({ state: "dismissed", text: "[forgotten]", close_reason: "forgotten" });

    // Merge can re-insert a missing row from the old backup; the marker still wins.
    db.exec("DELETE FROM memory_action_refs; DELETE FROM memory_actions");
    restoreBackup(db, memoryDir, "testpass123", outPath, "merge");
    const afterMerge = db.prepare("SELECT state, text, close_reason FROM memory_actions WHERE id = 'loop-forget'").get() as {
      state: string; text: string; close_reason: string;
    };
    expect(afterMerge).toEqual({ state: "dismissed", text: "[forgotten]", close_reason: "forgotten" });
    expect((db.prepare("SELECT COUNT(*) AS c FROM memory_action_refs WHERE action_id = 'loop-forget'").get() as { c: number }).c).toBe(1);
  });

  it("redacts a loop whose cited durable is removed by the forget cascade", () => {
    setPersonalState(db, "ready", { reason: "backup-forget-cascade" });
    const insertMessage = db.prepare("INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES ('user1', 's1', 'user', ?, 1000)");
    const sourceId = Number(insertMessage.run("revisit the sidecar installer after the migration").lastInsertRowid);
    const durableSourceId = Number(insertMessage.run("the migration finished yesterday").lastInsertRowid);
    db.prepare(
      `INSERT INTO long_term_memories
         (id, user_id, memory_type, content, authority, applicability_scope, provenance, evidence,
          classification, encrypted, sealed_format_version, revision, semantic_revision, created_at, updated_at)
       VALUES (77, 'user1', 'event', 'the migration finished', 'user_statement', '{"scope":"general"}', '{}', ?,
          1, 0, 0, 1, 1, 1000, 1000)`,
    ).run(JSON.stringify([{ kind: "user_message", ref: `messages:${durableSourceId}`, excerpt: "the migration finished yesterday", classification: 1 }]));
    const store = new MemoryActionStore(db, { now: () => 1000, idGen: () => "loop-cascade" });
    store.open({
      userId: "user1",
      kind: "intention",
      authority: "user_statement",
      text: "revisit the sidecar installer after the migration",
      condition: "the migration is complete and verified",
      sourceRunId: "run-1",
      sourceStep: "open-loops",
      refs: [{ kind: "raw", id: sourceId }],
    });
    store.markEligible("user1", "loop-cascade", "the migration finished", [{ kind: "durable", id: 77 }]);

    // Forget only the durable's source message: the durable cascades away and
    // the loop citing it must not keep a paraphrase of it.
    const op = forgetPersonal(db, {
      owner: "user1", callerOwner: "user1",
      targets: [{ kind: "raw", messageIds: [durableSourceId] }], memoryDir, actorId: "test",
    });
    expect(op.state).toBe("complete");
    expect(db.prepare("SELECT 1 FROM long_term_memories WHERE id = 77").get()).toBeUndefined();
    const row = db.prepare("SELECT state, text, eligible_reason, close_reason FROM memory_actions WHERE id = 'loop-cascade'").get();
    expect(row).toEqual({ state: "dismissed", text: "[forgotten]", eligible_reason: "[forgotten]", close_reason: "forgotten" });
  });

  it("restores a promoted operational-memory aggregate", () => {
    const store = new OperationalMemoryStore(db);
    const draft = store.createDraft({ lesson: "Use the focused suite", suggestedScopeLevel: "global", confidence: 90 });
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;
    const promoted = store.promoteDraft({ draftId: draft.value.id, actorId: "reviewer", mutationReason: "approved" });
    expect(promoted.ok).toBe(true);
    if (!promoted.ok) return;

    const outPath = join(tmpDir, "operational.abm");
    createBackup(db, memoryDir, "testpass123", outPath);
    const targetDir = join(tmpDir, "target-memory");
    mkdirSync(targetDir, { recursive: true });
    const target = initializeDatabase(join(targetDir, "memory.db"));
    try {
      restoreBackup(target, targetDir, "testpass123", outPath, "replace");
      expect((target.prepare("SELECT COUNT(*) as c FROM operational_lesson_drafts").get() as any).c).toBe(1);
      expect((target.prepare("SELECT COUNT(*) as c FROM operational_memories").get() as any).c).toBe(1);
      expect((target.prepare("SELECT COUNT(*) as c FROM operational_memory_versions").get() as any).c).toBe(1);
    } finally {
      target.close();
    }
  });

  it("rejects an operational backup with a mismatched content hash", () => {
    const store = new OperationalMemoryStore(db);
    const draft = store.createDraft({ lesson: "Hash-protected lesson", suggestedScopeLevel: "global", confidence: 90 });
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;
    const promoted = store.promoteDraft({ draftId: draft.value.id, actorId: "reviewer", mutationReason: "approved" });
    expect(promoted.ok).toBe(true);
    if (!promoted.ok) return;
    db.exec("DELETE FROM operational_lesson_drafts");
    db.prepare("UPDATE operational_memories SET content_hash = ? WHERE id = ?").run("corrupted", promoted.value.id);

    const outPath = join(tmpDir, "corrupt-operational.abm");
    createBackup(db, memoryDir, "testpass123", outPath);
    expect(() => restoreBackup(db, memoryDir, "testpass123", outPath, "replace")).toThrow("Invalid operational backup");
  });

  it("exposes the backup-embedded encryption user for manifest repair", () => {
    const outPath = join(tmpDir, "test.abm");
    createBackup(db, memoryDir, "testpass123", outPath);

    // The .abm v2 header embeds the source salt as `abmind:<user>` plaintext.
    const raw = readFileSync(outPath);
    const metaLen = raw.readUInt16LE(10);
    const meta = JSON.parse(raw.subarray(12, 12 + metaLen).toString("utf-8")) as { salt: string };
    const expected = meta.salt.slice("abmind:".length);

    const result = restoreBackup(db, memoryDir, "testpass123", outPath, "merge");
    expect(result.encryptionUser).toBe(expected);
  });

  it("round-trips durables and episodes on a ready dataset; projections rebuild after restore", async () => {
    // #1939 stage-3 acceptance: backup -> replace-restore reproduces durables,
    // episodes and forget state; derived projections are invalidated by the
    // restore and come back through the reviewed rebuild.
    const { ensureInitialized } = await import("./ensure-initialized.js");
    const { setPersonalState } = await import("./personal-schema.js");
    const { storeDurable } = await import("./personal-durable.js");
    const { createEpisode } = await import("./personal-episodes.js");
    const { buildRecallProjection, verifyRecallProjection } = await import("./recall-projection-build.js");
    ensureInitialized(db, memoryDir);
    setPersonalState(db, "ready", { reason: "round-trip test" });

    const msgId = Number(db.prepare(
      "INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES ('user1', 's1', 'user', 'I prefer tea', 1000)",
    ).run().lastInsertRowid);
    const stored = storeDurable(db, {
      userId: "user1", memoryType: "fact", content: "prefers tea",
      authority: "user_statement", authorityBasis: "verbatim quote",
      emotionScore: 3, emotionTags: ["joy", "trust"], emotionContext: "shared a routine",
      confidence: 4, importanceFlags: ["preference"], topic: "drinks", keywords: ["tea", "morning"],
      evidence: [{ kind: "user_message", ref: String(msgId), excerpt: "I prefer tea", classification: 1 }],
      actorId: "round-trip",
    });
    expect(stored.revision).toBe(1);
    const episode = createEpisode(db, { userId: "user1", topic: "drinks", startTs: 1000, endTs: 1000,
      sessionIds: ["s1"], sourceMessageIds: [msgId],
      evidenceExcerpts: [{ messageId: msgId, excerpt: "I prefer tea", classification: 1 }],
      actorId: "round-trip" });
    expect(episode.replayed).toBe(false);

    const outPath = join(tmpDir, "roundtrip.abm");
    createBackup(db, memoryDir, "testpass123", outPath);

    db.exec("DELETE FROM personal_grouping_ledger");
    db.exec("DELETE FROM long_term_revisions");
    db.exec("DELETE FROM long_term_memories");
    db.exec("DELETE FROM short_term_memories");
    db.exec("DELETE FROM messages");
    const result = restoreBackup(db, memoryDir, "testpass123", outPath, "replace");
    // 2 file-level seeds + the durable stored above.
    expect((db.prepare("SELECT COUNT(*) as c FROM long_term_memories").get() as { c: number }).c).toBe(3);
    expect((db.prepare("SELECT COUNT(*) as c FROM short_term_memories").get() as { c: number }).c).toBe(1);
    expect((db.prepare("SELECT COUNT(*) as c FROM messages").get() as { c: number }).c).toBe(1);
    expect(result.restoredOwners).toEqual(["user1"]);
    const restored = db.prepare(
      `SELECT emotion_score, emotion_tags, emotion_context, confidence, importance_flags,
              topic, keywords, created_by
       FROM long_term_memories WHERE id = ?`,
    ).get(stored.id) as Record<string, unknown>;
    expect(restored).toMatchObject({
      emotion_score: 3,
      emotion_context: "shared a routine",
      confidence: 4,
      topic: "drinks",
      created_by: "round-trip",
    });
    expect(JSON.parse(restored["emotion_tags"] as string)).toEqual(["joy", "trust"]);
    expect(JSON.parse(restored["importance_flags"] as string)).toEqual(["preference"]);
    expect(JSON.parse(restored["keywords"] as string)).toEqual(["tea", "morning"]);

    const built = buildRecallProjection(db, "user1", { verifiedBackup: true });
    expect(built.ok).toBe(true);
    expect(verifyRecallProjection(db, "user1", built.generation!).ok).toBe(true);
  });

  it("counts actually inserted messages instead of the backup length", () => {
    for (let i = 0; i < 3; i++) {
      db.prepare("INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES ('user1', 's1', 'user', ?, ?)")
        .run(`hello ${i}`, 1000 + i);
    }
    const outPath = join(tmpDir, "test.abm");
    createBackup(db, memoryDir, "testpass123", outPath);

    // Merge on top of identical data: every row is skipped, none restored.
    const merged = restoreBackup(db, memoryDir, "testpass123", outPath, "merge");
    expect(merged.restored).toBe(0);
    expect(merged.skipped).toBe(5); // 2 memories + 3 messages

    // Replace after wipe: every row is restored.
    db.exec("DELETE FROM long_term_memories");
    db.exec("DELETE FROM messages");
    const replaced = restoreBackup(db, memoryDir, "testpass123", outPath, "replace");
    expect(replaced.restored).toBe(5);
    expect((db.prepare("SELECT COUNT(*) as c FROM messages").get() as { c: number }).c).toBe(3);
  });
});
