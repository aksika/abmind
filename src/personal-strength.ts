/**
 * personal-strength.ts — read-time durable strength and forget candidates
 * (#1820 B1/B2).
 *
 * Strength is never stored: it derives from the current confidence, delivery
 * clock, recall count, type and protection flags. Ranking keeps the legacy
 * per-type floors; fast recall compares the unfloored observation value with
 * the fade boundary of 1.
 */

import type Database from "better-sqlite3";
import { getAbmindEnv } from "./env-schema.js";
import { durableForgetSuppression } from "./personal-forget.js";
import { decodeStringList, parseEmotionScore } from "./personal-metadata.js";

const DAY_MS = 86_400_000;
const OBSERVATION_DECAY_DAYS = 120;
const SLOW_DECAY_FLOOR = 2;
const OBSERVATION_FLOOR = 1;
const DEFAULT_CONFIDENCE = 3;

export interface StrengthRow {
  readonly memory_type?: string | null;
  readonly confidence?: number | null;
  readonly last_recalled_at?: number | null;
  readonly created_at?: number | null;
  readonly recall_count?: number | null;
  readonly emotion_score?: number | null;
  readonly importance_flags?: string | null;
}

export interface DurableStrength {
  /** Confidence used as the curve input (NULL means unknown, treated as 3). */
  readonly base: number;
  /** Unfloored curve value; below 1 only for unprotected observations. */
  readonly raw: number;
  /** Legacy ranking value with its type-specific floor. */
  readonly rank: number;
  /** True when the row is exempt from the fade gate. */
  readonly protected: boolean;
  /** True when fast recall must omit the row. */
  readonly fadeEligible: boolean;
}

export function isFlashbulb(row: StrengthRow): boolean {
  const emotion = Math.abs(parseEmotionScore(row.emotion_score) ?? 0);
  if (emotion < 4) return false;
  const flags = decodeStringList(row.importance_flags);
  return flags.includes("pivot") || flags.includes("correction");
}

export function isAgingProtected(row: StrengthRow): boolean {
  const emotion = Math.abs(parseEmotionScore(row.emotion_score) ?? 0);
  if (emotion >= 4) return true;
  if ((row.recall_count ?? 0) >= 3) return true;
  return decodeStringList(row.importance_flags).includes("core");
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function daysSince(timestamp: number | null | undefined, now: number): number {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return 0;
  return Math.max(0, (now - timestamp) / DAY_MS);
}

/** Compute the legacy effective confidence plus the fade verdict. */
export function durableStrength(row: StrengthRow, now = Date.now()): DurableStrength {
  const base = typeof row.confidence === "number" && Number.isFinite(row.confidence)
    ? row.confidence
    : DEFAULT_CONFIDENCE;
  const type = row.memory_type ?? "";
  const protectedRow = isFlashbulb(row) || isAgingProtected(row);
  if (protectedRow) {
    return { base, raw: base, rank: base, protected: true, fadeEligible: false };
  }

  const noDecay = type === "fact" || type === "decision" || type === "event"
    || type === "story" || type === "goal";
  if (noDecay) {
    return { base, raw: base, rank: base, protected: false, fadeEligible: false };
  }

  const elapsedDays = daysSince(row.last_recalled_at ?? row.created_at ?? null, now);
  if (type === "observation") {
    const decay = Math.max(0, 1 - elapsedDays / OBSERVATION_DECAY_DAYS);
    const raw = base * decay;
    return {
      base,
      raw,
      rank: Math.max(OBSERVATION_FLOOR, round1(raw)),
      protected: false,
      // The legacy ranking floor made the below-1 gate unreachable; the
      // eligibility predicate intentionally uses the unfloored value.
      fadeEligible: raw < 1,
    };
  }

  if (type === "preference" || type === "lesson" || type === "feedback") {
    const recallCount = Math.max(0, row.recall_count ?? 0);
    const stability = Math.min(1, Math.log2(recallCount + 1) / 3);
    const duration = getAbmindEnv().recallDecayDays * (1 + stability);
    const decay = Math.max(0, 1 - elapsedDays / duration);
    const raw = base * decay;
    return {
      base,
      raw,
      rank: Math.max(SLOW_DECAY_FLOOR, round1(raw)),
      protected: false,
      // Slow types keep their floor for eligibility: they lose rank but stay
      // in fast recall instead of becoming forget candidates.
      fadeEligible: false,
    };
  }

  return { base, raw: base, rank: base, protected: false, fadeEligible: false };
}

/** Bounded ranking multiplier body: strength relative to its base, bounded
 *  by RECALL_DECAY_FLOOR, so weaker rows rank lower without admission gates. */
export function strengthRankMultiplier(row: StrengthRow, now = Date.now()): number {
  const strength = durableStrength(row, now);
  if (strength.base <= 0) return 1;
  const floor = getAbmindEnv().recallDecayFloor;
  return Math.max(floor, Math.min(1, strength.rank / strength.base));
}

export interface ForgetCandidate {
  readonly id: number;
  readonly memoryType: string;
  readonly content: string;
  readonly strength: number;
  readonly lastRecalledAt: number | null;
  readonly createdAt: number;
}

/**
 * Owner-scoped forget candidates. Only observations can cross the fade
 * boundary by design, so the query is bounded to that type and the shared
 * predicate decides. Deletion still requires the owner's forget action.
 */
export function listForgetCandidates(db: Database.Database, owner: string, limit = 50, now = Date.now()): ForgetCandidate[] {
  let rows: Array<{
    id: number; memory_type: string; content: string; confidence: number | null;
    last_recalled_at: number | null; created_at: number; recall_count: number | null;
    emotion_score: number | null; importance_flags: string | null;
  }>;
  try {
    rows = db.prepare(
      `SELECT id, memory_type, content, confidence, last_recalled_at, created_at,
              recall_count, emotion_score, importance_flags
       FROM long_term_memories
       WHERE user_id = ? AND memory_type = 'observation' AND superseded_by_id IS NULL
         AND classification <= 2 AND encrypted = 0
         AND (valid_to IS NULL OR valid_to > date('now','localtime'))
       ORDER BY created_at ASC, id ASC LIMIT ?`,
    ).all(owner, Math.max(1, Math.min(limit * 4, 500))) as typeof rows;
  } catch {
    return [];
  }
  const out: ForgetCandidate[] = [];
  let forgotten: { readonly all: boolean; readonly ids: ReadonlySet<number> };
  try {
    forgotten = durableForgetSuppression(db, owner);
  } catch {
    return [];
  }
  if (forgotten.all) return [];
  for (const row of rows) {
    if (forgotten.ids.has(row.id)) continue;
    const strength = durableStrength(row, now);
    if (!strength.fadeEligible) continue;
    out.push({
      id: row.id,
      memoryType: row.memory_type,
      content: row.content,
      strength: strength.raw,
      lastRecalledAt: row.last_recalled_at,
      createdAt: row.created_at,
    });
    if (out.length >= Math.max(1, Math.min(limit, 100))) break;
  }
  return out;
}
