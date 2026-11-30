/**
 * memory-action-store.ts — #1925 generic, kind-tagged open-loop store.
 *
 * Owns `memory_actions` and `memory_action_refs`: owner-scoped compare-and-swap
 * transitions with outcomes returned as data, creation caps, exact-text dedupe,
 * and a code-side kind registry. v1 ships the `intention` kind; unknown kinds
 * are refused here so schema freedom never becomes runtime freedom.
 *
 * Every statement predicates on `user_id`; possession of a row id is not
 * authority and an owner mismatch is indistinguishable from not found.
 * Terminal rows are never offered or mutated again.
 */

import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { isForgetBlocked } from "./personal-forget.js";
import { requirePersonalRoute } from "./personal-readiness.js";
import { redactSecrets } from "./redact-secrets.js";

export type MemoryActionState =
  | "open" | "eligible" | "offered" | "resolved" | "dismissed" | "superseded";

export type MemoryActionAuthority =
  | "user_statement" | "confirmed_decision" | "agent_proposal" | "inference";

export type MemoryActionRefKind = "raw" | "episode" | "durable";
export type MemoryActionRefRole = "source" | "evidence";

export interface MemoryActionRefInput {
  readonly kind: MemoryActionRefKind;
  readonly id: number;
}

export interface MemoryActionRef {
  readonly kind: MemoryActionRefKind;
  readonly id: number;
  readonly role: MemoryActionRefRole;
}

export interface MemoryActionProjection {
  readonly id: string;
  readonly kind: string;
  readonly state: MemoryActionState;
  readonly authority: MemoryActionAuthority;
  readonly text: string;
  readonly condition: string | null;
  readonly rationale: string | null;
  readonly eligibleReason: string | null;
  readonly offerCount: number;
  readonly deliveryKey: string | null;
  readonly supersededBy: string | null;
  readonly closeReason: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly checkedAt: number | null;
  readonly eligibleAt: number | null;
  readonly offeredAt: number | null;
  readonly closedAt: number | null;
}

interface MemoryActionDbRow {
  id: string;
  user_id: string;
  kind: string;
  state: MemoryActionState;
  authority: MemoryActionAuthority;
  text: string;
  condition: string | null;
  rationale: string | null;
  eligible_reason: string | null;
  offer_count: number;
  delivery_key: string | null;
  superseded_by: string | null;
  close_reason: string | null;
  created_at: number;
  updated_at: number;
  checked_at: number | null;
  eligible_at: number | null;
  offered_at: number | null;
  closed_at: number | null;
}

export interface MemoryActionKindRules {
  readonly allowedAuthorities: ReadonlySet<MemoryActionAuthority>;
  readonly conditionRequired: boolean;
  readonly offerable: boolean;
}

/** v1 kind registry. Unknown kinds are refused at the store boundary. */
export const MEMORY_ACTION_KINDS: Readonly<Record<string, MemoryActionKindRules>> = Object.freeze({
  intention: Object.freeze({
    allowedAuthorities: new Set<MemoryActionAuthority>(["user_statement", "confirmed_decision"]),
    conditionRequired: true,
    offerable: true,
  }),
});

export const MEMORY_ACTION_TEXT_MIN_CHARS = 20;
export const MEMORY_ACTION_TEXT_MAX_CHARS = 300;
export const MEMORY_ACTION_RATIONALE_MAX_CHARS = 300;
export const MEMORY_ACTION_ELIGIBLE_REASON_MAX_CHARS = 200;
export const MAX_ACTIONS_OPENED_PER_RUN = 3;
export const MAX_ACTIVE_ACTIONS_PER_OWNER_KIND = 50;
export const MAX_OFFERS_PER_ACTION = 2;
export const ACTIVE_ACTION_LIMIT = 20;
export const RECENTLY_CLOSED_ACTION_LIMIT = 10;
export const RECENTLY_CLOSED_WINDOW_MS = 30 * 24 * 3600_000;
export const ACTION_LIST_DEFAULT_LIMIT = 20;
export const ACTION_LIST_MAX_LIMIT = 50;

export interface MemoryActionStoreOptions {
  readonly now?: () => number;
  readonly idGen?: () => string;
}

export interface OpenMemoryActionInput {
  readonly userId: string;
  readonly kind: string;
  readonly authority: MemoryActionAuthority;
  readonly text: string;
  readonly condition?: string;
  readonly rationale?: string;
  readonly sourceRunId: string;
  readonly sourceStep: string;
  readonly refs: readonly MemoryActionRefInput[];
}

