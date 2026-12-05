/**
 * personal-sleep.ts — Dreamy grouping + selective durable promotion seam
 * (#1930 M2).
 *
 * Dreamy's grouping and learning run through the existing host-supplied
 * sleep runtime. Abmind owns deterministic validation, writes, settlement
 * and retention. No generative or judgment model enters here.
 *
 * Grouping preserves conversation, execution and principal boundaries and
 * chronology, including topic switches and later returns. Durable promotion
 * is selective and keeps user statements, confirmed decisions, agent
 * proposals and inferences distinguishable. Sufficient scoped excerpts and
 * metadata are preserved before raw pruning.
 */

import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { getAbmindEnv } from "./env-schema.js";
import type { IEmbeddingProvider } from "./embedding-provider.js";
import { groupExchangesByTopic } from "./personal-episodes.js";
import type { EpisodeInput } from "./personal-episodes.js";
import { findClaimConflicts } from "./personal-beliefs.js";
import type { PrivateMemoryMutationStore } from "./private-memory-mutation-store.js";
import { isPersonalReady, getPersonalState } from "./personal-schema.js";
import { writeReceipts } from "./sleep/receipts.js";
import { abmindHome } from "./mem-paths.js";
import { readDeclaredTopicProfiles } from "./wiki/profiles.js";
import { CONSUMED_SESSION_SQL, isDurableTypeAllowedForPurpose, purposeOfMessage } from "./sleep/session-classification.js";
import type { SessionPurpose } from "./sleep/session-classification.js";
import {
  GENERAL_TOPIC,
  TOPIC_LABELING_DEADLINE_MS,
  builtinTopicProfileSource,
  labelTopicExchanges,
  latestEpisodeTopicForSession,
} from "./sleep/topic-profiles.js";

export type SleepExchangeDescriptor = {
  userMessageId: number;
  userTs: number;
  sessionId: string;
  topic: string;
  responseMessageIds: number[];
};

type ExcerptLookup =
  | { kind: "ok"; excerpt: string; classification: number }
  | { kind: "missing" }
  | { kind: "error"; message: string };

function excerptFor(db: Database.Database, owner: string, messageId: number): ExcerptLookup {
  let row: { content: string } | undefined;
  try {
    row = db.prepare("SELECT content FROM messages WHERE id = ? AND user_id = ?").get(messageId, owner) as
      | { content: string }
      | undefined;
  } catch (err) {
    // A read fault is systemic, not one group's data problem. The caller must
    // hold settlement instead of receipting the exchange as unpreservable.
    return { kind: "error", message: err instanceof Error ? err.message : String(err) };
  }
  if (!row) return { kind: "missing" };
  // Sealed exact values never enter plaintext excerpts: messages are raw
  // evidence, and class-3 exact values live only in sealed durable rows.
  // Excerpts here are bounded source quotes for grounding, not secrets.
  return { kind: "ok", excerpt: row.content.slice(0, 500), classification: 1 };
}

/**
 * Group settled exchanges into episodes through the single writer.
 * Idempotent: replay of accepted grouping returns existing episodes.
 */
