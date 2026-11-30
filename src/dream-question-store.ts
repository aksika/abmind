import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { isSuppressedByForget } from "./personal-forget.js";
import { localDate } from "./local-time.js";
import { metaGetInt, metaSet } from "./meta-store.js";

/**
 * dream-question-store.ts — #1515/#1965 durable Dreamy questions.
 *
 * Owns the `dream_questions` SQLite table lifecycle: owner-scoped inserts,
 * one-per-cycle offer into an automatic recall packet, asked-row reads for
 * answer resolution, single-row CAS mutations, reconciliation (evidence
 * disappearance/invalidation/revision change -> resolved; seven-day expiry,
 * extended to at least two sleeps when offered), and 30-day terminal
 * retention. No memory content is ever stored; the table holds only question
 * text plus canonical evidence IDs and captured revisions.
 *
 * Every read and mutation predicates on `user_id`; possession of a question
 * ID is not authority. Owner mismatch is indistinguishable from not found.
 */

export type DreamQuestionStatus =
  | "pending" | "asked" | "resolved" | "expired" | "dismissed";

/** Raw SQLite row shape (snake_case columns). */
interface DreamQuestionDbRow {
  id: string;
  memory_a_id: number;
  memory_b_id: number;
  question: string;
  status: DreamQuestionStatus;
  created_at: number;
  expires_at: number;
  asked_at: number | null;
}

export interface StoredDreamQuestionProjection {
  id: string;
  userId: string;
  memoryAId: number;
  memoryBId: number;
  question: string;
  status: DreamQuestionStatus;
  createdAt: number;
  expiresAt: number;
  askedAt?: number;
}

/** Wire projection — omits userId (every call is already owner-scoped), never
 *  returns memory content or captured revisions. */
export interface DreamQuestionWireProjection {
  id: string;
  memoryAId: number;
  memoryBId: number;
  question: string;
  status: DreamQuestionStatus;
  createdAt: number;
  expiresAt: number;
  askedAt?: number;
}

export type ListResult = { questions: DreamQuestionWireProjection[] };
export type DismissResult = {
  status: "dismissed" | "not_found" | "already_terminal";
};

/** #1965: question offered in an owner recall_fast packet. */
export interface OfferedDreamQuestion {
  id: string;
  question: string;
}

/** #1965: asked question with the pair and revisions step 05 may resolve. */
export interface AskedDreamQuestion {
  id: string;
  question: string;
  memoryAId: number;
  memoryBId: number;
  memoryARevision: number;
  memoryBRevision: number;
  askedAt: number;
}

export type CloseAnsweredResult = { status: "resolved" | "not_found" | "not_asked" };

/** Shared maintenance boundary written at every non-cancelled sleep
 *  settlement. Dreamy questions and open-loop offers both compare against this
 *  instant so one cycle carries at most one maintenance item. */
export const DREAM_QUESTION_CYCLE_META_KEY = "dream_questions_cycle_ts";

/** Offering a question extends its expiry to at least two sleeps (3 days). */
export const OFFER_EXPIRY_EXTENSION_MS = 3 * 24 * 3600_000;

/** Step 05 resolves at most five asked questions per run, oldest first. */
export const RESOLUTION_QUESTION_LIMIT = 5;

export interface InsertCandidateInput {
  userId: string;
  memoryAId: number;
  memoryBId: number;
  memoryARevision: number;
  memoryBRevision: number;
  question: string;
  sourceRunId: string;
}

export type InsertCandidateResult =
  | { accepted: true; id: string }
  | { accepted: false; reason: "active_pair" | "recent_asked_or_dismissed" | "global_cap" | "duplicate" };

export interface DreamQuestionStoreOptions {
  /** Injected clock — every timestamp derives from it. */
  now?: () => number;
  /** Injected opaque ID generator. */
  idGen?: () => string;
}

export const ACTIVE_QUESTION_GLOBAL_CAP = 20;
export const PAIR_DEDUPE_WINDOW_MS = 7 * 24 * 3600_000;
export const TERMINAL_RETENTION_MS = 30 * 24 * 3600_000;
export const LIST_DEFAULT_LIMIT = 20;
export const LIST_MAX_LIMIT = 50;

export class DreamQuestionStore {
  private readonly db: Database.Database;
  private readonly now: () => number;
  private readonly idGen: () => string;

