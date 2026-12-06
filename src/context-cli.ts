/**
 * context-cli.ts — shared runtime-failure diagnostics for the model-bound CLI
 * commands that read through the daemon (`abmind bundle` / `abmind wake-up`,
 * #1978) and the daemon-backed hooks (#1981). These commands must keep stdout
 * empty on failure, so they cannot rely on the raw CLI runner's JSON-on-stdout
 * error envelope.
 */

import { AbmindClientError } from "./abmind-client.js";

export type ContextCommandName = "bundle" | "wake-up" | "hook-wakeup" | "hook-store";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * A hook's absolute deadline elapsed while negotiating or reading/writing
 * through the daemon. The caller must discard any partial result.
 */
export class ContextDeadlineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContextDeadlineError";
  }
}

/**
 * Run an operation under one absolute deadline. The operation receives an
 * `expired()` probe so a setup step that resolves after the deadline can
 * clean up its late resource and refuse to publish. The timer is cleared on
 * every path; a late rejection is consumed by Promise.race's settled handler.
 */
export async function runWithContextDeadline<T>(
  timeoutMs: number,
  operation: (deadline: { expired: () => boolean }) => Promise<T>,
): Promise<T> {
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    const handle = setTimeout(() => {
      expired = true;
      reject(new ContextDeadlineError(`timed out after ${timeoutMs}ms waiting for the daemon`));
    }, Math.max(1, timeoutMs));
    handle.unref();
    timer = handle;
  });
  try {
    return await Promise.race([operation({ expired: () => expired }), deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Daemon request failure. An older daemon rejects the new projection fields
 * with its legacy unknown-field validation error; that is a version mismatch,
 * not a malformed user request, so advise matching versions instead of
 * echoing a confusing schema error.
 */
export function formatContextCommandError(command: ContextCommandName, err: unknown): string {
  const prefix = `[abmind ${command}]`;
  if (err instanceof AbmindClientError) {
    if (err.code === "unsupported_method"
      || (err.code === "validation_error" && /unknown field:/i.test(err.message))) {
      return `${prefix} the running daemon does not support this request; ` +
        "match CLI and daemon versions (abmind update), then restart the daemon.";
    }
    return `${prefix} ${err.message}`;
  }
  return `${prefix} ${errorMessage(err)}`;
}

/** Daemon connection failure before any request is sent. */
export function formatContextDaemonError(command: ContextCommandName, err: unknown): string {
  const reason = errorMessage(err);
  if (/Could not connect to daemon|ECONNREFUSED|ENOENT/.test(reason)) {
    return `[abmind ${command}] abmind daemon is not running. Start it with: abmind start\n  (${reason})`;
  }
  return `[abmind ${command}] cannot use the abmind daemon: ${reason}`;
}

/** Actionable version-matching guidance when a negotiated feature is absent. */
export function formatContextFeatureError(command: ContextCommandName, requirement: string): string {
  return `[abmind ${command}] the running daemon does not advertise ${requirement}; ` +
    "match CLI and daemon versions (abmind update), then restart the daemon.";
}