export function groupSleepExchanges(
  db: Database.Database,
  store: PrivateMemoryMutationStore,
  owner: string,
  exchanges: SleepExchangeDescriptor[],
  actorId: string,
  opts?: { onReject?: (sourceIds: number[], reason: string) => void },
): Array<{ episodeId: number; replayed: boolean }> {
  if (!isPersonalReady(db)) throw new Error("personal learning refused: dataset not ready");
  const prepared = new Map<number, { sourceIds: number[]; evidence: EpisodeInput["evidenceExcerpts"] }>();
  const descriptors = exchanges.map(exchange => {
    const sourceIds = [exchange.userMessageId, ...exchange.responseMessageIds];
    const evidence: EpisodeInput["evidenceExcerpts"] = [];
    for (const mid of sourceIds) {
      const source = excerptFor(db, owner, mid);
      if (source.kind === "error") {
        throw new Error(`episode evidence read failed for message ${mid}: ${source.message}`);
      }
      if (source.kind === "missing" || !source.excerpt.trim()) {
        opts?.onReject?.(sourceIds, `source message ${mid} has no preservable text`);
        return { ...exchange, excluded: true };
      }
      evidence.push({ messageId: mid, excerpt: source.excerpt, classification: source.classification });
    }
    prepared.set(exchange.userMessageId, { sourceIds, evidence });
    return exchange;
  });
  // Reject invalid exchanges before merging topics so a blank turn that
  // inherits its neighbor's topic cannot discard valid episode evidence.
  const groups = groupExchangesByTopic(descriptors);
  const results: Array<{ episodeId: number; replayed: boolean }> = [];
  // Link returns to the same topic: track last episode per topic.
  const lastByTopic = new Map<string, number>();
  try {
    const existing = db.prepare("SELECT id, topic FROM short_term_memories WHERE user_id = ? ORDER BY start_ts ASC").all(owner) as Array<{
      id: number;
      topic: string;
    }>;
    for (const e of existing) lastByTopic.set(e.topic, e.id);
  } catch { /* ignore */ }
  for (const g of groups) {
    const members = g.sourceMessageIds.map(id => {
      const member = prepared.get(id);
      if (!member) throw new Error(`episode lost prepared evidence for message ${id}`);
      return member;
    });
    const sourceIds = members.flatMap(member => member.sourceIds);
    const evidence = members.flatMap(member => member.evidence);
    const prev = lastByTopic.get(g.topic) ?? null;
    const endTs = (db.prepare(`SELECT MAX(timestamp) AS ts FROM messages WHERE user_id = ? AND id IN (${sourceIds.map(() => "?").join(",")})`).get(owner, ...sourceIds) as { ts: number }).ts;
    const created = store.createPersonalEpisode({
      userId: owner,
      topic: g.topic,
      startTs: g.startTs,
      endTs: Math.max(g.endTs, endTs),
      sessionIds: g.sessionIds,
      sourceMessageIds: sourceIds,
      evidenceExcerpts: evidence,
      prevEpisodeId: prev,
      actorId,
    });
    results.push({ episodeId: created.id, replayed: created.replayed });
    if (!created.replayed) lastByTopic.set(g.topic, created.id);
  }
  return results;
}

export type DurableProposal = {
  memoryType: string;
  content: string;
  authority: "user_statement" | "confirmed_decision" | "agent_proposal" | "inference";
  authorityBasis: string;
  applicabilityScope?: Record<string, unknown>;
  evidence: Array<{ kind: string; ref: string; excerpt: string; classification: number }>;
  classification?: number;
  emotionScore?: number;
  emotionTags?: string[];
  emotionContext?: string;
  confidence?: number;
  importanceFlags?: string[];
  topic?: string;
  keywords?: string[];
};

/**
 * Selective durable promotion from one episode. Keeps authority classes
 * distinguishable; a discussion never becomes an approved fact, and ordinary
 * proposals are not authority to approve an agent suggestion as a user
 * decision. Zero durable memories is valid when processing explicitly
 * determined none should be learned (caller passes empty proposals with
 * an explicit disposition).
 */
