/**
 * personal-metadata.ts — bounded durable metadata shared by every write and
 * read path (#1980).
 *
 * Encoding is uniform: ordered lists are JSON arrays of strings in text
 * columns. Legacy comma-separated values are still parsed on read so a
 * backfilled row is displayable without rewriting it. NULL/empty means
 * unknown; no path writes 0 or "" to mean "not captured".
 */

import { localMonth } from "./local-time.js";

export const EMOTION_SCORE_MIN = -5;
export const EMOTION_SCORE_MAX = 5;
export const CONFIDENCE_MIN = 1;
export const CONFIDENCE_MAX = 5;
export const MAX_EMOTION_TAGS = 5;
export const MAX_EMOTION_CONTEXT_CHARS = 300;
export const MAX_TOPIC_CHARS = 64;
export const MAX_KEYWORDS = 12;
export const MAX_KEYWORD_CHARS = 64;
export const MAX_IMPORTANCE_FLAGS = 9;

/** Documented emotion vocabulary plus the legacy valence tags. */
export const EMOTION_TAGS: readonly string[] = [
  "joy", "trust", "hope", "fear", "grief", "anger", "doubt", "relief",
  "pride", "curiosity", "frustration", "surprise", "determination",
  "exhaustion", "anxiety", "gratitude", "love", "humor", "peace",
  "confusion", "excitement", "conviction", "tenderness", "vulnerability",
  "raw_honesty",
];

const EMOTION_TAG_SET: ReadonlySet<string> = new Set(EMOTION_TAGS);

export const IMPORTANCE_FLAGS: readonly string[] = [
  "core", "core_belief", "origin", "pivot", "technical", "correction",
  "preference", "milestone", "decision",
];

const IMPORTANCE_FLAG_SET: ReadonlySet<string> = new Set(IMPORTANCE_FLAGS);

export interface DurableMetadata {
  readonly emotionScore?: number | null;
  readonly emotionTags?: readonly string[] | null;
  readonly emotionContext?: string | null;
  readonly confidence?: number | null;
  readonly importanceFlags?: readonly string[] | null;
  readonly topic?: string | null;
  readonly keywords?: readonly string[] | null;
}

/** Reaction deltas from the retired abmind emoji table (9eb7f3d). */
export const REACTION_EMOJI_TABLE: Readonly<Record<string, { readonly delta: number; readonly tag: string }>> = {
  "❤️": { delta: 4, tag: "love" },
  "❤": { delta: 4, tag: "love" },
  "🔥": { delta: 4, tag: "excitement" },
  "🎉": { delta: 3, tag: "joy" },
  "👏": { delta: 4, tag: "pride" },
  "👍": { delta: 3, tag: "gratitude" },
  "😂": { delta: 3, tag: "humor" },
  "🤩": { delta: 4, tag: "excitement" },
  "💯": { delta: 3, tag: "conviction" },
  "⚡": { delta: 3, tag: "determination" },
  "😊": { delta: 2, tag: "joy" },
  "🙏": { delta: 2, tag: "gratitude" },
  "🤔": { delta: 1, tag: "curiosity" },
  "😮": { delta: 1, tag: "surprise" },
  "👎": { delta: -3, tag: "frustration" },
  "😢": { delta: -3, tag: "grief" },
  "😡": { delta: -4, tag: "anger" },
  "🤮": { delta: -4, tag: "anger" },
  "💩": { delta: -5, tag: "frustration" },
};

export function reactionForEmoji(emoji: string): { delta: number; tag: string } {
  return REACTION_EMOJI_TABLE[emoji] ?? { delta: 1, tag: "gratitude" };
}

export function clampEmotionScore(score: number): number {
  return Math.max(EMOTION_SCORE_MIN, Math.min(EMOTION_SCORE_MAX, score));
}

export function isValidEmotionScore(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value)
    && value >= EMOTION_SCORE_MIN && value <= EMOTION_SCORE_MAX;
}

export function isValidConfidence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value)
    && value >= CONFIDENCE_MIN && value <= CONFIDENCE_MAX;
}

