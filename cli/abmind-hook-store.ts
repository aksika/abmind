#!/usr/bin/env node
/**
 * abmind hook store — Stop hook for Claude Code, Codex, and Kiro.
 *
 * Reads JSON from stdin. For Claude Code and Codex the exact payload
 * `session_id` and host turn id (`prompt_id` or `turn_id`) select the sidecar
 * pair written by the recall and post-tool hooks. Kiro/Gemini keep the legacy
 * session-scoped sidecar path.
 *
 * The turn is recorded through the running daemon's owner-checked lifecycle
 * RPC. Exit 0 unconditionally and never write to stdout: Claude Code and Codex
 * show Stop-hook stdout to the user. Sidecars are cleared only on a complete
 * capture; every refusal, timeout, partial capture, or lost response preserves
 * them for `abmind hook-doctor`.
 */

import { runCliRaw } from "../src/cli-runner-raw.js";
import type { AbmindClient } from "../src/abmind-client.js";
import { AbmindClientError } from "../src/abmind-client.js";
import { createLocalClient } from "../src/backend-factory.js";
import type { CompleteTurnResult } from "../src/host-integration/types.js";
import { requirePrimaryUserId, PrimaryIdentityError } from "../src/user-utils.js";
import { setStderrPolicy } from "../src/mem-logger.js";
import {
  hooksDisabled,
  logHookError,
  readStdinJson,
  ensureHooksDir,
  hookCompletionIdempotencyKey,
  readHookString,
} from "../src/hook-helpers.js";
import {
  hookSidecarKey,
  hookSidecarPath,
  hookTurnPromptSidecarPath,
  hookTurnToolsSidecarPath,
  hookToolsSidecarPath,
} from "../src/mem-paths.js";
import {
  ContextDeadlineError,
  formatContextCommandError,
  formatContextDaemonError,
  formatContextFeatureError,
  runWithContextDeadline,
} from "../src/context-cli.js";
import {
  CLI_HOOK_COMPLETION_CONTRACT,
  CLI_HOOK_COMPLETION_FEATURE,
  CLI_HOOK_HOST,
} from "../src/abmind-protocol.js";
import { readFileSync, unlinkSync, existsSync } from "node:fs";

const STORE_DEADLINE_MS = 3_000;

interface StopPayload {
  hook_event_name?: string;
  cwd?: string;
  session_id?: string;
  prompt_id?: string;
  turn_id?: string;
  last_assistant_message?: string;
  assistant_response?: string;
}

class UnsupportedDaemonError extends Error {
  constructor() {
    super("owner-checked CLI-hook completion is not advertised");
    this.name = "UnsupportedDaemonError";
  }
}

function readSidecar(path: string): string | undefined {
  try { return readFileSync(path, "utf-8").trim(); }
  catch (err) { logHookError("store:sidecar-read", err); return undefined; }
}

function buildAssistantContent(reply: string, tools: string | undefined): string | undefined {
  const toolsBlock = tools ? `[tools used]\n${tools}` : "";
  if (reply) return toolsBlock ? `${reply}\n\n${toolsBlock}` : reply;
  return toolsBlock || undefined;
}

function clearPair(promptPath: string, toolsPath: string): void {
  for (const path of [promptPath, toolsPath]) {
    if (!existsSync(path)) continue;
    try { unlinkSync(path); }
    catch (err) { logHookError("store:sidecar-unlink", err); }
  }
}

function diagnosticText(result: CompleteTurnResult): string {
  const diagnostics = result.status === "recorded" || result.status === "skipped"
    ? result.diagnostics
    : [result.diagnostic];
  if (!diagnostics || diagnostics.length === 0) return "";
  return ` (${diagnostics.map((diagnostic) => `${diagnostic.code}: ${diagnostic.message}`).join("; ")})`;
}

function handleStoreResult(result: CompleteTurnResult, promptPath: string, toolsPath: string): void {
  switch (result.status) {
    case "recorded":
      if (result.rejected === undefined) {
        // The feature was advertised but the response omitted the additive
        // count: treat the capture as unknown and keep the pair for inspection.
        logHookError("store", "daemon recorded the turn without a rejected count; sidecars preserved; match CLI and daemon versions");
        return;
      }
      if (result.rejected !== 0) {
        logHookError("store",
          `partial capture: ${result.rejected} submitted message(s) rejected, ${result.messageIds.length} recorded; sidecars preserved${diagnosticText(result)}`);
        return;
      }
      if (result.diagnostics && result.diagnostics.length > 0) {
        logHookError("store", `capture recorded with diagnostics${diagnosticText(result)}`);
      }
      clearPair(promptPath, toolsPath);
      return;
    case "skipped":
      logHookError("store", `capture skipped: ${result.reason}${diagnosticText(result)}`);
      return;
    case "failed":
      logHookError("store", `capture failed: ${result.diagnostic.code}: ${result.diagnostic.message}`);
      return;
  }
}

