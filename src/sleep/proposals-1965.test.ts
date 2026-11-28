/**
 * proposals-1965.test.ts — answer proposals through the fenced boundary.
 *
 * QUESTION_CORRECT applies an owner-answer revision through
 * supersedePersonalDurable with user_statement authority and code-built
 * evidence; QUESTION_CLOSE resolves without touching memory. Every listed
 * rejection class changes nothing. Resume reconciles an already-applied op.
 */

import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { MEMORY_DB_SCHEMA_SQL, registerFunctions } from "../memory-db.js";
import { setPersonalState } from "../personal-schema.js";
import { SleepDataAccess } from "../sleep-data-access.js";
import { emptySnapshot, applyProposals } from "./proposals.js";
import type { ProposalSnapshot } from "./proposals.js";
import { DreamQuestionStore } from "../dream-question-store.js";
import { renderIdentityBlock } from "./identity-block.js";
import { renderExtractionPrompt } from "./extraction-proposals.js";

const OWNER = "master";
const USER_MSG = 101;
const ASSISTANT_MSG = 102;

function createDb(): Database.Database {
  const db = new Database(":memory:");
  registerFunctions(db);
  db.exec(MEMORY_DB_SCHEMA_SQL);
  db.exec("CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value)");
  setPersonalState(db, "ready", { reason: "proposals-1965" });
  return db;
}

function seedDurable(db: Database.Database, id: number, content: string): void {
  db.prepare(
    `INSERT INTO long_term_memories
       (id, user_id, memory_type, content, authority, applicability_scope, provenance, evidence,
        classification, encrypted, sealed_format_version, valid_to, revision, semantic_revision,
        created_at, updated_at)
     VALUES (?, ?, 'fact', ?, 'inference', '{"scope":"general"}', '{}', '[]',
        1, 0, 0, NULL, 1, 1, ?, ?)`,
  ).run(id, OWNER, content, Date.now(), Date.now());
}

function seedMessage(db: Database.Database, id: number, role: "user" | "assistant", content: string): void {
  db.prepare(
    "INSERT INTO messages (id, user_id, session_id, role, content, timestamp) VALUES (?, ?, 's1', ?, ?, ?)",
  ).run(id, OWNER, role, content, Date.now());
}

function makeSnapshot(overrides?: Partial<ProposalSnapshot>): ProposalSnapshot {
  const snapshot = emptySnapshot("run-1965", "contradiction-and-graph", OWNER, ["question_correct", "question_close"]);
  snapshot.shown.set(10, 1);
  snapshot.shown.set(20, 1);
  snapshot.sources.set(USER_MSG, "I live in Berlin now.");
  snapshot.sources.set(ASSISTANT_MSG, "Is it Munich or Berlin?");
  snapshot.questions.set("q-1", { a: 10, b: 20, shownMessages: new Set([USER_MSG, ASSISTANT_MSG]) });
  return Object.assign(snapshot, overrides);
}

async function apply(db: Database.Database, snapshot: ProposalSnapshot, response: string, alreadyAccepted = new Map()) {
  return applyProposals(
    { db, sleepData: new SleepDataAccess(db, OWNER), memoryDir: "/tmp", snapshot, alreadyAccepted },
    response,
  );
}

function setup(): { db: Database.Database; snapshot: ProposalSnapshot } {
  const db = createDb();
  seedDurable(db, 10, "The user lives in Munich.");
  seedDurable(db, 20, "The user lives in Berlin.");
  seedMessage(db, USER_MSG, "user", "I live in Berlin now.");
  seedMessage(db, ASSISTANT_MSG, "assistant", "Is it Munich or Berlin?");
  const store = new DreamQuestionStore(db, { idGen: () => "q-1" });
  store.insertCandidate({
    userId: OWNER, memoryAId: 10, memoryBId: 20, memoryARevision: 1, memoryBRevision: 1,
    question: "Which city do you live in now: Munich or Berlin?", sourceRunId: "run-1965",
  });
  store.offer(OWNER, "packet-test");
  return { db, snapshot: makeSnapshot() };
}

