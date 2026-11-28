#!/usr/bin/env node
/**
 * seed-open-loop.mjs — Hermes real-lane fixture (#1925).
 *
 * Inserts one eligible open loop into the scratch install's memory.db so the
 * next owner recall_fast packet offers it. Test fixture only; never part of
 * the product surface.
 */

import { join } from "node:path";
import { requireNativeDep } from "../dist/cli/lib/native-dep.js";
import { MemoryActionStore } from "../dist/src/memory-action-store.js";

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
  const store = new MemoryActionStore(db, { now: () => now, idGen: () => "hermes-e2e-loop" });
  const existing = store.get(owner, "hermes-e2e-loop");
  if (existing) {
    if (existing.state === "eligible") {
      console.log("loop already eligible");
      process.exit(0);
    }
    db.prepare(
      "UPDATE memory_actions SET state = 'eligible', eligible_at = ?, eligible_reason = ?, offer_count = 0, offered_at = NULL, delivery_key = NULL, updated_at = ? WHERE id = ? AND user_id = ?",
    ).run(now, "the migration completed", now, "hermes-e2e-loop", owner);
    console.log("loop reset to eligible");
    process.exit(0);
  }

  db.prepare(
    `INSERT INTO messages (user_id, session_id, role, content, timestamp)
     VALUES (?, 'sess-1', 'user', 'let us revisit the sidecar installer after the migration', ?)`,
  ).run(owner, now);
  const messageId = Number(db.prepare("SELECT MAX(id) AS id FROM messages WHERE user_id = ?").get(owner).id);

  const opened = store.open({
    userId: owner,
    kind: "intention",
    authority: "user_statement",
    text: "revisit the sidecar installer after the migration",
    condition: "the migration is complete and verified",
    sourceRunId: "hermes-e2e",
    sourceStep: "open-loops",
    refs: [{ kind: "raw", id: messageId }],
  });
  if (opened.status !== "opened") throw new Error(`loop fixture refused: ${opened.status}`);
  const eligible = store.markEligible(owner, opened.id, "the migration completed", [{ kind: "raw", id: messageId }]);
  if (eligible.status !== "applied") throw new Error(`loop fixture not eligible: ${eligible.status}`);
  console.log(`seeded ${opened.id}`);
} finally {
  db.close();
}
