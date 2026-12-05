/**
 * personal-backfill.ts — reviewed legacy metadata backfill (#1980 D9).
 *
 * Reads the legacy `extracted_memories` table through the caller's read-only
 * connection, maps `provenance.legacyId`, and fills only empty fields through
 * the metadata-only writer. Inspect writes nothing. Apply is idempotent and
 * resumable: a re-run fills whatever the interrupted run did not.
 */

import type Database from "better-sqlite3";
import {
  decodeStringList,
  normalizeKeywords,
  normalizeTopic,
  type DurableMetadata,
} from "./personal-metadata.js";
import { fillDurableMetadata, fillDurableUsage } from "./personal-durable.js";

export const BACKFILL_FIELDS = [
  "emotion_score",
  "emotion_tags",
  "emotion_context",
  "confidence",
  "importance_flags",
  "topic",
  "preserved_keyword",
  "created_by",
  "edited_by",
  "edited_at",
  "recall_count",
  "last_recalled_at",
  "recall_timestamps",
  "cited_count",
  "rejected_count",
  "relevance_score",
] as const;

export type BackfillField = (typeof BACKFILL_FIELDS)[number];

export interface BackfillInspect {
  liveRows: number;
  mapped: number;
  unmapped: number;
  unmappedLegacyIds: number[];
  perField: Record<BackfillField, number>;
  alreadySet: Record<BackfillField, number>;
  refused: Array<{ memoryId: number; reason: string }>;
  newModelFallback: number;
}

interface LiveRow {
  id: number;
  user_id: string;
  provenance: string;
  classification: number;
  content: string;
  emotion_score: number | null;
  emotion_tags: string | null;
  emotion_context: string | null;
  confidence: number | null;
  importance_flags: string | null;
  topic: string | null;
  keywords: string | null;
  created_by: string | null;
  edited_by: string | null;
  edited_at: number | null;
  recall_count: number | null;
  last_recalled_at: number | null;
  recall_timestamps: string | null;
  cited_count: number | null;
  rejected_count: number | null;
  relevance_score: number | null;
}

interface ProvenanceRecord {
  [key: string]: unknown;
}

function parseProvenance(raw: string): ProvenanceRecord {
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value as ProvenanceRecord : {};
  } catch {
    return {};
  }
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Re-own provenance stores either an owner string or a reviewed owner object. */
function reownedOwner(value: unknown): string | null {
  const direct = asString(value);
  if (direct !== null) return direct;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return asString((value as Record<string, unknown>)["owner"]);
  }
  return null;
}

function liveRows(db: Database.Database): LiveRow[] {
  return db.prepare(
    `SELECT id, user_id, provenance, classification, content, emotion_score, emotion_tags,
            emotion_context, confidence, importance_flags, topic, keywords, created_by, edited_by, edited_at,
            recall_count, last_recalled_at, recall_timestamps, cited_count, rejected_count, relevance_score
     FROM long_term_memories ORDER BY id ASC`,
  ).all() as LiveRow[];
}

interface MatchedRow {
  live: LiveRow;
  legacy: Record<string, unknown>;
  provenance: ProvenanceRecord;
}

function matchRows(live: LiveRow[], legacyRows: Map<string, Record<string, unknown>>): {
  matched: MatchedRow[];
  unmappedLegacyIds: number[];
  newModel: LiveRow[];
} {
  const matched: MatchedRow[] = [];
  const seenLegacy = new Set<string>();
  const newModel: LiveRow[] = [];
  for (const row of live) {
    const provenance = parseProvenance(row.provenance);
    const legacyId = provenance["legacyId"];
    if (legacyId === undefined || legacyId === null) {
      newModel.push(row);
      continue;
    }
    const key = String(legacyId);
    const legacy = legacyRows.get(key);
    if (!legacy) continue;
    const legacyOwner = asString(legacy["user_id"]);
    const reownedFrom = reownedOwner(provenance["reownedFrom"]);
    if (legacyOwner !== row.user_id && legacyOwner !== reownedFrom) continue;
    matched.push({ live: row, legacy, provenance });
    seenLegacy.add(key);
  }
  const unmappedLegacyIds: number[] = [];
  for (const [id, legacy] of legacyRows) {
    if (seenLegacy.has(id)) continue;
    const legacyId = asNumber(legacy["id"]);
    if (legacyId !== null) unmappedLegacyIds.push(legacyId);
  }
  unmappedLegacyIds.sort((a, b) => a - b);
  return { matched, unmappedLegacyIds, newModel };
}

