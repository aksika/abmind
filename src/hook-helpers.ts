/**
 * Shared helpers for Kiro hook subcommands (#344).
 *
 * Hook subcommands must NEVER block the user's chat turn. On any unexpected
 * failure, they write to the error log and exit 0 with empty stdout. The
 * error log is surfaced via `abmind hook doctor` and `abmind status`.
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { abmindHooksDir, hookErrorLogPath } from "./mem-paths.js";
import { stableKeyDigest } from "./stable-key.js";

const DEFAULT_HOOK_WAKEUP_MAX_CHARS = 5000;

/** Append a timestamped entry to the hook error log. Never throws. */
export function logHookError(hookName: string, err: unknown): void {
  try {
    const ts = new Date().toISOString();
    const msg = err instanceof Error ? err.message : String(err);
    const line = `${ts} [${hookName}] ${msg}\n`;
    mkdirSync(dirname(hookErrorLogPath()), { recursive: true });
    appendFileSync(hookErrorLogPath(), line);
  } catch {
    // If even the error log write fails, silently give up — don't block the hook.
  }
}

/** Ensure the hooks dir exists. Never throws. */
export function ensureHooksDir(): void {
  try {
    mkdirSync(abmindHooksDir(), { recursive: true });
  } catch {
    // Ignore — individual writers will surface their own errors if needed.
  }
}

/** Read and parse JSON from stdin. Returns null on any error. */
export async function readStdinJson<T = unknown>(): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    let buf = "";
    process.stdin.setEncoding("utf-8");
    process.stdin.on("data", (chunk) => { buf += chunk; });
    process.stdin.on("end", () => {
      if (!buf.trim()) { resolve(null); return; }
      try { resolve(JSON.parse(buf) as T); }
      catch { resolve(null); }
    });
    process.stdin.on("error", () => resolve(null));
    // If stdin closed already with no data, resolve null after tick
    setTimeout(() => {
      if (!buf) resolve(null);
    }, 100);
  });
}

/** Whether hooks are globally disabled via env var. */
export function hooksDisabled(): boolean {
  const v = process.env.ABMIND_HOOKS_DISABLED?.toLowerCase().trim();
  return v === "true" || v === "1" || v === "yes";
}

/** Trim a host payload string; absent or non-string values become "". */
export function readHookString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * #1981 — the wake-up body budget keeps the historical normalization: an
 * unset, empty/whitespace, or non-finite value uses the 5,000-character
 * default; a finite value becomes a whole number of at least one character.
 */
export function normalizeWakeupMaxChars(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_HOOK_WAKEUP_MAX_CHARS;
  const value = Number(raw);
  if (!Number.isFinite(value)) return DEFAULT_HOOK_WAKEUP_MAX_CHARS;
  return Math.max(1, Math.floor(value));
}

/**
 * #1981 — stable per-turn lifecycle idempotency key. Derived from the
 * principal, conversation, and host turn id, never a timestamp, so a fresh CLI
 * retry after a lost response replays the ledger result instead of duplicating
 * the turn. Fits the protocol's 128-character idempotency-key limit.
 */
export function hookCompletionIdempotencyKey(
  principalId: string,
  sessionId: string,
  turnId: string,
): string {
  return `cli-hook-${stableKeyDigest(["cli-hook", principalId, sessionId, turnId])}`;
}
