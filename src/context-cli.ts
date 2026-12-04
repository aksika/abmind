/**
 * context-cli.ts — shared runtime-failure diagnostics for the model-bound CLI
 * commands that read through the daemon (`abmind bundle` / `abmind wake-up`,
 * #1978). These commands must keep stdout empty on failure, so they cannot
 * rely on the raw CLI runner's JSON-on-stdout error envelope.
 */

import { AbmindClientError } from "./abmind-client.js";

export type ContextCommandName = "bundle" | "wake-up";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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
