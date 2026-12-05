/**
 * personal-controls.ts — Owner inspect/explain/correct/scope/forget across
 * the supported API/CLI/MCP surfaces (C4 + absorbed #1926, #1930 M4).
 *
 * Explanations consume real owner evidence and diagnostics rather than
 * inventing a rationale. Corrections and scope restrictions reuse the
 * revision-safe mutation boundary. Applicability scope is never confused
 * with access permission, and another principal gains no authority.
 */

import type Database from "better-sqlite3";
import { requirePersonalRoute } from "./personal-readiness.js";
import { getEpisode } from "./personal-episodes.js";
import { getDurable } from "./personal-durable.js";
import { resolveCurrentBelief } from "./personal-beliefs.js";
import { rawEvidenceSafe } from "./personal-recall.js";
import { isSuppressedByForget } from "./personal-forget.js";
import { OWNED_RECALL_CONTRACT, OWNED_PROFILE_BOUNDS } from "./owned-recall-contract.js";
import { decodeStringList } from "./personal-metadata.js";
import type { MemoryManager } from "./memory-manager.js";

export type InspectResult =
  | { found: true; layer: "episode" | "durable" | "raw"; owner: string; record: Record<string, unknown>; evidence: unknown }
  | { found: false; reason: string };

/** Owner-scoped inspect: layer, type, origin, evidence, applicability,
 *  current vs historical status. Another principal gains no authority. */
export function inspectPersonal(
  db: Database.Database,
  callerOwner: string,
  target: { layer: "episode" | "durable" | "raw"; id: number },
): InspectResult {
  requirePersonalRoute(db, "recall");
  if (target.layer === "episode") {
    const row = getEpisode(db, callerOwner, target.id);
    if (!row) return { found: false, reason: "episode not found or not owned by caller" };
    if (row.classification >= 3) return { found: false, reason: "sealed episode requires its safe projection" };
    if (isSuppressedByForget(db, callerOwner, { episodeId: row.id })) {
      return { found: false, reason: "forgotten: affected reads stay blocked" };
    }
    return {
      found: true,
      layer: "episode",
      owner: callerOwner,
      record: {
        id: row.id,
        topic: row.topic,
        startTs: row.start_ts,
        endTs: row.end_ts,
        prominence: row.prominence,
        lastDeliveredAt: row.last_delivered_at ?? null,
        prominenceDecayedRunAt: row.prominence_decayed_run_at ?? null,
      },
      evidence: (() => {
        try {
          return JSON.parse(row.evidence_excerpts);
        } catch {
          return [];
        }
      })(),
    };
  }
  if (target.layer === "durable") {
    const row = getDurable(db, callerOwner, target.id);
    if (!row) return { found: false, reason: "durable memory not found or not owned by caller" };
    if (row.classification >= 3) return { found: false, reason: "sealed durable memory requires its safe projection" };
    if (isSuppressedByForget(db, callerOwner, { durableId: row.id })) {
      return { found: false, reason: "forgotten: affected reads stay blocked" };
    }
    return {
      found: true,
      layer: "durable",
      owner: callerOwner,
      record: {
        id: row.id,
        memoryType: row.memory_type,
        authority: row.authority,
        scope: row.applicability_scope,
        revision: row.revision,
        supersededBy: row.superseded_by_id,
        validTo: row.valid_to,
        emotionScore: row.emotion_score,
        emotionTags: decodeStringList(row.emotion_tags),
        emotionContext: row.emotion_context,
        confidence: row.confidence,
        importanceFlags: decodeStringList(row.importance_flags),
        topic: row.topic,
        keywords: decodeStringList(row.keywords),
        createdBy: row.created_by,
        editedBy: row.edited_by,
        editedAt: row.edited_at,
        recallCount: row.recall_count,
        lastRecalledAt: row.last_recalled_at,
        recallTimestamps: (() => {
          try {
            const parsed: unknown = JSON.parse(row.recall_timestamps ?? "[]");
            return Array.isArray(parsed) ? parsed.filter((v): v is number => typeof v === "number") : [];
          } catch {
            return [];
          }
        })(),
        citedCount: row.cited_count,
        rejectedCount: row.rejected_count,
        relevanceScore: row.relevance_score,
      },
      evidence: (() => {
        try {
          return JSON.parse(row.evidence);
        } catch {
          return [];
        }
      })(),
    };
  }
  const msg = db.prepare("SELECT id, user_id, session_id, role, content, timestamp FROM messages WHERE id = ? AND user_id = ?").get(
    target.id,
    callerOwner,
  ) as Record<string, unknown> | undefined;
  if (!msg) return { found: false, reason: "raw message not found or not owned by caller" };
  if (!rawEvidenceSafe(db, callerOwner, target.id)) return { found: false, reason: "raw source requires its safe projection" };
  if (isSuppressedByForget(db, callerOwner, { messageId: target.id })) {
    return { found: false, reason: "forgotten: affected reads stay blocked" };
  }
  return { found: true, layer: "raw", owner: callerOwner, record: msg, evidence: [] };
}