describe("#1965 question answer proposals", () => {
  it("applies an owner correction with user_statement authority and code-built evidence", async () => {
    const { db } = setup();
    const result = await apply(db, makeSnapshot(),
      `QUESTION_CORRECT question=q-1 memory=10 evidence=${USER_MSG} text="The user lives in Berlin."`);
    expect(result.receipts).toHaveLength(1);
    expect(result.receipts[0]).toMatchObject({ op: "question_correct", disposition: "accepted", memoryId: 10 });
    const row = db.prepare("SELECT content, revision, authority, provenance, evidence FROM long_term_memories WHERE id = 10").get() as {
      content: string; revision: number; authority: string; provenance: string; evidence: string;
    };
    expect(row.content).toBe("The user lives in Berlin.");
    expect(row.revision).toBe(2);
    expect(row.authority).toBe("user_statement");
    expect(row.provenance).toContain("owner answer to Dreamy question q-1");
    expect(row.evidence).toContain(`messages:${USER_MSG}`);
    new DreamQuestionStore(db).reconcile(OWNER);
    expect((db.prepare("SELECT status FROM dream_questions WHERE id = 'q-1'").get() as { status: string }).status).toBe("resolved");
    db.close();
  });

  it("closes a question without changing memory", async () => {
    const { db } = setup();
    const result = await apply(db, makeSnapshot(), `QUESTION_CLOSE question=q-1 evidence=${USER_MSG}`);
    expect(result.receipts[0]).toMatchObject({ op: "question_close", disposition: "accepted" });
    expect((db.prepare("SELECT content FROM long_term_memories WHERE id = 10").get() as { content: string }).content).toBe("The user lives in Munich.");
    expect((db.prepare("SELECT status FROM dream_questions WHERE id = 'q-1'").get() as { status: string }).status).toBe("resolved");
    db.close();
  });

  it("rejects unknown questions, memories outside the pair, and unshown evidence", async () => {
    const { db } = setup();
    const cases = [
      `QUESTION_CORRECT question=missing memory=10 evidence=${USER_MSG} text="x"`,
      `QUESTION_CORRECT question=q-1 memory=30 evidence=${USER_MSG} text="The user lives in Berlin."`,
      `QUESTION_CORRECT question=q-1 memory=10 evidence=999 text="The user lives in Berlin."`,
    ];
    for (const line of cases) {
      const result = await apply(db, makeSnapshot(), line);
      expect(result.receipts[0]?.disposition).toBe("rejected");
    }
    expect((db.prepare("SELECT revision FROM long_term_memories WHERE id = 10").get() as { revision: number }).revision).toBe(1);
    db.close();
  });

  it("requires a user message in evidence", async () => {
    const { db } = setup();
    const result = await apply(db, makeSnapshot(),
      `QUESTION_CORRECT question=q-1 memory=10 evidence=${ASSISTANT_MSG} text="The user lives in Berlin."`);
    expect(result.receipts[0]?.disposition).toBe("rejected");
    expect(result.receipts[0]?.reason).toContain("user message");
    db.close();
  });

  it("rejects stale revisions and a second correction of the same memory", async () => {
    const { db } = setup();
    const line = `QUESTION_CORRECT question=q-1 memory=10 evidence=${USER_MSG} text="The user lives in Berlin."`;
    const secondLine = `QUESTION_CORRECT question=q-1 memory=10 evidence=${USER_MSG} text="The user lives in Berlin, Germany."`;
    const first = await apply(db, makeSnapshot(), `${line}\n${secondLine}`);
    expect(first.receipts.filter((r) => r.disposition === "accepted")).toHaveLength(1);
    expect(first.receipts.filter((r) => r.disposition === "rejected")).toHaveLength(1);
    // A retry in a later response reconciles only with an accepted receipt;
    // without one, the revision CAS refuses.
    const later = await apply(db, makeSnapshot(), `QUESTION_CORRECT question=q-1 memory=10 evidence=${USER_MSG} text="Berlin is the user's city."`);
    expect(later.receipts[0]?.disposition).toBe("rejected");
    expect(later.receipts[0]?.reason).toContain("revision conflict");
    db.close();
  });

  it("corrects both memories of one question in one response", async () => {
    const { db } = setup();
    const result = await apply(db, makeSnapshot(), [
      `QUESTION_CORRECT question=q-1 memory=10 evidence=${USER_MSG} text="The user lived in Munich until 2026."`,
      `QUESTION_CORRECT question=q-1 memory=20 evidence=${USER_MSG} text="The user lives in Berlin now."`,
    ].join("\n"));
    expect(result.receipts.map((r) => r.disposition)).toEqual(["accepted", "accepted"]);
    const rows = db.prepare("SELECT id, content, revision FROM long_term_memories WHERE id IN (10, 20) ORDER BY id").all();
    expect(rows).toEqual([
      { id: 10, content: "The user lived in Munich until 2026.", revision: 2 },
      { id: 20, content: "The user lives in Berlin now.", revision: 2 },
    ]);
    db.close();
  });

  it("refuses a sealed target without changing it", async () => {
    const { db } = setup();
    db.prepare("UPDATE long_term_memories SET classification = 3, encrypted = 1, sealed_format_version = 1 WHERE id = 10").run();
    const result = await apply(db, makeSnapshot(),
      `QUESTION_CORRECT question=q-1 memory=10 evidence=${USER_MSG} text="The user lives in Berlin."`);
    expect(result.receipts[0]?.disposition).toBe("rejected");
    expect((db.prepare("SELECT revision FROM long_term_memories WHERE id = 10").get() as { revision: number }).revision).toBe(1);
    db.close();
  });

  it("rejects secret-bearing text and a close after a correction", async () => {
    const { db } = setup();
    const secret = await apply(db, makeSnapshot(),
      `QUESTION_CORRECT question=q-1 memory=10 evidence=${USER_MSG} text="Their key sk-abcdefghijklmnopqrstuvwxyz123456 is valid."`);
    expect(secret.receipts[0]?.disposition).toBe("rejected");
    expect(secret.receipts[0]?.reason).toContain("secret");

    const both = await apply(db, makeSnapshot(),
      `QUESTION_CORRECT question=q-1 memory=10 evidence=${USER_MSG} text="The user lives in Berlin."\nQUESTION_CLOSE question=q-1 evidence=${USER_MSG}`);
    expect(both.receipts[0]?.disposition).toBe("accepted");
    expect(both.receipts[1]?.disposition).toBe("rejected");
    db.close();
  });

  it("reconciles an already-applied correction on resume without a second revision", async () => {
    const { db, snapshot } = setup();
    const line = `QUESTION_CORRECT question=q-1 memory=10 evidence=${USER_MSG} text="The user lives in Berlin."`;
    const first = await apply(db, snapshot, line);
    const accepted = first.receipts[0]!;
    const resumed = await apply(db, makeSnapshot(), line, new Map([[accepted.opId, accepted]]));
    expect(resumed.receipts[0]).toMatchObject({ disposition: "accepted", reason: expect.stringContaining("reconciled") });
    expect((db.prepare("SELECT revision FROM long_term_memories WHERE id = 10").get() as { revision: number }).revision).toBe(2);
    db.close();
  });
});

