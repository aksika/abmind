/**
 * personal-emotion.ts — deterministic emotional context readers (#1820 B8/B9).
 *
 * Tone, topic arcs and the generated profile section use no model calls and
 * only owner-visible, current, eligible durables. Trend computation is
 * bounded per packet.
 */

import type Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteSync } from "./atomic-write.js";
import { buildArc } from "./emotion-arc.js";
import { durableForgetSuppression } from "./personal-forget.js";
import { decodeStringList, parseEmotionScore } from "./personal-metadata.js";
import { redactSecrets } from "./redact-secrets.js";

const DAY_MS = 86_400_000;
const PROFILE_MARKER = "## Emotional Patterns (auto-generated)";

type EmotionRow = {
  id: number; topic: string | null; emotion_tags: string | null; emotion_context: string | null;
  emotion_score: number | null; content: string; created_at: number;
};

const ELIGIBLE = `user_id = ? AND superseded_by_id IS NULL AND encrypted = 0
  AND (valid_from IS NULL OR valid_from <= date('now','localtime'))
  AND (valid_to IS NULL OR valid_to > date('now','localtime'))`;
const GENERAL_SCOPE = `applicability_scope IN ('{"scope":"general"}', '{}')`;
const GENERAL_CONTEXT = `${ELIGIBLE} AND classification <= 2 AND ${GENERAL_SCOPE}`;

function tagsOf(row: { emotion_tags: string | null }): string[] {
  return decodeStringList(row.emotion_tags).map((tag) => tag.trim().toLowerCase()).filter(Boolean);
}

function forgetSuppression(
  db: Database.Database,
  owner: string,
): { readonly all: boolean; readonly ids: ReadonlySet<number> } {
  try {
    return durableForgetSuppression(db, owner);
  } catch {
    return { all: true, ids: new Set<number>() };
  }
}

/** One topic's direction over its latest 20 tagged, eligible durables. */
export function durableTrend(
  db: Database.Database,
  owner: string,
  topic: string | null,
  visibility: { scope?: string; classificationCeiling?: number } = {},
): string | null {
  const normalized = topic?.trim().toLowerCase();
  if (!normalized) return null;
  try {
    const rows = db.prepare(
      `SELECT id, emotion_tags, created_at FROM (
         SELECT id, emotion_tags, created_at FROM long_term_memories
         WHERE ${ELIGIBLE} AND classification <= ? AND (${GENERAL_SCOPE} OR applicability_scope = ?)
           AND topic = ? AND emotion_tags IS NOT NULL AND trim(emotion_tags) != ''
         ORDER BY created_at DESC, id DESC LIMIT 20
       ) ORDER BY created_at ASC, id ASC`,
    ).all(owner, Math.min(visibility.classificationCeiling ?? 2, 2),
      JSON.stringify({ scope: visibility.scope ?? "general" }), normalized) as Array<{
      id: number; emotion_tags: string; created_at: number;
    }>;
    const forgotten = forgetSuppression(db, owner);
    if (forgotten.all) return null;
    const visible = rows.filter((row) => !forgotten.ids.has(row.id));
    if (visible.length < 2) return null;
    return buildArc(visible).direction;
  } catch {
    return null;
  }
}

export interface SessionTone {
  readonly tags: string[];
  readonly contexts: string[];
}

/** A session window matches a durable created in it or recalled in it. The
 * newest recall alone is not enough: a later recall outside the window must
 * not hide an earlier one inside it. */
const RECALLED_IN_WINDOW = `EXISTS (
  SELECT 1 FROM json_each(
    CASE WHEN json_valid(recall_timestamps) AND json_type(recall_timestamps) = 'array'
      THEN recall_timestamps ELSE '[]' END
  ) AS recalled
  WHERE recalled.value >= ? AND recalled.value <= ?
)`;