/**
 * Explain why a particular recall returned a memory: runs the owned recall
 * for the same profile/query and consumes the actual packet item — its
 * source-safe ref, rationale, provenance and status — rather than a second
 * retrieval implementation. Never invents a rationale.
 */
export async function explainPersonal(
  db: Database.Database,
  memoryDir: string,
  callerOwner: string,
  input: { profile: "recall_fast" | "recall_normal" | "recall_full"; query: string; memoryLayer: "durable" | "episode"; memoryId: number },
): Promise<{ explained: boolean; reason: string; evidence: unknown }> {
  requirePersonalRoute(db, "recall");
  const { ownedRecall } = await import("./owned-recall.js");
  const manager = {
    db,
    config: { memoryDir },
    getOwnerSnapshot: () => callerOwner,
    getEmbeddingProvider: () => null,
  } as unknown as MemoryManager;
  const packet = await ownedRecall(manager, {
    contract: OWNED_RECALL_CONTRACT,
    profile: input.profile,
    identity: { principal: callerOwner },
    ...(input.profile === "recall_fast" ? { rawTurn: input.query } : { query: { text: input.query } }),
    capacity: { maxItems: OWNED_PROFILE_BOUNDS[input.profile].maxItems },
  });
  const item = packet.items.find((i) =>
    i.ref.kind === "db" && i.ref.layer === input.memoryLayer && i.ref.recordId === input.memoryId);
  if (!item || item.ref.kind !== "db") {
    return {
      explained: false,
      reason: `memory was not returned by that recall (status=${packet.status}; ${packet.omissionReasons.join("; ") || "no omission reasons"})`,
      evidence: [],
    };
  }
  if (input.memoryLayer === "durable") {
    const row = getDurable(db, callerOwner, input.memoryId);
    if (!row) return { explained: false, reason: "durable memory not owned by caller", evidence: [] };
    const belief = resolveCurrentBelief(db, callerOwner, (() => {
      try {
        return JSON.parse(row.applicability_scope) as Record<string, unknown>;
      } catch {
        return { scope: "general" };
      }
    })());
    return {
      explained: true,
      reason: `score=${(item.score ?? 0).toFixed(3)} rationale=${item.rationale} belief=${belief.status} provenance=${item.excerptProvenance}`,
      evidence: (() => {
        try {
          return JSON.parse(row.evidence);
        } catch {
          return [];
        }
      })(),
    };
  }
  const row = getEpisode(db, callerOwner, input.memoryId);
  if (!row) return { explained: false, reason: "episode not owned by caller", evidence: [] };
  return {
    explained: true,
    reason: `score=${(item.score ?? 0).toFixed(3)} rationale=${item.rationale} prominence=${row.prominence} provenance=${item.excerptProvenance}`,
    evidence: (() => {
      try {
        return JSON.parse(row.evidence_excerpts);
      } catch {
        return [];
      }
    })(),
  };
}