/** Keep known tags in input order; duplicates collapse. */
export function acceptedEmotionTags(tags: readonly string[]): { accepted: string[]; dropped: string[] } {
  const accepted: string[] = [];
  const dropped: string[] = [];
  for (const raw of tags) {
    const tag = raw.trim().toLowerCase();
    if (!tag) continue;
    if (!EMOTION_TAG_SET.has(tag)) {
      if (!dropped.includes(tag)) dropped.push(tag);
      continue;
    }
    if (!accepted.includes(tag)) accepted.push(tag);
  }
  return { accepted: accepted.slice(0, MAX_EMOTION_TAGS), dropped };
}

export function acceptedImportanceFlags(flags: readonly string[]): string[] {
  const accepted: string[] = [];
  for (const raw of flags) {
    const flag = raw.trim().toLowerCase();
    if (!IMPORTANCE_FLAG_SET.has(flag) || accepted.includes(flag)) continue;
    accepted.push(flag);
  }
  return accepted.slice(0, MAX_IMPORTANCE_FLAGS);
}

export function normalizeTopic(topic: string | null | undefined): string | null {
  const trimmed = topic?.trim().toLowerCase() ?? "";
  return trimmed ? trimmed.slice(0, MAX_TOPIC_CHARS) : null;
}

export function normalizeKeywords(keywords: readonly string[] | null | undefined): string[] {
  const out: string[] = [];
  for (const raw of keywords ?? []) {
    const keyword = raw.trim();
    if (!keyword || keyword.length > MAX_KEYWORD_CHARS || out.includes(keyword)) continue;
    out.push(keyword);
    if (out.length >= MAX_KEYWORDS) break;
  }
  return out;
}

/** Decode a stored list: JSON array first, legacy comma-separated fallback. */
export function decodeStringList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => v.trim());
    }
  } catch {
    // Legacy values are comma-separated plain text.
  }
  return raw.split(",").map((v) => v.trim()).filter(Boolean);
}

export function encodeStringList(values: readonly string[] | null | undefined): string | null {
  return values && values.length > 0 ? JSON.stringify([...values]) : null;
}

export function parseEmotionScore(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

export interface DurableMetadataRow {
  readonly memory_type?: string | null;
  readonly created_at?: number | null;
  readonly emotion_score?: number | null;
  readonly emotion_tags?: string | null;
  readonly confidence?: number | null;
  readonly importance_flags?: string | null;
  readonly topic?: string | null;
  /** #1820: read-time arc direction for a topic, when available. */
  readonly trend?: string | null;
}

/**
 * Plain owner-visible prefix for a durable line. Unknown fields are omitted;
 * the caller counts the prefix against the existing byte budget.
 */
export function renderDurableMetadataPrefix(row: DurableMetadataRow): string {
  const parts: string[] = [];
  if (row.memory_type) parts.push(row.memory_type);
  if (typeof row.created_at === "number" && Number.isFinite(row.created_at)) {
    parts.push(localMonth(new Date(row.created_at)));
  }
  if (typeof row.emotion_score === "number" && Number.isFinite(row.emotion_score)) {
    const score = row.emotion_score >= 0 ? `+${row.emotion_score}` : String(row.emotion_score);
    const tags = decodeStringList(row.emotion_tags);
    parts.push(`emotion ${score}${tags.length > 0 ? ` (${tags.join(", ")})` : ""}`);
  }
  if (typeof row.confidence === "number" && Number.isFinite(row.confidence)) {
    parts.push(`confidence ${row.confidence}`);
  }
  const importance = decodeStringList(row.importance_flags);
  if (importance.length > 0) parts.push(`importance ${importance.join(", ")}`);
  const topic = row.topic?.trim();
  if (topic && topic !== "general") parts.push(`topic ${topic}`);
  const trend = row.trend?.trim();
  if (trend) parts.push(`trend ${trend}`);
  return parts.length > 0 ? `${parts.join(" · ")} — ` : "";
}
