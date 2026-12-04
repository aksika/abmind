#!/usr/bin/env node
/**
 * abmind wake-up — Print current wake-up context.
 *
 * #1978 — served by the daemon through private.modelContext(wake_up); the CLI
 * never opens SQLite or falls back to a second manager. MEMORY_TEST suppression
 * is evaluated in the daemon, and runtime failures keep stdout empty.
 */
import { runCliRaw } from "../src/cli-runner-raw.js";
import type { FlagSpec } from "../src/cli-flags.js";
import { createLocalClient } from "../src/backend-factory.js";
import type { AbmindClient } from "../src/abmind-client.js";
import { requirePrimaryUserId } from "../src/user-utils.js";
import { formatContextCommandError, formatContextDaemonError } from "../src/context-cli.js";

const FLAGS: readonly FlagSpec[] = [
  { name: "max-chars", type: "number" },
];

await runCliRaw(import.meta.url, {
  name: "abmind-wakeup",
  help: `Usage:
  abmind wake-up [--max-chars N]

Prints the current wake-up context (current time, flashback) for the primary
user from the running abmind daemon, with the body capped at max-chars
(default 5000). Start the daemon with \`abmind start\` if needed.`,
  flags: FLAGS,
  errorOutput: "stderr",
  handler: async ({ args }) => {
    const maxChars = args["max-chars"] !== undefined ? Number(args["max-chars"]) : 5000;
    let client: AbmindClient | undefined;
    try {
      const primaryUserId = requirePrimaryUserId();
      try {
        client = await createLocalClient();
      } catch (err) {
        console.error(formatContextDaemonError("wake-up", err));
        process.exitCode = 1;
        return;
      }

      // #1869 — wake-up output is host-injected (model-bound): the daemon drops
      // the flashback under MEMORY_TEST=ON while the time line stays.
      const { text } = await client.privateMemory.modelContext({
        userId: primaryUserId,
        projection: "wake_up",
        maxChars,
      });
      if (text) {
        console.log(text);
        console.log(`\n--- ${text.length} chars, maxChars=${maxChars} ---`);
      } else {
        console.log("No wake-up context available.");
      }
    } catch (err) {
      console.error(formatContextCommandError("wake-up", err));
      process.exitCode = 1;
    } finally {
      if (client) {
        try {
          await client.close();
        } catch (err) {
          console.error(`[abmind wake-up] failed to close the daemon connection: ${err instanceof Error ? err.message : String(err)}`);
          process.exitCode = 1;
        }
      }
    }
  },
});
