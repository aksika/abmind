/**
 * proposals-1820.test.ts — learning maintenance through the real proposal
 * boundary (#1820 B10-B13/B16). Real SQLite; no projection required except
 * where the writer's projection path is explicitly exercised.
 */
import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { MEMORY_DB_SCHEMA_SQL, registerFunctions } from "../memory-db.js";
import { setPersonalState } from "../personal-schema.js";
import { ensureRecallProjectionSchema } from "../personal-schema.js";
import { SleepDataAccess } from "../sleep-data-access.js";
import { emptySnapshot, applyProposals } from "./proposals.js";
import type { ProposalSnapshot } from "./proposals.js";
import { buildRecallProjection } from "../recall-projection-build.js";
import { runOwnedPipeline } from "../owned-pipeline.js";
import { localDate } from "../local-time.js";
import { markDurableGraphExtracted } from "../personal-durable.js";

const OWNER = "master";
const USER_CHANGE = 101;
const USER_OUTCOME = 102;
const ASSISTANT_MSG = 103;

function createDb(): Database.Database {
  const db = new Database(":memory:");
  registerFunctions(db);
  db.exec(MEMORY_DB_SCHEMA_SQL);
  db.exec("CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value)");
  ensureRecallProjectionSchema(db);
  setPersonalState(db, "ready", { reason: "proposals-1820" });
  return db;
}

function seedMessage(db: Database.Database, id: number, role: "user" | "assistant", content: string): void {
  db.prepare(
    "INSERT INTO messages (id, user_id, session_id, role, content, timestamp) VALUES (?, ?, 's1', ?, ?, ?)",
  ).run(id, OWNER, role, content, Date.now());
}

function seedDurable(db: Database.Database, id: number, opts: {
  content: string;
  memoryType?: string;
  authority?: string;
  topic?: string;
  confidence?: number;
  keywords?: string[];
  provenance?: Record<string, unknown>;
  createdAt?: number;
  scope?: string;
}): void {
  const now = opts.createdAt ?? Date.now();
  db.prepare(
    `INSERT INTO long_term_memories
       (id, user_id, memory_type, content, authority, applicability_scope, provenance, evidence,
        classification, encrypted, sealed_format_version, valid_from, valid_to, revision, semantic_revision,
        topic, keywords, confidence, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '[]',
        1, 0, 0, '2020-01-01', NULL, 1, 1, ?, ?, ?, ?, ?)`,
  ).run(
    id, OWNER, opts.memoryType ?? "fact", opts.content, opts.authority ?? "user_statement",
    opts.scope ?? '{"scope":"general"}',
    JSON.stringify(opts.provenance ?? {}),
    opts.topic ?? "general",
    opts.keywords ? JSON.stringify(opts.keywords) : null,
    opts.confidence ?? 3,
    now, now,
  );
}

function makeSnapshot(ids: readonly number[]): ProposalSnapshot {
  const snapshot = emptySnapshot("run-1820", "contradiction-and-graph", OWNER,
    ["change", "invalidate", "merge", "relate", "relevance", "outcome", "question_correct", "question_close"]);
  for (const id of ids) snapshot.shown.set(id, 1);
  snapshot.learning = {
    relevanceIds: [...ids],
    outcomeIds: [...ids],
    changePairs: [{ oldId: 30, newId: 40 }],
    mergePairs: [{ keepId: 50, dropId: 51 }],
  };
  snapshot.sources.set(USER_CHANGE, "I no longer work at Acme; I moved to Beta.");
  snapshot.sources.set(USER_OUTCOME, "The tabs approach worked and we shipped release 9.");
  snapshot.sources.set(ASSISTANT_MSG, "Great, that worked.");
  return snapshot;
}

async function apply(db: Database.Database, snapshot: ProposalSnapshot, response: string, alreadyAccepted = new Map()) {
  return applyProposals(
    { db, sleepData: new SleepDataAccess(db, OWNER), memoryDir: "/tmp", snapshot, alreadyAccepted },
    response,
  );
}