export type OpenMemoryActionResult =
  | { readonly status: "opened"; readonly id: string }
  | { readonly status: "duplicate" }
  | { readonly status: "limit" }
  | { readonly status: "invalid"; readonly reason: string };

export type MemoryActionDismissResult = { readonly status: "dismissed" | "not_found" | "already_terminal" };

export type MemoryActionMutationResult =
  | { readonly status: "applied" }
  | { readonly status: "not_found" }
  | { readonly status: "wrong_state" }
  | { readonly status: "limit" }
  | { readonly status: "duplicate" }
  | { readonly status: "invalid"; readonly reason: string };

export interface OfferedMemoryAction {
  readonly id: string;
  readonly text: string;
  readonly condition: string | null;
  readonly eligibleReason: string | null;
}

export interface SupersedeMemoryActionInput extends Omit<OpenMemoryActionInput, "userId" | "sourceRunId" | "sourceStep"> {
  readonly userId: string;
  readonly sourceRunId: string;
  readonly sourceStep: string;
}

/** Normalized exact-text identity: lowercase, whitespace collapsed, trimmed. */
export function memoryActionDedupeKey(kind: string, text: string): string {
  const normalized = text.trim().toLowerCase().replace(/\s+/g, " ");
  return createHash("sha256").update(`${kind}\u0000${normalized}`, "utf-8").digest("hex");
}

function oneLine(value: string): boolean {
  return !value.includes("\n") && !value.includes("\r");
}

function validBoundedText(value: string, min: number, max: number): boolean {
  return value.length >= min && value.length <= max && oneLine(value) && redactSecrets(value) === value;
}

function toProjection(row: MemoryActionDbRow): MemoryActionProjection {
  return {
    id: row.id,
    kind: row.kind,
    state: row.state,
    authority: row.authority,
    text: row.text,
    condition: row.condition,
    rationale: row.rationale,
    eligibleReason: row.eligible_reason,
    offerCount: row.offer_count,
    deliveryKey: row.delivery_key,
    supersededBy: row.superseded_by,
    closeReason: row.close_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    checkedAt: row.checked_at,
    eligibleAt: row.eligible_at,
    offeredAt: row.offered_at,
    closedAt: row.closed_at,
  };
}

export class MemoryActionStore {
  private readonly db: Database.Database;
  private readonly now: () => number;
  private readonly idGen: () => string;

  constructor(db: Database.Database, options?: MemoryActionStoreOptions) {
    this.db = db;
    this.now = options?.now ?? Date.now;
    this.idGen = options?.idGen ?? randomUUID;
  }

  // ── Creation ──────────────────────────────────────────────────────────────

  open(input: OpenMemoryActionInput): OpenMemoryActionResult {
    return this.db.transaction(() => this.openWithinTransaction(input)).immediate();
  }

  /**
   * Insert one action and its source refs. Caller may already hold a
   * transaction (supersede uses this to keep close+open atomic).
   */
  openWithinTransaction(input: OpenMemoryActionInput): OpenMemoryActionResult {
    const now = this.now();
    this.assertWritable(input.userId);
    const rules = MEMORY_ACTION_KINDS[input.kind];
    if (!rules) return { status: "invalid", reason: "unknown action kind" };
    if (!rules.allowedAuthorities.has(input.authority)) {
      return { status: "invalid", reason: "authority not allowed for this kind" };
    }
    if (!validBoundedText(input.text, MEMORY_ACTION_TEXT_MIN_CHARS, MEMORY_ACTION_TEXT_MAX_CHARS)) {
      return { status: "invalid", reason: "text must be one secret-clean line of 20-300 characters" };
    }
    const condition = input.condition?.trim() ?? "";
    if (rules.conditionRequired && !validBoundedText(condition, MEMORY_ACTION_TEXT_MIN_CHARS, MEMORY_ACTION_TEXT_MAX_CHARS)) {
      return { status: "invalid", reason: "condition must be one secret-clean line of 20-300 characters" };
    }
    if (!rules.conditionRequired && condition.length > 0 && !validBoundedText(condition, 1, MEMORY_ACTION_TEXT_MAX_CHARS)) {
      return { status: "invalid", reason: "condition must be one secret-clean line" };
    }
    const rationale = input.rationale?.trim() ?? null;
    if (rationale !== null && (rationale.length === 0 || rationale.length > MEMORY_ACTION_RATIONALE_MAX_CHARS
      || !oneLine(rationale) || redactSecrets(rationale) !== rationale)) {
      return { status: "invalid", reason: "rationale must be one secret-clean line of at most 300 characters" };
    }

    const openedThisRun = this.db.prepare(
      "SELECT COUNT(*) AS c FROM memory_actions WHERE user_id = ? AND source_run_id = ?",
    ).get(input.userId, input.sourceRunId) as { c: number };
    if (openedThisRun.c >= MAX_ACTIONS_OPENED_PER_RUN) return { status: "limit" };

    const activeCount = this.db.prepare(
      `SELECT COUNT(*) AS c FROM memory_actions
       WHERE user_id = ? AND kind = ? AND state IN ('open','eligible','offered')`,
    ).get(input.userId, input.kind) as { c: number };
    if (activeCount.c >= MAX_ACTIVE_ACTIONS_PER_OWNER_KIND) return { status: "limit" };

    const id = this.idGen();
    try {
      this.db.prepare(
        `INSERT INTO memory_actions
          (id, user_id, kind, state, authority, text, condition, rationale, payload,
           classification, dedupe_key, source_run_id, source_step, created_at, updated_at)
         VALUES (?, ?, ?, 'open', ?, ?, ?, ?, '{}', 1, ?, ?, ?, ?, ?)`,
      ).run(
        id, input.userId, input.kind, input.authority, input.text,
        condition.length > 0 ? condition : null, rationale,
        memoryActionDedupeKey(input.kind, input.text),
        input.sourceRunId, input.sourceStep, now, now,
      );
    } catch (err) {
      // UNIQUE(user_id, kind, dedupe_key) is a deterministic duplicate drop;
      // any other insert failure is a real error, never a silent duplicate.
      if (err instanceof Error && err.message.includes("UNIQUE constraint failed")) {
        return { status: "duplicate" };
      }
      throw err;
    }
    this.insertRefs(input.userId, id, input.refs, "source");
    return { status: "opened", id };
  }