  constructor(db: Database.Database, options?: DreamQuestionStoreOptions) {
    this.db = db;
    this.now = options?.now ?? Date.now;
    this.idGen = options?.idGen ?? randomUUID;
  }

  // ── Public API ────────────────────────────────────────────────────────────

  /**
   * Transactional candidate acceptance: reconcile, enforce the active-pair
   * and recent-asked/dismissed windows, enforce the global active cap, and
   * insert one pending row. A partial-unique-index conflict is a
   * deterministic duplicate drop, never a failure.
   */
  insertCandidate(input: InsertCandidateInput): InsertCandidateResult {
    const now = this.now();
    const insert = this.db.transaction((): InsertCandidateResult => {
      this.reconcileUser(input.userId, now);

      // The cap is global, so reconcile every owner that currently has an
      // active row before counting.  Under the cap this is a small bounded
      // set; without this pass a stale row belonging to another owner could
      // permanently consume one of the global slots.
      const activeOwners = this.db.prepare(
        `SELECT DISTINCT user_id FROM dream_questions
         WHERE status IN ('pending','asked')`,
      ).all() as Array<{ user_id: string }>;
      for (const owner of activeOwners) {
        if (owner.user_id !== input.userId) this.reconcileUser(owner.user_id, now);
      }

      const active = this.db.prepare(
        `SELECT id FROM dream_questions
         WHERE user_id = ? AND memory_a_id = ? AND memory_b_id = ?
           AND status IN ('pending','asked')`,
      ).get(input.userId, input.memoryAId, input.memoryBId);
      if (active) return { accepted: false, reason: "active_pair" };

      const recent = this.db.prepare(
        `SELECT MAX(asked_at) AS asked, MAX(dismissed_at) AS dismissed
         FROM dream_questions
         WHERE user_id = ? AND memory_a_id = ? AND memory_b_id = ?`,
      ).get(input.userId, input.memoryAId, input.memoryBId) as { asked: number | null; dismissed: number | null };
      const recentTs = Math.max(recent?.asked ?? 0, recent?.dismissed ?? 0);
      if (recentTs > 0 && now - recentTs < PAIR_DEDUPE_WINDOW_MS) {
        return { accepted: false, reason: "recent_asked_or_dismissed" };
      }

      const activeCount = this.db.prepare(
        `SELECT COUNT(*) AS c FROM dream_questions WHERE status IN ('pending','asked')`,
      ).get() as { c: number };
      if (activeCount.c >= ACTIVE_QUESTION_GLOBAL_CAP) {
        return { accepted: false, reason: "global_cap" };
      }

      const id = this.idGen();
      try {
        this.db.prepare(
          `INSERT INTO dream_questions
            (id, user_id, memory_a_id, memory_b_id, memory_a_revision, memory_b_revision,
             question, status, source_run_id, source_step, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, 'contradiction-and-graph', ?, ?)`,
        ).run(
          id, input.userId, input.memoryAId, input.memoryBId,
          input.memoryARevision, input.memoryBRevision,
          input.question, input.sourceRunId, now, now + 7 * 24 * 3600_000,
        );
        return { accepted: true, id };
      } catch {
        return { accepted: false, reason: "duplicate" };
      }
    });
    // Acquire the write reservation before reading/reconciling the global
    // active set.  A deferred transaction could let two writers both observe
    // a free slot and exceed the global cap before either INSERT commits.
    return insert.immediate();
  }

  /**
   * Offer the oldest pending question to the owner in one recall_fast packet.
   * In one IMMEDIATE transaction: reconcile, enforce one question per sleep
   * cycle, move `pending -> asked`, bind the packet delivery key, and extend
   * expiry so the answer gets at least two sleeps. Null when the owner
   * already has an asked question at or after the cycle boundary, or when no
   * eligible pending question exists.
   */
  offer(userId: string, packetId: string, now = this.now()): OfferedDreamQuestion | null {
    const offer = this.db.transaction((): OfferedDreamQuestion | null => {
      const boundary = metaGetInt(this.db, DREAM_QUESTION_CYCLE_META_KEY);
      if (boundary !== null && this.hasAskedSince(userId, boundary)) return null;
      return this.offerInTransaction(userId, packetId, now);
    });
    return offer.immediate();
  }

