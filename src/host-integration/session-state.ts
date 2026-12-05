/**
 * host-integration/session-state.ts — volatile per-session lifecycle state.
 *
 * The daemon builds one store and shares it across every lifecycle call. It
 * holds only in-memory facts that cannot be derived from durable memory:
 * per-turn tool summaries reported by hosts that cannot keep state between
 * hooks, and the sleep marker a session last observed. Nothing here is
 * persisted; a daemon restart loses pending summaries and at most one
 * post-sleep refresh.
 *
 * Bounds are deliberate: sessions expire after idle, executions per session
 * and summaries per execution are capped, and every summary is bounded and
 * redacted before it is held.
 */

import { redactSecrets } from "../redact-secrets.js";
import type { ExecutionIdentity, ToolSummary } from "./types.js";

/** #1980: a memory_correct held until the owner's turn completes. */
export interface PendingCorrection {
  ref: string;
  action: "correct" | "scope" | "close";
  text?: string;
  scope?: Record<string, unknown>;
  outcome?: string;
}

/** One durable/episode ref delivered to an execution (#1820). */
export interface DeliveredRef {
  readonly layer: "durable" | "episode";
  readonly recordId: number;
  /** Current source version at delivery (durable revision). */
  readonly version: string;
}

/** One execution's pending summaries and corrections, insertion-ordered. */
interface PendingExecution {
  summaries: ToolSummary[];
  corrections: PendingCorrection[];
  /** #1820: delivered refs deduped by layer/id; latest version wins. */
  delivered: Map<string, DeliveredRef>;
  /** #1820: usage events already counted in this execution. */
  usageClaims: Set<string>;
}

interface SessionRecord {
  marker: number | null;
  lastAccess: number;
  executions: Map<string, PendingExecution>;
}

export interface HostSessionStateOptions {
  /** Injectable clock; defaults to Date.now. */
  readonly now?: () => number;
  /** A session with no lifecycle call for this long is discarded. */
  readonly idleMs?: number;
  readonly maxSessions?: number;
  readonly maxExecutionsPerSession?: number;
  readonly maxSummariesPerExecution?: number;
  readonly maxSummaryBytes?: number;
  readonly maxCorrectionsPerExecution?: number;
}

export const HOST_SESSION_IDLE_MS = 30 * 60_000;
export const HOST_SESSION_MAX_SESSIONS = 512;
export const HOST_SESSION_MAX_EXECUTIONS = 64;
export const HOST_SESSION_MAX_SUMMARIES = 32;
export const HOST_SESSION_MAX_SUMMARY_BYTES = 1024;
export const HOST_SESSION_MAX_CORRECTIONS = 8;

const SESSION_SEPARATOR = "\u0000";

function sessionKey(identity: ExecutionIdentity): string {
  return `${identity.principalId}${SESSION_SEPARATOR}${identity.host}${SESSION_SEPARATOR}${identity.conversationId}`;
}

export class HostSessionStateStore {
  private readonly now: () => number;
  private readonly idleMs: number;
  private readonly maxSessions: number;
  private readonly maxExecutionsPerSession: number;
  private readonly maxSummariesPerExecution: number;
  private readonly maxSummaryBytes: number;
  private readonly maxCorrectionsPerExecution: number;
  private readonly sessions = new Map<string, SessionRecord>();

  constructor(options: HostSessionStateOptions = {}) {
    this.now = options.now ?? Date.now;
    this.idleMs = options.idleMs ?? HOST_SESSION_IDLE_MS;
    this.maxSessions = options.maxSessions ?? HOST_SESSION_MAX_SESSIONS;
    this.maxExecutionsPerSession = options.maxExecutionsPerSession ?? HOST_SESSION_MAX_EXECUTIONS;
    this.maxSummariesPerExecution = options.maxSummariesPerExecution ?? HOST_SESSION_MAX_SUMMARIES;
    this.maxSummaryBytes = options.maxSummaryBytes ?? HOST_SESSION_MAX_SUMMARY_BYTES;
    this.maxCorrectionsPerExecution = options.maxCorrectionsPerExecution ?? HOST_SESSION_MAX_CORRECTIONS;
  }