function legacyField(legacy: Record<string, unknown>, field: BackfillField): unknown {
  switch (field) {
    case "emotion_score": return legacy["emotion_score"];
    case "emotion_tags": return legacy["emotion_tags"];
    case "emotion_context": return legacy["emotion_context"];
    case "confidence": return legacy["confidence"];
    case "importance_flags": return legacy["importance_flags"];
    case "topic": return legacy["topic"];
    case "preserved_keyword": return legacy["preserved_keyword"];
    case "created_by": return legacy["created_by"];
    case "edited_by": return legacy["edited_by"];
    case "edited_at": return legacy["edited_at"];
    case "recall_count": return legacy["recall_count"];
    case "last_recalled_at": return legacy["last_recalled_at"];
    case "recall_timestamps": return legacy["recall_timestamps"];
    case "cited_count": return legacy["cited_count"];
    case "rejected_count": return legacy["rejected_count"];
    case "relevance_score": return legacy["relevance_score"];
  }
}

function hasValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "number") return Number.isFinite(value);
  return true;
}

function liveField(row: LiveRow, field: BackfillField): unknown {
  if (field === "preserved_keyword") return row.keywords;
  return row[field];
}

const USAGE_FIELDS: ReadonlySet<BackfillField> = new Set([
  "recall_count", "last_recalled_at", "recall_timestamps",
  "cited_count", "rejected_count", "relevance_score",
]);

function parseTimestampList(value: unknown): number[] | null {
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(parsed)) return null;
  const out = parsed.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  out.sort((left, right) => left - right);
  return out.length === 0 ? null : out.slice(-20);
}

function usageFor(legacy: Record<string, unknown>): Parameters<typeof fillDurableUsage>[1]["usage"] {
  return {
    recallCount: asNumber(legacy["recall_count"]),
    lastRecalledAt: asNumber(legacy["last_recalled_at"]),
    recallTimestamps: parseTimestampList(legacy["recall_timestamps"]),
    citedCount: asNumber(legacy["cited_count"]),
    rejectedCount: asNumber(legacy["rejected_count"]),
    relevanceScore: asNumber(legacy["relevance_score"]),
  };
}

function metadataFor(row: MatchedRow): { metadata: DurableMetadata; origin: { createdBy?: string | null; editedBy?: string | null; editedAt?: number | null } } {
  const legacy = row.legacy;
  const sealed = row.live.classification >= 3;
  const topic = normalizeTopic(asString(legacy["topic"]));
  const importance = decodeStringList(asString(legacy["importance_flags"]));
  if (asString(legacy["tier"])?.toLowerCase() === "core" && !importance.includes("core")) {
    importance.push("core");
  }
  const tags = decodeStringList(asString(legacy["emotion_tags"]));
  const keywords = normalizeKeywords((asString(legacy["preserved_keyword"]) ?? "").split(","));
  return {
    metadata: {
      emotionScore: asNumber(legacy["emotion_score"]),
      ...(tags.length > 0 ? { emotionTags: tags } : {}),
      ...(asString(legacy["emotion_context"]) !== null && !sealed ? { emotionContext: asString(legacy["emotion_context"]) } : {}),
      confidence: asNumber(legacy["confidence"]),
      ...(importance.length > 0 ? { importanceFlags: importance } : {}),
      ...(topic !== null && topic !== "general" && !sealed ? { topic } : {}),
      ...(keywords.length > 0 && !sealed ? { keywords } : {}),
    },
    origin: {
      createdBy: asString(legacy["created_by"]),
      editedBy: asString(legacy["edited_by"]),
      editedAt: asNumber(legacy["edited_at"]),
    },
  };
}

