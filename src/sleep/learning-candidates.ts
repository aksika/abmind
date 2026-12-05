/**
 * sleep/learning-candidates.ts — bounded deterministic candidates for #1820
 * learning maintenance in step 05.
 *
 * The model only sees what these readers render and may only act on the
 * returned ids. Every query is owner-scoped, current/eligible and bounded.
 */

import type Database from "better-sqlite3";
import type { SleepDataAccess } from "../sleep-data-access.js";
import { decodeStringList } from "../personal-metadata.js";
import { claimsEquivalent, type DurableRow } from "../personal-durable.js";
import { isSuppressedByForget } from "../personal-forget.js";
import { redactSecrets } from "../redact-secrets.js";
import { hasExplicitChangeMarker } from "./proposals.js";

const MAX_DELIVERED = 30;
const MAX_CHANGE_PAIRS = 10;
const MAX_MERGE_PAIRS = 10;
const MAX_GRAPH_ROWS = 50;
const MAX_OUTCOME_TARGETS = 20;
const MAX_OWNER_MESSAGES = 60;

const ELIGIBLE = `superseded_by_id IS NULL AND classification <= 2 AND encrypted = 0
  AND (valid_from IS NULL OR valid_from <= date('now','localtime'))
  AND (valid_to IS NULL OR valid_to > date('now','localtime'))`;

type CandidateDurable = {
  id: number;
  revision: number;
  content: string;
  memory_type: string;
  applicability_scope: string;
  authority: string;
  topic: string | null;
  keywords: string | null;
  confidence: number | null;
  created_at: number;
  provenance: string;
};

export interface LearningCandidates {
  readonly deliveredSection: string;
  readonly ownerWindowSection: string;
  readonly changeSection: string;
  readonly mergeSection: string;
  readonly graphSection: string;
  readonly outcomeSection: string;
  readonly shownIds: number[];
  readonly relevanceIds: number[];
  readonly outcomeIds: number[];
  readonly changePairs: Array<{ oldId: number; newId: number }>;
  readonly mergePairs: Array<{ keepId: number; dropId: number }>;
  readonly graphRows: Array<{ id: number; revision: number; content: string; evidence: string }>;
  readonly sourceMessages: Array<{ id: number; role: string; content: string }>;
}

function suppressed(db: Database.Database, owner: string, id: number): boolean {
  try {
    return isSuppressedByForget(db, owner, { durableId: id });
  } catch {
    return true;
  }
}

function messageSuppressed(db: Database.Database, owner: string, id: number): boolean {
  try {
    return isSuppressedByForget(db, owner, { messageId: id });
  } catch {
    return true;
  }
}

function preview(text: string, max = 320): string {
  return redactSecrets(text.trim().replace(/\s+/g, " ")).slice(0, max);
}

function words(text: string): string[] {
  return [...new Set((text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []))];
}

function lexicalOverlap(a: string, b: string): number {
  const left = new Set(words(a));
  return words(b).filter((word) => left.has(word)).length;
}

function evidenceExcerpts(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return "";
    const text = parsed
      .map((entry) => (entry && typeof entry === "object"
        ? String((entry as Record<string, unknown>)["excerpt"] ?? "")
        : ""))
      .filter(Boolean)
      .join(" | ");
    return redactSecrets(text).slice(0, 1000);
  } catch {
    return "";
  }
}