  // ── Lifecycle transitions ────────────────────────────────────────────────

  /** `open -> eligible`. Eligibility only permits one offer; it closes nothing. */
  markEligible(userId: string, id: string, reason: string, refs: readonly MemoryActionRefInput[]): MemoryActionMutationResult {
    const now = this.now();
    return this.transactional(userId, (): MemoryActionMutationResult => {
      if (reason.length === 0 || reason.length > MEMORY_ACTION_ELIGIBLE_REASON_MAX_CHARS
        || !oneLine(reason) || redactSecrets(reason) !== reason) {
        return { status: "invalid", reason: "eligible reason must be one secret-clean line of at most 200 characters" };
      }
      const updated = this.db.prepare(
        `UPDATE memory_actions
         SET state = 'eligible', eligible_reason = ?, eligible_at = ?, updated_at = ?
         WHERE id = ? AND user_id = ? AND state = 'open' AND offer_count < ?`,
      ).run(reason, now, now, id, userId, MAX_OFFERS_PER_ACTION);
      if (updated.changes !== 1) return this.classifyMiss(userId, id);
      this.insertRefs(userId, id, refs, "evidence");
      return { status: "applied" };
    });
  }

  /**
   * `eligible -> offered` CAS, one row. No cycle throttle here: the recall
   * composer owns the shared maintenance boundary across both stores.
   */
  offerNextInTransaction(userId: string, packetId: string, now = this.now()): OfferedMemoryAction | null {
    this.assertWritable(userId);
    const row = this.db.prepare(
      `SELECT id, text, condition, eligible_reason, kind FROM memory_actions
       WHERE user_id = ? AND state = 'eligible' AND offer_count < ?
       ORDER BY eligible_at ASC, id ASC
       LIMIT 1`,
    ).get(userId, MAX_OFFERS_PER_ACTION) as
      | { id: string; text: string; condition: string | null; eligible_reason: string | null; kind: string }
      | undefined;
    if (!row) return null;
    const rules = MEMORY_ACTION_KINDS[row.kind];
    if (!rules?.offerable) return null;
    const updated = this.db.prepare(
      `UPDATE memory_actions
       SET state = 'offered', offered_at = ?, delivery_key = ?, offer_count = offer_count + 1, updated_at = ?
       WHERE id = ? AND user_id = ? AND state = 'eligible' AND offer_count < ?`,
    ).run(now, `packet:${packetId}`, now, row.id, userId, MAX_OFFERS_PER_ACTION);
    if (updated.changes !== 1) return null;
    return { id: row.id, text: row.text, condition: row.condition, eligibleReason: row.eligible_reason };
  }

  /** Settlement reversion when an offer was ignored: `offered -> open`. */
  revertOffered(userId: string, id: string): MemoryActionMutationResult {
    return this.transactional(userId, (): MemoryActionMutationResult => {
      const updated = this.db.prepare(
        "UPDATE memory_actions SET state = 'open', updated_at = ? WHERE id = ? AND user_id = ? AND state = 'offered'",
      ).run(this.now(), id, userId);
      return updated.changes === 1 ? { status: "applied" } : this.classifyMiss(userId, id);
    });
  }

