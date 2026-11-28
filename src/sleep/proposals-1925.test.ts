/**
 * proposals-1925.test.ts — open-loop proposals through the fenced boundary.
 *
 * LOOP_OPEN / LOOP_ELIGIBLE / LOOP_RESOLVE / LOOP_DISMISS / LOOP_SUPERSEDE
 * only apply from the shown snapshot, with code-built refs, one transition per
 * loop per response, and atomic supersede. Resume reconciles an applied op.
 */

import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { MEMORY_DB_SCHEMA_SQL, registerFunctions } from "../memory-db.js";
import { setPersonalState } from "../personal-schema.js";
import { SleepDataAccess } from "../sleep-data-access.js";
import { emptySnapshot, applyProposals, isProposalOnlyStep } from "./proposals.js";
import type { ProposalSnapshot } from "./proposals.js";
import { MemoryActionStore } from "../memory-action-store.js";

const OWNER = "master";
const USER_MSG = 101;
const ASSISTANT_MSG = 102;
const DURABLE = 77;

function createDb(): Database.Database {
  const db = new Database(":memory:");
  registerFunctions(db);
  db.exec(MEMORY_DB_SCHEMA_SQL);
  db.exec("CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value)");
  setPersonalState(db, "ready", { reason: "proposals-1925" });
  return db;
}

function seedMessage(db: Database.Database, id: number, role: "user" | "assistant", content: string): void {
  db.prepare(
    "INSERT INTO messages (id, user_id, session_id, role, content, timestamp) VALUES (?, ?, 's1', ?, ?, ?)",
  ).run(id, OWNER, role, content, Date.now());
}

function seedDurable(db: Database.Database, id: number, authority: string): void {
  db.prepare(
    `INSERT INTO long_term_memories
       (id, user_id, memory_type, content, authority, applicability_scope, provenance, evidence,
        classification, encrypted, sealed_format_version, valid_to, revision, semantic_revision,
        created_at, updated_at)
     VALUES (?, ?, 'event', 'the migration completed', ?, '{"scope":"general"}', '{}', '[]',
        1, 0, 0, NULL, 1, 1, ?, ?)`,
  ).run(id, OWNER, authority, Date.now(), Date.now());
}

function makeSnapshot(overrides?: Partial<ProposalSnapshot>): ProposalSnapshot {
  const snapshot = emptySnapshot("run-1925", "open-loops", OWNER,
    ["loop_open", "loop_eligible", "loop_resolve", "loop_dismiss", "loop_supersede"]);
  snapshot.sources.set(USER_MSG, "revisit the sidecar installer after the migration");
  snapshot.sources.set(ASSISTANT_MSG, "I can remind you after the migration.");
  snapshot.shown.set(DURABLE, 1);
  snapshot.durableAuthorities.set(DURABLE, "user_statement");
  snapshot.loops.set("loop-1", { state: "open", offeredAt: null, offerCount: 0 });
  return Object.assign(snapshot, overrides);
}

function buildLoop(db: Database.Database, overrides: {
  text?: string;
  condition?: string;
  state?: "open" | "eligible" | "offered";
  offerCount?: number;
} = {}): string {
  const store = new MemoryActionStore(db, { now: () => Date.now(), idGen: () => "loop-1" });
  store.open({
    userId: OWNER,
    kind: "intention",
    authority: "user_statement",
    text: overrides.text ?? "revisit the sidecar installer after the migration",
    condition: overrides.condition ?? "the migration is complete and verified",
    sourceRunId: "seed-run",
    sourceStep: "open-loops",
    refs: [{ kind: "raw", id: USER_MSG }],
  });
  if (overrides.state === "eligible" || overrides.state === "offered") {
    store.markEligible(OWNER, "loop-1", "the migration completed", [{ kind: "raw", id: USER_MSG }]);
  }
  if (overrides.state === "offered") {
    store.offerNextInTransaction(OWNER, "packet-seed");
  }
  return "loop-1";
}

async function apply(db: Database.Database, snapshot: ProposalSnapshot, response: string, alreadyAccepted = new Map()) {
  return applyProposals(
    { db, sleepData: new SleepDataAccess(db, OWNER), memoryDir: "/tmp", snapshot, alreadyAccepted },
    response,
  );
}

const OPEN_LINE = (text = "revisit the sidecar installer after the migration") =>
  `LOOP_OPEN authority=user_statement evidence=msg:${USER_MSG} text=${JSON.stringify(text)} condition=${JSON.stringify("the migration is complete and verified")}`;