  /** Cycle-boundary predicate shared by the standalone offer and the combined
   *  maintenance composer. */
  hasAskedSince(userId: string, boundary: number): boolean {
    return Boolean(this.db.prepare(
      `SELECT 1 FROM dream_questions
       WHERE user_id = ? AND asked_at IS NOT NULL AND asked_at >= ?
       LIMIT 1`,
    ).get(userId, boundary));
  }

  /**
   * Throttle-free `pending -> asked` CAS. The caller owns the transaction; the
   * maintenance composer runs it together with the loop offer under one
   * boundary so a cycle can never carry both maintenance items.
   */
  offerInTransaction(userId: string, packetId: string, now = this.now()): OfferedDreamQuestion | null {
    this.reconcileUser(userId, now);
    const row = this.db.prepare(
      `SELECT id, question, expires_at FROM dream_questions
       WHERE user_id = ? AND status = 'pending'
       ORDER BY created_at ASC, id ASC
       LIMIT 1`,
    ).get(userId) as { id: string; question: string; expires_at: number } | undefined;
    if (!row) return null;

    const expiresAt = Math.max(row.expires_at, now + OFFER_EXPIRY_EXTENSION_MS);
    const updated = this.db.prepare(
      `UPDATE dream_questions
       SET status = 'asked', asked_at = ?, delivery_key = ?, expires_at = ?
       WHERE id = ? AND user_id = ? AND status = 'pending'`,
    ).run(now, `packet:${packetId}`, expiresAt, row.id, userId);
    if (updated.changes !== 1) return null;
    return { id: row.id, question: row.question };
  }

  /** Owner-scoped asked rows for step-05 resolution, oldest first. Reconciles
   *  first so changed evidence, expiry, and forget suppression are resolved
   *  before the prompt is built. */
  askedForResolution(userId: string, limit = RESOLUTION_QUESTION_LIMIT): AskedDreamQuestion[] {
    const now = this.now();
    return this.db.transaction((): AskedDreamQuestion[] => {
      this.reconcileUser(userId, now);
      const bounded = Math.max(1, Math.min(RESOLUTION_QUESTION_LIMIT, Math.floor(limit)));
      const rows = this.db.prepare(
        `SELECT id, question, memory_a_id, memory_b_id, memory_a_revision, memory_b_revision, asked_at
         FROM dream_questions
         WHERE user_id = ? AND status = 'asked' AND asked_at IS NOT NULL
         ORDER BY asked_at ASC, id ASC
         LIMIT ?`,
      ).all(userId, bounded) as Array<{
        id: string; question: string; memory_a_id: number; memory_b_id: number;
        memory_a_revision: number; memory_b_revision: number; asked_at: number;
      }>;
      return rows.map((row) => ({
        id: row.id,
        question: row.question,
        memoryAId: row.memory_a_id,
        memoryBId: row.memory_b_id,
        memoryARevision: row.memory_a_revision,
        memoryBRevision: row.memory_b_revision,
        askedAt: row.asked_at,
      }));
    })();
  }

  /** Owner-scoped `asked -> resolved` CAS for an owner close decision. */
  closeAnswered(userId: string, id: string): CloseAnsweredResult {
    const now = this.now();
    return this.db.transaction((): CloseAnsweredResult => {
      this.reconcileUser(userId, now);
      const result = this.db.prepare(
        `UPDATE dream_questions SET status = 'resolved', resolved_at = ?
         WHERE id = ? AND user_id = ? AND status = 'asked'`,
      ).run(now, id, userId);
      if (result.changes === 1) return { status: "resolved" };

      const row = this.db.prepare(
        `SELECT status FROM dream_questions WHERE id = ? AND user_id = ?`,
      ).get(id, userId) as { status: DreamQuestionStatus } | undefined;
      if (!row) return { status: "not_found" };
      return { status: "not_asked" };
    })();
  }

  /** Write the once-per-sleep-cycle question boundary. Called after reconcile
   *  at every non-cancelled settlement. */
  recordCycleBoundary(now = this.now()): void {
    metaSet(this.db, DREAM_QUESTION_CYCLE_META_KEY, now);
  }