  /** Read without creating. Expired sessions are never returned. */
  peek(identity: ExecutionIdentity): { marker: number | null } | undefined {
    this.expire();
    const record = this.sessions.get(sessionKey(identity));
    if (!record) return undefined;
    record.lastAccess = this.now();
    return { marker: record.marker };
  }

  /** Read or create a session; returns the current sleep marker. */
  touch(identity: ExecutionIdentity): { marker: number | null } {
    const record = this.recordFor(identity);
    record.lastAccess = this.now();
    return { marker: record.marker };
  }

  setMarker(identity: ExecutionIdentity, marker: number | null): void {
    const record = this.recordFor(identity);
    record.marker = marker;
    record.lastAccess = this.now();
  }

  /** Advance the marker only when the stored value is older. */
  advanceMarker(identity: ExecutionIdentity, marker: number): void {
    const record = this.recordFor(identity);
    if (record.marker === null || marker > record.marker) record.marker = marker;
    record.lastAccess = this.now();
  }

  /** Hold one bounded, redacted tool summary for an execution. */
  holdToolSummary(
    identity: ExecutionIdentity,
    executionId: string,
    summary: ToolSummary,
  ): { held: boolean; count: number } {
    const record = this.recordFor(identity);
    record.lastAccess = this.now();
    let execution = record.executions.get(executionId);
    if (!execution) {
      if (record.executions.size >= this.maxExecutionsPerSession) {
        const oldest = record.executions.keys().next();
        if (!oldest.done) record.executions.delete(oldest.value);
      }
      execution = { summaries: [], corrections: [], delivered: new Map(), usageClaims: new Set() };
      record.executions.set(executionId, execution);
    }
    if (execution.summaries.length >= this.maxSummariesPerExecution) {
      return { held: false, count: execution.summaries.length };
    }
    const bounded: ToolSummary = {
      tool: summary.tool.slice(0, 128),
      outcome: redactSecrets(summary.outcome).slice(0, this.maxSummaryBytes),
      status: summary.status,
    };
    if (!bounded.tool || !bounded.outcome) {
      return { held: false, count: execution.summaries.length };
    }
    execution.summaries.push(bounded);
    return { held: true, count: execution.summaries.length };
  }

  /** Copy and remove the held summaries for one execution. */
  takeToolSummaries(identity: ExecutionIdentity, executionId: string): ToolSummary[] {
    const record = this.recordFor(identity);
    record.lastAccess = this.now();
    const execution = record.executions.get(executionId);
    if (!execution) return [];
    const summaries = [...execution.summaries];
    execution.summaries = [];
    if (execution.corrections.length === 0 && execution.delivered.size === 0) record.executions.delete(executionId);
    return summaries;
  }

  /** Hold one pending correction for an execution. */
  holdCorrection(
    identity: ExecutionIdentity,
    executionId: string,
    correction: PendingCorrection,
  ): { held: boolean; count: number } {
    const record = this.recordFor(identity);
    record.lastAccess = this.now();
    let execution = record.executions.get(executionId);
    if (!execution) {
      if (record.executions.size >= this.maxExecutionsPerSession) {
        const oldest = record.executions.keys().next();
        if (!oldest.done) record.executions.delete(oldest.value);
      }
      execution = { summaries: [], corrections: [], delivered: new Map(), usageClaims: new Set() };
      record.executions.set(executionId, execution);
    }
    if (execution.corrections.length >= this.maxCorrectionsPerExecution) {
      return { held: false, count: execution.corrections.length };
    }
    execution.corrections.push(correction);
    return { held: true, count: execution.corrections.length };
  }

  /** Copy and remove pending corrections for one execution. */
  takeCorrections(identity: ExecutionIdentity, executionId: string): PendingCorrection[] {
    const record = this.recordFor(identity);
    record.lastAccess = this.now();
    const execution = record.executions.get(executionId);
    if (!execution) return [];
    const corrections = [...execution.corrections];
    execution.corrections = [];
    if (execution.summaries.length === 0 && execution.delivered.size === 0) record.executions.delete(executionId);
    return corrections;
  }