  close(
    userId: string,
    id: string,
    outcome: "resolved" | "dismissed",
    refs: readonly MemoryActionRefInput[],
    closeReason?: string,
  ): MemoryActionMutationResult {
    const now = this.now();
    return this.transactional(userId, (): MemoryActionMutationResult => {
      const updated = this.db.prepare(
        `UPDATE memory_actions
         SET state = ?, close_reason = ?, closed_at = ?, updated_at = ?
         WHERE id = ? AND user_id = ? AND state IN ('open','eligible','offered')`,
      ).run(outcome, closeReason ?? null, now, now, id, userId);
      if (updated.changes !== 1) return this.classifyMiss(userId, id);
      this.insertRefs(userId, id, refs, "evidence");
      return { status: "applied" };
    });
  }

  /**
   * Close the old loop and open the replacement in one transaction. An invalid
   * replacement or a failed close rolls the whole operation back.
   */
  supersede(userId: string, oldId: string, replacement: SupersedeMemoryActionInput): MemoryActionMutationResult & { newId?: string } {
    try {
      return this.db.transaction((): MemoryActionMutationResult & { newId?: string } => {
        this.assertWritable(userId);
        const opened = this.openWithinTransaction({ ...replacement, userId });
        if (opened.status !== "opened") return opened;
        const now = this.now();
        const closed = this.db.prepare(
          `UPDATE memory_actions
           SET state = 'superseded', superseded_by = ?, close_reason = 'superseded', closed_at = ?, updated_at = ?
           WHERE id = ? AND user_id = ? AND state IN ('open','eligible','offered')`,
        ).run(opened.id, now, now, oldId, userId);
        if (closed.changes !== 1) throw new SupersedeRollback();
        return { status: "applied", newId: opened.id };
      }).immediate();
    } catch (err) {
      // The replacement insert must not survive a failed close. After rollback
      // the old row's actual state decides the reported outcome.
      if (err instanceof SupersedeRollback) return this.classifyMiss(userId, oldId);
      throw err;
    }
  }

  /** Owner CLI/RPC dismissal. Terminal rows are never re-opened. */
  dismiss(userId: string, id: string): MemoryActionDismissResult {
    const now = this.now();
    return this.transactional(userId, (): MemoryActionDismissResult => {
      const updated = this.db.prepare(
        `UPDATE memory_actions
         SET state = 'dismissed', close_reason = 'owner dismissed', closed_at = ?, updated_at = ?
         WHERE id = ? AND user_id = ? AND state IN ('open','eligible','offered')`,
      ).run(now, now, id, userId);
      if (updated.changes === 1) return { status: "dismissed" };
      const row = this.db.prepare("SELECT 1 FROM memory_actions WHERE id = ? AND user_id = ?")
        .get(id, userId);
      return row ? { status: "already_terminal" } : { status: "not_found" };
    });
  }

  /** Record that a shown loop was reviewed by this run. Bounded ids only. */
  markChecked(userId: string, ids: readonly string[], now = this.now()): void {
    if (ids.length === 0) return;
    this.assertWritable(userId);
    const bounded = ids.slice(0, ACTIVE_ACTION_LIMIT);
    const placeholders = bounded.map(() => "?").join(",");
    try {
      this.db.prepare(
        `UPDATE memory_actions SET checked_at = ? WHERE user_id = ? AND id IN (${placeholders})`,
      ).run(now, userId, ...bounded);
    } catch {
      // Bookkeeping only; a read-only failure never changes loop state.
    }
  }

  // ── Reads ─────────────────────────────────────────────────────────────────

  /** Active loops, least-recently checked first. */
  listActive(userId: string, limit = ACTIVE_ACTION_LIMIT): MemoryActionProjection[] {
    const bounded = Math.max(1, Math.min(ACTIVE_ACTION_LIMIT, Math.floor(limit)));
    const rows = this.db.prepare(
      `SELECT * FROM memory_actions
       WHERE user_id = ? AND state IN ('open','eligible','offered')
       ORDER BY COALESCE(checked_at, 0) ASC, created_at ASC, id ASC
       LIMIT ?`,
    ).all(userId, bounded) as MemoryActionDbRow[];
    return rows.map(toProjection);
  }