  /**
   * Bounded owner-scoped list. Defaults to active rows (pending/asked) ordered
   * by creation time then id; an optional single lifecycle status filter is
   * applied when given. limit is clamped to the documented range.
   */
  list(userId: string, status?: DreamQuestionStatus, limit?: number): ListResult {
    const now = this.now();
    return this.db.transaction((): ListResult => {
      this.reconcileUser(userId, now);
      const bounded = Math.max(1, Math.min(LIST_MAX_LIMIT, Math.floor(limit ?? LIST_DEFAULT_LIMIT)));
      const rows = status
        ? this.db.prepare(
            `SELECT id, memory_a_id, memory_b_id, question, status, created_at, expires_at, asked_at
             FROM dream_questions WHERE user_id = ? AND status = ?
             ORDER BY created_at ASC, id ASC LIMIT ?`,
          ).all(userId, status, bounded) as DreamQuestionDbRow[]
        : this.db.prepare(
            `SELECT id, memory_a_id, memory_b_id, question, status, created_at, expires_at, asked_at
             FROM dream_questions WHERE user_id = ? AND status IN ('pending','asked')
             ORDER BY created_at ASC, id ASC LIMIT ?`,
          ).all(userId, bounded) as DreamQuestionDbRow[];
      return { questions: rows.map(r => this.toWire(r)) };
    })();
  }

  /** Owner-scoped operator list across every lifecycle status. */
  listAll(userId: string, limit?: number): ListResult {
    const now = this.now();
    return this.db.transaction((): ListResult => {
      this.reconcileUser(userId, now);
      const bounded = Math.max(1, Math.min(LIST_MAX_LIMIT, Math.floor(limit ?? LIST_DEFAULT_LIMIT)));
      const rows = this.db.prepare(
        `SELECT id, memory_a_id, memory_b_id, question, status, created_at, expires_at, asked_at
         FROM dream_questions WHERE user_id = ?
         ORDER BY created_at ASC, id ASC LIMIT ?`,
      ).all(userId, bounded) as DreamQuestionDbRow[];
      return { questions: rows.map(r => this.toWire(r)) };
    })();
  }

  /**
   * Owner-scoped `pending|asked -> dismissed` CAS. Preserves existing
   * asked/delivery fields where present. Already-terminal rows (owner-scoped)
   * return already_terminal; a new request cannot un-dismiss.
   */
  dismiss(userId: string, id: string): DismissResult {
    const now = this.now();
    return this.db.transaction((): DismissResult => {
      this.reconcileUser(userId, now);
      const result = this.db.prepare(
        `UPDATE dream_questions SET status = 'dismissed', dismissed_at = ?
         WHERE id = ? AND user_id = ? AND status IN ('pending','asked')`,
      ).run(now, id, userId);
      if (result.changes === 1) return { status: "dismissed" };

      const row = this.db.prepare(
        `SELECT status FROM dream_questions WHERE id = ? AND user_id = ?`,
      ).get(id, userId) as { status: DreamQuestionStatus } | undefined;
      if (!row) return { status: "not_found" };
      return { status: "already_terminal" };
    })();
  }

  /** Reconcile one owner atomically at a sleep boundary. Read and mutation
   * methods use the same internal routine inside their own transactions; the
   * boundary call needs an explicit wrapper because it has no result query. */
  reconcile(userId: string, now = this.now()): void {
    this.db.transaction((): void => {
      this.reconcileUser(userId, now);
    })();
  }