  /** Remember the final packet's delivered refs for citation checks. Returns
   *  only refs not already delivered to this execution, so counters are
   *  written once per execution. */
  recordDeliveries(identity: ExecutionIdentity, executionId: string, refs: readonly DeliveredRef[]): DeliveredRef[] {
    if (!executionId || refs.length === 0) return [];
    const record = this.recordFor(identity);
    record.lastAccess = this.now();
    let execution = record.executions.get(executionId);
    if (!execution) {
      if (record.executions.size >= this.maxExecutionsPerSession) {
        const oldest = record.executions.keys().next();
        if (!oldest.done) record.executions.delete(oldest.value);
      }
      execution = { summaries: [], corrections: [], delivered: new Map(), usageClaims: new Set() };
      record.executions.set(executionId, execution);
    }
    const fresh: DeliveredRef[] = [];
    for (const ref of refs.slice(0, 256)) {
      const key = `${ref.layer}:${ref.recordId}`;
      if (!execution.delivered.has(key)) fresh.push(ref);
      // A later delivery of the same source in one execution keeps the
      // latest version; citation checks revalidate against it at completion.
      execution.delivered.set(key, ref);
    }
    return fresh;
  }

  /** Copy the execution's delivered refs; never creates state on a read. */
  listDeliveries(identity: ExecutionIdentity, executionId: string): DeliveredRef[] {
    const record = this.sessions.get(sessionKey(identity));
    if (!record) return [];
    const execution = record.executions.get(executionId);
    return execution ? [...execution.delivered.values()] : [];
  }

  /** Claim one usage event. Returns true only for the first claim, making
   *  completion/reaction replays idempotent within the execution. */
  claimUsage(identity: ExecutionIdentity, executionId: string, key: string): boolean {
    const record = this.recordFor(identity);
    record.lastAccess = this.now();
    let execution = record.executions.get(executionId);
    if (!execution) {
      if (record.executions.size >= this.maxExecutionsPerSession) {
        const oldest = record.executions.keys().next();
        if (!oldest.done) record.executions.delete(oldest.value);
      }
      execution = { summaries: [], corrections: [], delivered: new Map(), usageClaims: new Set() };
      record.executions.set(executionId, execution);
    }
    if (execution.usageClaims.has(key)) return false;
    if (execution.usageClaims.size >= 1024) {
      const oldest = execution.usageClaims.values().next();
      if (!oldest.done) execution.usageClaims.delete(oldest.value);
    }
    execution.usageClaims.add(key);
    return true;
  }

  /** Drop every held summary/correction for one execution without returning them. */
  discardExecution(identity: ExecutionIdentity, executionId: string): number {
    const record = this.recordFor(identity);
    record.lastAccess = this.now();
    const execution = record.executions.get(executionId);
    if (!execution) return 0;
    record.executions.delete(executionId);
    return execution.summaries.length + execution.corrections.length;
  }

  /** Release all state for a session; returns discarded summary count. */
  endSession(identity: ExecutionIdentity): number {
    this.expire();
    const key = sessionKey(identity);
    const record = this.sessions.get(key);
    if (!record) return 0;
    this.sessions.delete(key);
    let discarded = 0;
    for (const execution of record.executions.values()) {
      discarded += execution.summaries.length + execution.corrections.length;
    }
    return discarded;
  }

  /** Number of live sessions, for tests and bounded diagnostics. */
  size(): number {
    this.expire();
    return this.sessions.size;
  }

  private recordFor(identity: ExecutionIdentity): SessionRecord {
    this.expire();
    const key = sessionKey(identity);
    const existing = this.sessions.get(key);
    if (existing) {
      // Re-insert to keep Map order aligned with last access (LRU eviction).
      this.sessions.delete(key);
      this.sessions.set(key, existing);
      return existing;
    }
    const created: SessionRecord = { marker: null, lastAccess: this.now(), executions: new Map() };
    this.sessions.set(key, created);
    while (this.sessions.size > this.maxSessions) {
      const oldest = this.sessions.keys().next();
      if (oldest.done) break;
      this.sessions.delete(oldest.value);
    }
    return created;
  }

  private expire(): void {
    const cutoff = this.now() - this.idleMs;
    for (const [key, record] of this.sessions) {
      if (record.lastAccess < cutoff) this.sessions.delete(key);
    }
  }
}
