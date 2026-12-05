#!/usr/bin/env node
/**
 * abmind sleep-report — generate a dream report (markdown to stdout).
 * Read-only; raw DB access, no MemoryBackend needed.
 */
import { join } from "node:path";
import { runCliRaw } from "../src/cli-runner-raw.js";
import { loadMemoryConfig } from "../src/memory-config.js";
import { initializeDatabase } from "../src/memory-db.js";
import { localDate } from "../src/local-time.js";
import { abmindHome } from "../src/mem-paths.js";
import { resolveOwnerSnapshot } from "../src/user-utils.js";
import { listForgetCandidates } from "../src/personal-strength.js";

await runCliRaw(import.meta.url, {
  name: "abmind-sleep-report",
  help: `Usage:
  abmind sleep-report

Prints a markdown dream report: total current durables, forget candidates and
the 20 most recent ones with revision. Relevance/recall counters are shown
through the durable usage fields (#1820).`,
  flags: [],
  handler: () => {
    const config = loadMemoryConfig();
    const db = initializeDatabase(join(config.memoryDir, "memory.db"));
    try {
      const today = localDate();
      const recentMemories = db.prepare(
        "SELECT id, content, memory_type, revision, created_at FROM long_term_memories WHERE superseded_by_id IS NULL ORDER BY created_at DESC LIMIT 20",
      ).all() as Array<{ id: number; content: string; memory_type: string; revision: number; created_at: number }>;

      const stats = db.prepare(
        "SELECT COUNT(*) as total FROM long_term_memories WHERE superseded_by_id IS NULL",
      ).get() as { total: number };
      const ownerRow = db.prepare(
        "SELECT user_id FROM long_term_memories GROUP BY user_id ORDER BY COUNT(*) DESC LIMIT 1",
      ).get() as { user_id: string } | undefined;
      let forgetOwner = ownerRow?.user_id;
      try {
        forgetOwner = resolveOwnerSnapshot(abmindHome());
      } catch {
        // Legacy/no-manifest installs fall back to the most populated owner.
      }
      const forgetCandidates = forgetOwner ? listForgetCandidates(db, forgetOwner, 100).length : 0;

      console.log(`# Dream Report — ${today}\n`);
      console.log(`## Stats`);
      console.log(`- Total durables: ${stats.total}`);
      console.log(`- Forget candidates: ${forgetCandidates}\n`);
      console.log(`## Recent Memories`);
      for (const m of recentMemories) {
        console.log(`- [#${m.id}] (${m.memory_type}, rev=${m.revision}) ${m.content.slice(0, 100)}`);
      }
    } finally {
      db.close();
    }
  },
});
