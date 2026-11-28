/**
 * dream-question-store.test.ts — #1515/#1965 durable Dreamy questions.
 *
 * Covers: schema rejection, canonical pair/revision mapping, race-safe active
 * uniqueness, global cap, two-user isolation, offer (cycle throttle, delivery
 * key, expiry extension), answer resolution reads, close CAS, injected-clock
 * validity, evidence disappearance/invalidation/revision resolution,
 * resolution-before-expiry, terminal immutability, and bounded pruning.
 */

import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { MEMORY_DB_SCHEMA_SQL, registerFunctions } from "./memory-db.js";
import {
  DreamQuestionStore,
  ACTIVE_QUESTION_GLOBAL_CAP,
  DREAM_QUESTION_CYCLE_META_KEY,
  OFFER_EXPIRY_EXTENSION_MS,
} from "./dream-question-store.js";

function createDb(): Database.Database {
  const db = new Database(":memory:");
  registerFunctions(db);
  db.exec(MEMORY_DB_SCHEMA_SQL);
  db.exec("CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value)");
  return db;
}

function seedEvidence(
  db: Database.Database,
  id: number,
  userId = "master",
  opts?: { validTo?: string | null; classification?: number; revision?: number },
): void {
  // #1937 D1: evidence rows are long_term_memories durables; revisions are
  // durable revisions.
  const now = Date.now();
  db.prepare(
    `INSERT INTO long_term_memories
       (id, user_id, memory_type, content, authority, applicability_scope, provenance, evidence,
        classification, encrypted, sealed_format_version, valid_to, revision, semantic_revision,
        created_at, updated_at)
     VALUES (?, ?, 'fact', ?, 'inference', '{"scope":"general"}', '{}', '[]',
        ?, 0, 0, ?, ?, ?, ?, ?)`,
  ).run(
    id, userId, `fact ${id}`,
    opts?.classification ?? 1, opts?.validTo ?? null, opts?.revision ?? 1, opts?.revision ?? 1,
    now, now,
  );
}

function makeStore(db: Database.Database, nowFn: () => number, idGen: () => string): DreamQuestionStore {
  return new DreamQuestionStore(db, { now: nowFn, idGen });
}