  /**
   * Idempotent reconciliation for the owner's bounded active rows:
   * 1. resolve rows whose durable evidence disappeared, was superseded,
   *    left classification < 3, became encrypted/sealed or forget-suppressed,
   *    or changed revision;
   * 2. expire remaining active rows past expires_at;
   * 3. prune terminal rows older than 30 days.
   * Precedence: resolved before expired. Terminal rows are immutable.
   * #1937 D1: memory_a/b ids are long_term_memories ids and revisions are
   * durable revisions. Legacy rows are never reinterpreted — the one-time
   * purge (M1, separately approved) removes them.
   */
  reconcileUser(userId: string, now: number): void {
    const activeRows = this.db.prepare(
      `SELECT id, memory_a_id, memory_b_id, memory_a_revision, memory_b_revision, expires_at, status
       FROM dream_questions
       WHERE user_id = ? AND status IN ('pending','asked')`,
    ).all(userId) as Array<{
      id: string; memory_a_id: number; memory_b_id: number;
      memory_a_revision: number; memory_b_revision: number;
      expires_at: number; status: DreamQuestionStatus;
    }>;

    for (const row of activeRows) {
      const evidence = this.durableEvidence(row.memory_a_id);
      const evidenceB = this.durableEvidence(row.memory_b_id);

      const invalidA = this.evidenceInvalid(row.memory_a_id, evidence, userId, row.memory_a_revision, now);
      const invalidB = this.evidenceInvalid(row.memory_b_id, evidenceB, userId, row.memory_b_revision, now);
      if (invalidA || invalidB) {
        // Resolve without re-exposing content: the stored question text may
        // quote forgotten material, so blank it on forget-driven resolution.
        const forgetDriven =
          this.isForgetSuppressed(userId, row.memory_a_id) || this.isForgetSuppressed(userId, row.memory_b_id);
        if (forgetDriven) {
          this.db.prepare(
            `UPDATE dream_questions SET status = 'resolved', resolved_at = ?, question = '[forgotten]'
             WHERE id = ? AND user_id = ? AND status IN ('pending','asked')`,
          ).run(now, row.id, userId);
        } else {
          this.db.prepare(
            `UPDATE dream_questions SET status = 'resolved', resolved_at = ?
             WHERE id = ? AND user_id = ? AND status IN ('pending','asked')`,
          ).run(now, row.id, userId);
        }
        continue;
      }
      if (row.expires_at <= now) {
        this.db.prepare(
          `UPDATE dream_questions SET status = 'expired'
           WHERE id = ? AND user_id = ? AND status IN ('pending','asked')`,
        ).run(row.id, userId);
      }
    }

    const cutoff = now - TERMINAL_RETENTION_MS;
    this.db.prepare(
      `DELETE FROM dream_questions
       WHERE user_id = ? AND status = 'resolved' AND resolved_at < ?`,
    ).run(userId, cutoff);
    this.db.prepare(
      `DELETE FROM dream_questions
       WHERE user_id = ? AND status = 'expired' AND expires_at < ?`,
    ).run(userId, cutoff);
    this.db.prepare(
      `DELETE FROM dream_questions
       WHERE user_id = ? AND status = 'dismissed' AND dismissed_at < ?`,
    ).run(userId, cutoff);
  }

  private durableEvidence(memoryId: number): {
    user_id: string; valid_to: string | null; superseded_by_id: number | null;
    classification: number; encrypted: number; sealed_format_version: number; revision: number;
  } | undefined {
    try {
      return this.db.prepare(
        `SELECT user_id, valid_to, superseded_by_id, classification, encrypted, sealed_format_version, revision
         FROM long_term_memories WHERE id = ?`,
      ).get(memoryId) as {
        user_id: string; valid_to: string | null; superseded_by_id: number | null;
        classification: number; encrypted: number; sealed_format_version: number; revision: number;
      } | undefined;
    } catch {
      return undefined;
    }
  }

  private isForgetSuppressed(userId: string, durableId: number): boolean {
    try {
      return isSuppressedByForget(this.db, userId, { durableId });
    } catch {
      // Fail closed like the readers: an unreadable forget check resolves
      // the question rather than risk serving forgotten evidence.
      return true;
    }
  }

  private evidenceInvalid(
    memoryId: number,
    row: { user_id: string; valid_to: string | null; superseded_by_id: number | null; classification: number; encrypted: number; sealed_format_version: number; revision: number } | undefined,
    userId: string,
    capturedRevision: number,
    now: number,
  ): boolean {
    if (!row) return true;
    if (row.user_id !== userId) return true;
    if (row.superseded_by_id !== null) return true;
    if (row.valid_to !== null) {
      if (row.valid_to <= localDate(new Date(now))) return true;
    }
    if (row.classification >= 3) return true;
    if (row.encrypted !== 0 || row.sealed_format_version !== 0) return true;
    if (this.isForgetSuppressed(userId, memoryId)) return true;
    return row.revision !== capturedRevision;
  }

  private toWire(row: DreamQuestionDbRow): DreamQuestionWireProjection {
    const wire: DreamQuestionWireProjection = {
      id: row.id,
      memoryAId: row.memory_a_id,
      memoryBId: row.memory_b_id,
      question: row.question,
      status: row.status,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    };
    if (row.asked_at != null) wire.askedAt = row.asked_at;
    return wire;
  }
}