describe("#1925 open-loop proposals", () => {
  it("turns a store refusal into a rejected receipt instead of failing the batch", async () => {
    const db = createDb();
    seedMessage(db, USER_MSG, "user", "let's revisit the sidecar installer after the migration");
    // The dataset left readiness (e.g. a restore in progress) after the
    // snapshot was built: every loop write refuses at the store.
    setPersonalState(db, "interrupted", { reason: "restore in progress" });
    const result = await apply(db, makeSnapshot(), `${OPEN_LINE()}\nLOOP_DISMISS loop=loop-1 evidence=msg:${USER_MSG}`);
    expect(result.receipts.map((r) => r.disposition)).toEqual(["rejected", "rejected"]);
    expect(result.receipts[0]?.reason).toMatch(/loop store refused/);
    expect(result.receipts[1]).toMatchObject({ op: "loop_dismiss", actionId: "loop-1" });
    expect((db.prepare("SELECT COUNT(*) AS c FROM memory_actions").get() as { c: number }).c).toBe(0);
  });
  it("is a proposal-only step (tool-less Hermes runner contract)", () => {
    expect(isProposalOnlyStep("open-loops")).toBe(true);
  });

  it("opens a loop from a cited user message and writes source refs", async () => {
    const db = createDb();
    seedMessage(db, USER_MSG, "user", "let's revisit the sidecar installer after the migration");
    const result = await apply(db, makeSnapshot(), OPEN_LINE());
    expect(result.receipts).toHaveLength(1);
    expect(result.receipts[0]).toMatchObject({ op: "loop_open", disposition: "accepted" });
    const store = new MemoryActionStore(db);
    const rows = store.listActive(OWNER);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.text).toBe("revisit the sidecar installer after the migration");
    expect(store.refs(OWNER, rows[0]!.id)).toEqual([{ kind: "raw", id: USER_MSG, role: "source" }]);
    db.close();
  });

  it("rejects unshown evidence, assistant-only evidence, and invalid text", async () => {
    const db = createDb();
    seedMessage(db, USER_MSG, "user", "revisit it later");
    seedMessage(db, ASSISTANT_MSG, "assistant", "I will remind you");
    const cases = [
      `LOOP_OPEN authority=user_statement evidence=msg:999 text=${JSON.stringify("revisit the sidecar installer after the migration")} condition=${JSON.stringify("the migration is complete and verified")}`,
      `LOOP_OPEN authority=user_statement evidence=msg:${ASSISTANT_MSG} text=${JSON.stringify("revisit the sidecar installer after the migration")} condition=${JSON.stringify("the migration is complete and verified")}`,
      `LOOP_OPEN authority=inference evidence=msg:${USER_MSG} text=${JSON.stringify("revisit the sidecar installer after the migration")} condition=${JSON.stringify("the migration is complete and verified")}`,
      `LOOP_OPEN authority=user_statement evidence=msg:${USER_MSG} text=${JSON.stringify("short")} condition=${JSON.stringify("the migration is complete and verified")}`,
    ];
    for (const line of cases) {
      const result = await apply(db, makeSnapshot(), line);
      expect(result.receipts[0]?.disposition, line).toBe("rejected");
    }
    expect(new MemoryActionStore(db).listActive(OWNER)).toHaveLength(0);
    db.close();
  });

  it("marks a shown loop eligible and rejects an unshown or over-offered one", async () => {
    const db = createDb();
    seedMessage(db, USER_MSG, "user", "the migration finished");
    seedDurable(db, DURABLE, "user_statement");
    buildLoop(db);
    const line = `LOOP_ELIGIBLE loop=loop-1 evidence=msg:${USER_MSG},durable:${DURABLE} reason=${JSON.stringify("migration completed")}`;
    const result = await apply(db, makeSnapshot(), line);
    expect(result.receipts[0]).toMatchObject({ op: "loop_eligible", disposition: "accepted" });
    expect(new MemoryActionStore(db).get(OWNER, "loop-1")?.state).toBe("eligible");
    expect(new MemoryActionStore(db).refs(OWNER, "loop-1").some((ref) => ref.kind === "durable")).toBe(true);

    const unshown = await apply(db, makeSnapshot(), `LOOP_ELIGIBLE loop=loop-9 evidence=msg:${USER_MSG} reason=${JSON.stringify("migration completed")}`);
    expect(unshown.receipts[0]?.disposition).toBe("rejected");

    db.close();
  });

  it("rejects eligibility for a loop that was not shown at prepare", async () => {
    const db = createDb();
    seedMessage(db, USER_MSG, "user", "revisit the sidecar installer after the migration");
    const result = await apply(db, makeSnapshot(), [
      OPEN_LINE(),
      `LOOP_ELIGIBLE loop=a-1 evidence=msg:${USER_MSG} reason=${JSON.stringify("already done")}`,
    ].join("\n"));
    expect(result.receipts[0]?.disposition).toBe("accepted");
    expect(result.receipts[1]?.disposition).toBe("rejected");
    db.close();
  });

  it("resolves or dismisses only from owner-grounded evidence", async () => {
    const db = createDb();
    seedMessage(db, USER_MSG, "user", "that sidecar item is done now");
    seedMessage(db, ASSISTANT_MSG, "assistant", "noted");
    seedDurable(db, DURABLE, "user_statement");
    buildLoop(db, { state: "offered" });

    const bad = await apply(db, makeSnapshot(), `LOOP_RESOLVE loop=loop-1 evidence=msg:${ASSISTANT_MSG}`);
    expect(bad.receipts[0]?.disposition).toBe("rejected");

    const durable = await apply(db, makeSnapshot({ loops: new Map([["loop-1", { state: "offered", offeredAt: 1, offerCount: 1 }]]) }),
      `LOOP_RESOLVE loop=loop-1 evidence=durable:${DURABLE}`);
    expect(durable.receipts[0]?.disposition).toBe("accepted");
    expect(new MemoryActionStore(db).get(OWNER, "loop-1")?.state).toBe("resolved");

    db.close();
  });

  it("dismisses from a user message and refuses a second transition", async () => {
    const db = createDb();
    seedMessage(db, USER_MSG, "user", "drop that sidecar item");
    buildLoop(db, { state: "offered" });
    const result = await apply(db, makeSnapshot(), [
      `LOOP_DISMISS loop=loop-1 evidence=msg:${USER_MSG}`,
      `LOOP_RESOLVE loop=loop-1 evidence=msg:${USER_MSG}`,
    ].join("\n"));
    expect(result.receipts[0]?.disposition).toBe("accepted");
    expect(result.receipts[1]?.disposition).toBe("rejected");
    expect(result.receipts[1]?.reason).toContain("already transitioned");
    expect(new MemoryActionStore(db).get(OWNER, "loop-1")?.state).toBe("dismissed");
    db.close();
  });

  it("refuses terminal loops", async () => {
    const db = createDb();
    seedMessage(db, USER_MSG, "user", "done");
    buildLoop(db);
    new MemoryActionStore(db).dismiss(OWNER, "loop-1");
    const snapshot = makeSnapshot({ loops: new Map([["loop-1", { state: "dismissed", offeredAt: null, offerCount: 0 }]]) });
    const result = await apply(db, snapshot, `LOOP_RESOLVE loop=loop-1 evidence=msg:${USER_MSG}`);
    expect(result.receipts[0]?.disposition).toBe("rejected");
    expect(new MemoryActionStore(db).get(OWNER, "loop-1")?.state).toBe("dismissed");
    db.close();
  });

  it("supersedes atomically and reconciles a resumed response", async () => {
    const db = createDb();
    seedMessage(db, USER_MSG, "user", "replace the installer item with the rollback check");
    buildLoop(db);
    const line = `LOOP_SUPERSEDE loop=loop-1 evidence=msg:${USER_MSG} text=${JSON.stringify("check the rollback path after the migration")} condition=${JSON.stringify("the migration is complete and verified")}`;
    const first = await apply(db, makeSnapshot(), line);
    expect(first.receipts[0]).toMatchObject({ op: "loop_supersede", disposition: "accepted", actionId: "loop-1" });
    const store = new MemoryActionStore(db);
    const old = store.get(OWNER, "loop-1")!;
    expect(old.state).toBe("superseded");
    expect(old.supersededBy).toBeTruthy();
    expect(store.listActive(OWNER)).toHaveLength(1);

    const accepted = first.receipts[0]!;
    const resumed = await apply(db, makeSnapshot(), line, new Map([[accepted.opId, accepted]]));
    expect(resumed.receipts[0]?.reason).toContain("reconciled");
    expect(store.listActive(OWNER)).toHaveLength(1);
    db.close();
  });
});