/** Top tone tags and up to two contexts from the prior session window. */
export function loadSessionTone(
  db: Database.Database,
  owner: string,
  fromTs: number,
  toTs: number,
): SessionTone | null {
  if (!Number.isFinite(fromTs) || !Number.isFinite(toTs) || toTs < fromTs) return null;
  try {
    const rows = db.prepare(
      `SELECT id, emotion_tags, emotion_context FROM long_term_memories
       WHERE ${GENERAL_CONTEXT}
         AND ((created_at >= ? AND created_at <= ?) OR (last_recalled_at >= ? AND last_recalled_at <= ?)
           OR ${RECALLED_IN_WINDOW})
         AND emotion_tags IS NOT NULL AND trim(emotion_tags) != ''
       ORDER BY COALESCE(last_recalled_at, created_at) DESC LIMIT 20`,
    ).all(owner, fromTs, toTs, fromTs, toTs, fromTs, toTs) as Array<{ id: number; emotion_tags: string; emotion_context: string | null }>;
    const forgotten = forgetSuppression(db, owner);
    if (forgotten.all) return null;
    const visible = rows.filter((row) => !forgotten.ids.has(row.id));
    if (visible.length === 0) return null;
    const counts = new Map<string, number>();
    const contexts: string[] = [];
    for (const row of visible) {
      for (const tag of tagsOf(row)) counts.set(tag, (counts.get(tag) ?? 0) + 1);
      const context = row.emotion_context ? redactSecrets(row.emotion_context).trim() : "";
      if (context && context.length > 0 && !contexts.includes(context) && contexts.length < 2) contexts.push(context);
    }
    const tags = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([tag]) => tag);
    return tags.length > 0 ? { tags, contexts } : null;
  } catch {
    return null;
  }
}

/** Active topics in a session window with their arc direction. */
export function loadActiveTrends(
  db: Database.Database,
  owner: string,
  fromTs: number,
  toTs: number,
  limit = 3,
): Array<{ topic: string; direction: string }> {
  if (!Number.isFinite(fromTs) || !Number.isFinite(toTs) || toTs < fromTs) return [];
  try {
    const rows = db.prepare(
      `SELECT id, topic FROM long_term_memories
       WHERE ${GENERAL_CONTEXT}
         AND ((created_at >= ? AND created_at <= ?) OR (last_recalled_at >= ? AND last_recalled_at <= ?)
           OR ${RECALLED_IN_WINDOW})
         AND topic IS NOT NULL AND trim(topic) != '' AND emotion_tags IS NOT NULL AND trim(emotion_tags) != ''
       ORDER BY COALESCE(last_recalled_at, created_at) DESC LIMIT 500`,
    ).all(owner, fromTs, toTs, fromTs, toTs, fromTs, toTs) as Array<{ id: number; topic: string }>;
    const forgotten = forgetSuppression(db, owner);
    if (forgotten.all) return [];
    const counts = new Map<string, number>();
    for (const row of rows) {
      if (forgotten.ids.has(row.id)) continue;
      counts.set(row.topic, (counts.get(row.topic) ?? 0) + 1);
    }
    const active = [...counts.entries()]
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .slice(0, Math.max(1, Math.min(limit, 10)));
    const out: Array<{ topic: string; direction: string }> = [];
    for (const [topic] of active) {
      const direction = durableTrend(db, owner, topic);
      if (direction) out.push({ topic, direction });
    }
    return out;
  } catch {
    return [];
  }
}

export function renderToneLine(tone: SessionTone | null): string | null {
  if (!tone || tone.tags.length === 0) return null;
  return `[Last session tone: ${tone.tags.join(", ")}${tone.contexts.length > 0 ? ` (${tone.contexts.join("; ")})` : ""}]`;
}

/** Weighted flashback candidate ordering is owned by wake-up-builder; this
 *  helper returns eligible current rows with their strength inputs. */