  listRecentlyClosed(userId: string, since = this.now() - RECENTLY_CLOSED_WINDOW_MS, limit = RECENTLY_CLOSED_ACTION_LIMIT): MemoryActionProjection[] {
    const bounded = Math.max(1, Math.min(RECENTLY_CLOSED_ACTION_LIMIT, Math.floor(limit)));
    const rows = this.db.prepare(
      `SELECT * FROM memory_actions
       WHERE user_id = ? AND state IN ('resolved','dismissed','superseded')
         AND closed_at IS NOT NULL AND closed_at >= ?
       ORDER BY closed_at DESC, id ASC LIMIT ?`,
    ).all(userId, since, bounded) as MemoryActionDbRow[];
    return rows.map(toProjection);
  }

  list(userId: string, status?: MemoryActionState, limit = ACTION_LIST_DEFAULT_LIMIT, kind?: string): MemoryActionProjection[] {
    const bounded = Math.max(1, Math.min(ACTION_LIST_MAX_LIMIT, Math.floor(limit)));
    const clauses = ["user_id = ?"];
    const params: unknown[] = [userId];
    if (status) {
      clauses.push("state = ?");
      params.push(status);
    } else {
      clauses.push("state IN ('open','eligible','offered')");
    }
    if (kind) {
      clauses.push("kind = ?");
      params.push(kind);
    }
    params.push(bounded);
    const rows = this.db.prepare(
      `SELECT * FROM memory_actions WHERE ${clauses.join(" AND ")}
       ORDER BY created_at ASC, id ASC LIMIT ?`,
    ).all(...params) as MemoryActionDbRow[];
    return rows.map(toProjection);
  }

  listAll(userId: string, limit = ACTION_LIST_DEFAULT_LIMIT, kind?: string): MemoryActionProjection[] {
    const bounded = Math.max(1, Math.min(ACTION_LIST_MAX_LIMIT, Math.floor(limit)));
    const kindClause = kind ? " AND kind = ?" : "";
    const params: unknown[] = [userId];
    if (kind) params.push(kind);
    params.push(bounded);
    const rows = this.db.prepare(
      `SELECT * FROM memory_actions WHERE user_id = ?${kindClause}
       ORDER BY created_at ASC, id ASC LIMIT ?`,
    ).all(...params) as MemoryActionDbRow[];
    return rows.map(toProjection);
  }

  get(userId: string, id: string): MemoryActionProjection | null {
    const row = this.db.prepare(
      "SELECT * FROM memory_actions WHERE id = ? AND user_id = ?",
    ).get(id, userId) as MemoryActionDbRow | undefined;
    return row ? toProjection(row) : null;
  }

  hasOfferedSince(userId: string, boundary: number): boolean {
    return Boolean(this.db.prepare(
      "SELECT 1 FROM memory_actions WHERE user_id = ? AND offered_at IS NOT NULL AND offered_at >= ? LIMIT 1",
    ).get(userId, boundary));
  }

  refs(userId: string, actionId: string): MemoryActionRef[] {
    const rows = this.db.prepare(
      "SELECT ref_kind, ref_id, role FROM memory_action_refs WHERE user_id = ? AND action_id = ?",
    ).all(userId, actionId) as Array<{ ref_kind: MemoryActionRefKind; ref_id: number; role: MemoryActionRefRole }>;
    return rows.map((row) => ({ kind: row.ref_kind, id: row.ref_id, role: row.role }));
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private transactional<T>(userId: string, fn: () => T): T {
    this.assertWritable(userId);
    return this.db.transaction(fn).immediate();
  }

  private assertWritable(userId: string): void {
    requirePersonalRoute(this.db, "mutation");
    if (isForgetBlocked(this.db, userId, "memory_action", 0)) {
      throw new Error("memory action refused: owner has a pending forget operation");
    }
  }

  private classifyMiss(userId: string, id: string): MemoryActionMutationResult {
    const row = this.db.prepare("SELECT state FROM memory_actions WHERE id = ? AND user_id = ?")
      .get(id, userId) as { state: MemoryActionState } | undefined;
    return row ? { status: "wrong_state" } : { status: "not_found" };
  }

  private insertRefs(
    userId: string,
    actionId: string,
    refs: readonly MemoryActionRefInput[],
    role: MemoryActionRefRole,
  ): void {
    const stmt = this.db.prepare(
      "INSERT OR IGNORE INTO memory_action_refs (action_id, user_id, ref_kind, ref_id, role) VALUES (?, ?, ?, ?, ?)",
    );
    for (const ref of refs) {
      if (!Number.isSafeInteger(ref.id) || ref.id < 1) continue;
      stmt.run(actionId, userId, ref.kind, ref.id, role);
    }
  }
}

class SupersedeRollback extends Error {
  constructor() {
    super("supersede rolled back");
    this.name = "SupersedeRollback";
  }
}
