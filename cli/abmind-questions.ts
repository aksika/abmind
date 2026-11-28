#!/usr/bin/env node
/**
 * abmind questions — operator list/dismiss for owner-scoped Dreamy questions
 * (#1965). Asking happens in the owner recall packet; this CLI only inspects
 * and dismisses the installation primary's rows.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { runCliRaw } from "../src/cli-runner-raw.js";
import type { FlagSpec } from "../src/cli-flags.js";
import { loadMemoryConfig } from "../src/memory-config.js";
import { initializeDatabase } from "../src/memory-db.js";
import { DreamQuestionStore } from "../src/dream-question-store.js";
import { requirePrimaryUserId } from "../src/user-utils.js";
import { localDateTime } from "../src/local-time.js";

const FLAGS: readonly FlagSpec[] = [
  { name: "all", type: "boolean" },
  { name: "limit", type: "number" },
  { name: "json", type: "boolean" },
];

await runCliRaw(import.meta.url, {
  name: "abmind-questions",
  help: `Usage:
  abmind questions [--all] [--limit N] [--json]
  abmind questions dismiss <id>

Lists the owner's active Dreamy questions (pending/asked). --all includes
resolved, expired, and dismissed rows. dismiss closes one owner row.
Read-only except dismiss; opens its own memory database handle.`,
  flags: FLAGS,
  handler: ({ args }) => {
    const argv = process.argv.slice(2);
    const action = argv[0] === "dismiss" ? "dismiss" : "list";
    const config = loadMemoryConfig();
    const dbPath = join(config.memoryDir, "memory.db");
    if (!existsSync(dbPath)) {
      console.log(JSON.stringify({ ok: false, error: `memory database not found: ${dbPath}` }));
      process.exitCode = 1;
      return;
    }

    const owner = requirePrimaryUserId();
    const db = initializeDatabase(dbPath);
    try {
      const store = new DreamQuestionStore(db);
      if (action === "dismiss") {
        const questionId = argv[1];
        if (!questionId) {
          console.log(JSON.stringify({ ok: false, error: "dismiss requires a question id" }));
          process.exitCode = 1;
          return;
        }
        const result = store.dismiss(owner, questionId);
        console.log(JSON.stringify({ ok: result.status === "dismissed", result }));
        if (result.status !== "dismissed") process.exitCode = 1;
        return;
      }

      const limit = typeof args["limit"] === "number" ? args["limit"] : undefined;
      const { questions } = args["all"] === true
        ? store.listAll(owner, limit)
        : store.list(owner, undefined, limit);
      if (args["json"] === true) {
        console.log(JSON.stringify({ ok: true, questions }, null, 2));
        return;
      }
      if (questions.length === 0) {
        console.log("No questions.");
        return;
      }
      for (const question of questions) {
        const created = localDateTime(new Date(question.createdAt));
        console.log(`${question.id}\t${question.status}\t${created}\tmemory ${question.memoryAId}/${question.memoryBId}\t${question.question}`);
      }
    } finally {
      db.close();
    }
  },
});