describe("#1965 answer window", () => {
  it("reads only owner conversation sessions after the ask, so delegated prompts never count as answers", () => {
    const db = createDb();
    const askedAt = Date.now();
    const insert = db.prepare("INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES (?, ?, 'user', ?, ?)");
    insert.run(OWNER, "master_A_01", "before the ask", askedAt - 1);
    insert.run(OWNER, "master_A_01", "main answer", askedAt + 1);
    insert.run(OWNER, "master_K_01", "skill prompt", askedAt + 2);
    insert.run(OWNER, "hermes-session", "host answer", askedAt + 3);
    insert.run("other", "other_A_01", "other owner", askedAt + 4);
    const rows = new SleepDataAccess(db, OWNER).getQuestionMessages(OWNER, askedAt);
    expect(rows.map((r) => r.content)).toEqual(["main answer", "host answer"]);
    db.close();
  });
});

describe("#1965 identity block and extraction attribution", () => {
  it("renders the manifest name and owner, omits an absent name, and bounds the block", () => {
    expect(renderIdentityBlock("master", "Ada")).toBe("Assistant: Ada | Owner: master");
    expect(renderIdentityBlock("master", null)).toBe("Owner: master");
    expect(renderIdentityBlock("x".repeat(300), "Ada")).toHaveLength(200);
  });

  it("adds the identity block and speaker attribution to the extraction prompt", () => {
    const prompt = renderExtractionPrompt("daily", [], false, "Assistant: Ada | Owner: master");
    expect(prompt).toContain("## Speakers");
    expect(prompt).toContain("Assistant: Ada | Owner: master");
    expect(prompt).toContain("Attribute names to the right speaker");
  });
});