export function promoteEpisode(
  db: Database.Database,
  store: PrivateMemoryMutationStore,
  owner: string,
  episodeId: number,
  proposals: DurableProposal[],
  actorId: string,
  opts?: { explicitNoLearn?: boolean },
): Array<{ durableId: number }> {
  if (!isPersonalReady(db)) throw new Error("personal learning refused: dataset not ready");
  const episode = db.prepare("SELECT id, topic, source_message_ids FROM short_term_memories WHERE id = ? AND user_id = ?").get(episodeId, owner) as
    | { id: number; topic: string; source_message_ids: string }
    | undefined;
  if (!episode) throw new Error("episode not found or not owned");
  if (proposals.length === 0) {
    if (!opts?.explicitNoLearn) throw new Error("empty promotion requires explicitNoLearn disposition");
    return [];
  }
  const sourceIds: unknown = JSON.parse(episode.source_message_ids);
  if (!Array.isArray(sourceIds)) throw new Error("invalid episode source evidence");
  return db.transaction(() => {
    const results: Array<{ durableId: number }> = [];
    for (const p of proposals) {
      if (p.evidence.some(e => !sourceIds.includes(Number(/^(?:messages:)?([1-9]\d*)$/.exec(e.ref)?.[1])))) throw new Error("promotion evidence must belong to its episode");
      // Authority guard: agent text, summaries or model claims cannot supply
      // user authority. User classes require user evidence.
      if ((p.authority === "user_statement" || p.authority === "confirmed_decision") && !p.evidence.some((e) => e.kind === "user_message" || e.kind === "user_confirmation")) {
        throw new Error("user authority requires user evidence");
      }
      // Agent proposals never become approved decisions through consolidation.
      if (p.authority === "confirmed_decision" && p.authorityBasis.includes("agent proposal")) {
        throw new Error("agent proposal cannot be promoted to confirmed decision");
      }
      // Idempotent replay: the same episode content promotes once. Exact
      // json_extract (not LIKE) so episode 5 never matches episode 51.
      const existing = db.prepare(
        "SELECT id FROM long_term_memories WHERE user_id = ? AND content = ? AND json_valid(provenance) AND json_extract(provenance, '$.episodeId') = ? LIMIT 1",
      ).get(owner, p.content.trim(), episodeId) as { id: number } | undefined;
      if (existing) {
        results.push({ durableId: existing.id });
        continue;
      }
      const stored = store.storePersonalDurable({
        userId: owner,
        memoryType: p.memoryType,
        content: p.content,
        authority: p.authority,
        authorityBasis: p.authorityBasis,
        applicabilityScope: p.applicabilityScope,
        provenance: { episodeId, actor: actorId },
        evidence: p.evidence,
        classification: p.classification,
        topic: p.topic ?? episode.topic,
        ...(p.emotionScore !== undefined ? { emotionScore: p.emotionScore } : {}),
        ...(p.emotionTags !== undefined ? { emotionTags: p.emotionTags } : {}),
        ...(p.emotionContext !== undefined ? { emotionContext: p.emotionContext } : {}),
        ...(p.confidence !== undefined ? { confidence: p.confidence } : {}),
        ...(p.importanceFlags !== undefined ? { importanceFlags: p.importanceFlags } : {}),
        ...(p.keywords !== undefined ? { keywords: p.keywords } : {}),
        actorId,
      });
      results.push({ durableId: stored.id });
    }
    return results;
  })();
}

/**
 * Settle one sleep run's Dreamy proposals through the single new-model
 * writer (M2 production seam).
 *
 * Loads the settled messages in (watermarkTs, coveredThroughTs], builds
 * complete exchanges (one user turn plus its same-session assistant
 * responses; unfinished turns are excluded and retained), awaits the shared
 * embedding-profile labeler, groups into episodes, then promotes each
 * episode from the run's Dreamy proposals with evidence-matched authority.
 * Every proposal, rejected group and no-learn episode leaves a durable
 * receipt, so settlement can prove an explicit disposition before any
 * pruning. Failures throw and the caller must not advance the watermark.
 *
 * Authority rule (no fabrication): a proposal becomes `user_statement` only
 * when its whole text is a verbatim quote of a user message from its
 * episode; everything else promotes as `inference`. `confirmed_decision`
 * never comes out of Dreamy consolidation — approval needs the owner
 * correction path. Evidence excerpts are always real source quotes, never
 * model text.
 *
 * Session/execution identity is the message sessionId (the messages schema
 * carries no separate execution id); topic switches and later returns start
 * new episodes via groupExchangesByTopic.
 */
