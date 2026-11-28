/**
 * memory-action-store.test.ts — #1925 open-loop store invariants.
 *
 * Real SQLite with an injected clock/id generator. Covers owner fencing,
 * creation caps, exact-text dedupe, CAS transitions, offer counting, terminal
 * immutability, atomic supersede, and readiness/forget refusal.
 */

import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { MEMORY_DB_SCHEMA_SQL, registerFunctions } from "./memory-db.js";
import { getPersonalState, seedPersonalReadiness, setPersonalState } from "./personal-schema.js";
import {
  MemoryActionStore,
  MAX_ACTIONS_OPENED_PER_RUN,
  MAX_OFFERS_PER_ACTION,
} from "./memory-action-store.js";

const OWNER = "master";
let NOW = 1_000_000;

function createDb(): Database.Database {
  const db = new Database(":memory:");
  registerFunctions(db);
  db.exec(MEMORY_DB_SCHEMA_SQL);
  db.exec("CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value)");
  setPersonalState(db, "ready", { reason: "memory-action-store-test" });
  return db;
}

function makeStore(db: Database.Database, ids: string[] = []): MemoryActionStore {
  let index = 0;
  return new MemoryActionStore(db, {
    now: () => NOW,
    idGen: () => ids[index++] ?? `a-${index}`,
  });
}

function openInput(overrides: Record<string, unknown> = {}) {
  return {
    userId: OWNER,
    kind: "intention",
    authority: "user_statement" as const,
    text: "revisit the sidecar installer after the migration",
    condition: "the migration is complete and verified",
    sourceRunId: "run-1",
    sourceStep: "open-loops",
    refs: [{ kind: "raw" as const, id: 1 }],
    ...overrides,
  };
}

