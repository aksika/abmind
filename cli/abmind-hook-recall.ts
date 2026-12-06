#!/usr/bin/env node
/**
 * abmind hook recall — session prompt-submit hook for Claude Code, Codex, and Kiro.
 *
 * Reads JSON from stdin: { hook_event_name, cwd, prompt, session_id, ... }
 * Writes relevant memories to stdout (capped) for context injection.
 * Also writes the prompt to a sidecar file so the Stop hook can record a full
 * turn. Claude Code and Codex expose a host turn id alongside the session; the
 * sidecar is keyed by that exact pair so concurrent sessions and successive
 * turns never overwrite each other (#1981). Exit 0 always (never blocks chat).
 */

import { runCliRaw } from "../src/cli-runner-raw.js";
import { getMemoryClient, closeClient, isClient } from "../src/backend-factory.js";
import {
  hooksDisabled,
  logHookError,
  readStdinJson,
  ensureHooksDir,
  readHookString,
} from "../src/hook-helpers.js";
import { hookSidecarPath, hookTurnPromptSidecarPath } from "../src/mem-paths.js";
import { writeFileSync } from "node:fs";
import { buildHookAdapterContext, buildHookClientContext } from "./hook-lifecycle-adapter.js";
import type { HookSessionIdentity } from "./hook-lifecycle-adapter.js";

const DEFAULT_LIMIT = 5;
const DEFAULT_MAX_CHARS = 2000;

interface PromptSubmitPayload {
  hook_event_name?: string;
  cwd?: string;
  prompt?: string;
  session_id?: string;
  prompt_id?: string;
  turn_id?: string;
}

await runCliRaw(import.meta.url, {
  name: "abmind-hook-recall",
  help: `Usage:
  abmind hook recall

Session prompt-submit hook for Claude Code, Codex, and Kiro. Reads hook event
JSON from stdin, runs recall on the prompt, outputs top matches for context
injection. Writes the prompt to a sidecar file so the Stop hook can record the
full turn.

Exits 0 unconditionally. SECRET memories (classification=3) are never surfaced
here — only explicit CLI/agent queries can reach them.

Env vars:
  ABMIND_HOOKS_DISABLED         disable all hooks (default: false)
  ABMIND_HOOK_RECALL_LIMIT      max results (default: 5)
  ABMIND_HOOK_RECALL_MAX_CHARS  max output chars (default: 2000)`,
  flags: [],
  errorOutput: "stderr",
  handler: async () => {
    ensureHooksDir();
    if (hooksDisabled()) { process.exit(0); }

    try {
      const payload = await readStdinJson<PromptSubmitPayload>();
      const prompt = payload?.prompt?.trim();
      if (!prompt) { process.exit(0); }

      const sessionId = readHookString(payload?.session_id);
      const turnId = readHookString(payload?.prompt_id) || readHookString(payload?.turn_id);
      const hasHostTurnFields = sessionId !== "" || turnId !== "";

      let identityOverride: HookSessionIdentity | undefined;
      if (hasHostTurnFields) {
        if (!sessionId || !turnId) {
          logHookError("recall:sidecar", "prompt-submit payload is missing session_id or the host turn id; prompt sidecar not written");
          process.exit(0);
        }
        identityOverride = { conversationId: sessionId, executionId: turnId };
      }

      // Write the sidecar FIRST so even a recall failure doesn't drop the prompt
      // for the Stop hook. Target hosts use the exact session+turn pair; Kiro and
      // Gemini keep the legacy session-scoped path.
      try {
        const sidecarPath = identityOverride
          ? hookTurnPromptSidecarPath(identityOverride.conversationId, identityOverride.executionId)
          : hookSidecarPath();
        writeFileSync(sidecarPath, prompt, "utf-8");
      } catch (err) {
        logHookError("recall:sidecar", err);
      }

      const limit = Math.max(1, Math.min(50, Number(process.env.ABMIND_HOOK_RECALL_LIMIT ?? DEFAULT_LIMIT)));
      const maxChars = Math.max(100, Number(process.env.ABMIND_HOOK_RECALL_MAX_CHARS ?? DEFAULT_MAX_CHARS));

      const client = await getMemoryClient(false);
      try {
        const ctx = isClient(client)
          ? buildHookClientContext(client, identityOverride)
          : buildHookAdapterContext(client, identityOverride);
        if (!ctx) { process.exit(0); }

        const result = await ctx.recall({ query: prompt, limit, maxChars });

        if (result.count === 0) { process.exit(0); }

        const { writeHookOutput } = await import("./hook-output.js");
        writeHookOutput(result.context, ctx.format);
      } finally {
        closeClient(client);
      }
    } catch (err) {
      logHookError("recall", err);
    }

    process.exit(0);
  },
});
