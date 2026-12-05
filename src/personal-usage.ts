/**
 * personal-usage.ts — delivery, citation and reaction usage binding (#1820).
 *
 * Only final owner packets bind refs to an execution. Counters are written
 * once per execution through the personal writer; failures are logged and
 * never fail the recall or completion that produced them.
 */

import type Database from "better-sqlite3";
import { recordDurableDelivery, recordDurableCitation } from "./personal-durable.js";
import { recordEpisodeDelivery } from "./personal-episodes.js";
import { detectCitations } from "./citation-detector.js";
import { logWarn } from "./mem-logger.js";
import type { HostSessionStateStore, DeliveredRef } from "./host-integration/session-state.js";
import type { ExecutionIdentity } from "./host-integration/types.js";
import type { OwnedRecallPacket } from "./owned-recall-contract.js";

const TAG = "personal-usage";

export interface UsageIdentity {
  readonly principalId: string;
  readonly host?: string;
  readonly conversationId?: string;
  readonly executionId?: string;
}

/** Session-state methods key sessions by principal/host/conversation only. */
export function asExecutionIdentity(identity: UsageIdentity): ExecutionIdentity {
  return {
    principalId: identity.principalId,
    conversationId: identity.conversationId ?? "",
    executionId: identity.executionId ?? "",
    host: identity.host ?? "",
    origin: "",
    automaticWriteOwner: identity.principalId,
  };
}

function durableRevisionOf(version: string): number | null {
  const parsed = Number(version);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Record the final packet's delivered refs and increment each durable once
 * per execution. A changed source or writer failure never fails recall.
 */
export function recordPacketDeliveries(
  db: Database.Database,
  state: HostSessionStateStore | undefined,
  identity: UsageIdentity,
  packet: OwnedRecallPacket,
  now = Date.now(),
): void {
  if (!state || !identity.executionId) return;
  const refs: DeliveredRef[] = [];
  for (const item of packet.items) {
    if (item.ref.kind !== "db") continue;
    if (item.ref.layer !== "durable" && item.ref.layer !== "episode") continue;
    refs.push({ layer: item.ref.layer, recordId: item.ref.recordId, version: item.ref.version });
  }
  if (refs.length === 0) return;
  try {
    const exec = asExecutionIdentity(identity);
    const fresh = state.recordDeliveries(exec, identity.executionId, refs);
    for (const ref of fresh) {
      if (ref.layer === "durable") {
        const revision = durableRevisionOf(ref.version);
        if (revision === null) continue;
        recordDurableDelivery(db, {
          userId: identity.principalId,
          memoryId: ref.recordId,
          expectedRevision: revision,
          at: now,
        });
      }
    }
    // Episode deliveries update their clock even when repeated in one
    // execution; this is a timestamp, not a counter.
    for (const ref of refs) {
      if (ref.layer !== "episode") continue;
      recordEpisodeDelivery(db, identity.principalId, ref.recordId, now);
    }
  } catch (err) {
    logWarn(TAG, `delivery counter write skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const SUPPORT_RE = /\[SUPPORT:\s*([^\]]*)\]/giu;
const DURABLE_REF_RE = /^db:durable:([1-9]\d*):(.+):([1-9]\d*)$/u;

export function supportRefsIn(text: string): Array<{ memoryId: number; owner: string; revision: number }> {
  const out: Array<{ memoryId: number; owner: string; revision: number }> = [];
  let match: RegExpExecArray | null;
  SUPPORT_RE.lastIndex = 0;
  while ((match = SUPPORT_RE.exec(text)) !== null) {
    for (const raw of (match[1] ?? "").split(/[,\s]+/u)) {
      const trimmed = raw.trim();
      const ref = DURABLE_REF_RE.exec(trimmed);
      if (!ref) continue;
      const memoryId = Number(ref[1]);
      const revision = Number(ref[3]);
      if (!Number.isSafeInteger(memoryId) || !Number.isSafeInteger(revision)) continue;
      out.push({ memoryId, owner: ref[2] ?? "", revision });
    }
  }
  return out;
}

/**
 * B5: count only refs delivered to this execution, revalidated as the same
 * current revision at write time. The execution claim makes replay a no-op.
 */
export function applyCompletionUsage(
  db: Database.Database,
  state: HostSessionStateStore | undefined,
  identity: UsageIdentity,
  assistantText: string | undefined,
  now = Date.now(),
): { cited: number } {
  if (!state || !identity.executionId || !assistantText?.trim()) return { cited: 0 };
  try {
    const exec = asExecutionIdentity(identity);
    const delivered = state.listDeliveries(exec, identity.executionId)
      .filter((ref) => ref.layer === "durable");
    if (delivered.length === 0) return { cited: 0 };
    const byId = new Map<number, { revision: number; content: string }>();
    const ids = [...new Set(delivered.map((ref) => ref.recordId))];
    if (ids.length > 0) {
      const placeholders = ids.map(() => "?").join(",");
      const rows = db.prepare(
        `SELECT id, revision, content FROM long_term_memories
         WHERE user_id = ? AND id IN (${placeholders}) AND superseded_by_id IS NULL
           AND classification <= 2 AND encrypted = 0
           AND (valid_to IS NULL OR valid_to > date('now','localtime'))`,
      ).all(identity.principalId, ...ids) as Array<{ id: number; revision: number; content: string }>;
      for (const row of rows) byId.set(row.id, { revision: row.revision, content: row.content });
    }
    const eligible = delivered.filter((ref) => {
      const row = byId.get(ref.recordId);
      return row !== undefined && String(row.revision) === ref.version;
    });
    if (eligible.length === 0) return { cited: 0 };
    const eligibleIds = new Set(eligible.map((ref) => ref.recordId));
    const citedIds = new Set<number>();
    for (const ref of supportRefsIn(assistantText)) {
      if (ref.owner !== identity.principalId) continue;
      const row = byId.get(ref.memoryId);
      if (!row) continue;
      if (!eligibleIds.has(ref.memoryId)) continue;
      if (String(ref.revision) !== String(row.revision)) continue;
      citedIds.add(ref.memoryId);
    }
    const contentMatches = detectCitations(
      assistantText,
      eligible.map((ref) => ({ id: ref.recordId, contentEn: byId.get(ref.recordId)?.content ?? "" })),
    );
    for (const id of contentMatches) if (eligibleIds.has(id)) citedIds.add(id);
    let cited = 0;
    for (const id of citedIds) {
      const row = byId.get(id);
      if (!row) continue;
      // One citation per durable per execution, independent of a revision
      // change that happened between delivery and completion.
      if (!state.claimUsage(exec, identity.executionId, `cite:${id}`)) continue;
      const result = recordDurableCitation(db, {
        userId: identity.principalId,
        memoryId: id,
        expectedRevision: row.revision,
        at: now,
      });
      if (result.recorded) cited++;
    }
    return { cited };
  } catch (err) {
    logWarn(TAG, `completion citation write skipped: ${err instanceof Error ? err.message : String(err)}`);
    return { cited: 0 };
  }
}

/** Claim one reaction's usage increment for this execution/emoji/ref. */
export function claimReactionUsage(
  state: HostSessionStateStore | undefined,
  identity: UsageIdentity,
  emoji: string,
  memoryId: number,
): boolean {
  if (!state || !identity.executionId) return true;
  try {
    return state.claimUsage(asExecutionIdentity(identity), identity.executionId, `react:${emoji}:${memoryId}`);
  } catch {
    return true;
  }
}
