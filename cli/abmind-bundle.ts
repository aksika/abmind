#!/usr/bin/env node
/**
 * abmind bundle — Print session bundle (SOUL + memory-tools + profile + notes + core_facts) to stdout.
 * For kiro-cli, claude_code, or any host that needs the bundle via execute_bash.
 *
 * #1869 — consumes the single abmind-owned composition (getSessionParts +
 * joinCoreParts) instead of joining its own subset; core_facts.md reaches
 * this surface for the first time. Under MEMORY_TEST=ON only memory-tools
 * survives, so the agent still knows how to query.
 *
 * #1978 — served by the daemon through private.modelContext(core); the CLI
 * never opens SQLite or falls back to a second manager. Runtime failures keep
 * stdout empty and report on stderr.
 */

import { runCliRaw } from "../src/cli-runner-raw.js";
import type { FlagSpec } from "../src/cli-flags.js";
import { createLocalClient } from "../src/backend-factory.js";
import type { AbmindClient } from "../src/abmind-client.js";
import { requirePrimaryUserId } from "../src/user-utils.js";
import { formatContextCommandError, formatContextDaemonError } from "../src/context-cli.js";

const FLAGS: readonly FlagSpec[] = [];

await runCliRaw(import.meta.url, {
  name: "abmind-bundle",
  help: `Usage:
  abmind bundle

Prints the session bundle (SOUL, memory tools, profile, notes, core facts) from
the running abmind daemon. Start the daemon with \`abmind start\` if needed.`,
  flags: FLAGS,
  errorOutput: "stderr",
  handler: async () => {
    let client: AbmindClient | undefined;
    try {
      const primaryUserId = requirePrimaryUserId();
      try {
        client = await createLocalClient();
      } catch (err) {
        console.error(formatContextDaemonError("bundle", err));
        process.exitCode = 1;
        return;
      }

      const { text } = await client.privateMemory.modelContext({
        userId: primaryUserId,
        projection: "core",
      });
      if (!text) {
        console.error("[abmind bundle] no core files found in the daemon's memory directory");
        process.exitCode = 1;
        return;
      }
      console.log(text);
    } catch (err) {
      console.error(formatContextCommandError("bundle", err));
      process.exitCode = 1;
    } finally {
      if (client) {
        try {
          await client.close();
        } catch (err) {
          console.error(`[abmind bundle] failed to close the daemon connection: ${err instanceof Error ? err.message : String(err)}`);
          process.exitCode = 1;
        }
      }
    }
  },
});
