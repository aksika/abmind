#!/usr/bin/env node
/**
 * abmind hook wakeup — session-start hook for Claude Code, Codex, and Kiro.
 *
 * Reads JSON from stdin (the payload contents are not used).
 * Writes wake-up context to stdout. Exit 0 always (never blocks chat).
 *
 * #1981 — the hook uses one typed local client; it never opens an embedded
 * database. The daemon owns owner, hydration, MEMORY_TEST and response-size
 * policy. Both `private.modelContext` projections must complete before any
 * context is published. One absolute deadline bounds negotiation and both
 * reads. Stale prompt and per-turn tools sidecars are cleaned here, before the
 * disabled check, as the natural "new session" signal.
 */

import { runCliRaw } from "../src/cli-runner-raw.js";
import type { AbmindClient } from "../src/abmind-client.js";
import { AbmindClientError } from "../src/abmind-client.js";
import { createLocalClient } from "../src/backend-factory.js";
import { requirePrimaryUserId, PrimaryIdentityError } from "../src/user-utils.js";
import { setStderrPolicy } from "../src/mem-logger.js";
import {
  hooksDisabled,
  logHookError,
  readStdinJson,
  ensureHooksDir,
  normalizeWakeupMaxChars,
} from "../src/hook-helpers.js";
import {
  ContextDeadlineError,
  formatContextCommandError,
  formatContextDaemonError,
  runWithContextDeadline,
} from "../src/context-cli.js";
import { abmindHooksDir } from "../src/mem-paths.js";
import { readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const WAKEUP_DEADLINE_MS = 5_000;
const ONE_HOUR_MS = 60 * 60 * 1000;

function cleanupStaleSidecars(): void {
  try {
    const dir = abmindHooksDir();
    const now = Date.now();
    for (const name of readdirSync(dir)) {
      const isPrompt = name.startsWith("last-prompt-");
      const isTools = name.startsWith("tools-") && name.endsWith(".sidecar");
      if (!isPrompt && !isTools) continue;
      const p = join(dir, name);
      try {
        const st = statSync(p);
        if (now - st.mtimeMs > ONE_HOUR_MS) unlinkSync(p);
      } catch { /* skip this one */ }
    }
  } catch { /* dir doesn't exist yet — nothing to clean */ }
}

function formatWakeupHookError(err: unknown): string {
  if (err instanceof ContextDeadlineError) return `[abmind hook-wakeup] ${err.message}`;
  if (err instanceof AbmindClientError) return formatContextCommandError("hook-wakeup", err);
  if (err instanceof PrimaryIdentityError) return `[abmind hook-wakeup] ${err.message}`;
  return formatContextDaemonError("hook-wakeup", err);
}

await runCliRaw(import.meta.url, {
  name: "abmind-hook-wakeup",
  help: `Usage:
  abmind hook wakeup

Session-start hook for Claude Code, Codex, and Kiro. Reads hook event JSON from
stdin, outputs wake-up context for injection into the agent's context. Exits 0
unconditionally and keeps stdout empty on every failure path.

Disable via env var: ABMIND_HOOKS_DISABLED=true`,
  flags: [],
  errorOutput: "stderr",
  handler: async () => {
    setStderrPolicy("file");
    ensureHooksDir();
    cleanupStaleSidecars();

    if (hooksDisabled()) { process.exit(0); }

    let client: AbmindClient | undefined;
    try {
      await readStdinJson(); // drain stdin cleanly; the payload is not used
      const { resolveHookFormat, writeHookOutputDrained } = await import("./hook-output.js");
      const format = resolveHookFormat();
      const primaryUserId = requirePrimaryUserId();
      const maxChars = normalizeWakeupMaxChars(process.env["ABMIND_HOOK_WAKEUP_MAX_CHARS"]);

      const context = await runWithContextDeadline(WAKEUP_DEADLINE_MS, async (deadline) => {
        const c = await createLocalClient();
        if (deadline.expired()) {
          // The setup resolved after the deadline: never use or publish it.
          await c.close().catch(() => {});
          throw new ContextDeadlineError(`timed out after ${WAKEUP_DEADLINE_MS}ms waiting for the daemon`);
        }
        client = c;

        // Request both projections before publishing anything; a failure of
        // either read leaves stdout empty rather than emitting a partial block.
        const core = await c.privateMemory.modelContext({
          userId: primaryUserId,
          projection: "core",
        });
        const wakeUp = await c.privateMemory.modelContext({
          userId: primaryUserId,
          projection: "wake_up",
          maxChars,
        });
        return [core.text, wakeUp.text]
          .filter((block) => block.trim().length > 0)
          .join("\n\n");
      });

      if (context) {
        // Drain before exiting so piped stdout receives the full context.
        await writeHookOutputDrained(context, format);
      }
    } catch (err) {
      logHookError("wakeup", formatWakeupHookError(err));
    } finally {
      if (client) {
        try { await client.close(); }
        catch (err) { logHookError("wakeup:close", err); }
      }
    }

    process.exit(0);
  },
});