export function listFlashbackCandidates(
  db: Database.Database,
  owner: string,
  limit = 200,
): Array<{
  id: number; content: string; memory_type: string | null; created_at: number;
  emotion_score: number | null; emotion_tags: string | null; confidence: number | null;
  importance_flags: string | null; topic: string | null; recall_count: number | null;
  last_recalled_at: number | null;
}> {
  try {
    return db.prepare(
      `SELECT id, content, memory_type, created_at, emotion_score, emotion_tags, confidence,
              importance_flags, topic, recall_count, last_recalled_at
       FROM long_term_memories
       WHERE ${GENERAL_CONTEXT}
       ORDER BY COALESCE(last_recalled_at, created_at) DESC LIMIT ?`,
    ).all(owner, Math.max(1, Math.min(limit, 500))) as ReturnType<typeof listFlashbackCandidates>;
  } catch {
    return [];
  }
}

/** Weighted pick: |emotion| >= 3, recent rows weigh more. Uses Math.random. */
export function pickEmotionalFlashback<T extends {
  readonly id: number;
  readonly emotion_score: number | null;
  readonly created_at: number;
}>(candidates: readonly T[], now = Date.now(), random: () => number = Math.random): T | null {
  const emotional = candidates.filter((row) => Math.abs(parseEmotionScore(row.emotion_score) ?? 0) >= 3);
  if (emotional.length === 0) return null;
  const weights = emotional.map((row) => {
    const emotion = Math.abs(parseEmotionScore(row.emotion_score) ?? 0);
    const days = Math.max(0, (now - row.created_at) / DAY_MS);
    return emotion * Math.exp(-days / 90);
  });
  const total = weights.reduce((sum, value) => sum + value, 0);
  if (total <= 0) return emotional[0] ?? null;
  let cursor = random() * total;
  for (let i = 0; i < emotional.length; i++) {
    cursor -= weights[i] ?? 0;
    if (cursor <= 0) return emotional[i] ?? null;
  }
  return emotional[emotional.length - 1] ?? null;
}

export interface EmotionalProfileSection {
  readonly lines: string[];
  readonly topics: number;
  readonly tags: number;
}