export async function settleSleepProposals(
  db: Database.Database,
  store: PrivateMemoryMutationStore,
  opts: {
    owner: string;
    actorId: string;
    memoryDir: string;
    runId: string;
    step: string;
    watermarkTs: number;
    coveredThroughTs: number;
    proposals: Array<{
      memoryType: string;
      content: string;
      contentOriginal?: string;
      emotionScore?: number;
      emotionTags?: string[];
      emotionContext?: string;
      confidence?: number;
      importanceFlags?: string[];
      topic?: string;
      keywords?: string[];
    }>;
    /** Configured provider. Required when embeddings are enabled. */
    embeddingProvider?: IEmbeddingProvider | null;
    /** Overrides `getAbmindEnv().embeddingEnabled` for tests. */
    embeddingEnabled?: boolean;
    /** Finite labeling deadline. Defaults to TOPIC_LABELING_DEADLINE_MS. */
    labelingDeadlineAt?: number;
    signal?: AbortSignal;
  },
): Promise<{ episodes: Array<{ episodeId: number; replayed: boolean }>; promoted: number; declined: number }> {
  if (!isPersonalReady(db)) {
    const state = getPersonalState(db);
    throw new Error(`personal learning refused: dataset is ${state?.state ?? "unknown"} (${state?.reason ?? "unconverted dataset (conversion retired)"})`);
  }
  if (opts.coveredThroughTs <= opts.watermarkTs) throw new Error("settle requires a non-empty covered range");
  const rows = db.prepare(
    `SELECT id, session_id, role, content, timestamp FROM messages
     WHERE user_id = ? AND timestamp > ? AND timestamp <= ?
       AND ${CONSUMED_SESSION_SQL} AND content NOT LIKE '[SYSTEM%'
     ORDER BY timestamp ASC, id ASC`,
  ).all(opts.owner, opts.watermarkTs, opts.coveredThroughTs) as Array<{
    id: number; session_id: string; role: string; content: string; timestamp: number;
  }>;
  // Build complete exchanges; unfinished turns stay out and stay retained.
  type PendingExchange = Omit<SleepExchangeDescriptor, "topic"> & { text: string };
  const pending: PendingExchange[] = [];
  let open: { userMessageId: number; userTs: number; sessionId: string; text: string; responseMessageIds: number[] } | null = null;
  const flushOpen = (): void => {
    if (open && open.responseMessageIds.length > 0) pending.push({ ...open });
    open = null;
  };
  for (const row of rows) {
    if (row.role === "user") {
      flushOpen();
      open = {
        userMessageId: row.id,
        userTs: row.timestamp,
        sessionId: row.session_id,
        text: row.content,
        responseMessageIds: [],
      };
    } else if (row.role === "assistant" || row.role === "compaction") {
      if (open && open.sessionId === row.session_id) open.responseMessageIds.push(row.id);
    }
  }
  flushOpen();
  // Crash-retry idempotency (C2): turns already bound to an accepted episode
  // are settled and must not be regrouped — skipping them keeps the retry
  // able to settle new exchanges instead of throwing on overlap forever.
  const boundUserTurns = new Set<number>();
  try {
    const bound = db.prepare(
      "SELECT source_message_ids FROM short_term_memories WHERE user_id = ? AND json_valid(source_message_ids)",
    ).all(opts.owner) as Array<{ source_message_ids: string }>;
    for (const row of bound) {
      const ids: unknown = JSON.parse(row.source_message_ids);
      if (!Array.isArray(ids)) continue;
      for (const id of ids) if (typeof id === "number") boundUserTurns.add(id);
    }
  } catch { /* episodes may predate structural migration in tests */ }
  if (pending.length === 0) {
    writeReceipts(opts.memoryDir, [{
      runId: opts.runId, step: opts.step, principal: opts.owner,
      opId: `${opts.runId}/${opts.step}/no-exchanges`, op: "no-learn",
      disposition: "declined", reason: "no complete exchanges in covered range",
      at: Date.now(),
    }]);
    return { episodes: [], promoted: 0, declined: 1 };
  }
  const unbound = pending.filter((d) => !boundUserTurns.has(d.userMessageId));
  if (unbound.length === 0) {
    writeReceipts(opts.memoryDir, [{
      runId: opts.runId, step: opts.step, principal: opts.owner,
      opId: `${opts.runId}/${opts.step}/already-settled`, op: "no-learn",
      disposition: "declined", reason: "every exchange in range is already settled",
      at: Date.now(),
    }]);
    return { episodes: [], promoted: 0, declined: 1 };
  }
  const profiles = builtinTopicProfileSource(
    readDeclaredTopicProfiles(join(abmindHome(), "topics"), opts.owner),
  ).snapshot();
  const deadlineAt = opts.labelingDeadlineAt ?? Date.now() + TOPIC_LABELING_DEADLINE_MS;
  const labels = await labelTopicExchanges({
    exchanges: unbound.map((exchange) => ({
      userMessageId: exchange.userMessageId,
      userTs: exchange.userTs,
      sessionId: exchange.sessionId,
      text: exchange.text,
    })),
    profiles,
    enabled: opts.embeddingEnabled ?? getAbmindEnv().embeddingEnabled,
    provider: opts.embeddingProvider ?? null,
    seedTopic: (sessionId, atTs) => latestEpisodeTopicForSession(db, opts.owner, sessionId, atTs, profiles),
    signal: opts.signal,
    deadlineAt,
  });
  opts.signal?.throwIfAborted();
  if (Date.now() >= deadlineAt) throw new Error("topic labeling deadline exceeded before writes");
  const descriptors: SleepExchangeDescriptor[] = unbound.map((exchange) => ({
    userMessageId: exchange.userMessageId,
    userTs: exchange.userTs,
    sessionId: exchange.sessionId,
    topic: labels.get(exchange.userMessageId) ?? GENERAL_TOPIC,
    responseMessageIds: exchange.responseMessageIds,
  }));
  const groupOpId = (sourceIds: number[]): string =>
    `${opts.runId}/${opts.step}/group-${createHash("sha256").update(sourceIds.join(",")).digest("hex").slice(0, 16)}`;
  const episodes = groupSleepExchanges(db, store, opts.owner, descriptors, opts.actorId, {
    onReject: (sourceIds, reason) => {
      writeReceipts(opts.memoryDir, [{
        runId: opts.runId, step: opts.step, principal: opts.owner,
        opId: groupOpId(sourceIds), op: "group", disposition: "rejected",
        reason, evidence: sourceIds.join(","), at: Date.now(),
      }]);
    },
  });
  // Index episode excerpts for verbatim matching: normalized quote -> source.
  // Role comes from the live message when present, else the persisted excerpt
  // role; an unresolvable role is never treated as the user (no fabricated
  // user authority after pruning).
  type QuoteSource = { episodeId: number; messageId: number; role: string; purpose: SessionPurpose; quote: string; classification: number };
  const quoteIndex: QuoteSource[] = [];
  for (const ep of episodes) {
    const row = db.prepare("SELECT evidence_excerpts FROM short_term_memories WHERE id = ? AND user_id = ?").get(ep.episodeId, opts.owner) as
      | { evidence_excerpts: string } | undefined;
    if (!row) continue;
    const entries = JSON.parse(row.evidence_excerpts) as Array<{ messageId: number; excerpt: string; classification: number; role?: string }>;
    for (const entry of entries) {
      const source = db.prepare("SELECT role, session_id, content FROM messages WHERE id = ? AND user_id = ?").get(entry.messageId, opts.owner) as
        | { role: string; session_id: string; content: string } | undefined;
      quoteIndex.push({
        episodeId: ep.episodeId,
        messageId: entry.messageId,
        role: source?.role ?? (typeof entry.role === "string" ? entry.role : "assistant"),
        // Episodes here were grouped from live rows in this call's range.
        // #1968: a tool-evidence row is work-purpose support even inside a
        // conversation episode, so it can never back a personal fact.
        purpose: purposeOfMessage(source?.session_id, source?.content),
        quote: entry.excerpt,
        classification: entry.classification,
      });
    }
  }
  const norm = (s: string): string => s.trim().toLowerCase().replace(/\s+/g, " ");
  const MIN_QUOTE = 20;
  const QUOTE_WINDOW = 80;
  // Best verbatim support for one proposal: the longest episode-source span
  // (at least MIN_QUOTE chars) appearing verbatim in the proposal text.
  // fullQuote is true when the whole proposal is a verbatim source quote.
  const bestSupport = (
    text: string,
  ): (QuoteSource & { fullQuote: boolean }) | null => {
    const needle = norm(text);
    let best: (QuoteSource & { fullQuote: boolean }) | null = null;
    for (const q of quoteIndex) {
      const hay = norm(q.quote);
      if (hay.length < MIN_QUOTE) continue;
      if (hay.includes(needle) && needle.length >= MIN_QUOTE) {
        return { ...q, fullQuote: true };
      }
      const window = hay.slice(0, Math.min(hay.length, QUOTE_WINDOW));
      // Slide a MIN_QUOTE window over the source quote; the first verbatim
      // hit scores by quote length (longer source quotes win ties).
      for (let start = 0; start + MIN_QUOTE <= window.length; start++) {
        const span = window.slice(start, start + MIN_QUOTE);
        if (needle.includes(span)) {
          if (!best || hay.length > norm(best.quote).length) {
            best = { ...q, fullQuote: false };
          }
          break;
        }
      }
    }
    return best;
  };
  let promoted = 0;
  let declined = 0;
  const learnedEpisodes = new Set<number>();
  const opHash = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 12);
  for (let index = 0; index < opts.proposals.length; index++) {
    const proposal = opts.proposals[index]!;
    const text = proposal.content.trim();
    const opId = `${opts.runId}/${opts.step}/p${index}-${opHash(`${proposal.memoryType}:${text}`)}`;
    if (!text) {
      declined++;
      writeReceipts(opts.memoryDir, [{
        runId: opts.runId, step: opts.step, principal: opts.owner,
        opId, op: "promote", disposition: "declined", reason: "empty proposal",
        at: Date.now(),
      }]);
      continue;
    }
    const support = bestSupport(text);
    if (!support) {
      // No verbatim source support: explicit decline, never fabricated.
      declined++;
      writeReceipts(opts.memoryDir, [{
        runId: opts.runId, step: opts.step, principal: opts.owner,
        opId, op: "promote", disposition: "declined", reason: "no verbatim source quote; not learned",
        at: Date.now(),
      }]);
      continue;
    }
    // #1967: work-purpose support yields only technical decisions/lessons.
    if (!isDurableTypeAllowedForPurpose(support.purpose, proposal.memoryType)) {
      declined++;
      writeReceipts(opts.memoryDir, [{
        runId: opts.runId, step: opts.step, principal: opts.owner,
        opId, op: "promote", disposition: "declined",
        reason: `work-purpose source admits only decision or lesson, not ${proposal.memoryType}`,
        at: Date.now(),
      }]);
      continue;
    }
    // #1980 D2: a goal comes only from an owner statement, never agent text.
    if (proposal.memoryType === "goal" && support.role !== "user") {
      declined++;
      writeReceipts(opts.memoryDir, [{
        runId: opts.runId, step: opts.step, principal: opts.owner,
        opId, op: "promote", disposition: "declined",
        reason: "goal extraction requires an owner statement",
        at: Date.now(),
      }]);
      continue;
    }
    const authority = support.role === "user" && support.fullQuote ? "user_statement" as const : "inference" as const;
    const evidence = [{
      kind: support.role === "user" ? "user_message" : "agent_message",
      ref: `messages:${support.messageId}`,
      excerpt: support.quote,
      classification: support.classification,
    }];
    try {
      const results = promoteEpisode(db, store, opts.owner, support.episodeId, [{
        memoryType: proposal.memoryType,
        content: text,
        authority,
        authorityBasis: authority === "user_statement" ? `verbatim user quote messages:${support.messageId}` : `dreamy ${opts.step} inference over episode ${support.episodeId}`,
        evidence,
        ...(proposal.emotionScore !== undefined ? { emotionScore: proposal.emotionScore } : {}),
        ...(proposal.emotionTags !== undefined ? { emotionTags: proposal.emotionTags } : {}),
        ...(proposal.emotionContext !== undefined ? { emotionContext: proposal.emotionContext } : {}),
        ...(proposal.confidence !== undefined ? { confidence: proposal.confidence } : {}),
        ...(proposal.importanceFlags !== undefined ? { importanceFlags: proposal.importanceFlags } : {}),
        ...(proposal.topic !== undefined ? { topic: proposal.topic } : {}),
        ...(proposal.keywords !== undefined ? { keywords: proposal.keywords } : {}),
      }], opts.actorId);
      promoted += results.length;
      learnedEpisodes.add(support.episodeId);
      const newId = results[0]?.durableId;
      // #1930 M3: a new claim that co-applies with existing same-claim
      // knowledge stays stored and unresolved — nothing silently picks a
      // winner — but the clash is receipted with the sibling ids so the
      // owner can resolve it through personal correct. Both receipts are
      // appended in one write: a crash cannot leave an accepted promotion
      // whose conflict notice was never recorded, and settlement never
      // replays a bound exchange to recover it.
      const receipts: import("./sleep/receipts.js").WriteReceipt[] = [{
        runId: opts.runId, step: opts.step, principal: opts.owner,
        opId, op: "promote", disposition: "accepted",
        reason: `${authority} from episode ${support.episodeId}`,
        memoryId: results[0]?.durableId,
        at: Date.now(),
      }];
      if (typeof newId === "number") {
        const conflicts = findClaimConflicts(db, opts.owner, newId);
        if (conflicts.length > 0) {
          const named = conflicts.slice(0, 5).map((id) => `#${id}`).join(", ")
            + (conflicts.length > 5 ? ` +${conflicts.length - 5} more` : "");
          receipts.push({
            runId: opts.runId, step: opts.step, principal: opts.owner,
            opId: `${opId}/conflict`, op: "conflict", disposition: "declined",
            reason: `co-applicable ${proposal.memoryType} claim kept unresolved with durable ${named}; resolve via personal correct`,
            evidence: text.slice(0, 200),
            memoryId: newId,
            at: Date.now(),
          });
        }
      }
      writeReceipts(opts.memoryDir, receipts);
    } catch (err) {
      declined++;
      writeReceipts(opts.memoryDir, [{
        runId: opts.runId, step: opts.step, principal: opts.owner,
        opId, op: "promote", disposition: "rejected",
        reason: (err instanceof Error ? err.message : String(err)).slice(0, 200),
        at: Date.now(),
      }]);
    }
  }
  // Episodes with no matched proposal get an explicit no-learn disposition so
  // settlement can prove they were deliberately not learned from.
  for (const ep of episodes) {
    if (learnedEpisodes.has(ep.episodeId)) continue;
    declined++;
    writeReceipts(opts.memoryDir, [{
      runId: opts.runId, step: opts.step, principal: opts.owner,
      opId: `${opts.runId}/${opts.step}/ep${ep.episodeId}-nolearn`, op: "no-learn",
      disposition: "declined", reason: "no supported proposal for episode",
      at: Date.now(),
    }]);
  }
  return { episodes, promoted, declined };
}
