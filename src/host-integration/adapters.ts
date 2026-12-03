/**
 * Shared host-adapter helpers: execution identity, idempotency keys and the
 * owner-file context version a long-running host holds between turns.
 *
 * Harnesses translate their own lifecycle into these shapes; memory behavior
 * stays behind the host lifecycle entry points.
 */

import type { ExecutionIdentity, SessionPurpose } from "./types.js";

export interface HostIdentityInput {
  readonly host: string;
  readonly principalId: string;
  readonly conversationId: string;
  readonly executionId: string;
  readonly origin: string;
  readonly purpose: SessionPurpose;
  readonly generation?: number;
  readonly parentExecutionId?: string;
}

/** Build the identity every lifecycle and tool call carries. */
export function buildHostIdentity(input: HostIdentityInput): ExecutionIdentity {
  return {
    principalId: input.principalId,
    conversationId: input.conversationId,
    executionId: input.executionId,
    ...(input.parentExecutionId !== undefined ? { parentExecutionId: input.parentExecutionId } : {}),
    ...(input.generation !== undefined ? { generation: input.generation } : {}),
    purpose: input.purpose,
    host: input.host,
    origin: input.origin,
    automaticWriteOwner: input.principalId,
  };
}

/** Idempotency key for one lifecycle operation in one execution. */
export function hostOperationKey(executionId: string, operation: string): string {
  return `${executionId}:${operation}`;
}

/**
 * The owner-file version a host placed. A host updates it from startSession
 * blocks and prepareTurn refreshes, then passes it back on every turn so a
 * completed sleep is detected across idle gaps, restarts and resumes.
 */
export class ContextVersionHolder {
  private readonly versions = new Map<string, string>();

  get(sessionId: string): string | undefined {
    return this.versions.get(sessionId);
  }

  set(sessionId: string, version: string | undefined): void {
    if (version === undefined) return;
    this.versions.set(sessionId, version);
  }

  clear(sessionId: string): void {
    this.versions.delete(sessionId);
  }
}
