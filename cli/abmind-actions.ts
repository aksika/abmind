#!/usr/bin/env node
/**
 * abmind actions — operator list/dismiss for owner-scoped open-loop actions
 * (#1925). Sleep proposes transitions; this CLI only inspects and dismisses
 * the installation primary's rows.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { runCliRaw } from "../src/cli-runner-raw.js";
import type { FlagSpec } from "../src/cli-flags.js";
import { loadMemoryConfig } from "../src/memory-config.js";
import { initializeDatabase } from "../src/memory-db.js";
import { ensureInitialized } from "../src/ensure-initialized.js";
import { MemoryActionStore } from "../src/memory-action-store.js";
import { requirePrimaryUserId } from "../src/user-utils.js";
import { localDateTime } from "../src/local-time.js";

const FLAGS: readonly FlagSpec[] = [
  { name: "all", type: "boolean" },
  { name: "kind", type: "string" },
  { name: "limit", type: "number" },
  { name: "json", type: "boolean" },
];

await runCliRaw(import.meta.url, {
  name: "abmind-actions",
  help: `Usage:
  abmind actions [--all] [--kind <kind>] [--limit N] [--json]
  abmind actions dismiss <id>

Lists the owner's active open-loop actions (open/eligible/offered). --all
includes resolved, dismissed, and superseded rows. dismiss closes one owner row.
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
    ensureInitialized(db, config.memoryDir);
    try {
      const store = new MemoryActionStore(db);
      if (action === "dismiss") {
        const actionId = argv[1];
        if (!actionId) {
          console.log(JSON.stringify({ ok: false, error: "dismiss requires an action id" }));
          process.exitCode = 1;
          return;
        }
        const result = store.dismiss(owner, actionId);
        console.log(JSON.stringify({ ok: result.status === "dismissed", result }));
        if (result.status !== "dismissed") process.exitCode = 1;
        return;
      }

      const limit = typeof args["limit"] === "number" ? args["limit"] : undefined;
      const kind = typeof args["kind"] === "string" ? args["kind"] : undefined;
      const actions = args["all"] === true
        ? store.listAll(owner, limit, kind)
        : store.list(owner, undefined, limit, kind);
      if (args["json"] === true) {
        console.log(JSON.stringify({ ok: true, actions }, null, 2));
        return;
      }
      if (actions.length === 0) {
        console.log("No actions.");
        return;
      }
      for (const entry of actions) {
        const created = localDateTime(new Date(entry.createdAt));
        console.log(`${entry.id}\t${entry.state}\t${created}\t${entry.kind}\t${entry.text}`);
      }
    } finally {
      db.close();
    }
  },
});
