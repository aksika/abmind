/** Standalone paths for abmind. */

import { resolve } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { stableKeyDigest } from "./stable-key.js";

export function abmindHome(): string {
  const raw = process.env.ABMIND_HOME ?? resolve(homedir(), ".abmind");
  return raw.startsWith("~") ? resolve(homedir(), raw.slice(1).replace(/^[/\\]/, "")) : raw;
}

/** Directory for Kiro hook sidecar files + error logs (#344). */
export function abmindHooksDir(): string {
  return resolve(abmindHome(), "hooks");
}

/** Path for extraction pending marker (#366). */
export function extractionPendingPath(): string {
  return resolve(abmindHooksDir(), "extraction-pending.marker");
}

/** Path for extraction failure counter (#366). */
export function extractionFailuresPath(): string {
  return resolve(abmindHooksDir(), "extraction-failures.json");
}

/** Path for the hook error log (errors from wakeup/recall/store hooks). */
export function hookErrorLogPath(): string {
  return resolve(abmindHooksDir(), "errors.log");
}

/**
 * Derive a stable sidecar key for the current Kiro session.
 * Preferred: KIRO_SESSION_ID env var (set by Kiro CLI, stable across all hooks
 * in one session). Fallback: hash of cwd+date (coarse; collides only on same
 * directory + same day + missing env var). Last resort: constant string.
 */
export function hookSidecarKey(): string {
  const kiroId = process.env.KIRO_SESSION_ID?.trim();
  if (kiroId) return kiroId;
  const cwd = process.cwd();
  const date = new Date().toISOString().slice(0, 10);
  return "fallback-" + createHash("sha256").update(cwd + date).digest("hex").slice(0, 16);
}

/** Path to the sidecar file holding the most recent user prompt for this session. */
export function hookSidecarPath(): string {
  return hookPromptSidecarPath(hookSidecarKey());
}

/** Prompt sidecar path for an explicit sidecar key. */
export function hookPromptSidecarPath(sidecarKey: string): string {
  return resolve(abmindHooksDir(), `last-prompt-${sidecarKey}.txt`);
}

/** Tool-summary sidecar path for an explicit sidecar key. */
export function hookToolsSidecarPath(sidecarKey: string): string {
  return resolve(abmindHooksDir(), `tools-${sidecarKey}.sidecar`);
}

/**
 * #1981 — per-turn sidecar key for hosts that expose both the conversation
 * and the host turn id. The filename-safe digest keeps concurrent sessions in
 * the same working directory apart and never uses a timestamp, so a retry of
 * the same turn resolves to the same pair.
 */
export function hookTurnSidecarKey(sessionId: string, turnId: string): string {
  return `turn-${stableKeyDigest(["turn", sessionId, turnId], 32)}`;
}

export function hookTurnPromptSidecarPath(sessionId: string, turnId: string): string {
  return hookPromptSidecarPath(hookTurnSidecarKey(sessionId, turnId));
}

export function hookTurnToolsSidecarPath(sessionId: string, turnId: string): string {
  return hookToolsSidecarPath(hookTurnSidecarKey(sessionId, turnId));
}