function baseDb(): Database.Database {
  const db = createDb();
  seedMessage(db, USER_CHANGE, "user", "I no longer work at Acme; I moved to Beta.");
  seedMessage(db, USER_OUTCOME, "user", "The tabs approach worked and we shipped release 9.");
  seedMessage(db, ASSISTANT_MSG, "assistant", "Great, that worked.");
  seedDurable(db, 10, { content: "Use tabs for indentation", memoryType: "lesson", topic: "coding", confidence: 3 });
  seedDurable(db, 20, { content: "Ship release 9", memoryType: "goal", topic: "release" });
  seedDurable(db, 30, { content: "The user works at Acme", topic: "work" });
  seedDurable(db, 40, { content: "The user no longer works at Acme and works at Beta", topic: "work" });
  seedDurable(db, 50, { content: "The user drinks tea", topic: "drinks", keywords: ["tea", "morning"] });
  seedDurable(db, 51, { content: "The user drinks tea", topic: "drinks", keywords: ["tea", "evening"] });
  seedDurable(db, 70, {
    content: "Acme and Beta signed the harbor agreement",
    topic: "work",
    provenance: { legacyId: 7 },
  });
  return db;
}

describe("#1820 learning proposals", () => {
  it("preserves a verbatim extraction as owner evidence even after an identical direct store", async () => {
    const db = baseDb();
    const quote = "I no longer work at Acme; I moved to Beta.";
    seedDurable(db, 41, { content: quote, topic: "work", authority: "inference" });
    const snapshot = makeSnapshot([30]);
    snapshot.eligible.add("store");
    const extracted = await apply(db, snapshot,
      `PROPOSE_STORE srcmsg=${USER_CHANGE} type=fact emotion=0 topic=work text="${quote}"`);
    const replacement = extracted.receipts[0]?.memoryId;
    expect(extracted.receipts[0]).toMatchObject({ disposition: "accepted" });
    expect(replacement).not.toBe(41);
    if (replacement === undefined) throw new Error("owner quote was not extracted");
    const change = makeSnapshot([30, replacement]);
    change.learning!.changePairs.push({ oldId: 30, newId: replacement });
    const result = await apply(db, change,
      `CHANGE old=30 new=${replacement} evidence=msg=${USER_CHANGE}`);
    expect(result.receipts[0]).toMatchObject({ disposition: "accepted" });
    db.close();
  });

  it("links an explicit owner change and leaves no validity gap", async () => {
    const db = baseDb();
    seedDurable(db, 41, { content: "The user works at Beta", topic: "work" });
    db.prepare("UPDATE long_term_memories SET valid_from = '2024-06-01' WHERE id = 40").run();
    const snapshot = makeSnapshot([30, 40, 41]);
    const result = await apply(db, snapshot, `CHANGE old=30 new=40 evidence=msg=${USER_CHANGE}`);
    expect(result.receipts[0]).toMatchObject({ op: "change", disposition: "accepted" });
    const old = db.prepare("SELECT valid_to, superseded_by_id, revision FROM long_term_memories WHERE id = 30").get() as {
      valid_to: string; superseded_by_id: number; revision: number;
    };
    expect(old.valid_to).toBe("2024-06-01");
    expect(old.superseded_by_id).toBe(40);
    expect(old.revision).toBe(1);
    db.close();
  });

  it("refuses a change without an explicit marker or across scopes", async () => {
    const db = baseDb();
    const snapshot = makeSnapshot([30, 40]);
    const unpaired = await apply(db, snapshot, `CHANGE old=40 new=30 evidence=msg=${USER_CHANGE}`);
    expect(unpaired.receipts[0]).toMatchObject({ disposition: "rejected", reason: "pair was not shown as a change candidate" });
    snapshot.sources.set(USER_CHANGE, "I work at Beta now.");
    db.prepare("UPDATE messages SET content = ? WHERE id = ?").run("I work at Beta now.", USER_CHANGE);
    const noMarker = await apply(db, snapshot, `CHANGE old=30 new=40 evidence=msg=${USER_CHANGE}`);
    expect(noMarker.receipts[0]).toMatchObject({ disposition: "rejected" });
    expect((db.prepare("SELECT superseded_by_id FROM long_term_memories WHERE id = 30").get() as { superseded_by_id: number | null }).superseded_by_id).toBeNull();
    db.close();
  });

  it("keeps the previous claim open when a direct-store nomination remains inference", async () => {
    const db = baseDb();
    db.prepare("UPDATE long_term_memories SET authority = 'inference' WHERE id = 40").run();
    const result = await apply(db, makeSnapshot([30, 40]), `CHANGE old=30 new=40 evidence=msg=${USER_CHANGE}`);
    expect(result.receipts[0]).toMatchObject({ disposition: "rejected", reason: "replacement must be an owner statement" });
    expect(db.prepare("SELECT valid_to FROM long_term_memories WHERE id = 30").get()).toEqual({ valid_to: null });
    db.close();
  });

  it("invalidates only from shown owner evidence and retains the row", async () => {
    const db = baseDb();
    const snapshot = makeSnapshot([30]);
    const result = await apply(db, snapshot, `INVALIDATE memory=30 evidence=msg=${USER_CHANGE} reason="owner moved employers"`);
    expect(result.receipts[0]).toMatchObject({ op: "invalidate", disposition: "accepted", memoryId: 30 });
    const row = db.prepare("SELECT valid_to, revision, provenance FROM long_term_memories WHERE id = 30").get() as {
      valid_to: string | null; revision: number; provenance: string;
    };
    expect(row.valid_to).not.toBeNull();
    expect(row.revision).toBe(1);
    expect(row.provenance).toContain("owner moved employers");
    db.close();
  });

  it("merges equivalent duplicates with unioned metadata and summed counters", async () => {
    const db = baseDb();
    db.prepare("UPDATE long_term_memories SET recall_count = 2, cited_count = 3, rejected_count = NULL, emotion_score = 3, confidence = 3 WHERE id = 50").run();
    db.prepare("UPDATE long_term_memories SET recall_count = 4, cited_count = NULL, rejected_count = 1, emotion_score = -5, confidence = 4 WHERE id = 51").run();
    const snapshot = makeSnapshot([50, 51]);
    const result = await apply(db, snapshot, `MERGE keep=50 drop=51 evidence=msg=${USER_OUTCOME}`);
    expect(result.receipts[0]).toMatchObject({ op: "merge", disposition: "accepted", memoryId: 50 });
    const keep = db.prepare("SELECT keywords, recall_count, cited_count, rejected_count, emotion_score, confidence, revision FROM long_term_memories WHERE id = 50").get() as {
      keywords: string; recall_count: number; cited_count: number; rejected_count: number;
      emotion_score: number; confidence: number; revision: number;
    };
    expect(JSON.parse(keep.keywords)).toEqual(expect.arrayContaining(["tea", "morning", "evening"]));
    expect(keep).toMatchObject({ recall_count: 6, cited_count: 3, rejected_count: 1, emotion_score: -5, confidence: 4, revision: 1 });
    const drop = db.prepare("SELECT superseded_by_id, valid_to FROM long_term_memories WHERE id = 51").get() as {
      superseded_by_id: number; valid_to: string | null;
    };
    expect(drop.superseded_by_id).toBe(50);
    expect(drop.valid_to).not.toBeNull();
    db.close();
  });

  it("refuses a merge that raced a revision", async () => {
    const db = baseDb();
    const snapshot = makeSnapshot([50, 51]);
    db.prepare("UPDATE long_term_memories SET revision = 2 WHERE id = 51").run();
    const result = await apply(db, snapshot, "MERGE keep=50 drop=51");
    expect(result.receipts[0]).toMatchObject({ disposition: "rejected" });
    expect((db.prepare("SELECT superseded_by_id FROM long_term_memories WHERE id = 51").get() as { superseded_by_id: number | null }).superseded_by_id).toBeNull();
    db.close();
  });

  it("settles graph extraction once without a revision change", async () => {
    const db = baseDb();
    const snapshot = makeSnapshot([70]);
    snapshot.graphCandidates.set(70, {
      revision: 1,
      content: "Acme and Beta signed the harbor agreement",
      evidence: "",
    });
    const result = await apply(db, snapshot,
      'RELATE memory=70 entities="Acme;Beta" relations="Acme|related|Beta"');
    expect(result.receipts[0]).toMatchObject({ op: "relate", disposition: "accepted", memoryId: 70 });
    const row = db.prepare("SELECT revision, provenance FROM long_term_memories WHERE id = 70").get() as {
      revision: number; provenance: string;
    };
    expect(row.revision).toBe(1);
    const provenance = JSON.parse(row.provenance) as Record<string, unknown>;
    expect(provenance["graph"]).toMatchObject({ entities: expect.arrayContaining(["Acme", "Beta"]) });
    expect(typeof provenance["graphExtractedAt"]).toBe("number");
    const later = (provenance["graphExtractedAt"] as number) + 10_000;
    expect(markDurableGraphExtracted(db, { userId: OWNER, memoryId: 70, expectedRevision: 1, at: later }))
      .toEqual({ marked: false });
    const replay = await apply(db, snapshot, 'RELATE memory=70 entities="Acme"');
    expect(replay.receipts[0]).toMatchObject({ disposition: "rejected" });
    expect(db.prepare("SELECT provenance FROM long_term_memories WHERE id = 70").get()).toEqual({ provenance: row.provenance });
    db.close();
  });

  it("records an owner outcome event, moves lesson confidence and closes a goal", async () => {
    const db = baseDb();
    const snapshot = makeSnapshot([10, 20]);
    const result = await apply(db, snapshot,
      `OUTCOME memory=10 result=success evidence=msg=${USER_OUTCOME} text="The tabs lesson worked"\n`
      + `OUTCOME memory=20 result=failure evidence=msg=${USER_OUTCOME} text="Release 9 was not shipped"`);
    expect(result.receipts.filter((receipt) => receipt.disposition === "accepted")).toHaveLength(2);
    const lesson = db.prepare("SELECT confidence, revision FROM long_term_memories WHERE id = 10").get() as {
      confidence: number; revision: number;
    };
    expect(lesson).toMatchObject({ confidence: 4, revision: 1 });
    const goal = db.prepare("SELECT valid_to, revision FROM long_term_memories WHERE id = 20").get() as {
      valid_to: string | null; revision: number;
    };
    expect(goal.valid_to).not.toBeNull();
    expect(goal.revision).toBe(1);
    const events = db.prepare("SELECT memory_type, content, authority, topic, applicability_scope FROM long_term_memories WHERE memory_type = 'event' ORDER BY id").all() as Array<{
      memory_type: string; content: string; authority: string; topic: string; applicability_scope: string;
    }>;
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      content: "The tabs lesson worked",
      authority: "user_statement",
      topic: "coding",
      applicability_scope: '{"scope":"general"}',
    });

    // Survives restart and is findable by the target's topic through the
    // normal projection path.
    const built = buildRecallProjection(db, OWNER, { verifiedBackup: true });
    expect(built.ok).toBe(true);
    const recalled = await runOwnedPipeline({
      db, owner: OWNER, profile: "recall_normal",
      anchorText: "coding", keywords: ["coding"], contextTerms: [], filters: {},
      generation: built.generation!, maxItems: 10, deadlineAt: Date.now() + 5000,
      memoryDir: null, embeddingProvider: null,
    });
    expect(recalled.items.some((item) => item.excerpt.includes("The tabs lesson worked"))).toBe(true);
    db.close();
  });

  it("records one outcome when the same evidence is replayed after a restart", async () => {
    const db = baseDb();
    const snapshot = makeSnapshot([10]);
    const line = `OUTCOME memory=10 result=success evidence=msg=${USER_OUTCOME} text="The tabs lesson worked"`;
    const first = await apply(db, snapshot, line);
    expect(first.receipts[0]).toMatchObject({ disposition: "accepted" });
    const replay = await apply(db, snapshot, line);
    expect(replay.receipts[0]).toMatchObject({ disposition: "accepted" });
    const lesson = db.prepare("SELECT confidence FROM long_term_memories WHERE id = 10").get() as { confidence: number };
    expect(lesson.confidence).toBe(4);
    const events = db.prepare("SELECT COUNT(*) AS c FROM long_term_memories WHERE memory_type = 'event'").get() as { c: number };
    expect(events.c).toBe(1);
    db.close();
  });

  it("records a later contrary outcome from new owner evidence", async () => {
    const db = baseDb();
    seedMessage(db, 104, "user", "The tabs lesson failed the second time");
    const success = makeSnapshot([10]);
    await apply(db, success,
      `OUTCOME memory=10 result=success evidence=msg=${USER_OUTCOME} text="The tabs lesson worked"`);
    const contrary = makeSnapshot([10]);
    contrary.sources.set(104, "The tabs lesson failed the second time");
    const result = await apply(db, contrary,
      "OUTCOME memory=10 result=failure evidence=msg=104 text=\"The tabs lesson failed later\"");
    expect(result.receipts[0]).toMatchObject({ disposition: "accepted" });
    const lesson = db.prepare("SELECT confidence FROM long_term_memories WHERE id = 10").get() as { confidence: number };
    expect(lesson.confidence).toBe(3);
    const events = db.prepare("SELECT COUNT(*) AS c FROM long_term_memories WHERE memory_type = 'event'").get() as { c: number };
    expect(events.c).toBe(2);
    db.close();
  });

  it("falls back to the evidence date when the replacement start is unknown", async () => {
    const db = baseDb();
    const evidenceTs = new Date(2024, 5, 1, 23, 30).getTime();
    db.prepare("UPDATE messages SET timestamp = ? WHERE id = ?").run(evidenceTs, USER_CHANGE);
    db.prepare("UPDATE long_term_memories SET valid_from = NULL WHERE id = 40").run();
    const snapshot = makeSnapshot([30, 40]);
    const result = await apply(db, snapshot, `CHANGE old=30 new=40 evidence=msg=${USER_CHANGE}`);
    expect(result.receipts[0]).toMatchObject({ disposition: "accepted" });
    const old = db.prepare("SELECT valid_to, superseded_by_id FROM long_term_memories WHERE id = 30").get() as {
      valid_to: string; superseded_by_id: number;
    };
    expect(old.valid_to).toBe(localDate(new Date(evidenceTs)));
    expect(old.superseded_by_id).toBe(40);
    expect(db.prepare("SELECT valid_from FROM long_term_memories WHERE id = 40").get()).toEqual({ valid_from: old.valid_to });
    db.close();
  });

  it("keeps a work-scoped lesson outcome out of general recall", async () => {
    const db = baseDb();
    seedDurable(db, 91, {
      content: "Use the tabs checklist on work deployments",
      memoryType: "lesson",
      topic: "coding",
      scope: '{"scope":"work"}',
    });
    const snapshot = makeSnapshot([91]);
    const applied = await apply(db, snapshot,
      `OUTCOME memory=91 result=success evidence=msg=${USER_OUTCOME} text="The tabs checklist worked at work"`);
    expect(applied.receipts[0]).toMatchObject({ disposition: "accepted" });
    const built = buildRecallProjection(db, OWNER, { verifiedBackup: true });
    expect(built.ok).toBe(true);
    const request = {
      db, owner: OWNER, profile: "recall_normal" as const,
      anchorText: "coding tabs checklist", keywords: ["coding", "tabs"], contextTerms: [],
      generation: built.generation!, maxItems: 10, deadlineAt: Date.now() + 5000,
      memoryDir: null, embeddingProvider: null,
    };
    const general = await runOwnedPipeline({ ...request, filters: { scope: "general" } });
    expect(general.items.some((item) => item.excerpt.includes("The tabs checklist worked at work"))).toBe(false);
    const work = await runOwnedPipeline({ ...request, filters: { scope: "work" } });
    expect(work.items.some((item) => item.excerpt.includes("The tabs checklist worked at work"))).toBe(true);
    db.close();
  });

  it("rejects assistant self-reports as outcome evidence", async () => {
    const db = baseDb();
    const snapshot = makeSnapshot([10]);
    const result = await apply(db, snapshot,
      `OUTCOME memory=10 result=success evidence=msg=${ASSISTANT_MSG} text="The tabs lesson worked"`);
    expect(result.receipts[0]).toMatchObject({ disposition: "rejected" });
    expect((db.prepare("SELECT confidence FROM long_term_memories WHERE id = 10").get() as { confidence: number }).confidence).toBe(3);
    db.close();
  });

  it("applies one relevance update per memory and reconciles replay", async () => {
    const db = baseDb();
    const snapshot = makeSnapshot([30]);
    const line = `RELEVANCE memory=30 delta=+1 evidence=msg=${USER_CHANGE}`;
    const untracked = makeSnapshot([30]);
    untracked.learning!.relevanceIds.length = 0;
    expect((await apply(db, untracked, line)).receipts[0]).toMatchObject({
      disposition: "rejected", reason: "memory was not shown as a relevance candidate",
    });
    const first = await apply(db, snapshot, line);
    expect(first.receipts[0]).toMatchObject({ op: "relevance", disposition: "accepted", memoryId: 30 });
    let row = db.prepare("SELECT relevance_score FROM long_term_memories WHERE id = 30").get() as { relevance_score: number };
    expect(row.relevance_score).toBe(1);

    const accepted = new Map(first.receipts.filter((receipt) => receipt.disposition === "accepted").map((receipt) => [receipt.opId, receipt]));
    const replay = await apply(db, snapshot, line, accepted);
    expect(replay.receipts[0]).toMatchObject({ disposition: "accepted" });
    row = db.prepare("SELECT relevance_score FROM long_term_memories WHERE id = 30").get() as typeof row;
    expect(row.relevance_score).toBe(1);
    db.close();
  });
});