describe("dream_questions schema", () => {
  it("rejects statuses outside the lifecycle", () => {
    const db = createDb();
    expect(() => db.prepare(
      `INSERT INTO dream_questions (id, user_id, memory_a_id, memory_b_id, memory_a_revision,
        memory_b_revision, question, status, source_run_id, source_step, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("x1", "u", 1, 2, 1, 1, "q?", "bogus", "r1", "contradiction-and-graph", 0, 86400000)).toThrow();
    db.close();
  });

  it("rejects inverted canonical pairs (memory_a_id < memory_b_id)", () => {
    const db = createDb();
    expect(() => db.prepare(
      `INSERT INTO dream_questions (id, user_id, memory_a_id, memory_b_id, memory_a_revision,
        memory_b_revision, question, status, source_run_id, source_step, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, 'contradiction-and-graph', ?, ?)`,
    ).run("x2", "u", 5, 2, 1, 1, "q?", "r1", 0, 86400000)).toThrow();
    db.close();
  });

  it("rejects pending rows carrying asked/delivery fields", () => {
    const db = createDb();
    expect(() => db.prepare(
      `INSERT INTO dream_questions (id, user_id, memory_a_id, memory_b_id, memory_a_revision,
        memory_b_revision, question, status, source_run_id, source_step, created_at, expires_at, delivery_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, 'contradiction-and-graph', ?, ?, ?)`,
    ).run("x3", "u", 1, 2, 1, 1, "q?", "r1", 0, 86400000, "k")).toThrow();
    db.close();
  });
});

describe("DreamQuestionStore insertCandidate", () => {
  let db: Database.Database;
  let now = 1_000_000_000_000;
  let seq = 0;
  let store: DreamQuestionStore;

  function freshStore(): DreamQuestionStore {
    db = createDb();
    now = 1_000_000_000_000;
    seq = 0;
    store = makeStore(db, () => now, () => `q-${++seq}`);
    return store;
  }

  it("creates exactly one pending row with canonical pair/revision mapping", () => {
    freshStore();
    seedEvidence(db, 10);
    seedEvidence(db, 20);
    const r = store.insertCandidate({
      userId: "master", memoryAId: 10, memoryBId: 20,
      memoryARevision: 1, memoryBRevision: 1,
      question: "Which city do you prefer?", sourceRunId: "run-1",
    });
    expect(r).toEqual({ accepted: true, id: "q-1" });
    const row = db.prepare("SELECT * FROM dream_questions WHERE id = 'q-1'").get() as Record<string, unknown>;
    expect(row.user_id).toBe("master");
    expect(row.memory_a_id).toBe(10);
    expect(row.memory_b_id).toBe(20);
    expect(row.memory_a_revision).toBe(1);
    expect(row.memory_b_revision).toBe(1);
    expect(row.status).toBe("pending");
    expect(row.source_step).toBe("contradiction-and-graph");
    expect(row.expires_at).toBe(now + 7 * 24 * 3600_000);
    expect(row.asked_at).toBeNull();
    db.close();
  });

  it("rejects an active canonical pair (both directions)", () => {
    freshStore();
    seedEvidence(db, 10);
    seedEvidence(db, 20);
    store.insertCandidate({ userId: "master", memoryAId: 10, memoryBId: 20, memoryARevision: 1, memoryBRevision: 1, question: "q?", sourceRunId: "r1" });
    const dup = store.insertCandidate({ userId: "master", memoryAId: 10, memoryBId: 20, memoryARevision: 1, memoryBRevision: 1, question: "q2?", sourceRunId: "r1" });
    expect(dup).toEqual({ accepted: false, reason: "active_pair" });
    expect(db.prepare("SELECT COUNT(*) AS c FROM dream_questions").get()).toEqual({ c: 1 });
    db.close();
  });

  it("rejects pairs asked or dismissed within seven days", () => {
    freshStore();
    seedEvidence(db, 10);
    seedEvidence(db, 20);
    const r = store.insertCandidate({ userId: "master", memoryAId: 10, memoryBId: 20, memoryARevision: 1, memoryBRevision: 1, question: "q?", sourceRunId: "r1" });
    expect(r.accepted).toBe(true);
    expect(store.offer("master", "packet-1")).toEqual({ id: "q-1", question: "q?" });
    expect(store.dismiss("master", "q-1")).toEqual({ status: "dismissed" });
    now += 3 * 24 * 3600_000;
    const again = store.insertCandidate({ userId: "master", memoryAId: 10, memoryBId: 20, memoryARevision: 1, memoryBRevision: 1, question: "q2?", sourceRunId: "r2" });
    expect(again).toEqual({ accepted: false, reason: "recent_asked_or_dismissed" });
    now += 8 * 24 * 3600_000;
    const later = store.insertCandidate({ userId: "master", memoryAId: 10, memoryBId: 20, memoryARevision: 1, memoryBRevision: 1, question: "q3?", sourceRunId: "r3" });
    expect(later.accepted).toBe(true);
    db.close();
  });

  it("rejects at the global active cap", () => {
    freshStore();
    for (let i = 1; i <= ACTIVE_QUESTION_GLOBAL_CAP; i++) {
      seedEvidence(db, i * 100);
      seedEvidence(db, i * 100 + 1);
      const r = store.insertCandidate({ userId: "master", memoryAId: i * 100, memoryBId: i * 100 + 1, memoryARevision: 1, memoryBRevision: 1, question: `q${i}?`, sourceRunId: "r" });
      expect(r.accepted).toBe(true);
    }
    seedEvidence(db, 9990);
    seedEvidence(db, 9991);
    const over = store.insertCandidate({ userId: "master", memoryAId: 9990, memoryBId: 9991, memoryARevision: 1, memoryBRevision: 1, question: "overflow?", sourceRunId: "r" });
    expect(over).toEqual({ accepted: false, reason: "global_cap" });
    db.close();
  });

  it("enforces two-user isolation for reads and mutations", () => {
    freshStore();
    seedEvidence(db, 10, "master");
    seedEvidence(db, 20, "master");
    seedEvidence(db, 30, "other");
    seedEvidence(db, 40, "other");
    store.insertCandidate({ userId: "master", memoryAId: 10, memoryBId: 20, memoryARevision: 1, memoryBRevision: 1, question: "q?", sourceRunId: "r1" });
    store.insertCandidate({ userId: "other", memoryAId: 30, memoryBId: 40, memoryARevision: 1, memoryBRevision: 1, question: "other q?", sourceRunId: "r2" });

    expect(store.offer("master", "packet-a")?.id).toBe("q-1");
    expect(store.offer("other", "packet-b")?.id).toBe("q-2");
    expect(store.list("master").questions).toHaveLength(1);
    expect(store.list("master").questions[0]!.id).toBe("q-1");

    expect(store.closeAnswered("master", "q-2")).toEqual({ status: "not_found" });
    expect(store.dismiss("master", "q-2")).toEqual({ status: "not_found" });
    const row = db.prepare("SELECT status FROM dream_questions WHERE id = 'q-2'").get() as { status: string };
    expect(row.status).toBe("asked");
    db.close();
  });

  it("enforces race-safe active uniqueness at the constraint level", () => {
    freshStore();
    seedEvidence(db, 10);
    seedEvidence(db, 20);
    const r1 = store.insertCandidate({ userId: "master", memoryAId: 10, memoryBId: 20, memoryARevision: 1, memoryBRevision: 1, question: "q?", sourceRunId: "r1" });
    expect(r1).toEqual({ accepted: true, id: "q-1" });
    // A racing peer writing the same active pair hits the partial unique
    // index — at most one active row per canonical pair, guaranteed by SQLite.
    expect(() => db.prepare(
      `INSERT INTO dream_questions (id, user_id, memory_a_id, memory_b_id, memory_a_revision,
        memory_b_revision, question, status, source_run_id, source_step, created_at, expires_at)
       VALUES (?, 'master', 10, 20, 1, 1, ?, 'pending', 'race', 'contradiction-and-graph', ?, ?)`,
    ).run("race-1", "race q?", now, now + 86400000)).toThrow(/UNIQUE constraint failed/);
    expect(db.prepare("SELECT COUNT(*) AS c FROM dream_questions").get()).toEqual({ c: 1 });
    db.close();
  });
});

describe("DreamQuestionStore offer / closeAnswered", () => {
  let db: Database.Database;
  let store: DreamQuestionStore;
  let now = 1_000_000_000_000;
  let seq = 0;

  function setup(): void {
    db = createDb();
    now = 1_000_000_000_000;
    seq = 0;
    store = makeStore(db, () => now, () => seq++ === 0 ? "q-fixed" : `q-${seq}`);
    seedEvidence(db, 10);
    seedEvidence(db, 20);
    store.insertCandidate({ userId: "master", memoryAId: 10, memoryBId: 20, memoryARevision: 1, memoryBRevision: 1, question: "q?", sourceRunId: "r1" });
  }

  it("offers the oldest pending row once and binds the packet key", () => {
    setup();
    expect(store.offer("master", "packet-1")).toEqual({ id: "q-fixed", question: "q?" });
    const row = db.prepare("SELECT status, asked_at, delivery_key, expires_at FROM dream_questions WHERE id = 'q-fixed'").get() as { status: string; asked_at: number; delivery_key: string; expires_at: number };
    expect(row.status).toBe("asked");
    expect(row.asked_at).toBe(now);
    expect(row.delivery_key).toBe("packet:packet-1");
    expect(row.expires_at).toBeGreaterThanOrEqual(now + OFFER_EXPIRY_EXTENSION_MS);
    expect(store.offer("master", "packet-2")).toBeNull();
    db.close();
  });

  it("throttles to one question per sleep cycle and re-opens at the next boundary", () => {
    setup();
    expect(store.offer("master", "packet-1")).not.toBeNull();
    store.recordCycleBoundary(now);
    expect(store.offer("master", "packet-2")).toBeNull();
    now += 24 * 3600_000;
    store.recordCycleBoundary(now);
    seedEvidence(db, 30);
    store.insertCandidate({ userId: "master", memoryAId: 20, memoryBId: 30, memoryARevision: 1, memoryBRevision: 1, question: "second?", sourceRunId: "r2" });
    expect(store.offer("master", "packet-3")?.question).toBe("second?");
    db.close();
  });

  it("returns asked rows oldest first with revisions and closes only asked rows", () => {
    setup();
    expect(store.askedForResolution("master")).toEqual([]);
    expect(store.offer("master", "packet-1")).not.toBeNull();
    const asked = store.askedForResolution("master");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      id: "q-fixed",
      question: "q?",
      memoryAId: 10,
      memoryBId: 20,
      memoryARevision: 1,
      memoryBRevision: 1,
      askedAt: now,
    });
    expect(store.closeAnswered("master", "q-fixed")).toEqual({ status: "resolved" });
    expect(store.closeAnswered("master", "q-fixed")).toEqual({ status: "not_asked" });
    expect(store.closeAnswered("master", "missing")).toEqual({ status: "not_found" });
    expect(store.askedForResolution("master")).toEqual([]);
    db.close();
  });

  it("uses the injected clock for valid_to eligibility", () => {
    db = createDb();
    // Local noon on a fixed date: an expiry comparison against the real clock
    // would see a different day.
    now = new Date(2026, 7, 1, 12, 0, 0).getTime();
    store = makeStore(db, () => now, () => "q-clock");
    seedEvidence(db, 10);
    seedEvidence(db, 20, "master", { validTo: "2026-08-01" });
    store.insertCandidate({ userId: "master", memoryAId: 10, memoryBId: 20, memoryARevision: 1, memoryBRevision: 1, question: "q?", sourceRunId: "r1" });
    expect(store.offer("master", "packet-1")).toBeNull();
    const row = db.prepare("SELECT status FROM dream_questions WHERE id = 'q-clock'").get() as { status: string };
    expect(row.status).toBe("resolved");
    db.close();
  });

  it("leaves an unanswered asked question in place until it expires", () => {
    setup();
    expect(store.offer("master", "packet-1")).not.toBeNull();
    now += 24 * 3600_000;
    expect(store.askedForResolution("master")).toHaveLength(1);
    now += 8 * 24 * 3600_000;
    expect(store.askedForResolution("master")).toEqual([]);
    expect((db.prepare("SELECT status FROM dream_questions WHERE id = 'q-fixed'").get() as { status: string }).status).toBe("expired");
    db.close();
  });

  it("sets status in the _meta cycle boundary key", () => {
    setup();
    store.recordCycleBoundary(now);
    const row = db.prepare("SELECT value FROM _meta WHERE key = ?").get(DREAM_QUESTION_CYCLE_META_KEY) as { value: string };
    expect(row.value).toBe(String(now));
    db.close();
  });
});

describe("DreamQuestionStore reconciliation", () => {
  let db: Database.Database;
  let store: DreamQuestionStore;
  let now = 1_000_000_000_000;
  let seq = 0;

  function setup(): void {
    db = createDb();
    now = 1_000_000_000_000;
    seq = 0;
    store = makeStore(db, () => now, () => `q-list-${++seq}`);
  }

  function addCandidate(a: number, b: number, revisionA = 1, revisionB = 1): string {
    store.insertCandidate({ userId: "master", memoryAId: a, memoryBId: b, memoryARevision: revisionA, memoryBRevision: revisionB, question: "q?", sourceRunId: "r1" });
    const row = db.prepare("SELECT id FROM dream_questions WHERE memory_a_id = ? AND memory_b_id = ?").get(a, b) as { id: string };
    return row.id;
  }

  it("resolves when evidence disappears", () => {
    setup();
    seedEvidence(db, 10);
    seedEvidence(db, 20);
    const id = addCandidate(10, 20);
    db.prepare("DELETE FROM long_term_memories WHERE id = 10").run();
    expect(store.offer("master", "packet-1")).toBeNull();
    const row = db.prepare("SELECT status, resolved_at FROM dream_questions WHERE id = ?").get(id) as { status: string; resolved_at: number };
    expect(row.status).toBe("resolved");
    expect(row.resolved_at).toBe(now);
    db.close();
  });

  it("resolves when evidence is invalidated (valid_to set)", () => {
    setup();
    seedEvidence(db, 10);
    seedEvidence(db, 20);
    const id = addCandidate(10, 20);
    db.prepare("UPDATE long_term_memories SET valid_to = '2001-09-09' WHERE id = 20").run();
    store.offer("master", "packet-1");
    const row = db.prepare("SELECT status FROM dream_questions WHERE id = ?").get(id) as { status: string };
    expect(row.status).toBe("resolved");
    db.close();
  });

  it("resolves when durable revision changes", () => {
    setup();
    seedEvidence(db, 10);
    seedEvidence(db, 20);
    const id = addCandidate(10, 20, 1, 1);
    db.prepare("UPDATE long_term_memories SET revision = 2, semantic_revision = 2 WHERE id = 10").run();
    store.offer("master", "packet-1");
    const row = db.prepare("SELECT status FROM dream_questions WHERE id = ?").get(id) as { status: string };
    expect(row.status).toBe("resolved");
    db.close();
  });

  it("resolves when classification is no longer below 3", () => {
    setup();
    seedEvidence(db, 10, "master", { classification: 1 });
    seedEvidence(db, 20);
    const id = addCandidate(10, 20);
    db.prepare("UPDATE long_term_memories SET classification = 4 WHERE id = 20").run();
    store.offer("master", "packet-1");
    const row = db.prepare("SELECT status FROM dream_questions WHERE id = ?").get(id) as { status: string };
    expect(row.status).toBe("resolved");
    db.close();
  });

  it("resolves when evidence owner changes", () => {
    setup();
    seedEvidence(db, 10, "master");
    seedEvidence(db, 20, "master");
    const id = addCandidate(10, 20);
    db.prepare("UPDATE long_term_memories SET user_id = 'intruder' WHERE id = 20").run();
    store.offer("master", "packet-1");
    const row = db.prepare("SELECT status FROM dream_questions WHERE id = ?").get(id) as { status: string };
    expect(row.status).toBe("resolved");
    db.close();
  });

  it("prefers resolved over expired (resolution-before-expiry)", () => {
    setup();
    seedEvidence(db, 10);
    seedEvidence(db, 20);
    const id = addCandidate(10, 20);
    now += 8 * 24 * 3600_000;
    db.prepare("DELETE FROM long_term_memories WHERE id = 10").run();
    store.offer("master", "packet-1");
    const row = db.prepare("SELECT status, resolved_at FROM dream_questions WHERE id = ?").get(id) as { status: string; resolved_at: number };
    expect(row.status).toBe("resolved");
    expect(row.resolved_at).toBe(now);
    db.close();
  });

  it("expires active rows after seven days when evidence survives", () => {
    setup();
    seedEvidence(db, 10);
    seedEvidence(db, 20);
    const id = addCandidate(10, 20);
    now += 8 * 24 * 3600_000;
    expect(store.offer("master", "packet-1")).toBeNull();
    const row = db.prepare("SELECT status FROM dream_questions WHERE id = ?").get(id) as { status: string };
    expect(row.status).toBe("expired");
    db.close();
  });

  it("keeps terminal rows immutable", () => {
    setup();
    seedEvidence(db, 10);
    seedEvidence(db, 20);
    const id = addCandidate(10, 20);
    db.prepare("DELETE FROM long_term_memories WHERE id = 10").run();
    store.offer("master", "packet-1");
    // Terminal (resolved) row must not flip again even if evidence returns.
    seedEvidence(db, 10);
    store.offer("master", "packet-2");
    const row = db.prepare("SELECT status FROM dream_questions WHERE id = ?").get(id) as { status: string };
    expect(row.status).toBe("resolved");
    db.close();
  });

  it("prunes terminal rows older than 30 days", () => {
    setup();
    seedEvidence(db, 10);
    seedEvidence(db, 20);
    const id = addCandidate(10, 20);
    db.prepare("DELETE FROM long_term_memories WHERE id = 10").run();
    store.offer("master", "packet-1");
    now += 31 * 24 * 3600_000;
    store.offer("master", "packet-2");
    const row = db.prepare("SELECT id FROM dream_questions WHERE id = ?").get(id);
    expect(row).toBeUndefined();
    db.close();
  });

  it("list returns active rows with optional status filter and bounded limits", () => {
    setup();
    for (let i = 1; i <= 5; i++) {
      seedEvidence(db, i * 100);
      seedEvidence(db, i * 100 + 1);
      store.insertCandidate({ userId: "master", memoryAId: i * 100, memoryBId: i * 100 + 1, memoryARevision: 1, memoryBRevision: 1, question: `q${i}?`, sourceRunId: "r" });
    }
    const all = store.list("master");
    expect(all.questions).toHaveLength(5);
    const limited = store.list("master", undefined, 2);
    expect(limited.questions).toHaveLength(2);
    const capped = store.list("master", undefined, 999);
    expect(capped.questions).toHaveLength(5);
    const first = all.questions[0]!.id;
    store.offer("master", "packet-1");
    const asked = store.list("master", "asked");
    expect(asked.questions).toHaveLength(1);
    expect(asked.questions[0]!.askedAt).toBeDefined();
    expect(asked.questions[0]!.id).toBe(first);
    const pending = store.list("master", "pending");
    expect(pending.questions).toHaveLength(4);
    expect(store.listAll("master").questions).toHaveLength(5);
    db.close();
  });
});
