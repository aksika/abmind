/**
 * sleep/proposals.ts — bounded candidate proposal/apply seam (#1859).
 *
 * The model only proposes. Every consequential sleep write (memory stores,
 * edits, promotions, invalidations, knowledge-file changes) is applied from
 * an accepted bounded proposal validated against the invocation's candidate
 * snapshot: run/step/principal, shown candidate IDs with their displayed
 * semantic revisions, eligible old/new pair links, offered source messages,
 * and knowledge-file version hashes.
 *
 * Unknown identifiers, malformed proposals, stale snapshots, and pair
 * mismatches are rejected with reasons — never applied. Every candidate
 * leaves a durable receipt (accepted, rejected, declined, dropped) via
 * receipts.ts. Resume reconciles an interrupted apply against the
 * content-addressed operation identity before retrying.
 *
 * Proposal lines are anchored (ASK-style): illustrative prose is ignored,
 * lines starting with a known verb but failing to parse are rejected.
 */

import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { PrivateMemoryMutationStore } from "../private-memory-mutation-store.js";
import { MAX_GRAPH_ARG_CHARS, parseGraphEntities, parseGraphRelations, validateGraphProposal } from "../recall-projection-build.js";
import type { SleepDataAccess } from "../sleep-data-access.js";
import { isSuppressedByForget } from "../personal-forget.js";
import { DreamQuestionStore } from "../dream-question-store.js";
import { MemoryActionStore } from "../memory-action-store.js";
import type { MemoryActionAuthority, MemoryActionRefInput, MemoryActionState } from "../memory-action-store.js";
import { redactSecrets } from "../redact-secrets.js";
import { logInfo, logWarn } from "../mem-logger.js";
import { atomicWriteSync } from "../atomic-write.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { WriteReceipt, ReceiptDisposition } from "./receipts.js";
import { writeReceipts, readReceipts } from "./receipts.js";
import { AGENT_NOTES_BUDGET_BYTES } from "../core-composition.js";
import { isDurableTypeAllowedForPurpose } from "./session-classification.js";
import { SLEEP_EXTRACTION_MEMORY_TYPES } from "../mem-types.js";
import {
  acceptedEmotionTags,
  acceptedImportanceFlags,
  isValidConfidence,
  isValidEmotionScore,
  MAX_EMOTION_CONTEXT_CHARS,
  MAX_KEYWORDS,
  MAX_KEYWORD_CHARS,
  MAX_TOPIC_CHARS,
  normalizeKeywords,
  normalizeTopic,
} from "../personal-metadata.js";

const TAG = "sleep-proposals";

/** Proposal verbs keyed by step eligibility.
 *  #1937 D2/D4: contradict, relation, promote, retro_invalidate, topic,
 *  merge_keep, emotion_context, translation_fix, and relevance are deleted.
 *  A runtime response naming them rejects as unknown (see verbToOp). */
export type ProposalOp =
  | "store" | "decline"
  | "score"
  | "observe"
  | "change" | "invalidate" | "merge" | "relate" | "relevance" | "outcome"
  | "knowledge_add" | "knowledge_remove" | "knowledge_update"
  | "question_correct" | "question_close"
  | "loop_open" | "loop_eligible" | "loop_resolve" | "loop_dismiss" | "loop_supersede"
  | "overflow";

/** #1965: an asked question rendered into step 05 with the memories and
 *  owner messages the model was shown for it. */
export interface SnapshotQuestion {
  a: number;
  b: number;
  shownMessages: Set<number>;
}

/** #1925: an active loop rendered into the open-loops step. */
export interface SnapshotLoop {
  state: MemoryActionState;
  offeredAt: number | null;
  offerCount: number;
}

/** Per-invocation bounded candidate snapshot. Built during step
 *  preparation from exactly what was rendered into the proposal prompt. */
export interface ProposalSnapshot {
  runId: string;
  step: string;
  principal: string;
  /** Shown memory id -> displayed semantic revision. */
  shown: Map<number, number>;
  /** Eligible invalidation pairs: new id -> shown old ids linked to it. */
  pairs: Map<number, Set<number>>;
  /** New-row eligibility (current-run extractions). */
  currentRunNew: Set<number>;
  /** Offered source messages: id -> bounded excerpt. */
  sources: Map<number, string>;
  /** #1967: offered source ids from work-purpose sessions. */
  workSources: Set<number>;
  /** Knowledge files readable at prepare: basename -> version. */
  knowledge: Map<string, { hash: string; size: number }>;
  /** Knowledge files explicitly unavailable at prepare. */
  knowledgeUnavailable: Map<string, "absent" | "unreadable">;
  /** Which verbs this invocation may use. */
  eligible: Set<ProposalOp>;
  /** #1965: asked questions shown for answer resolution. */
  questions: Map<string, SnapshotQuestion>;
  /** #1925: active loops shown for transition proposals. */
  loops: Map<string, SnapshotLoop>;
  /** #1925: shown durable ids with their authority (resolve gate). */
  durableAuthorities: Map<number, string>;
  /** #1820: shown legacy rows eligible for graph re-extraction. */
  graphCandidates: Map<number, { revision: number; content: string; evidence: string }>;
  learning?: Pick<import("./learning-candidates.js").LearningCandidates,
    "relevanceIds" | "outcomeIds" | "changePairs" | "mergePairs">;
}

export function emptySnapshot(runId: string, step: string, principal: string, eligible: readonly ProposalOp[]): ProposalSnapshot {
  return {
    runId, step, principal,
    shown: new Map(), pairs: new Map(), currentRunNew: new Set(),
    sources: new Map(), workSources: new Set(), knowledge: new Map(), knowledgeUnavailable: new Map(),
    eligible: new Set(eligible), questions: new Map(),
    loops: new Map(), durableAuthorities: new Map(), graphCandidates: new Map(),
  };
}

// ── Bounds ──────────────────────────────────────────────────────────────────

export const MAX_PROPOSALS_PER_RESPONSE = 100;
export const MAX_PROPOSE_TEXT_CHARS = 1000;
export const MAX_REASON_CHARS = 200;
export const MAX_KNOWLEDGE_ENTRY_CHARS = 2000;
export const MAX_MERGES_PER_RUN = 10;
export const MAX_RELEVANCE_PER_RUN = 30;
export const MAX_OUTCOMES_PER_RUN = 10;

const CHANGE_MARKERS: readonly RegExp[] = [
  /\bno longer\b/i,
  /\bnot anymore\b/i,
  /\bswitched from\b/i,
  /\bused to\b/i,
  /\bchanged from\b/i,
  /\bnow\b[^.]*\binstead\b/i,
  /\bmár nem\b/i,
  /\bnem\b[^.]*\btöbbé\b/i,
  /\bkorábban\b/i,
  /\bváltottam\b/i,
  /\bhelyette\b/i,
  /\bettől kezdve\b/i,
];

export function hasExplicitChangeMarker(text: string): boolean {
  return CHANGE_MARKERS.some((pattern) => pattern.test(text));
}

export function parseSingleMessageRef(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const match = /^(?:msg[:=])?([1-9]\d*)$/u.exec(raw.trim());
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) ? id : null;
}

/** #1980: sleep-extraction types come from the one registry; observation is
 *  REM-only and never a PROPOSE_STORE type. */
export const STORE_TYPES: ReadonlySet<string> = new Set(
  SLEEP_EXTRACTION_MEMORY_TYPES.filter((type) => type !== "observation"),
);
export const KNOWLEDGE_FILES: ReadonlySet<string> = new Set(["agent_notes.md", "user_profile.md", "core_facts.md"]);

/** Upper bound on how much of one knowledge file the retro-derive snapshot
 *  shows. agent_notes.md is capped at 12 KiB for edits, so it is always fully
 *  visible; other files may exceed this and are truncated with a marker. */
export const KNOWLEDGE_SNAPSHOT_MAX_CHARS = 16 * 1024;

/** Bound a knowledge file for the curation snapshot without silent clipping.
 *  Truncation is only acceptable outside agent_notes.md, whose edit cap keeps
 *  it under the snapshot budget. */
export function boundKnowledgeSnapshot(content: string): string {
  if (content.length <= KNOWLEDGE_SNAPSHOT_MAX_CHARS) return content;
  const omitted = content.length - KNOWLEDGE_SNAPSHOT_MAX_CHARS;
  return `${content.slice(0, KNOWLEDGE_SNAPSHOT_MAX_CHARS)}\n\n[…${omitted} characters omitted — file exceeds the snapshot read budget; remove or shorten entries to make the rest visible…]`;
}

/** Eligible verbs per fenced step. Steps outside this map are not fenced.
 *  #1937 D2: contradiction-and-graph is fenced with no eligible verbs — it
 *  must stay tool-less (ASK is authorized outside the proposal boundary), and
 *  a runtime naming a deleted verb rejects instead of mutating.
 *  D4: retro-derive keeps knowledge_* only; deleted steps are gone. */
export const STEP_PROPOSAL_OPS: Readonly<Record<string, readonly ProposalOp[]>> = {
  "extract-memories": ["store", "decline"],
  "score-memories": ["score"],
  "contradiction-and-graph": ["question_correct", "question_close", "change", "invalidate", "merge", "relate", "relevance", "outcome"],
  "retro-derive": ["knowledge_add", "knowledge_remove", "knowledge_update"],
  "rem-synthesis": ["observe"],
  "open-loops": ["loop_open", "loop_eligible", "loop_resolve", "loop_dismiss", "loop_supersede"],
};

/** Steps whose turns must run proposal-only (no state-changing tools). */
export function isProposalOnlyStep(stepId: string): boolean {
  return stepId in STEP_PROPOSAL_OPS;
}

// ── Snapshot helpers ────────────────────────────────────────────────────────

/** `#<id>` markers rendered into candidate lists. */
export function parseHashIds(text: string): number[] {
  const out: number[] = [];
  const re = /#(\d+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const n = parseInt(m[1] ?? "", 10);
    if (Number.isSafeInteger(n) && n >= 1) out.push(n);
  }
  return out;
}