describe("#1925 MemoryActionStore", () => {
  it("opens an intention with source refs and exact-text dedupe", () => {
    const db = createDb();
    const store = makeStore(db, ["a-1"]);
    const opened = store.open(openInput());
    expect(opened).toEqual({ status: "opened", id: "a-1" });
    const row = store.get(OWNER, "a-1");
    expect(row).toMatchObject({
      kind: "intention",
      state: "open",
      authority: "user_statement",
    });
    expect(store.refs(OWNER, "a-1")).toEqual([{ kind: "raw", id: 1, role: "source" }]);

    // Case/whitespace normalization makes the same intention a duplicate.
    const duplicate = store.open(openInput({
      text: "  REVISIT   the sidecar installer after the migration ",
      sourceRunId: "run-2",
    }));
    expect(duplicate).toEqual({ status: "duplicate" });
    db.close();
  });

  it("enforces the per-run creation cap", () => {
    const db = createDb();
    const store = makeStore(db, ["a-1", "a-2", "a-3", "a-4"]);
    for (let i = 0; i < MAX_ACTIONS_OPENED_PER_RUN; i++) {
      const result = store.open(openInput({ text: `intention number ${i} for the owner`, refs: [] }));
      expect(result.status).toBe("opened");
    }
    const capped = store.open(openInput({ text: "a fourth intention for the same run", refs: [] }));
    expect(capped).toEqual({ status: "limit" });
    expect(store.listActive(OWNER)).toHaveLength(MAX_ACTIONS_OPENED_PER_RUN);
    db.close();
  });

  it("transitions open -> eligible -> offered and reverts an ignored offer", () => {
    const db = createDb();
    const store = makeStore(db, ["a-1"]);
    store.open(openInput());
    expect(store.markEligible(OWNER, "a-1", "the migration completed", [{ kind: "raw", id: 2 }]))
      .toEqual({ status: "applied" });
    expect(store.get(OWNER, "a-1")?.state).toBe("eligible");

    const offered = store.offerNextInTransaction(OWNER, "packet-1");
    expect(offered).toMatchObject({ id: "a-1" });
    const row = store.get(OWNER, "a-1")!;
    expect(row.state).toBe("offered");
    expect(row.offerCount).toBe(1);
    expect(row.deliveryKey).toBe("packet:packet-1");
    expect(row.offeredAt).toBe(NOW);

    NOW += 10;
    expect(store.revertOffered(OWNER, "a-1")).toEqual({ status: "applied" });
    expect(store.get(OWNER, "a-1")?.state).toBe("open");
    // The offer count is history and never resets.
    expect(store.get(OWNER, "a-1")?.offerCount).toBe(1);
    db.close();
  });

  it("stops offering after the offer limit", () => {
    const db = createDb();
    const store = makeStore(db, ["a-1"]);
    store.open(openInput());
    for (let i = 0; i < MAX_OFFERS_PER_ACTION; i++) {
      store.markEligible(OWNER, "a-1", "condition holds again", []);
      expect(store.offerNextInTransaction(OWNER, `packet-${i}`)).not.toBeNull();
      store.revertOffered(OWNER, "a-1");
    }
    expect(store.markEligible(OWNER, "a-1", "condition holds once more", []))
      .toEqual({ status: "wrong_state" });
    db.close();
  });

  it("keeps terminal rows immutable and dismisses owner-scoped only", () => {
    const db = createDb();
    const store = makeStore(db, ["a-1", "a-2"]);
    store.open(openInput());
    store.open(openInput({ text: "another intention that belongs to the owner", refs: [] }));
    expect(store.close(OWNER, "a-1", "resolved", [{ kind: "raw", id: 2 }], "done")).toEqual({ status: "applied" });
    expect(store.close(OWNER, "a-1", "dismissed", [])).toEqual({ status: "wrong_state" });
    expect(store.dismiss(OWNER, "a-1")).toEqual({ status: "already_terminal" });
    expect(store.dismiss("intruder", "a-2")).toEqual({ status: "not_found" });
    expect(store.dismiss(OWNER, "a-2")).toEqual({ status: "dismissed" });
    expect(store.list(OWNER).map((row) => row.state)).toEqual([]);
    db.close();
  });

  it("supersedes atomically: valid replacement links both rows", () => {
    const db = createDb();
    const store = makeStore(db, ["old", "new"]);
    store.open(openInput());
    const invalid = store.supersede(OWNER, "old", {
      ...openInput({ text: "replacement intention for the owner", sourceRunId: "run-2" }),
      userId: OWNER,
      sourceRunId: "run-2",
      sourceStep: "open-loops",
    });
    // openInput already includes userId/refs; an explicit second run is valid.
    expect(invalid.status).toBe("applied");
    expect(invalid.newId).toBe("new");
    const oldRow = store.get(OWNER, "old")!;
    expect(oldRow.state).toBe("superseded");
    expect(oldRow.supersededBy).toBe("new");
    expect(store.get(OWNER, "new")?.state).toBe("open");
    db.close();
  });

  it("rolls the replacement back when the old loop is not active", () => {
    const db = createDb();
    const store = makeStore(db, ["old", "new"]);
    store.open(openInput());
    store.dismiss(OWNER, "old");
    const result = store.supersede(OWNER, "old", {
      ...openInput({ text: "replacement intention for the owner", sourceRunId: "run-2" }),
      userId: OWNER,
      sourceRunId: "run-2",
      sourceStep: "open-loops",
    });
    expect(result.status).toBe("wrong_state");
    expect(store.get(OWNER, "new")).toBeNull();
    db.close();
  });

  it("orders active loops least-recently checked first", () => {
    const db = createDb();
    const store = makeStore(db, ["a-1", "a-2", "a-3"]);
    store.open(openInput({ text: "first intention for the owner", refs: [] }));
    store.open(openInput({ text: "second intention for the owner", refs: [] }));
    store.open(openInput({ text: "third intention for the owner", refs: [] }));
    store.markChecked(OWNER, ["a-1"], NOW + 5);
    expect(store.listActive(OWNER).map((row) => row.id)).toEqual(["a-2", "a-3", "a-1"]);
    db.close();
  });

  it("refuses mutations on a non-ready dataset or a pending forget", () => {
    const db = createDb();
    const store = makeStore(db, ["a-1"]);
    setPersonalState(db, "legacy", { reason: "not ready" });
    expect(() => store.open(openInput())).toThrow(/not ready|legacy/);
    setPersonalState(db, "ready", { reason: "ready again" });
    db.prepare(
      "INSERT INTO forget_operations (id, owner, state, targets, created_at) VALUES ('op-1', ?, 'pending', '[]', ?)",
    ).run(OWNER, NOW);
    expect(() => store.open(openInput())).toThrow(/pending forget/);
    db.close();
  });

  it("is in the readiness freshness list: an existing action blocks a fresh ready seed", () => {
    const db = createDb();
    db.prepare("DELETE FROM personal_model_state").run();
    db.prepare(
      `INSERT INTO memory_actions
         (id, user_id, kind, state, authority, text, condition, payload, classification,
          dedupe_key, source_run_id, source_step, created_at, updated_at)
       VALUES ('a-existing', ?, 'intention', 'open', 'user_statement', ?, 'condition long enough', '{}', 1,
          'dedupe', 'run-1', 'open-loops', ?, ?)`,
    ).run(OWNER, "existing intention for the owner", NOW, NOW);
    seedPersonalReadiness(db);
    expect(getPersonalState(db)?.state).toBe("legacy");
    db.close();
  });

  it("refuses unknown kinds and invalid authority/condition", () => {
    const db = createDb();
    const store = makeStore(db);
    expect(store.open(openInput({ kind: "reminder" }))).toMatchObject({ status: "invalid" });
    expect(store.open(openInput({ authority: "inference" }))).toMatchObject({ status: "invalid" });
    expect(store.open(openInput({ condition: "short" }))).toMatchObject({ status: "invalid" });
    expect(store.open(openInput({ text: "x".repeat(301) }))).toMatchObject({ status: "invalid" });
    db.close();
  });
});