/** Build only the generated section body from current tagged durables. */
export function buildEmotionalProfileSection(db: Database.Database, owner: string): EmotionalProfileSection | null {
  let rows: EmotionRow[] = [];
  try {
    rows = db.prepare(
      `SELECT id, topic, emotion_tags, emotion_context, emotion_score, content, created_at
       FROM long_term_memories
       WHERE ${GENERAL_CONTEXT} AND emotion_tags IS NOT NULL AND trim(emotion_tags) != ''
       ORDER BY created_at DESC, id DESC LIMIT 200`,
    ).all(owner) as EmotionRow[];
    const forgotten = durableForgetSuppression(db, owner);
    if (forgotten.all) return null;
    rows = rows.filter((row) => !forgotten.ids.has(row.id));
  } catch {
    return null;
  }
  if (rows.length === 0) return { lines: [], topics: 0, tags: 0 };
  const tagCounts = new Map<string, number>();
  const topics = new Map<string, number>();
  for (const row of rows) {
    for (const tag of tagsOf(row)) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    const topic = row.topic?.trim() || "general";
    topics.set(topic, (topics.get(topic) ?? 0) + 1);
  }
  const topTags = [...tagCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  const activeTopics = [...topics.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const lines: string[] = [PROFILE_MARKER, ""];
  if (topTags.length > 0) lines.push(`Top tags: ${topTags.map(([tag, count]) => `${tag}(${count})`).join(", ")}`);
  for (const [topic] of activeTopics) {
    const trend = durableTrend(db, owner, topic) ?? "stable";
    const topicTags = new Map<string, number>();
    for (const row of rows) {
      if ((row.topic?.trim() || "general") !== topic) continue;
      for (const tag of tagsOf(row)) topicTags.set(tag, (topicTags.get(tag) ?? 0) + 1);
    }
    const top = [...topicTags.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
      .map(([tag, count]) => `${tag}(${count})`);
    lines.push(`- **${topic}**: trend ${trend}${top.length > 0 ? `. Top: ${top.join(", ")}` : ""}`);
  }
  const notable = [...rows]
    .filter((row) => Math.abs(parseEmotionScore(row.emotion_score) ?? 0) >= 3)
    .slice(0, 5);
  if (notable.length > 0) {
    lines.push("Notable emotional memories:");
    for (const row of notable) {
      const date = new Date(row.created_at).toISOString().slice(0, 10);
      const excerpt = redactSecrets(row.content).replace(/\s+/gu, " ").slice(0, 160);
      lines.push(`- ${date} (${row.topic?.trim() || "general"}): ${excerpt}`);
    }
  }
  return { lines, topics: activeTopics.length, tags: topTags.length };
}

/**
 * Replace only the generated section span. Content before the heading and
 * after the next `## ` heading is preserved byte-for-byte. Absent section:
 * append it without rewriting existing bytes.
 */
export function upsertGeneratedProfileSection(content: string, lines: readonly string[]): string {
  const section = lines.join("\n");
  const existing = content.split("\n");
  const start = existing.findIndex((line) => line.trim() === PROFILE_MARKER);
  if (start < 0) {
    if (lines.length === 0) return content;
    const separator = content.length === 0 ? "" : content.endsWith("\n") ? "\n" : "\n\n";
    return `${content}${separator}${section}\n`;
  }
  let end = existing.length;
  for (let i = start + 1; i < existing.length; i++) {
    if (/^##\s/.test(existing[i] ?? "")) { end = i; break; }
  }
  // Replace only the section's own heading/content lines. Blank lines between
  // the section and the next heading are outside the generated span and stay
  // byte-identical.
  let contentEnd = end;
  while (contentEnd > start + 1 && (existing[contentEnd - 1] ?? "").trim() === "") contentEnd--;
  return [...existing.slice(0, start), ...lines, ...existing.slice(contentEnd)].join("\n");
}

/**
 * Regenerate the profile section with a version CAS: the file is read,
 * generated, re-read, and written only when its hash still matches. A
 * concurrent owner edit wins and the previous section stays available.
 */
export function regenerateEmotionalProfile(
  db: Database.Database,
  owner: string,
  memoryDir: string,
): { updated: boolean; reason?: string; topics: number; tags: number } {
  const path = join(memoryDir, "core", "user_profile.md");
  let before: string;
  try {
    before = readFileSync(path, "utf-8");
  } catch {
    return { updated: false, reason: "profile-absent", topics: 0, tags: 0 };
  }
  const section = buildEmotionalProfileSection(db, owner);
  if (!section) return { updated: false, reason: "emotion-data-unavailable", topics: 0, tags: 0 };
  if (section.lines.length === 0) {
    // Distinguish a quiet period from a scope/eligibility change. With no
    // tagged durable anywhere, keep the previous section (B9). With tagged
    // rows that are only work-scoped, sealed or expired, the general section
    // is stale and must be removed rather than left behind.
    let anyTagged = false;
    try {
      anyTagged = db.prepare(
        `SELECT 1 FROM long_term_memories
         WHERE user_id = ? AND emotion_tags IS NOT NULL AND trim(emotion_tags) != ''
         LIMIT 1`,
      ).get(owner) !== undefined;
    } catch {
      return { updated: false, reason: "emotion-data-unavailable", topics: 0, tags: 0 };
    }
    if (!anyTagged) return { updated: false, reason: "no-emotion-data", topics: 0, tags: 0 };
  }
  const next = upsertGeneratedProfileSection(before, section.lines);
  if (next === before) return { updated: false, reason: "unchanged", topics: section.topics, tags: section.tags };
  let current: string;
  try {
    current = readFileSync(path, "utf-8");
  } catch {
    return { updated: false, reason: "profile-unreadable", topics: section.topics, tags: section.tags };
  }
  if (current !== before) {
    return { updated: false, reason: "version-conflict", topics: section.topics, tags: section.tags };
  }
  atomicWriteSync(path, next);
  return { updated: true, topics: section.topics, tags: section.tags };
}