/** `[id=<id>]` markers rendered into evidence lists. */
export function parseBracketIds(text: string): number[] {
  const out: number[] = [];
  const re = /\[id=(\d+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const n = parseInt(m[1] ?? "", 10);
    if (Number.isSafeInteger(n) && n >= 1) out.push(n);
  }
  return out;
}

/** Owner-scoped durable revision snapshot for shown ids: eligible rows only.
 *  Rows that are superseded, expired, sealed, forget-suppressed, or foreign
 *  never enter the snapshot, so naming them later rejects as unknown.
 *  #1937 D1: revisions are long_term_memories.revision. */
export function snapshotRevisions(db: Database.Database, principal: string, ids: readonly number[]): Map<number, number> {
  const out = new Map<number, number>();
  const unique = [...new Set(ids)].filter((n) => Number.isSafeInteger(n) && n >= 1).slice(0, 500);
  if (unique.length === 0) return out;
  const placeholders = unique.map(() => "?").join(",");
  let rows: Array<{ id: number; revision: number }>;
  try {
    rows = db.prepare(
      `SELECT id, revision FROM long_term_memories
       WHERE id IN (${placeholders}) AND user_id = ? AND superseded_by_id IS NULL
         AND classification <= 2 AND encrypted = 0 AND sealed_format_version = 0
         AND (valid_to IS NULL OR valid_to > strftime('%Y-%m-%d','now','localtime'))`,
    ).all(...unique, principal) as typeof rows;
  } catch {
    return out;
  }
  for (const r of rows) {
    try {
      if (isSuppressedByForget(db, principal, { durableId: r.id })) continue;
    } catch {
      continue;
    }
    out.set(r.id, r.revision);
  }
  return out;
}

/** sha256 hex of exact file bytes; empty string when unreadable. */
export function hashKnowledgeBytes(content: string): string {
  return createHash("sha256").update(content, "utf-8").digest("hex");
}

export function readKnowledgeVersion(memoryDir: string, basename: string): { hash: string; size: number } | { unavailable: "absent" | "unreadable" } {
  if (!KNOWLEDGE_FILES.has(basename)) return { unavailable: "unreadable" };
  const path = join(memoryDir, "core", basename);
  try {
    const content = readFileSync(path, "utf-8");
    return { hash: hashKnowledgeBytes(content), size: Buffer.byteLength(content, "utf-8") };
  } catch (err) {
    const code = (err as { code?: string }).code;
    return { unavailable: code === "ENOENT" ? "absent" : "unreadable" };
  }
}

// ── Line parsing ────────────────────────────────────────────────────────────

const VERB_RE = /^(PROPOSE_STORE|DECLINE|SCORE_MEMORY|CONTRADICT|RELATION|PROMOTE|RETRO_INVALIDATE|TOPIC|MERGE_KEEP|MERGE|EMOTION_CONTEXT|TRANSLATION_FIX|RELEVANCE|OUTCOME|CHANGE|INVALIDATE|RELATE|OBSERVE|KNOWLEDGE_ADD|KNOWLEDGE_REMOVE|KNOWLEDGE_UPDATE|QUESTION_CORRECT|QUESTION_CLOSE|LOOP_OPEN|LOOP_ELIGIBLE|LOOP_RESOLVE|LOOP_DISMISS|LOOP_SUPERSEDE)\b/;
const ARG_RE = /([A-Za-z_][A-Za-z0-9_]*)=("(?:[^"\\]|\\.)*"|\S+)/g;

function parseArgValue(raw: string): string | null {
  if (raw.startsWith('"')) {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return null; }
    if (typeof parsed !== "string") return null;
    return parsed;
  }
  return raw;
}

interface ParsedLine {
  verb: string;
  args: Map<string, string>;
}

/** Parse one anchored proposal line. Returns the parsed form, the string
 *  "malformed" for a known verb that does not tile into key=value args, or
 *  null when the line is not a proposal line at all. */
function parseLine(line: string): ParsedLine | "malformed" | null {
  const verbMatch = VERB_RE.exec(line);
  if (!verbMatch) return null;
  const verb = verbMatch[1] ?? "";
  const rest = line.slice(verb.length).trim();
  if (rest.length === 0) return "malformed";
  const args = new Map<string, string>();
  ARG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  let consumed = 0;
  while ((m = ARG_RE.exec(rest)) !== null) {
    // Args must tile the remainder without gaps — a gap means malformed.
    if (rest.slice(consumed, m.index).trim().length > 0) return "malformed";
    const value = parseArgValue(m[2] ?? "");
    if (value === null) return "malformed";
    args.set(m[1] ?? "", value);
    consumed = m.index + m[0].length;
  }
  if (rest.slice(consumed).trim().length > 0) return "malformed";
  if (args.size === 0) return "malformed";
  return { verb, args };
}