function formatStoreHookError(err: unknown): string {
  if (err instanceof ContextDeadlineError) return `[abmind hook-store] ${err.message}`;
  if (err instanceof UnsupportedDaemonError) {
    return formatContextFeatureError("hook-store", "the owner-checked CLI-hook completion contract");
  }
  if (err instanceof AbmindClientError) return formatContextCommandError("hook-store", err);
  if (err instanceof PrimaryIdentityError) return `[abmind hook-store] ${err.message}`;
  return formatContextDaemonError("hook-store", err);
}

await runCliRaw(import.meta.url, {
  name: "abmind-hook-store",
  help: `Usage:
  abmind hook store

Stop hook for Claude Code, Codex, and Kiro. Reads hook event JSON from stdin,
records the turn through the running abmind daemon, and writes nothing to
stdout. Exits 0 unconditionally.

Env var: ABMIND_HOOKS_DISABLED=true disables all hooks.`,
  flags: [],
  errorOutput: "stderr",
  handler: async () => {
    setStderrPolicy("file");
    ensureHooksDir();
    if (hooksDisabled()) { process.exit(0); }

    try {
      const payload = await readStdinJson<StopPayload>();
      const sessionId = readHookString(payload?.session_id);
      const turnId = readHookString(payload?.prompt_id) || readHookString(payload?.turn_id);
      const hasHostTurnFields = sessionId !== "" || turnId !== ""
        || payload?.last_assistant_message !== undefined;
      const reply = readHookString(payload?.last_assistant_message)
        || readHookString(payload?.assistant_response);

      let promptPath: string;
      let toolsPath: string;
      let conversationId: string;
      let executionId: string;

      if (hasHostTurnFields) {
        if (!sessionId) {
          logHookError("store", "Stop payload has no session_id; capture skipped");
          return;
        }
        if (!turnId) {
          logHookError("store", "Stop payload has no prompt_id/turn_id; capture skipped");
          return;
        }
        promptPath = hookTurnPromptSidecarPath(sessionId, turnId);
        toolsPath = hookTurnToolsSidecarPath(sessionId, turnId);
        conversationId = sessionId;
        executionId = turnId;
        if (!existsSync(promptPath)) {
          logHookError("store", `no matching prompt sidecar for session ${sessionId} turn ${turnId}; capture skipped`);
          return;
        }
      } else {
        const key = hookSidecarKey();
        promptPath = hookSidecarPath();
        toolsPath = hookToolsSidecarPath(key);
        conversationId = key;
        executionId = key;
      }

      const userPrompt = existsSync(promptPath) ? readSidecar(promptPath) : undefined;
      if (hasHostTurnFields && !userPrompt) {
        logHookError("store", "matching prompt sidecar is empty or unreadable; capture skipped");
        return;
      }
      const toolsExist = existsSync(toolsPath);
      const tools = toolsExist ? readSidecar(toolsPath) : undefined;
      if (toolsExist && tools === undefined) return;
      if (hasHostTurnFields && !reply) {
        logHookError("store", "Stop payload carried no assistant reply; capturing the matched prompt and available tools");
      }
      const assistantContent = buildAssistantContent(reply, tools);
      if (!userPrompt && !assistantContent) {
        logHookError("store", "Stop payload carried no prompt sidecar or assistant content; capture skipped");
        return;
      }

      const principalId = requirePrimaryUserId();
      const idempotencyKey = hasHostTurnFields
        ? hookCompletionIdempotencyKey(principalId, conversationId, executionId)
        : undefined;
      let client: AbmindClient | undefined;

      try {
        const result = await runWithContextDeadline(STORE_DEADLINE_MS, async (deadline) => {
          // A fresh hook retry negotiates again and reuses the turn key.
          // This attempt must only submit on the socket it negotiated.
          const c = await createLocalClient(undefined, { reconnect: false });
          if (deadline.expired()) {
            await c.close().catch(() => {});
            throw new ContextDeadlineError(`timed out after ${STORE_DEADLINE_MS}ms waiting for the daemon`);
          }
          client = c;

          if (c.capabilities?.features?.[CLI_HOOK_COMPLETION_FEATURE] !== CLI_HOOK_COMPLETION_CONTRACT) {
            throw new UnsupportedDaemonError();
          }

          return await c.lifecycle.completeTurn({
            identity: {
              principalId,
              conversationId,
              executionId,
              host: CLI_HOOK_HOST,
              origin: "interactive",
              automaticWriteOwner: principalId,
            },
            ...(userPrompt ? { user: { content: userPrompt } } : {}),
            ...(assistantContent ? { assistant: { content: assistantContent } } : {}),
          }, idempotencyKey);
        });

        handleStoreResult(result, promptPath, toolsPath);
      } finally {
        if (client) {
          try { await client.close(); }
          catch (err) { logHookError("store:close", err); }
        }
      }
    } catch (err) {
      logHookError("store", formatStoreHookError(err));
    }

    process.exit(0);
  },
});
