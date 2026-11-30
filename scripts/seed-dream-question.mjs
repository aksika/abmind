#!/usr/bin/env node
/**
 * seed-dream-question.mjs — Hermes real-lane fixture (#1965).
 *
 * Inserts two eligible durables and one pending Dreamy question into the
 * scratch install's memory.db so the next owner recall_fast packet offers it.
 * Test fixture only; never part of the product surface.
 */

import { join } from "node:path";
import { requireNativeDep } from "../dist/cli/lib/native-dep.js";
import { DreamQuestionStore } from "../dist/src/dream-question-store.js";

const home = process.env["ABMIND_HOME"];
const owner = process.env["ABMIND_USER_ID"];
if (!home || !owner) {
  console.error("ABMIND_HOME and ABMIND_USER_ID are required");
  process.exit(1);
}

const Database = requireNativeDep("better-sqlite3");
const db = new Database(join(home, "memory", "memory.db"));
const now = Date.now();
try {
  const insert = db.prepare(
    `INSERT OR REPLACE INTO long_term_memories
       (id, user_id, memory_type, content, authority, applicability_scope, provenance, evidence,
        classification, encrypted, sealed_format_version, valid_to, revision, semantic_revision,
        created_at, updated_at)
     VALUES (?, ?, 'fact', ?, 'inference', '{"scope":"general"}', '{}', '[]',
        1, 0, 0, NULL, 1, 1, ?, ?)`,
  );
  insert.run(9001, owner, "The user lives in Munich.", now, now);
  insert.run(9002, owner, "The user lives in Berlin.", now, now);

  const store = new DreamQuestionStore(db);
  const result = store.insertCandidate({
    userId: owner,
    memoryAId: 9001,
    memoryBId: 9002,
    memoryARevision: 1,
    memoryBRevision: 1,
    question: "Which city do you live in now: Munich or Berlin?",
    sourceRunId: "hermes-e2e",
  });
  if (!result.accepted && result.reason !== "active_pair") {
    throw new Error(`question fixture refused: ${result.reason}`);
  }
  console.log(result.accepted ? `seeded ${result.id}` : "question already active");
} finally {
  db.close();
}