function parseIntArg(args: Map<string, string>, name: string): number | null {
  const raw = args.get(name);
  if (raw === undefined || !/^\d+$/.test(raw)) return null;
  const n = parseInt(raw, 10);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

function boundedArg(args: Map<string, string>, name: string, max: number, required: boolean): string | null | undefined {
  const raw = args.get(name);
  if (raw === undefined) return required ? null : undefined;
  if (raw.length === 0 || raw.length > max) return null;
  return raw;
}

/** Source id for a complete, bounded extraction decision line. Other proposal
 *  verbs and malformed/incomplete lines are not safe to freeze for retry. */
export function extractionProposalSourceId(line: string): number | null {
  const parsed = parseLine(line.trim());
  if (parsed === null || parsed === "malformed") return null;
  const sourceId = parseIntArg(parsed.args, "srcmsg");
  if (sourceId === null) return null;
  if (parsed.verb === "PROPOSE_STORE") {
    const type = parsed.args.get("type");
    const text = boundedArg(parsed.args, "text", MAX_PROPOSE_TEXT_CHARS, true);
    const original = boundedArg(parsed.args, "original", MAX_PROPOSE_TEXT_CHARS, false);
    if (type === undefined || !STORE_TYPES.has(type) || text === null || text === undefined || original === null) return null;
    return sourceId;
  }
  if (parsed.verb === "DECLINE") {
    const reason = boundedArg(parsed.args, "reason", MAX_REASON_CHARS, true);
    return reason === null || reason === undefined ? null : sourceId;
  }
  return null;
}

// ── Apply context ───────────────────────────────────────────────────────────

export interface ProposalApplyContext {
  db: Database.Database;
  sleepData: SleepDataAccess;
  memoryDir: string;
  snapshot: ProposalSnapshot;
  /** Accepted receipts keyed by opId, from this run and its lineage
   *  (priorRunId). A resumed run gets a new runId, so reconciliation must
   *  reach the interrupted run's accepted receipts. */
  alreadyAccepted: ReadonlyMap<string, WriteReceipt>;
  now?: () => number;
}

function mutationCtx(snapshot: ProposalSnapshot, opId: string, step: string): { userId: string; actorId: string; operationKey: string; canDeclassifySecret: false; origin: "dreamy" } {
  return { userId: snapshot.principal, actorId: `sleep:${step}`, operationKey: opId, canDeclassifySecret: false, origin: "dreamy" };
}

/** #1859: content-addressed operation identity. The identity must survive a
 *  resume (a new runId) and response reordering, so it is derived from the
 *  proposal's own content — verb, canonical args, and block body — never
 *  from the run id or its index. A repeated identical proposal reconciles
 *  against the accepted receipt instead of applying twice. */
function opKeyFor(verb: string, args: Map<string, string> | null, body: string | null, rawLine: string): string {
  const canonical = args && args.size > 0
    ? [...args.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`)
      .join("\u0000")
    : rawLine;
  return createHash("sha256").update(`${verb}\u0001${canonical}\u0001${body ?? ""}`, "utf-8").digest("hex").slice(0, 16);
}

function receiptBase(snapshot: ProposalSnapshot, opId: string, op: ProposalOp, now: number): Omit<WriteReceipt, "disposition"> {
  return { runId: snapshot.runId, step: snapshot.step, principal: snapshot.principal, opId, op, at: now };
}

// ── Per-op application ──────────────────────────────────────────────────────

type ApplyResult = { disposition: ReceiptDisposition; reason?: string; evidence?: string; source?: number; memoryId?: number; actionId?: string; knowledgeFile?: string; knowledgeVersion?: string };

/** #1965: per-response question resolution state. Corrections are allowed for
 *  either memory of a pair (1-2 per question); a close after any correction or
 *  after an earlier close is refused. */
interface QuestionResponseState {
  correctedMemories: Map<string, Set<number>>;
  closed: Set<string>;
}

const MAX_QUESTION_EVIDENCE = 2;

function parseEvidenceIds(raw: string | undefined): number[] | null {
  if (raw === undefined) return null;
  const parts = raw.split(",");
  if (parts.length < 1 || parts.length > MAX_QUESTION_EVIDENCE) return null;
  const ids: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const id = parseInt(part, 10);
    if (!Number.isSafeInteger(id) || id < 1) return null;
    if (ids.includes(id)) return null;
    ids.push(id);
  }
  return ids;
}

/** Build stored-row evidence for a question proposal. Every id must have been
 *  shown for this question, must still be the owner's message, and at least
 *  one must be a user message (user_statement authority needs it). */
function buildQuestionEvidence(
  ctx: ProposalApplyContext,
  question: SnapshotQuestion,
  ids: readonly number[],
): { evidence: Array<{ kind: string; ref: string; excerpt: string; classification: number }> } | { reason: string } {
  const evidence: Array<{ kind: string; ref: string; excerpt: string; classification: number }> = [];
  let hasUser = false;
  for (const id of ids) {
    if (!question.shownMessages.has(id) || !ctx.snapshot.sources.has(id)) {
      return { reason: `evidence ${id} was not shown for this question` };
    }
    let row: { role: string; content: string } | undefined;
    try {
      row = ctx.db.prepare(
        "SELECT role, content FROM messages WHERE id = ? AND user_id = ?",
      ).get(id, ctx.snapshot.principal) as { role: string; content: string } | undefined;
    } catch {
      return { reason: `evidence ${id} unreadable` };
    }
    if (!row) return { reason: `evidence ${id} not found for this owner` };
    try {
      if (isSuppressedByForget(ctx.db, ctx.snapshot.principal, { messageId: id })) {
        return { reason: `evidence ${id} was forgotten` };
      }
    } catch {
      return { reason: `evidence ${id} forget state unreadable` };
    }
    const isUser = row.role === "user";
    if (isUser) hasUser = true;
    evidence.push({
      kind: isUser ? "user_message" : "agent_message",
      ref: `messages:${id}`,
      excerpt: row.content.slice(0, 500),
      classification: 1,
    });
  }
  if (!hasUser) return { reason: "answer evidence needs at least one user message" };
  return { evidence };
}

/** #1820: one shown owner message as evidence. Non-user or unshown ids are
 *  refused; the message must still exist and not be forget-suppressed. */
function buildOwnerEvidence(
  ctx: ProposalApplyContext,
  messageId: number,
): { evidence: Array<{ kind: string; ref: string; excerpt: string; classification: number }>; excerpt: string } | { reason: string } {
  if (!ctx.snapshot.sources.has(messageId)) return { reason: `evidence ${messageId} was not shown` };
  let row: { role: string; content: string } | undefined;
  try {
    row = ctx.db.prepare("SELECT role, content FROM messages WHERE id = ? AND user_id = ?")
      .get(messageId, ctx.snapshot.principal) as { role: string; content: string } | undefined;
  } catch {
    return { reason: `evidence ${messageId} unreadable` };
  }
  if (!row) return { reason: `evidence ${messageId} not found for this owner` };
  if (row.role !== "user") return { reason: `evidence ${messageId} is not an owner message` };
  try {
    if (isSuppressedByForget(ctx.db, ctx.snapshot.principal, { messageId })) {
      return { reason: `evidence ${messageId} was forgotten` };
    }
  } catch {
    return { reason: `evidence ${messageId} forget state unreadable` };
  }
  return {
    evidence: [{
      kind: "user_message",
      ref: `messages:${messageId}`,
      excerpt: row.content.slice(0, 500),
      classification: 1,
    }],
    excerpt: row.content.slice(0, 500),
  };
}

/** #1820: current shown durable row read for a write that must stay bound to
 *  the exact displayed revision. */
function currentShownDurable(
  ctx: ProposalApplyContext,
  memoryId: number,
): { id: number; revision: number; content: string; memory_type: string; authority: string; applicability_scope: string; confidence: number | null; topic: string | null; keywords: string | null } | { reason: string } {
  const expected = ctx.snapshot.shown.get(memoryId);
  if (expected === undefined) return { reason: "durable was not shown" };
  let row: { id: number; revision: number; content: string; memory_type: string; authority: string; applicability_scope: string; confidence: number | null; topic: string | null; keywords: string | null } | undefined;
  try {
    row = ctx.db.prepare(
      `SELECT id, revision, content, memory_type, authority, applicability_scope, confidence, topic, keywords
       FROM long_term_memories
       WHERE id = ? AND user_id = ? AND superseded_by_id IS NULL AND classification <= 2
         AND encrypted = 0 AND (valid_to IS NULL OR valid_to > date('now','localtime'))`,
    ).get(memoryId, ctx.snapshot.principal) as typeof row;
  } catch {
    return { reason: "durable unreadable" };
  }
  if (!row) return { reason: "durable is no longer eligible" };
  if (row.revision !== expected) return { reason: "durable changed since it was shown" };
  try {
    if (isSuppressedByForget(ctx.db, ctx.snapshot.principal, { durableId: memoryId })) {
      return { reason: "durable was forgotten" };
    }
  } catch {
    return { reason: "durable forget state unreadable" };
  }
  return row;
}

async function applyQuestionProposal(
  ctx: ProposalApplyContext,
  op: "question_correct" | "question_close",
  args: Map<string, string>,
  state: QuestionResponseState,
): Promise<ApplyResult> {
  const questionId = boundedArg(args, "question", 128, true);
  if (questionId === null || questionId === undefined) {
    return { disposition: "rejected", reason: "question id missing or over budget" };
  }
  const question = ctx.snapshot.questions.get(questionId);
  if (!question) return { disposition: "rejected", reason: "unknown or unshown question" };
  // A close ends the question for this response. A correction leaves room
  // for a second correction of the pair's other memory, but not for a close.
  if (state.closed.has(questionId) || (op === "question_close" && state.correctedMemories.has(questionId))) {
    return { disposition: "rejected", reason: "question already resolved by an earlier proposal in this response" };
  }

  const evidenceIds = parseEvidenceIds(args.get("evidence"));
  if (evidenceIds === null) {
    return { disposition: "rejected", reason: "evidence must be 1-2 shown message ids" };
  }
  const built = buildQuestionEvidence(ctx, question, evidenceIds);
  if ("reason" in built) return { disposition: "rejected", reason: built.reason };
  const evidenceText = evidenceIds.map((id) => `messages:${id}`).join(",");

  if (op === "question_close") {
    const questionStore = new DreamQuestionStore(ctx.db, ctx.now !== undefined ? { now: ctx.now } : undefined);
    const result = questionStore.closeAnswered(ctx.snapshot.principal, questionId);
    if (result.status !== "resolved") {
      return { disposition: "rejected", reason: `question close refused: ${result.status}`, evidence: evidenceText };
    }
    state.closed.add(questionId);
    return { disposition: "accepted", reason: "owner answer closed the question", evidence: evidenceText };
  }

  const memoryId = parseIntArg(args, "memory");
  if (memoryId === null || (memoryId !== question.a && memoryId !== question.b)) {
    return { disposition: "rejected", reason: "memory is not one of the question's two memories" };
  }
  const corrected = state.correctedMemories.get(questionId);
  if (corrected?.has(memoryId)) {
    return { disposition: "rejected", reason: "memory already corrected in this response", memoryId };
  }
  const expectedRevision = ctx.snapshot.shown.get(memoryId);
  if (expectedRevision === undefined) {
    return { disposition: "rejected", reason: "memory was not shown for this question", memoryId };
  }
  const text = boundedArg(args, "text", MAX_PROPOSE_TEXT_CHARS, true);
  if (text === null || text === undefined) {
    return { disposition: "rejected", reason: "text missing or over budget", memoryId };
  }
  if (text.includes("\n") || text.includes("\r")) {
    return { disposition: "rejected", reason: "correction text must be one line", memoryId };
  }
  if (redactSecrets(text) !== text) {
    return { disposition: "rejected", reason: "correction text contains a secret", memoryId };
  }

  const store = new PrivateMemoryMutationStore(ctx.db, ctx.sleepData.getOwnerSnapshot());
  try {
    const result = store.supersedePersonalDurable({
      userId: ctx.snapshot.principal,
      memoryId,
      expectedRevision,
      content: text,
      authority: "user_statement",
      authorityBasis: `owner answer to Dreamy question ${questionId}`,
      evidence: built.evidence,
      actorId: "sleep:contradiction-and-graph",
    });
    const memories = state.correctedMemories.get(questionId) ?? new Set<number>();
    memories.add(memoryId);
    state.correctedMemories.set(questionId, memories);
    return {
      disposition: "accepted",
      reason: "owner answer corrected the memory",
      evidence: evidenceText,
      memoryId: result.id,
    };
  } catch (err) {
    return {
      disposition: "rejected",
      reason: `correction refused: ${(err instanceof Error ? err.message : String(err)).slice(0, 120)}`,
      memoryId,
    };
  }
}

// ── #1925 open-loop proposals ───────────────────────────────────────────────

interface LoopEvidenceRef {
  kind: "msg" | "durable";
  id: number;
}

const MAX_LOOP_EVIDENCE = 3;

/** `evidence=msg:<id>[,msg:<id>|durable:<id>]`, at most three unique refs. */
function parseLoopEvidence(raw: string | undefined): LoopEvidenceRef[] | null {
  if (raw === undefined) return null;
  const parts = raw.split(",");
  if (parts.length < 1 || parts.length > MAX_LOOP_EVIDENCE) return null;
  const refs: LoopEvidenceRef[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const match = /^(msg|durable):(\d+)$/.exec(part);
    if (!match) return null;
    const id = parseInt(match[2] ?? "", 10);
    if (!Number.isSafeInteger(id) || id < 1) return null;
    const key = `${match[1]}:${id}`;
    if (seen.has(key)) return null;
    seen.add(key);
    refs.push({ kind: match[1] as "msg" | "durable", id });
  }
  return refs;
}

interface BuiltLoopEvidence {
  refs: MemoryActionRefInput[];
  evidenceText: string;
  hasUser: boolean;
  hasTrustedDurable: boolean;
}

/** Re-read every cited row owner-scoped. Shown ids are the only eligible refs;
 *  forget-suppressed messages/durables and ineligible durables are rejected. */
function buildLoopEvidence(
  ctx: ProposalApplyContext,
  refs: readonly LoopEvidenceRef[],
): BuiltLoopEvidence | { reason: string } {
  const out: MemoryActionRefInput[] = [];
  let hasUser = false;
  let hasTrustedDurable = false;
  for (const ref of refs) {
    if (ref.kind === "msg") {
      if (!ctx.snapshot.sources.has(ref.id)) return { reason: `message ${ref.id} was not shown` };
      let row: { role: string } | undefined;
      try {
        row = ctx.db.prepare("SELECT role FROM messages WHERE id = ? AND user_id = ?")
          .get(ref.id, ctx.snapshot.principal) as { role: string } | undefined;
      } catch {
        return { reason: `message ${ref.id} unreadable` };
      }
      if (!row) return { reason: `message ${ref.id} not found for this owner` };
      try {
        if (isSuppressedByForget(ctx.db, ctx.snapshot.principal, { messageId: ref.id })) {
          return { reason: `message ${ref.id} was forgotten` };
        }
      } catch {
        return { reason: `message ${ref.id} forget state unreadable` };
      }
      if (row.role === "user") hasUser = true;
      out.push({ kind: "raw", id: ref.id });
      continue;
    }

    const authority = ctx.snapshot.durableAuthorities.get(ref.id);
    if (authority === undefined || !ctx.snapshot.shown.has(ref.id)) {
      return { reason: `durable ${ref.id} was not shown` };
    }
    let row: { authority: string; revision: number } | undefined;
    try {
      row = ctx.db.prepare(
        `SELECT authority, revision FROM long_term_memories
         WHERE id = ? AND user_id = ? AND superseded_by_id IS NULL
           AND classification <= 2 AND encrypted = 0 AND sealed_format_version = 0
           AND (valid_to IS NULL OR valid_to > strftime('%Y-%m-%d','now','localtime'))`,
      ).get(ref.id, ctx.snapshot.principal) as { authority: string; revision: number } | undefined;
    } catch {
      return { reason: `durable ${ref.id} unreadable` };
    }
    if (!row) return { reason: `durable ${ref.id} is not eligible for this owner` };
    if (row.revision !== ctx.snapshot.shown.get(ref.id)) {
      return { reason: `durable ${ref.id} changed since it was shown` };
    }
    try {
      if (isSuppressedByForget(ctx.db, ctx.snapshot.principal, { durableId: ref.id })) {
        return { reason: `durable ${ref.id} was forgotten` };
      }
    } catch {
      return { reason: `durable ${ref.id} forget state unreadable` };
    }
    if (row.authority === "user_statement" || row.authority === "confirmed_decision") hasTrustedDurable = true;
    out.push({ kind: "durable", id: ref.id });
  }
  return {
    refs: out,
    evidenceText: refs.map((ref) => `${ref.kind}:${ref.id}`).join(","),
    hasUser,
    hasTrustedDurable,
  };
}

function loopFailureReason(result: { status: string; reason?: string }): string {
  return result.status === "invalid" ? result.reason ?? "invalid loop transition" : result.status;
}

function loopOpenInput(
  ctx: ProposalApplyContext,
  args: Map<string, string>,
  evidence: BuiltLoopEvidence,
  defaultAuthority?: MemoryActionAuthority,
): { input: Omit<import("../memory-action-store.js").OpenMemoryActionInput, "userId"> } | { reason: string } {
  const authority = args.get("authority") ?? defaultAuthority;
  if (authority !== "user_statement" && authority !== "confirmed_decision") {
    return { reason: "authority must be user_statement or confirmed_decision" };
  }
  const text = boundedArg(args, "text", MAX_PROPOSE_TEXT_CHARS, true);
  if (text === null || text === undefined) return { reason: "text missing or over budget" };
  const condition = boundedArg(args, "condition", MAX_PROPOSE_TEXT_CHARS, true);
  if (condition === null || condition === undefined) return { reason: "condition missing or over budget" };
  const rationale = boundedArg(args, "rationale", MAX_PROPOSE_TEXT_CHARS, false);
  if (rationale === null) return { reason: "rationale over budget" };
  return {
    input: {
      kind: "intention",
      authority: authority as MemoryActionAuthority,
      text,
      condition,
      ...(rationale !== undefined ? { rationale } : {}),
      sourceRunId: ctx.snapshot.runId,
      sourceStep: ctx.snapshot.step,
      refs: evidence.refs,
    },
  };
}

async function applyLoopProposal(
  ctx: ProposalApplyContext,
  op: "loop_open" | "loop_eligible" | "loop_resolve" | "loop_dismiss" | "loop_supersede",
  args: Map<string, string>,
  state: LoopResponseState,
): Promise<ApplyResult> {
  // A store refusal (dataset not ready, owner forget pending) or write error
  // is this proposal's rejection. Letting it escape would fail the step after
  // earlier proposals in the batch already committed without receipts.
  try {
    return await applyLoopProposalUnguarded(ctx, op, args, state);
  } catch (err) {
    const loopId = args.get("loop");
    return {
      disposition: "rejected",
      reason: `loop store refused: ${(err instanceof Error ? err.message : String(err)).slice(0, 120)}`,
      ...(loopId !== undefined && loopId.length <= 128 ? { actionId: loopId } : {}),
    };
  }
}

async function applyLoopProposalUnguarded(
  ctx: ProposalApplyContext,
  op: "loop_open" | "loop_eligible" | "loop_resolve" | "loop_dismiss" | "loop_supersede",
  args: Map<string, string>,
  state: LoopResponseState,
): Promise<ApplyResult> {
  const store = new MemoryActionStore(ctx.db, ctx.now !== undefined ? { now: ctx.now } : undefined);

  if (op === "loop_open") {
    const evidence = parseLoopEvidence(args.get("evidence"));
    if (evidence === null) return { disposition: "rejected", reason: "evidence must be 1-3 shown msg/durable refs" };
    const built = buildLoopEvidence(ctx, evidence);
    if ("reason" in built) return { disposition: "rejected", reason: built.reason };
    if (!built.hasUser) return { disposition: "rejected", reason: "loop creation needs a cited user message" };
    const opened = loopOpenInput(ctx, args, built);
    if ("reason" in opened) return { disposition: "rejected", reason: opened.reason };
    const result = store.open({ ...opened.input, userId: ctx.snapshot.principal });
    if (result.status !== "opened") return { disposition: "rejected", reason: loopFailureReason(result) };
    return { disposition: "accepted", reason: "owner-grounded loop opened", evidence: built.evidenceText, actionId: result.id };
  }

  const loopId = boundedArg(args, "loop", 128, true);
  if (loopId === null || loopId === undefined) return { disposition: "rejected", reason: "loop id missing or over budget" };
  const shown = ctx.snapshot.loops.get(loopId);
  if (!shown) return { disposition: "rejected", reason: "unknown or unshown loop" };
  if (state.transitioned.has(loopId)) {
    return { disposition: "rejected", reason: "loop already transitioned by an earlier proposal in this response" };
  }
  if (shown.state === "resolved" || shown.state === "dismissed" || shown.state === "superseded") {
    return { disposition: "rejected", reason: "terminal loop cannot change", actionId: loopId };
  }

  const evidence = parseLoopEvidence(args.get("evidence"));
  if (evidence === null) return { disposition: "rejected", reason: "evidence must be 1-3 shown msg/durable refs", actionId: loopId };
  const built = buildLoopEvidence(ctx, evidence);
  if ("reason" in built) return { disposition: "rejected", reason: built.reason, actionId: loopId };

  if (op === "loop_eligible") {
    if (shown.state !== "open") return { disposition: "rejected", reason: `loop is ${shown.state}, not open`, actionId: loopId };
    if (shown.offerCount >= 2) return { disposition: "rejected", reason: "loop reached the offer limit", actionId: loopId };
    const reason = boundedArg(args, "reason", 200, true);
    if (reason === null || reason === undefined) return { disposition: "rejected", reason: "reason missing or over budget", actionId: loopId };
    const result = store.markEligible(ctx.snapshot.principal, loopId, reason, built.refs);
    if (result.status !== "applied") return { disposition: "rejected", reason: loopFailureReason(result), actionId: loopId };
    state.transitioned.add(loopId);
    return { disposition: "accepted", reason: "condition evidence made the loop eligible", evidence: built.evidenceText, actionId: loopId };
  }

  if (op === "loop_resolve") {
    if (!built.hasUser && !built.hasTrustedDurable) {
      return { disposition: "rejected", reason: "resolve needs a user message or user-authoritative durable", actionId: loopId };
    }
    const result = store.close(ctx.snapshot.principal, loopId, "resolved", built.refs, "owner answer");
    if (result.status !== "applied") return { disposition: "rejected", reason: loopFailureReason(result), actionId: loopId };
    state.transitioned.add(loopId);
    return { disposition: "accepted", reason: "owner evidence resolved the loop", evidence: built.evidenceText, actionId: loopId };
  }

  if (op === "loop_dismiss") {
    if (!built.hasUser) return { disposition: "rejected", reason: "dismiss needs a cited user message", actionId: loopId };
    const result = store.close(ctx.snapshot.principal, loopId, "dismissed", built.refs, "owner declined");
    if (result.status !== "applied") return { disposition: "rejected", reason: loopFailureReason(result), actionId: loopId };
    state.transitioned.add(loopId);
    return { disposition: "accepted", reason: "owner declined the loop", evidence: built.evidenceText, actionId: loopId };
  }

  // LOOP_SUPERSEDE: close the old loop and open its replacement atomically.
  if (!built.hasUser) return { disposition: "rejected", reason: "supersede needs a cited user message", actionId: loopId };
  const opened = loopOpenInput(ctx, args, built, "user_statement");
  if ("reason" in opened) return { disposition: "rejected", reason: opened.reason, actionId: loopId };
  const result = store.supersede(ctx.snapshot.principal, loopId, { ...opened.input, userId: ctx.snapshot.principal });
  if (result.status !== "applied") return { disposition: "rejected", reason: loopFailureReason(result), actionId: loopId };
  state.transitioned.add(loopId);
  return {
    disposition: "accepted",
    reason: "owner replaced the loop",
    evidence: built.evidenceText,
    actionId: loopId,
  };
}

interface LoopResponseState {
  transitioned: Set<string>;
}

/** #1820 per-run bounds persisted through accepted receipts and this
 *  response's own accounting. */
interface LearningResponseState {
  relevanceUpdated: Set<number>;
  relevanceCount: number;
  outcomePairs: Set<string>;
  outcomeCount: number;
  mergeCount: number;
  changeCount: number;
}

async function applyLearningProposal(
  ctx: ProposalApplyContext,
  op: "change" | "invalidate" | "merge" | "relate" | "relevance" | "outcome",
  args: Map<string, string>,
  state: LearningResponseState,
): Promise<ApplyResult> {
  const store = new PrivateMemoryMutationStore(ctx.db, ctx.sleepData.getOwnerSnapshot());
  const needsEvidence = op === "change" || op === "invalidate" || op === "relevance" || op === "outcome";
  const evidenceId = needsEvidence ? parseSingleMessageRef(args.get("evidence")) : null;
  if (needsEvidence && evidenceId === null) {
    return { disposition: "rejected", reason: "evidence must be one shown msg:<id>" };
  }
  const built = evidenceId === null ? null : buildOwnerEvidence(ctx, evidenceId);
  if (built !== null && "reason" in built) {
    return { disposition: "rejected", reason: built.reason };
  }

  if (op === "relevance") {
    const memoryId = parseIntArg(args, "memory");
    if (memoryId === null) return { disposition: "rejected", reason: "memory id missing" };
    if (!ctx.snapshot.learning?.relevanceIds.includes(memoryId)) {
      return { disposition: "rejected", reason: "memory was not shown as a relevance candidate", memoryId };
    }
    const deltaRaw = args.get("delta");
    if (deltaRaw !== "+1" && deltaRaw !== "-1") return { disposition: "rejected", reason: "delta must be +1 or -1", memoryId };
    if (state.relevanceUpdated.has(memoryId)) {
      return { disposition: "rejected", reason: "memory already received a relevance update this run", memoryId };
    }
    if (state.relevanceCount >= MAX_RELEVANCE_PER_RUN) {
      return { disposition: "declined", reason: `run relevance bound ${MAX_RELEVANCE_PER_RUN} reached`, memoryId };
    }
    const target = currentShownDurable(ctx, memoryId);
    if ("reason" in target) return { disposition: "rejected", reason: target.reason, memoryId };
    if (built === null || "reason" in built) return { disposition: "rejected", reason: "owner evidence missing", memoryId };
    const result = store.applyPersonalRelevance({
      userId: ctx.snapshot.principal,
      memoryId,
      expectedRevision: target.revision,
      delta: deltaRaw === "+1" ? 1 : -1,
    });
    if (!result.applied) return { disposition: "rejected", reason: `relevance refused: ${result.reason ?? "unknown"}`, memoryId };
    state.relevanceUpdated.add(memoryId);
    state.relevanceCount++;
    return { disposition: "accepted", reason: `relevance ${deltaRaw} from shown owner message`, evidence: `msg:${evidenceId}`, memoryId };
  }

  if (op === "outcome") {
    const memoryId = parseIntArg(args, "memory");
    if (memoryId === null) return { disposition: "rejected", reason: "memory id missing" };
    if (!ctx.snapshot.learning?.outcomeIds.includes(memoryId)) {
      return { disposition: "rejected", reason: "memory was not shown as an outcome candidate", memoryId };
    }
    const resultRaw = args.get("result");
    if (resultRaw !== "success" && resultRaw !== "failure") {
      return { disposition: "rejected", reason: "result must be success or failure", memoryId };
    }
    const text = boundedArg(args, "text", MAX_PROPOSE_TEXT_CHARS, true);
    if (text === null || text === undefined) return { disposition: "rejected", reason: "text missing or over budget", memoryId };
    if (text.includes("\n") || text.includes("\r")) return { disposition: "rejected", reason: "outcome text must be one line", memoryId };
    const pair = `${memoryId}:${evidenceId}`;
    if (state.outcomePairs.has(pair)) {
      return { disposition: "rejected", reason: "target and evidence already produced an outcome", memoryId };
    }
    if (state.outcomeCount >= MAX_OUTCOMES_PER_RUN) {
      return { disposition: "declined", reason: `run outcome bound ${MAX_OUTCOMES_PER_RUN} reached`, memoryId };
    }
    const target = currentShownDurable(ctx, memoryId);
    if ("reason" in target) return { disposition: "rejected", reason: target.reason, memoryId };
    if (target.memory_type !== "goal" && target.memory_type !== "decision" && target.memory_type !== "lesson") {
      return { disposition: "rejected", reason: "outcome target must be a goal, decision or lesson", memoryId };
    }
    if (built === null || "reason" in built) return { disposition: "rejected", reason: "owner evidence missing", memoryId };
    try {
      const applied = store.recordPersonalOutcome({
        userId: ctx.snapshot.principal,
        targetId: memoryId,
        expectedRevision: target.revision,
        result: resultRaw,
        text,
        evidence: built.evidence,
        actorId: `sleep:${ctx.snapshot.step}`,
      });
      state.outcomePairs.add(pair);
      state.outcomeCount++;
      return {
        disposition: "accepted",
        reason: `owner-reported ${resultRaw} outcome (${applied.applied})`,
        evidence: `msg:${evidenceId}`,
        memoryId,
      };
    } catch (err) {
      return { disposition: "rejected", reason: `outcome refused: ${(err instanceof Error ? err.message : String(err)).slice(0, 120)}`, memoryId };
    }
  }

  if (op === "relate") {
    const memoryId = parseIntArg(args, "memory");
    if (memoryId === null) return { disposition: "rejected", reason: "memory id missing" };
    const graph = ctx.snapshot.graphCandidates.get(memoryId);
    if (!graph) return { disposition: "rejected", reason: "memory was not shown for graph extraction", memoryId };
    const expected = ctx.snapshot.shown.get(memoryId);
    if (expected === undefined) return { disposition: "rejected", reason: "memory was not shown", memoryId };
    const target = currentShownDurable(ctx, memoryId);
    if ("reason" in target) return { disposition: "rejected", reason: target.reason, memoryId };
    const entitiesRaw = boundedArg(args, "entities", MAX_GRAPH_ARG_CHARS, false);
    const relationsRaw = boundedArg(args, "relations", MAX_GRAPH_ARG_CHARS, false);
    if (entitiesRaw === null || relationsRaw === null) {
      return { disposition: "rejected", reason: "graph arguments over budget", memoryId };
    }
    const validated = validateGraphProposal(
      target.content,
      [graph.evidence],
      parseGraphEntities(entitiesRaw ?? "") ?? [],
      parseGraphRelations(relationsRaw ?? "") ?? [],
    );
    if (validated.entities.length === 0 && validated.relations.length === 0) {
      return { disposition: "declined", reason: "no validated graph entities or relations", memoryId };
    }
    const result = store.applyPersonalGraphExtraction({
      userId: ctx.snapshot.principal,
      memoryId,
      expectedRevision: target.revision,
      graph: { entities: [...validated.entities], relations: [...validated.relations] },
      actorId: `sleep:${ctx.snapshot.step}`,
    });
    if (!result.applied) return { disposition: "rejected", reason: "graph extraction lost the row", memoryId };
    return {
      disposition: "accepted",
      reason: `graph extraction (${validated.entities.length} entities, ${validated.relations.length} relations)`,
      memoryId,
    };
  }

  if (op === "merge") {
    const keepId = parseIntArg(args, "keep");
    const dropId = parseIntArg(args, "drop");
    if (keepId === null || dropId === null || keepId === dropId) {
      return { disposition: "rejected", reason: "keep and drop must be two shown memory ids" };
    }
    if (!ctx.snapshot.learning?.mergePairs.some((pair) => pair.keepId === keepId && pair.dropId === dropId)) {
      return { disposition: "rejected", reason: "pair was not shown as a merge candidate", memoryId: keepId };
    }
    if (state.mergeCount >= MAX_MERGES_PER_RUN) {
      return { disposition: "declined", reason: `run merge bound ${MAX_MERGES_PER_RUN} reached`, memoryId: keepId };
    }
    const keep = currentShownDurable(ctx, keepId);
    const drop = currentShownDurable(ctx, dropId);
    if ("reason" in keep) return { disposition: "rejected", reason: `keep: ${keep.reason}`, memoryId: keepId };
    if ("reason" in drop) return { disposition: "rejected", reason: `drop: ${drop.reason}`, memoryId: dropId };
    try {
      store.mergePersonalDurables({
        userId: ctx.snapshot.principal,
        keepId,
        dropId,
        expectedKeepRevision: keep.revision,
        expectedDropRevision: drop.revision,
        actorId: `sleep:${ctx.snapshot.step}`,
      });
      state.mergeCount++;
      return {
        disposition: "accepted",
        reason: "equivalent duplicate merged",
        ...(evidenceId !== null ? { evidence: `msg:${evidenceId}` } : {}),
        memoryId: keepId,
      };
    } catch (err) {
      return { disposition: "rejected", reason: `merge refused: ${(err instanceof Error ? err.message : String(err)).slice(0, 120)}`, memoryId: keepId };
    }
  }

  if (op === "invalidate") {
    const memoryId = parseIntArg(args, "memory");
    if (memoryId === null) return { disposition: "rejected", reason: "memory id missing" };
    const reason = boundedArg(args, "reason", MAX_REASON_CHARS, true);
    if (reason === null || reason === undefined) return { disposition: "rejected", reason: "reason missing or over budget", memoryId };
    const target = currentShownDurable(ctx, memoryId);
    if ("reason" in target) return { disposition: "rejected", reason: target.reason, memoryId };
    if (built === null || "reason" in built) return { disposition: "rejected", reason: "owner evidence missing", memoryId };
    try {
      store.closePersonalDurable({
        userId: ctx.snapshot.principal,
        memoryId,
        expectedRevision: target.revision,
        actorId: `sleep:${ctx.snapshot.step}`,
        provenancePatch: {
          invalidation: {
            reason,
            evidence: built.evidence.map((entry) => ({ kind: entry.kind, ref: entry.ref, excerpt: entry.excerpt })),
          },
        },
      });
      return { disposition: "accepted", reason: "owner evidence disproved the claim", evidence: `msg:${evidenceId}`, memoryId };
    } catch (err) {
      return { disposition: "rejected", reason: `invalidate refused: ${(err instanceof Error ? err.message : String(err)).slice(0, 120)}`, memoryId };
    }
  }

  // CHANGE: explicit owner replacement of the old claim in the same scope.
  const oldId = parseIntArg(args, "old");
  const newId = parseIntArg(args, "new");
  if (oldId === null || newId === null || oldId === newId) {
    return { disposition: "rejected", reason: "old and new must be two shown memory ids" };
  }
  if (!ctx.snapshot.learning?.changePairs.some((pair) => pair.oldId === oldId && pair.newId === newId)) {
    return { disposition: "rejected", reason: "pair was not shown as a change candidate", memoryId: oldId };
  }
  if (built === null || "reason" in built) return { disposition: "rejected", reason: "owner evidence missing", memoryId: oldId };
  if (!hasExplicitChangeMarker(built.excerpt)) {
    return { disposition: "rejected", reason: "evidence does not declare an explicit change", memoryId: oldId };
  }
  const oldRow = currentShownDurable(ctx, oldId);
  const newRow = currentShownDurable(ctx, newId);
  if ("reason" in oldRow) return { disposition: "rejected", reason: `old: ${oldRow.reason}`, memoryId: oldId };
  if ("reason" in newRow) return { disposition: "rejected", reason: `new: ${newRow.reason}`, memoryId: newId };
  if (oldRow.memory_type !== newRow.memory_type) {
    return { disposition: "rejected", reason: "change requires the same claim type", memoryId: oldId };
  }
  if ((oldRow.topic ?? null) !== (newRow.topic ?? null)) {
    return { disposition: "rejected", reason: "change requires the same claim topic", memoryId: oldId };
  }
  if (oldRow.applicability_scope !== newRow.applicability_scope) {
    return { disposition: "rejected", reason: "change cannot merge differently scoped claims", memoryId: oldId };
  }
  if (newRow.authority !== "user_statement" && newRow.authority !== "confirmed_decision") {
    return { disposition: "rejected", reason: "replacement must be an owner statement", memoryId: newId };
  }
  try {
    store.linkPersonalSupersession({
      userId: ctx.snapshot.principal,
      oldId,
      newId,
      expectedOldRevision: oldRow.revision,
      expectedNewRevision: newRow.revision,
      evidence: built.evidence,
      actorId: `sleep:${ctx.snapshot.step}`,
    });
    state.changeCount++;
    return { disposition: "accepted", reason: "explicit owner change linked", evidence: `msg:${evidenceId}`, memoryId: oldId };
  } catch (err) {
    return { disposition: "rejected", reason: `change refused: ${(err instanceof Error ? err.message : String(err)).slice(0, 120)}`, memoryId: oldId };
  }
}

async function applyParsed(
  ctx: ProposalApplyContext,
  op: ProposalOp,
  args: Map<string, string>,
  body: string | null,
  opId: string,
  questionState: QuestionResponseState,
  loopState: LoopResponseState,
  learningState: LearningResponseState,
): Promise<ApplyResult> {
  const { db, sleepData, snapshot } = ctx;
  if (!snapshot.eligible.has(op)) {
    return { disposition: "rejected", reason: `verb not eligible for step ${snapshot.step}` };
  }
  const store = new PrivateMemoryMutationStore(db, sleepData.getOwnerSnapshot());

  switch (op) {
    case "score": {
      const memoryId = parseIntArg(args, "id");
      if (memoryId === null || !snapshot.shown.has(memoryId)) {
        return { disposition: "rejected", reason: "unknown or unshown durable", ...(memoryId !== null ? { memoryId } : {}) };
      }
      const expectedRevision = snapshot.shown.get(memoryId);
      if (expectedRevision === undefined) return { disposition: "rejected", reason: "durable was not shown", memoryId };
      const emotionRaw = args.get("emotion");
      const emotionScore = emotionRaw !== undefined && /^-?\d+$/.test(emotionRaw) ? Number(emotionRaw) : Number.NaN;
      if (!isValidEmotionScore(emotionScore)) {
        return { disposition: "rejected", reason: "emotion must be an integer from -5 to 5", memoryId };
      }
      const tagRaw = args.get("tags");
      if (tagRaw !== undefined && tagRaw.length > 256) {
        return { disposition: "rejected", reason: "tags over budget", memoryId };
      }
      const contextRaw = boundedArg(args, "context", MAX_EMOTION_CONTEXT_CHARS, false);
      if (contextRaw === null) return { disposition: "rejected", reason: "context over budget", memoryId };
      const confidenceRaw = args.get("confidence");
      const confidence = confidenceRaw === undefined ? undefined : (/^\d+$/.test(confidenceRaw) ? Number(confidenceRaw) : Number.NaN);
      if (confidence !== undefined && !isValidConfidence(confidence)) {
        return { disposition: "rejected", reason: "confidence must be an integer from 1 to 5", memoryId };
      }
      const topicRaw = boundedArg(args, "topic", MAX_TOPIC_CHARS, false);
      if (topicRaw === null) return { disposition: "rejected", reason: "topic over budget", memoryId };
      const keywordsRaw = args.get("keywords");
      if (keywordsRaw !== undefined && keywordsRaw.length > MAX_KEYWORDS * (MAX_KEYWORD_CHARS + 1)) {
        return { disposition: "rejected", reason: "keywords over budget", memoryId };
      }
      const importanceRaw = args.get("importance");
      const existing = db.prepare(
        `SELECT revision, emotion_score, classification, superseded_by_id, valid_to
         FROM long_term_memories WHERE id = ? AND user_id = ?`,
      ).get(memoryId, snapshot.principal) as
        | { revision: number; emotion_score: number | null; classification: number; superseded_by_id: number | null; valid_to: string | null }
        | undefined;
      if (!existing || existing.revision !== expectedRevision
        || existing.classification > 2 || existing.superseded_by_id !== null || existing.valid_to !== null) {
        return { disposition: "rejected", reason: "durable is no longer eligible", memoryId };
      }
      if (existing.emotion_score !== null) {
        return { disposition: "declined", reason: "durable already has an emotion score", memoryId };
      }
      try {
        store.fillPersonalDurableMetadata({
          userId: snapshot.principal,
          memoryId,
          expectedRevision,
          metadata: {
            emotionScore,
            emotionTags: tagRaw !== undefined ? acceptedEmotionTags(tagRaw.split(",")).accepted : undefined,
            ...(contextRaw !== undefined ? { emotionContext: contextRaw } : {}),
            ...(confidence !== undefined ? { confidence } : {}),
            ...(topicRaw !== undefined ? { topic: normalizeTopic(topicRaw) ?? undefined } : {}),
            ...(keywordsRaw !== undefined ? { keywords: normalizeKeywords(keywordsRaw.split(",")) } : {}),
            ...(importanceRaw !== undefined ? { importanceFlags: acceptedImportanceFlags(importanceRaw.split(",")) } : {}),
          },
        });
        return { disposition: "accepted", reason: "metadata filled", memoryId };
      } catch (err) {
        return { disposition: "rejected", reason: `score refused: ${(err instanceof Error ? err.message : String(err)).slice(0, 120)}`, memoryId };
      }
    }

    case "store":
    case "observe": {
      const isObserve = op === "observe";
      const srcmsg = isObserve ? null : parseIntArg(args, "srcmsg");
      if (srcmsg === null && !isObserve) {
        return { disposition: "rejected", reason: "unknown or unshown source message" };
      }
      if (!isObserve && (srcmsg === null || !snapshot.sources.has(srcmsg))) {
        return { disposition: "rejected", reason: "unknown or unshown source message", ...(srcmsg !== null ? { source: srcmsg } : {}) };
      }
      const type = isObserve ? "observation" : args.get("type");
      if (!isObserve && (type === undefined || !STORE_TYPES.has(type))) {
        return { disposition: "rejected", reason: "unknown memory type", ...(srcmsg !== null ? { source: srcmsg } : {}) };
      }
      const memType = (isObserve ? "observation" : type) as import("../mem-types.js").MemoryType;
      // #1967: a work-purpose source yields only technical decisions and
      // lessons. Declined (not rejected) so the source still settles.
      if (srcmsg !== null && snapshot.workSources.has(srcmsg) && !isDurableTypeAllowedForPurpose("work", memType)) {
        return { disposition: "declined", reason: `work-purpose source admits only decision or lesson, not ${memType}`, source: srcmsg };
      }
      const text = boundedArg(args, "text", MAX_PROPOSE_TEXT_CHARS, true);
      if (text === null || text === undefined) return { disposition: "rejected", reason: "text missing or over budget", ...(srcmsg !== null ? { source: srcmsg } : {}) };
      const originalRaw = boundedArg(args, "original", MAX_PROPOSE_TEXT_CHARS, false);
      if (originalRaw === null) return { disposition: "rejected", reason: "original over budget", ...(srcmsg !== null ? { source: srcmsg } : {}) };
      const isWorkSource = srcmsg !== null && snapshot.workSources.has(srcmsg);
      let sourceRole: string | null = null;
      if (srcmsg !== null) {
        try {
          const row = db.prepare("SELECT role FROM messages WHERE id = ? AND user_id = ?")
            .get(srcmsg, snapshot.principal) as { role: string } | undefined;
          sourceRole = row?.role ?? null;
        } catch {
          sourceRole = null;
        }
      }
      if (!isObserve && memType === "goal" && (isWorkSource || sourceRole !== "user")) {
        return { disposition: "declined", reason: "goal extraction requires an owner statement", ...(srcmsg !== null ? { source: srcmsg } : {}) };
      }
      const emotionRaw = args.get("emotion");
      if (!isObserve && !isWorkSource && emotionRaw === undefined) {
        return { disposition: "rejected", reason: "conversation-source store requires emotion", ...(srcmsg !== null ? { source: srcmsg } : {}) };
      }
      let emotionScore: number | undefined;
      if (!isObserve && !isWorkSource && emotionRaw !== undefined) {
        const parsedEmotion = /^-?\d+$/.test(emotionRaw) ? Number(emotionRaw) : Number.NaN;
        if (!isValidEmotionScore(parsedEmotion)) {
          return { disposition: "rejected", reason: "emotion must be an integer from -5 to 5", ...(srcmsg !== null ? { source: srcmsg } : {}) };
        }
        emotionScore = parsedEmotion;
      }
      const tagRaw = args.get("tags");
      if (!isObserve && !isWorkSource && tagRaw !== undefined && tagRaw.length > 256) {
        return { disposition: "rejected", reason: "tags over budget", ...(srcmsg !== null ? { source: srcmsg } : {}) };
      }
      const tagResult = !isObserve && !isWorkSource
        ? acceptedEmotionTags((tagRaw ?? "").split(","))
        : { accepted: [], dropped: [] };
      const contextRaw = boundedArg(args, "context", MAX_EMOTION_CONTEXT_CHARS, false);
      if (contextRaw === null) return { disposition: "rejected", reason: "context over budget", ...(srcmsg !== null ? { source: srcmsg } : {}) };
      const confidenceRaw = args.get("confidence");
      const confidence = confidenceRaw === undefined ? 3 : (/^\d+$/.test(confidenceRaw) ? Number(confidenceRaw) : Number.NaN);
      if (!isValidConfidence(confidence)) {
        return { disposition: "rejected", reason: "confidence must be an integer from 1 to 5", ...(srcmsg !== null ? { source: srcmsg } : {}) };
      }
      const topicRaw = boundedArg(args, "topic", MAX_TOPIC_CHARS, false);
      if (topicRaw === null) return { disposition: "rejected", reason: "topic over budget", ...(srcmsg !== null ? { source: srcmsg } : {}) };
      const keywordsRaw = args.get("keywords");
      const keywords = keywordsRaw === undefined ? [] : normalizeKeywords(keywordsRaw.split(","));
      if (keywordsRaw !== undefined && keywordsRaw.length > MAX_KEYWORDS * (MAX_KEYWORD_CHARS + 1)) {
        return { disposition: "rejected", reason: "keywords over budget", ...(srcmsg !== null ? { source: srcmsg } : {}) };
      }
      const importanceRaw = args.get("importance");
      const importanceFlags = importanceRaw === undefined ? [] : acceptedImportanceFlags(importanceRaw.split(","));
      // C8: optional step-04 graph proposals. Invalid graph values (bad
      // separators, unknown labels, over budget) drop edges without failing the
      // store; a structurally malformed proposal line is still rejected.
      const entitiesRaw = boundedArg(args, "entities", MAX_GRAPH_ARG_CHARS, false);
      const relationsRaw = boundedArg(args, "relations", MAX_GRAPH_ARG_CHARS, false);
      const srcNum: number | null = srcmsg;
      const sourceIds = !isObserve && srcNum !== null ? String(srcNum) : undefined;
      const result = await store.appendInstant(
        mutationCtx(snapshot, opId, snapshot.step),
        {
          userId: snapshot.principal,
          contentEn: text,
          contentOriginal: originalRaw ?? text,
          memoryType: memType,
          emotionScore: emotionScore ?? null,
          ...(tagResult.accepted.length > 0 ? { emotionTags: tagResult.accepted.join(",") } : {}),
          ...(!isObserve && !isWorkSource && contextRaw ? { emotionContext: contextRaw } : {}),
          confidence,
          ...(topicRaw ? { topic: normalizeTopic(topicRaw) ?? undefined } : {}),
          ...(keywords.length > 0 ? { keywords } : {}),
          ...(importanceFlags.length > 0 ? { importanceFlags } : {}),
          ...(sourceIds !== undefined ? { sourceMessageIds: sourceIds } : {}),
          ...(isObserve ? { trust: 2, credibility: 4 } : {}),
          // Observe (REM synthesis) carries no proposal graph.
          ...(!isObserve && typeof entitiesRaw === "string" ? { graphEntitiesRaw: entitiesRaw } : {}),
          ...(!isObserve && typeof relationsRaw === "string" ? { graphRelationsRaw: relationsRaw } : {}),
        },
      );
      if (!result.stored) {
        const msg = result.code === "unauthorized" ? "owner mismatch" : (result.message ?? result.code);
        return { disposition: "rejected", reason: `store refused: ${msg.slice(0, 120)}`, ...(srcmsg !== null ? { source: srcmsg } : {}) };
      }
      return { disposition: "accepted", ...(sourceIds !== undefined ? { source: parseInt(sourceIds, 10) } : {}), memoryId: result.memoryId };
    }

    case "decline": {
      const srcmsg = parseIntArg(args, "srcmsg");
      if (srcmsg === null || !snapshot.sources.has(srcmsg)) {
        return { disposition: "rejected", reason: "unknown or unshown source message", ...(srcmsg !== null ? { source: srcmsg } : {}) };
      }
      const reason = boundedArg(args, "reason", MAX_REASON_CHARS, true);
      if (reason === null || reason === undefined) return { disposition: "rejected", reason: "decline requires a bounded reason", source: srcmsg };
      return { disposition: "declined", reason, source: srcmsg, evidence: (snapshot.sources.get(srcmsg) ?? "").slice(0, 200) };
    }

    case "knowledge_add":
    case "knowledge_remove":
    case "knowledge_update": {
      return applyKnowledgeOp(ctx, op, args, body, opId);
    }

    case "question_correct":
    case "question_close": {
      return applyQuestionProposal(ctx, op, args, questionState);
    }

    case "loop_open":
    case "loop_eligible":
    case "loop_resolve":
    case "loop_dismiss":
    case "loop_supersede": {
      return applyLoopProposal(ctx, op, args, loopState);
    }

    case "change":
    case "invalidate":
    case "merge":
    case "relate":
    case "relevance":
    case "outcome": {
      return applyLearningProposal(ctx, op, args, learningState);
    }

    case "overflow": {
      return { disposition: "rejected", reason: "unreachable" };
    }
  }
}

// ── Knowledge-file ops ──────────────────────────────────────────────────────

function splitParagraphs(content: string): string[] {
  return content.split(/(\n[ \t]*\n)/g);
}

function applyKnowledgeOp(
  ctx: ProposalApplyContext,
  op: "knowledge_add" | "knowledge_remove" | "knowledge_update",
  args: Map<string, string>,
  body: string | null,
  opId: string,
): ApplyResult {
  const { memoryDir, snapshot } = ctx;
  const file = args.get("file");
  if (file === undefined || !KNOWLEDGE_FILES.has(file)) {
    return { disposition: "rejected", reason: "unknown knowledge file" };
  }
  const base = args.get("base");
  if (base === undefined || !/^[0-9a-f]{12}$/.test(base)) {
    return { disposition: "rejected", reason: "base must be the 12-char version shown for the file" };
  }
  const provenance = boundedArg(args, "provenance", MAX_REASON_CHARS, true);
  if (provenance === null || provenance === undefined) {
    return { disposition: "rejected", reason: "knowledge changes require bounded provenance" };
  }
  const unavailable = snapshot.knowledgeUnavailable.get(file);
  if (unavailable !== undefined) {
    return { disposition: "rejected", reason: unavailable === "absent" ? "file absent — no alternate path inferred" : "file unreadable — reported, not inferred" };
  }
  const shown = snapshot.knowledge.get(file);
  if (!shown) return { disposition: "rejected", reason: "file was not shown for this turn" };
  const path = join(memoryDir, "core", file);
  let current: string;
  try {
    current = readFileSync(path, "utf-8");
  } catch {
    return { disposition: "rejected", reason: "file became unreadable" };
  }
  // File CAS: the proposal applies only to the version shown to the model.
  const currentHash = hashKnowledgeBytes(current);
  if (!currentHash.startsWith(base) || shown.hash !== currentHash) {
    return { disposition: "rejected", reason: "stale file version — re-read before proposing" };
  }

  let next: string;
  if (op === "knowledge_add") {
    if (body === null || body.trim().length === 0 || body.length > MAX_KNOWLEDGE_ENTRY_CHARS) {
      return { disposition: "rejected", reason: "entry missing or over budget" };
    }
    next = current + (current.endsWith("\n") ? "\n" : "\n\n") + body.trim() + "\n";
  } else {
    const match = boundedArg(args, "match", MAX_REASON_CHARS, true);
    if (match === null || match === undefined) {
      return { disposition: "rejected", reason: "remove/update require a bounded match string" };
    }
    const parts = splitParagraphs(current);
    const hits: number[] = [];
    for (let i = 0; i < parts.length; i += 2) {
      if ((parts[i] ?? "").includes(match)) hits.push(i);
    }
    if (hits.length === 0) return { disposition: "rejected", reason: "match string not found" };
    if (hits.length > 1) return { disposition: "rejected", reason: "match string is ambiguous" };
    const hit = hits[0] ?? 0;
    if (op === "knowledge_remove") {
      parts.splice(hit, 1);
      // Drop one adjacent separator to avoid leaving a blank gap.
      if ((parts[hit] ?? "").trim() === "") parts.splice(hit, 1);
      next = parts.join("");
    } else {
      if (body === null || body.trim().length === 0 || body.length > MAX_KNOWLEDGE_ENTRY_CHARS) {
        return { disposition: "rejected", reason: "replacement missing or over budget" };
      }
      parts[hit] = body.trim() + "\n";
      next = parts.join("");
    }
  }

  if (file === "agent_notes.md" && Buffer.byteLength(next, "utf-8") > AGENT_NOTES_BUDGET_BYTES) {
    return { disposition: "rejected", reason: `resulting agent_notes.md over the ${AGENT_NOTES_BUDGET_BYTES / 1024} KiB budget (${Buffer.byteLength(next, "utf-8")} bytes)` };
  }
  try {
    atomicWriteSync(path, next);
  } catch {
    return { disposition: "rejected", reason: "atomic file replacement failed" };
  }
  const version = hashKnowledgeBytes(next).slice(0, 12);
  return { disposition: "accepted", reason: provenance, knowledgeFile: file, knowledgeVersion: version };
}

// ── Response processing ─────────────────────────────────────────────────────

export interface ProposalBatchResult {
  receipts: WriteReceipt[];
  /** Per-response overflow count (proposals beyond the budget). */
  overflowDropped: number;
}

/**
 * Parse and apply one model response against the invocation snapshot.
 * Accepted writes and receipts survive retry via the content-addressed
 * operation identity: entries already accepted for this step (this run or
 * its lineage) are reconciled with a receipt, never re-applied. Pure
 * function of (response, snapshot, db) plus receipt persistence — the
 * caller fails its step when persistence throws.
 */
export async function applyProposals(ctx: ProposalApplyContext, response: string): Promise<ProposalBatchResult> {
  const { snapshot } = ctx;
  const now = (ctx.now ?? Date.now)();
  const receipts: WriteReceipt[] = [];
  /** #1965: per-response question resolution state. */
  const questionState: QuestionResponseState = { correctedMemories: new Map(), closed: new Set() };
  /** #1925: one transition per loop per response. */
  const loopState: LoopResponseState = { transitioned: new Set() };
  /** #1820: per-run bounds carried from accepted receipts. */
  const priorOutcomes = [...ctx.alreadyAccepted.values()].filter((receipt) => receipt.op === "outcome" && receipt.disposition === "accepted");
  const priorRelevance = [...ctx.alreadyAccepted.values()].filter((receipt) => receipt.op === "relevance" && receipt.disposition === "accepted");
  const priorMerges = [...ctx.alreadyAccepted.values()].filter((receipt) => receipt.op === "merge" && receipt.disposition === "accepted");
  const learningState: LearningResponseState = {
    relevanceUpdated: new Set(priorRelevance.map((receipt) => receipt.memoryId).filter((id): id is number => typeof id === "number")),
    relevanceCount: priorRelevance.length,
    outcomePairs: new Set(priorOutcomes.flatMap((receipt) => {
      const message = /(?:^|,)\s*(?:msg:)?([1-9]\d*)\s*(?:,|$)/u.exec(receipt.evidence ?? "")?.[1];
      return typeof receipt.memoryId === "number" && message !== undefined
        ? [`${receipt.memoryId}:${Number(message)}`]
        : [];
    })),
    outcomeCount: priorOutcomes.length,
    mergeCount: priorMerges.length,
    changeCount: 0,
  };
  /** First outcome per opId within this response — a duplicate mirrors it
   *  instead of claiming an application that did not happen. */
  const seenResults = new Map<string, ApplyResult>();
  let processed = 0;
  let overflowDropped = 0;

  const lines = response.split(/\r?\n/);
  let i = 0;
  const pushReceipt = (opId: string, op: ProposalOp, result: ApplyResult): void => {
    receipts.push({
      ...receiptBase(snapshot, opId, op, now),
      disposition: result.disposition,
      ...(result.reason !== undefined ? { reason: result.reason } : {}),
      ...(result.evidence !== undefined ? { evidence: result.evidence } : {}),
      ...(result.source !== undefined ? { source: result.source } : {}),
      ...(result.memoryId !== undefined ? { memoryId: result.memoryId } : {}),
      ...(result.actionId !== undefined ? { actionId: result.actionId } : {}),
      ...(result.knowledgeFile !== undefined ? { knowledgeFile: result.knowledgeFile } : {}),
      ...(result.knowledgeVersion !== undefined ? { knowledgeVersion: result.knowledgeVersion } : {}),
    });
  };
  /** A reconciled proposal emits an accepted receipt carrying the prior
   *  write's identifiers so disposition-complete extraction still counts
   *  the source as handled. */
  const pushReconciled = (opId: string, op: ProposalOp, prior: WriteReceipt | undefined, reason: string, sourceId?: number): void => {
    const reconciledSource = prior?.source ?? sourceId;
    receipts.push({
      ...receiptBase(snapshot, opId, op, now),
      disposition: "accepted",
      reason,
      ...(reconciledSource !== undefined ? { source: reconciledSource } : {}),
      ...(prior?.memoryId !== undefined ? { memoryId: prior.memoryId } : {}),
      ...(prior?.knowledgeFile !== undefined ? { knowledgeFile: prior.knowledgeFile } : {}),
      ...(prior?.knowledgeVersion !== undefined ? { knowledgeVersion: prior.knowledgeVersion } : {}),
    });
  };

  while (i < lines.length) {
    const rawLine = lines[i] ?? "";
    const line = rawLine.trim();
    i++;
    if (!VERB_RE.test(line)) continue;

    // Knowledge ops carry a body up to END_KNOWLEDGE.
    let body: string | null = null;
    const verbOnly = VERB_RE.exec(line)?.[1] ?? "";
    if (verbOnly === "KNOWLEDGE_ADD" || verbOnly === "KNOWLEDGE_UPDATE") {
      const collected: string[] = [];
      let terminated = false;
      while (i < lines.length) {
        const candidate = lines[i] ?? "";
        i++;
        if (candidate.trim() === "END_KNOWLEDGE") { terminated = true; break; }
        collected.push(candidate);
        if (collected.join("\n").length > MAX_KNOWLEDGE_ENTRY_CHARS + 100) break;
      }
      if (!terminated) {
        processed++;
        const opId = `${snapshot.step}/${opKeyFor(verbOnly, null, null, line)}`;
        pushReceipt(opId, verbOnly === "KNOWLEDGE_ADD" ? "knowledge_add" : "knowledge_update",
          { disposition: "rejected", reason: "unterminated knowledge block" });
        continue;
      }
      body = collected.join("\n");
    }

    const parsed = parseLine(line);
    const op = verbToOp(verbOnly);
    const args = parsed !== null && parsed !== "malformed" ? parsed.args : null;
    const sourceId = parsed !== null && parsed !== "malformed"
      && (op === "store" || op === "decline")
      ? parseIntArg(parsed.args, "srcmsg") ?? undefined
      : undefined;
    const opId = `${snapshot.step}/${opKeyFor(verbOnly, args, body, line)}`;
    const prior = ctx.alreadyAccepted.get(opId);
    if (prior !== undefined) {
      processed++;
      pushReconciled(opId, op ?? "decline", prior, "already applied in a prior attempt — reconciled, not re-applied", sourceId);
      logInfo(TAG, `reconciled already-applied ${opId} — skipping re-application`);
      continue;
    }
    if (seenResults.has(opId)) {
      processed++;
      const first = seenResults.get(opId)!;
      if (first.disposition === "accepted") {
        pushReconciled(opId, op ?? "decline", undefined, "duplicate proposal in this response — applied once", sourceId);
      } else {
        pushReceipt(opId, op ?? "decline", { ...first, reason: `${first.reason ?? first.disposition} (duplicate proposal in this response)` });
      }
      continue;
    }
    processed++;
    if (processed > MAX_PROPOSALS_PER_RESPONSE) {
      overflowDropped++;
      continue;
    }

    if (parsed === null) continue; // unreachable: verb matched above
    if (op === null) {
      // #1937 D2/D4: a deleted verb is a known directive shape but no longer
      // a valid operation — rejected as unknown, touching nothing.
      pushReceipt(opId, "decline", { disposition: "rejected", reason: "unknown proposal verb" });
      continue;
    }
    if (parsed === "malformed") {
      // A known verb that does not parse is malformed — rejected with a
      // reason, never silently ignored.
      pushReceipt(opId, op, { disposition: "rejected", reason: "malformed proposal line" });
      continue;
    }
    const result = await applyParsed(ctx, op, parsed.args, body, opId, questionState, loopState, learningState);
    seenResults.set(opId, result);
    pushReceipt(opId, op, result);
  }

  if (overflowDropped > 0) {
    receipts.push({
      ...receiptBase(snapshot, `${snapshot.step}/overflow`, "overflow", now),
      disposition: "dropped",
      reason: `${overflowDropped} proposal(s) beyond the ${MAX_PROPOSALS_PER_RESPONSE}-proposal budget were not applied`,
    });
  }
  return { receipts, overflowDropped };
}

function verbToOp(verb: string): ProposalOp | null {
  switch (verb) {
    case "PROPOSE_STORE": return "store";
    case "DECLINE": return "decline";
    case "SCORE_MEMORY": return "score";
    case "CHANGE": return "change";
    case "INVALIDATE": return "invalidate";
    case "MERGE": return "merge";
    case "RELATE": return "relate";
    case "RELEVANCE": return "relevance";
    case "OUTCOME": return "outcome";
    // #1937 D2/D4: deleted ops (CONTRADICT, RELATION, PROMOTE,
    // RETRO_INVALIDATE, TOPIC, MERGE_KEEP, EMOTION_CONTEXT, TRANSLATION_FIX,
    // RELEVANCE) map to null so a runtime response naming them rejects as
    // malformed/unknown and touches nothing (A5).
    case "OBSERVE": return "observe";
    case "KNOWLEDGE_ADD": return "knowledge_add";
    case "KNOWLEDGE_REMOVE": return "knowledge_remove";
    case "KNOWLEDGE_UPDATE": return "knowledge_update";
    case "QUESTION_CORRECT": return "question_correct";
    case "QUESTION_CLOSE": return "question_close";
    case "LOOP_OPEN": return "loop_open";
    case "LOOP_ELIGIBLE": return "loop_eligible";
    case "LOOP_RESOLVE": return "loop_resolve";
    case "LOOP_DISMISS": return "loop_dismiss";
    case "LOOP_SUPERSEDE": return "loop_supersede";
    default: return null;
  }
}

/**
 * Accepted receipts for a step across a run lineage, keyed by opId. A
 * resumed run gets a new runId, so callers pass [currentRunId, priorRunId];
 * earlier (current) entries win. Never throws — an unreadable receipt file
 * reconciles to empty (re-application is then guarded by content-dedupe and
 * revision CAS).
 */
export function loadAcceptedReceipts(memoryDir: string, runIds: readonly (string | null | undefined)[], step: string): Map<string, WriteReceipt> {
  const out = new Map<string, WriteReceipt>();
  for (const runId of runIds) {
    if (!runId) continue;
    try {
      for (const receipt of readReceipts(memoryDir, runId)) {
        if (receipt.step !== step || receipt.disposition !== "accepted") continue;
        if (!out.has(receipt.opId)) out.set(receipt.opId, receipt);
      }
    } catch (err) {
      logWarn(TAG, `receipt reconcile read failed for ${runId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return out;
}

/** Persist a batch. Throws on failure — the caller fails its step. */
export function persistProposalReceipts(memoryDir: string, receipts: readonly WriteReceipt[]): void {
  writeReceipts(memoryDir, receipts);
}
