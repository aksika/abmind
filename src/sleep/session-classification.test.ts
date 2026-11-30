/**
 * #1967: one sleep-input rule for every harness conversation. The SQL
 * fragments and the TypeScript predicates must classify the same ids.
 */
import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import {
  CONSUMED_SESSION_SQL,
  CONVERSATION_SESSION_SQL,
  WORK_SESSION_SQL,
  PERSONAL_EXTRACTION_SQL,
  WORK_EXTRACTION_SQL,
  TOOL_EVIDENCE_MARKER,
  isConsumedSleepSession,
  isToolEvidenceContent,
  purposeOfSession,
  scopeOfSession,
  storageSessionIdFor,
} from "./session-classification.js";

interface Case {
  id: string;
  consumed: boolean;
  purpose: "conversation" | "work";
}

const CASES: readonly Case[] = [
  { id: "", consumed: true, purpose: "conversation" },
  { id: "plain", consumed: true, purpose: "conversation" },
  { id: "test-session", consumed: true, purpose: "conversation" },
  { id: "master:telegram", consumed: true, purpose: "conversation" },
  // Hermes session keys and API server ids: two or more underscores, no host
  // type marker.
  { id: "20261128_093012_a1b2c3", consumed: true, purpose: "conversation" },
  { id: "api_1764320000_ab12cd34", consumed: true, purpose: "conversation" },
  // dsh ids are hyphenated; schedule/subagent exclusion is write-time.
  { id: "session-1a2b3c4d", consumed: true, purpose: "conversation" },
  { id: "session-schedule-abc123", consumed: true, purpose: "conversation" },
  // Legacy abtars markers.
  { id: "sess_A_1", consumed: true, purpose: "conversation" },
  { id: "sess_C_2", consumed: true, purpose: "work" },
  { id: "sess_A_1_C_2", consumed: true, purpose: "conversation" },
  // Declared work storage.
  { id: "work:conv-1", consumed: true, purpose: "work" },
  { id: "work:conv-1:precompress:exec-1:g0", consumed: true, purpose: "work" },
  // Checkpoints inherit their base conversation.
  { id: "conv-1:precompress:exec-1:g0", consumed: true, purpose: "conversation" },
  { id: "sess_C_2:precompress:exec-1:g0", consumed: true, purpose: "work" },
  { id: "sess_A_1:precompress:exec-1:g0", consumed: true, purpose: "conversation" },
  // Known non-conversation writers.
  { id: "_S_breadcrumb", consumed: false, purpose: "conversation" },
  { id: "1749563282_S_01", consumed: false, purpose: "conversation" },
  { id: "1749563282_W_01", consumed: false, purpose: "conversation" },
  { id: "1749563282_D_01", consumed: false, purpose: "conversation" },
  { id: "master_K_01", consumed: false, purpose: "conversation" },
  // Arbitrary ids are no longer excluded just for having two underscores.
  { id: "worker_orc_9", consumed: true, purpose: "conversation" },
];

describe("session classification", () => {
  it("classifies consumed ids and purpose", () => {
    for (const c of CASES) {
      expect(isConsumedSleepSession(c.id), c.id).toBe(c.consumed);
      expect(purposeOfSession(c.id), c.id).toBe(c.purpose);
      if (c.consumed) {
        expect(scopeOfSession(c.id), c.id).toBe(c.purpose === "work" ? "C" : "A");
      }
    }
  });

  it("stores work sessions under the owner prefix", () => {
    expect(storageSessionIdFor("conv-1", undefined)).toBe("conv-1");
    expect(storageSessionIdFor("conv-1", "conversation")).toBe("conv-1");
    expect(storageSessionIdFor("conv-1", "work")).toBe("work:conv-1");
  });

  it("#1968 tool evidence is personal-excluded and work-readable", () => {
    const toolRow = `${TOOL_EVIDENCE_MARKER}\n- shell (ok): ran tests`;
    expect(isToolEvidenceContent(toolRow)).toBe(true);
    expect(isToolEvidenceContent("ordinary assistant reply")).toBe(false);

    const db = new Database(":memory:");
    try {
      db.exec("CREATE TABLE messages (session_id TEXT NOT NULL, content TEXT NOT NULL)");
      const insert = db.prepare("INSERT INTO messages (session_id, content) VALUES (?, ?)");
      insert.run("plain-conversation", "personal text");
      insert.run("plain-conversation", toolRow);
      insert.run("work:session", "work text");
      const ids = (sql: string): string[] =>
        (db.prepare(`SELECT content FROM messages WHERE ${sql} ORDER BY rowid`).all() as Array<{ content: string }>)
          .map((row) => row.content);

      expect(ids(PERSONAL_EXTRACTION_SQL)).toEqual(["personal text"]);
      expect(ids(WORK_EXTRACTION_SQL)).toEqual([toolRow, "work text"]);
    } finally {
      db.close();
    }
  });

  it("SQL fragments agree with the TypeScript rule", () => {
    const db = new Database(":memory:");
    try {
      db.exec("CREATE TABLE messages (session_id TEXT NOT NULL)");
      const insert = db.prepare("INSERT INTO messages (session_id) VALUES (?)");
      for (const c of CASES) insert.run(c.id);

      const ids = (sql: string): string[] =>
        (db.prepare(`SELECT session_id FROM messages WHERE ${sql} ORDER BY rowid`).all() as Array<{ session_id: string }>)
          .map((row) => row.session_id);

      const expectedConsumed = CASES.filter((c) => c.consumed).map((c) => c.id);
      const expectedWork = CASES.filter((c) => c.consumed && c.purpose === "work").map((c) => c.id);
      const expectedConversation = CASES.filter((c) => c.consumed && c.purpose === "conversation").map((c) => c.id);

      expect(ids(CONSUMED_SESSION_SQL)).toEqual(expectedConsumed);
      expect(ids(WORK_SESSION_SQL)).toEqual(expectedWork);
      expect(ids(CONVERSATION_SESSION_SQL)).toEqual(expectedConversation);
    } finally {
      db.close();
    }
  });
});
