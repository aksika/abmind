#!/usr/bin/env node
/**
 * abmind hook preuserprompt — Kiro CLI PreUserPrompt / Gemini BeforeAgent hook (#344).
 *
 * Reads JSON from stdin: { hook_event_name, cwd, prompt }
 * Writes relevant memories to stdout (capped) for context injection.
 * Also writes the prompt to a sidecar file so the `stop` hook can record
 * a full turn. Exit 0 always (never blocks chat).
 *
 * Translation awareness: the prompt is split across `translated` (English
 * tokens extracted heuristically) and `original` (raw prompt). Sf's
 * three-query fan-out handles both paths. See
 * abproject/docs/plans/abmind-hook-preuserprompt-translation.md.
 */

import { runCliRaw } from "../src/cli-runner-raw.js";
import { requirePrimaryUserId } from "../src/user-utils.js";
import { getMemoryClient, closeClient, isClient } from "../src/backend-factory.js";
import { hookSidecarPath, hookSidecarKey } from "../src/mem-paths.js";
import { OWNED_RECALL_CONTRACT } from "../src/owned-recall-contract.js";
import type { OwnedRecallPacket } from "../src/owned-recall-contract.js";
import { hooksDisabled, logHookError, readStdinJson, ensureHooksDir } from "../src/hook-helpers.js";
import { writeFileSync } from "node:fs";

const DEFAULT_LIMIT = 5;
const DEFAULT_MAX_CHARS = 2000;
/** Hook wrapper overhead reserved before requesting owner capacity. */
const HOOK_WRAPPER_RESERVE_BYTES = 256;

interface PromptSubmitPayload {
  hook_event_name?: string;
  cwd?: string;
  prompt?: string;
}

await runCliRaw(import.meta.url, {
  name: "abmind-hook-preuserprompt",
  help: `Usage:
  abmind hook preuserprompt

Kiro CLI PreUserPrompt hook. Reads hook event JSON from stdin, runs
recall on the prompt, outputs top matches for context injection.

Also writes the prompt to a sidecar file so the \`stop\` hook can record
the full turn.

Exits 0 unconditionally. SECRET memories (classification=3) are never
surfaced here — only explicit CLI/agent queries can reach them.

Env vars:
  ABMIND_HOOKS_DISABLED         disable all hooks (default: false)
  ABMIND_HOOK_RECALL_LIMIT      max results (default: 5)
  ABMIND_HOOK_RECALL_MAX_CHARS  max output chars (default: 2000)`,
  flags: [],
  handler: async () => {
    ensureHooksDir();
    if (hooksDisabled()) { process.exit(0); }

    try {
      const payload = await readStdinJson<PromptSubmitPayload>();
      const prompt = payload?.prompt?.trim();
      if (!prompt) { process.exit(0); }

      // Write sidecar FIRST so even a recall failure doesn't drop the prompt for the stop hook
      try {
        writeFileSync(hookSidecarPath(), prompt, "utf-8");
      } catch (err) {
        logHookError("recall:sidecar", err);
      }

      const limit = Math.max(1, Math.min(50, Number(process.env.ABMIND_HOOK_RECALL_LIMIT ?? DEFAULT_LIMIT)));
      const maxChars = Math.max(100, Number(process.env.ABMIND_HOOK_RECALL_MAX_CHARS ?? DEFAULT_MAX_CHARS));

      const client = await getMemoryClient(false);
      try {
        // #1928 M4 — one common fast core for both transports. The verbatim
        // prompt rides as the raw turn; the owner packet text is delivered
        // intact with no token preparation, score floors, or local clipping.
        const sessionKey = hookSidecarKey();
        const principal = requirePrimaryUserId();
        const capacity = {
          maxItems: limit,
          maxOutputBytes: Math.max(64, maxChars - HOOK_WRAPPER_RESERVE_BYTES),
        };
        let packet: OwnedRecallPacket;
        if (isClient(client)) {
          packet = await client.privateMemory.recall({
            contract: OWNED_RECALL_CONTRACT,
            profile: "recall_fast",
            intent: "automatic",
            identity: { principal, conversation: sessionKey, execution: sessionKey, host: "abmind-cli-hooks" },
            rawTurn: prompt!,
            capacity,
          });
        } else {
          packet = await client.recall({
            contract: OWNED_RECALL_CONTRACT,
            profile: "recall_fast",
            intent: "automatic",
            identity: { principal, conversation: sessionKey, execution: sessionKey, host: "abmind-cli-hooks" },
            rawTurn: prompt!,
            capacity,
          });
        }
        if (packet.text) {
          const { resolveHookFormat, writeHookOutput } = await import("./hook-output.js");
          writeHookOutput(packet.text.endsWith("\n") ? packet.text : packet.text + "\n", resolveHookFormat());
        }
      } finally {
        closeClient(client);
      }
    } catch (err) {
      logHookError("recall", err);
    }

    process.exit(0);
  },
});