export function loadLearningCandidates(
  db: Database.Database,
  sleepData: SleepDataAccess,
  owner: string,
  lastRunTs: number,
  _runStartedAt: number,
  now = Date.now(),
): LearningCandidates {
  const shown = new Set<number>();
  const graphRows: Array<{ id: number; revision: number; content: string; evidence: string }> = [];
  const sourceMessages: Array<{ id: number; role: string; content: string }> = [];

  // Owner conversation window: evidence for relevance/outcomes/change.
  let ownerWindow = "No owner conversation in the run window.";
  try {
    const messages = sleepData.getOpenLoopWindowMessages(owner, lastRunTs, MAX_OWNER_MESSAGES)
      .filter((message) => !messageSuppressed(db, owner, message.id));
    if (messages.length > 0) {
      ownerWindow = messages
        .map((message) => `[msg=${message.id}] [${message.role}] ${redactSecrets(message.content).slice(0, 300)}`)
        .join("\n");
      for (const message of messages.slice(0, MAX_OWNER_MESSAGES)) {
        sourceMessages.push({ id: message.id, role: message.role, content: message.content });
      }
    }
  } catch {
    ownerWindow = "Owner conversation unavailable.";
  }
  const ownerMessages = sourceMessages.filter((message) => message.role === "user");

  // Delivered or cited since the preceding run.
  let deliveredSection = "No durables were delivered or cited since the preceding run.";
  let deliveredRows: CandidateDurable[] = [];
  try {
    deliveredRows = db.prepare(
      `SELECT id, revision, content, memory_type, authority, topic, keywords, confidence, created_at, provenance
       FROM long_term_memories
       WHERE user_id = ? AND ${ELIGIBLE}
         AND (last_recalled_at > ?
              OR (json_valid(provenance) AND COALESCE(json_extract(provenance, '$.usage.lastCitedAt'), 0) > ?)
              OR (json_valid(provenance) AND COALESCE(json_extract(provenance, '$.usage.lastRejectedAt'), 0) > ?))
       ORDER BY COALESCE(last_recalled_at, 0) DESC, id DESC LIMIT ?`,
    ).all(owner, lastRunTs, lastRunTs, lastRunTs, MAX_DELIVERED) as CandidateDurable[];
    deliveredRows = deliveredRows.filter((row) => !suppressed(db, owner, row.id));
    if (deliveredRows.length > 0) {
      deliveredSection = deliveredRows.map((row) => {
        shown.add(row.id);
        return `[id=${row.id}] (${row.memory_type}${row.topic ? `, ${row.topic}` : ""}) ${preview(row.content)}`;
      }).join("\n");
    }
  } catch {
    deliveredSection = "Delivered/cited candidates unavailable.";
  }

  // Direct stores can nominate a change. The proposal fence requires an
  // owner-authoritative replacement before a nomination can close a claim.
  const changes: string[] = [];
  const changePairs: LearningCandidates["changePairs"] = [];
  try {
    const newRows = db.prepare(
      `SELECT id, content, content_original, memory_type, topic, applicability_scope, created_at
       FROM long_term_memories WHERE user_id = ? AND ${ELIGIBLE}
         AND created_at >= ?
       ORDER BY (authority IN ('user_statement', 'confirmed_decision')) DESC, created_at DESC, id DESC`,
    ).iterate(owner, lastRunTs) as Iterable<CandidateDurable & { content_original: string | null }>;
    const lookupOlder = db.prepare(
      `SELECT id, content, memory_type, topic FROM long_term_memories
       WHERE user_id = ? AND ${ELIGIBLE} AND memory_type = ? AND topic IS ?
         AND applicability_scope = ? AND (created_at, id) < (?, ?)
       ORDER BY created_at DESC, id DESC LIMIT 500`,
    );
    const pairs: Array<{ old: CandidateDurable; next: CandidateDurable }> = [];
    let changeClaims = 0;
    for (const next of newRows) {
      const hasMarker = hasExplicitChangeMarker(next.content)
        || (next.content_original !== null && hasExplicitChangeMarker(next.content_original));
      if (!hasMarker || suppressed(db, owner, next.id)) continue;
      if (++changeClaims > 20) break;
      const candidates = (lookupOlder.all(owner, next.memory_type, next.topic, next.applicability_scope, next.created_at, next.id) as CandidateDurable[])
        .filter((old) => lexicalOverlap(old.content, next.content) > 0 || (old.topic !== null && old.topic === next.topic))
        .filter((old) => !suppressed(db, owner, old.id))
        .sort((a, b) => lexicalOverlap(b.content, next.content) - lexicalOverlap(a.content, next.content))
        .slice(0, 2);
      for (const old of candidates) {
        if (pairs.length >= MAX_CHANGE_PAIRS) break;
        pairs.push({ old, next });
      }
      if (pairs.length >= MAX_CHANGE_PAIRS) break;
    }
    for (const pair of pairs) {
      shown.add(pair.old.id);
      shown.add(pair.next.id);
      changePairs.push({ oldId: pair.old.id, newId: pair.next.id });
      changes.push(`[change-candidate old=${pair.old.id} new=${pair.next.id}] old (${pair.old.memory_type}, ${pair.old.topic ?? "general"}): ${preview(pair.old.content)} || new: ${preview(pair.next.content)}`);
    }
  } catch {
    // Candidate generation failure leaves the section empty.
  }

  // Duplicate merge candidates: normalized equality or signature >= 0.95.
  const merges: string[] = [];
  const mergePairs: LearningCandidates["mergePairs"] = [];
  try {
    const rows = db.prepare(
      `SELECT * FROM long_term_memories WHERE user_id = ? AND ${ELIGIBLE}
       ORDER BY memory_type ASC, created_at DESC, id DESC LIMIT 300`,
    ).all(owner) as DurableRow[];
    const eligible = rows.filter((row) => !suppressed(db, owner, row.id));
    const paired = new Set<number>();
    for (let i = 0; i < eligible.length && merges.length < MAX_MERGE_PAIRS; i++) {
      const keep = eligible[i]!;
      if (paired.has(keep.id)) continue;
      for (let j = i + 1; j < eligible.length && merges.length < MAX_MERGE_PAIRS; j++) {
        const drop = eligible[j]!;
        if (paired.has(drop.id)) continue;
        if (keep.memory_type !== drop.memory_type) continue;
        if (keep.authority !== drop.authority) continue;
        if (keep.applicability_scope !== drop.applicability_scope) continue;
        if (keep.classification !== drop.classification) continue;
        if (!claimsEquivalent(keep, drop)) continue;
        paired.add(keep.id);
        paired.add(drop.id);
        shown.add(keep.id);
        shown.add(drop.id);
        mergePairs.push({ keepId: keep.id, dropId: drop.id });
        merges.push(`[merge-candidate keep=${keep.id} drop=${drop.id}] (${keep.memory_type}, ${keep.topic ?? "general"}): ${preview(keep.content)} || ${preview(drop.content)}`);
        break;
      }
    }
  } catch {
    // Merge candidates are optional.
  }

  // Legacy converted rows without a stored graph or settlement marker.
  let graphSection = "No converted durables require graph extraction.";
  try {
    const rows = db.prepare(
      `SELECT id, revision, content, memory_type, topic, evidence, provenance
       FROM long_term_memories
       WHERE user_id = ? AND ${ELIGIBLE}
         AND json_valid(provenance)
         AND (json_extract(provenance, '$.legacyId') IS NOT NULL
              OR json_extract(provenance, '$.reownedFrom') IS NOT NULL)
         AND json_extract(provenance, '$.graph') IS NULL
         AND json_extract(provenance, '$.graphExtractedAt') IS NULL
       ORDER BY created_at ASC, id ASC LIMIT ?`,
    ).all(owner, MAX_GRAPH_ROWS) as Array<CandidateDurable & { evidence: string }>;
    const eligible = rows.filter((row) => !suppressed(db, owner, row.id));
    if (eligible.length > 0) {
      graphSection = eligible.map((row) => {
        shown.add(row.id);
        const evidence = evidenceExcerpts(row.evidence);
        graphRows.push({ id: row.id, revision: row.revision, content: row.content, evidence });
        return `[id=${row.id}] (${row.memory_type}${row.topic ? `, ${row.topic}` : ""}) ${preview(row.content)}${evidence ? `\n  evidence: ${preview(evidence, 500)}` : ""}`;
      }).join("\n");
    }
  } catch {
    graphSection = "Graph candidates unavailable.";
  }

  // Outcome targets: delivered/cited goals, decisions, lessons plus current
  // targets newly matched by owner messages.
  const outcomes: string[] = [];
  const outcomeIds: number[] = [];
  try {
    const candidates = new Map<number, CandidateDurable>();
    for (const row of deliveredRows) {
      if (row.memory_type === "goal" || row.memory_type === "decision" || row.memory_type === "lesson") {
        candidates.set(row.id, row);
      }
    }
    const targets = ownerMessages.length === 0 ? [] : db.prepare(
      `SELECT id, revision, content, memory_type, authority, topic, keywords, confidence, created_at, provenance
       FROM long_term_memories
       WHERE user_id = ? AND ${ELIGIBLE}
         AND memory_type IN ('goal','decision','lesson')
       ORDER BY created_at DESC, id DESC`,
    ).iterate(owner) as Iterable<CandidateDurable>;
    for (const target of targets) {
      if (candidates.size >= MAX_OUTCOME_TARGETS) break;
      if (candidates.has(target.id) || suppressed(db, owner, target.id)) continue;
      const matched = ownerMessages.some((message) => {
        if (target.topic && message.content.toLowerCase().includes(target.topic.toLowerCase())) return true;
        if (decodeStringList(target.keywords).some((keyword) => message.content.toLowerCase().includes(keyword.toLowerCase()))) return true;
        return lexicalOverlap(target.content, message.content) >= 2;
      });
      if (matched) candidates.set(target.id, target);
    }
    for (const target of [...candidates.values()].slice(0, MAX_OUTCOME_TARGETS)) {
      shown.add(target.id);
      outcomeIds.push(target.id);
      outcomes.push(`[id=${target.id}] (${target.memory_type}, ${target.topic ?? "general"}, confidence ${target.confidence ?? 3}) ${preview(target.content)}`);
    }
  } catch {
    // Outcome targets are optional.
  }

  return {
    deliveredSection,
    ownerWindowSection: ownerWindow,
    changeSection: changes.length > 0 ? changes.join("\n") : "No explicit owner changes among current claims.",
    mergeSection: merges.length > 0 ? merges.join("\n") : "No equivalent duplicate candidates.",
    graphSection,
    outcomeSection: outcomes.length > 0 ? outcomes.join("\n") : "No goal, decision or lesson matches the run's owner messages.",
    shownIds: [...shown],
    relevanceIds: deliveredRows.map((row) => row.id),
    outcomeIds,
    changePairs,
    mergePairs,
    graphRows,
    sourceMessages,
  };
}