/** Writes nothing. Per-field counts describe what apply would fill. */
export function inspectLegacyBackfill(db: Database.Database, source: Database.Database): BackfillInspect {
  const legacyRows = new Map<string, Record<string, unknown>>();
  const rows = source.prepare("SELECT * FROM extracted_memories").all() as Array<Record<string, unknown>>;
  for (const row of rows) {
    const id = asNumber(row["id"]);
    if (id !== null) legacyRows.set(String(id), row);
  }
  const live = liveRows(db);
  const { matched, unmappedLegacyIds, newModel } = matchRows(live, legacyRows);
  const perField = Object.fromEntries(BACKFILL_FIELDS.map((field) => [field, 0])) as Record<BackfillField, number>;
  const alreadySet = Object.fromEntries(BACKFILL_FIELDS.map((field) => [field, 0])) as Record<BackfillField, number>;
  const refused: Array<{ memoryId: number; reason: string }> = [];
  for (const row of matched) {
    const sealed = row.live.classification >= 3;
    for (const field of BACKFILL_FIELDS) {
      if (sealed && (field === "preserved_keyword" || field === "topic" || field === "emotion_context" || USAGE_FIELDS.has(field))) {
        if (hasValue(legacyField(row.legacy, field))) {
          refused.push({ memoryId: row.live.id, reason: `class-3 row refuses ${field}` });
        }
        continue;
      }
      if (hasValue(legacyField(row.legacy, field))) perField[field]++;
      if (hasValue(liveField(row.live, field))) alreadySet[field]++;
    }
  }
  return {
    liveRows: live.length,
    mapped: matched.length,
    unmapped: unmappedLegacyIds.length,
    unmappedLegacyIds,
    perField,
    alreadySet,
    refused,
    newModelFallback: newModel.filter((row) => {
      const provenance = parseProvenance(row.provenance);
      return asString(provenance["topic"]) !== null && asString(provenance["actor"]) !== null;
    }).length,
  };
}

export interface BackfillApplyResult {
  mapped: number;
  updated: number;
  skipped: number;
  newModelUpdated: number;
}

/** Fill only empty fields. Re-running converges and never overwrites. */
export function applyLegacyBackfill(db: Database.Database, source: Database.Database): BackfillApplyResult {
  const legacyRows = new Map<string, Record<string, unknown>>();
  const rows = source.prepare("SELECT * FROM extracted_memories").all() as Array<Record<string, unknown>>;
  for (const row of rows) {
    const id = asNumber(row["id"]);
    if (id !== null) legacyRows.set(String(id), row);
  }
  const live = liveRows(db);
  const { matched, newModel } = matchRows(live, legacyRows);
  let updated = 0;
  let skipped = 0;
  const writeChunk = (chunk: MatchedRow[]): void => {
    db.transaction(() => {
      for (const row of chunk) {
        const { metadata, origin } = metadataFor(row);
        const result = fillDurableMetadata(db, {
          userId: row.live.user_id,
          memoryId: row.live.id,
          metadata,
          origin,
        });
        const usage = row.live.classification >= 3
          ? { updated: false }
          : fillDurableUsage(db, {
              userId: row.live.user_id,
              memoryId: row.live.id,
              usage: usageFor(row.legacy),
            });
        if (result.updated || usage.updated) updated++;
        else skipped++;
      }
    })();
  };
  for (let index = 0; index < matched.length; index += 200) {
    writeChunk(matched.slice(index, index + 200));
  }
  let newModelUpdated = 0;
  for (const row of newModel) {
    const provenance = parseProvenance(row.provenance);
    const metadata: DurableMetadata = {
      topic: normalizeTopic(asString(provenance["topic"])),
    };
    const origin = { createdBy: asString(provenance["actor"]) };
    const result = fillDurableMetadata(db, {
      userId: row.user_id,
      memoryId: row.id,
      metadata,
      origin,
    });
    if (result.updated) newModelUpdated++;
  }
  return { mapped: matched.length, updated, skipped, newModelUpdated };
}
