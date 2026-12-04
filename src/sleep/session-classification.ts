/**
 * session-classification.ts — one sleep-input rule for every message reader
 * (#1967).
 *
 * A stored session id is sleep input unless it belongs to a known
 * non-conversation writer. Hosts declare purpose on lifecycle writes: work
 * sessions are stored under `work:`; a missing purpose is conversation.
 * Legacy `_A_` ids read as conversation and legacy `_C_` ids as work.
 * Pre-compress checkpoints inherit their base conversation's purpose.
 *
 * The SQL fragment and the TypeScript predicate must stay identical; the
 * test file compares them over the same ids.
 */

import { MEMORY_TYPE_REGISTRY } from "../mem-types.js";

export type SessionPurpose = "conversation" | "work";

/** Owner-owned storage prefix for work-purpose conversations. */
export const WORK_SESSION_PREFIX = "work:";

/** #1968 — fixed marker at the start of a durable tool-evidence row. It
 * deliberately does not start with `[`/`{`: the message store drops large
 * assistant blobs with those prefixes before they reach sleep. */
export const TOOL_EVIDENCE_MARKER = "TOOL-EVIDENCE-V1";

/** Whether a stored message is a tool-evidence row written by completeTurn. */
export function isToolEvidenceContent(content: string): boolean {
  return content.startsWith(TOOL_EVIDENCE_MARKER);
}

/** Session-id markers written by known non-conversation producers: the
 *  `_S_breadcrumb` hook rows and abtars Browse/Task/Peer/System/Orc/Worker/
 *  Dreamy/Healer/Skill sessions. A conversation id containing one of these
 *  markers is not sleep input. */
const NON_CONVERSATION_MARKERS: readonly string[] = [
  "_S_", "_B_", "_T_", "_P_", "_O_", "_W_", "_D_", "_H_", "_K_",
];

const PRECOMPRESS_SEPARATOR = ":precompress:";

/** Base conversation id for a pre-compress checkpoint lineage. */
function baseSessionId(sessionId: string): string {
  const at = sessionId.indexOf(PRECOMPRESS_SEPARATOR);
  return at < 0 ? sessionId : sessionId.slice(0, at);
}

/** Declared purpose of a stored session, with legacy markers applied. */
export function purposeOfSession(sessionId: string | null | undefined): SessionPurpose {
  const base = baseSessionId(sessionId ?? "");
  if (base.startsWith(WORK_SESSION_PREFIX)) return "work";
  // Legacy abtars markers: C was the code/work session, A the main
  // conversation. A dual marker stays conversation, matching the old rule.
  if (base.includes("_C_") && !base.includes("_A_")) return "work";
  return "conversation";
}

/** #1968 — purpose of one stored message. Tool-evidence rows are technical
 *  input even inside a conversation session, so every per-message purpose
 *  decision (daily summary, extraction offers, personal-learning support)
 *  goes through this one rule. */
export function purposeOfMessage(sessionId: string | null | undefined, content: string | null | undefined): SessionPurpose {
  return isToolEvidenceContent(content ?? "") ? "work" : purposeOfSession(sessionId);
}

/** Whether a stored session is sleep input at all. */
export function isConsumedSleepSession(sessionId: string | null | undefined): boolean {
  const base = baseSessionId(sessionId ?? "");
  return !NON_CONVERSATION_MARKERS.some((marker) => base.includes(marker));
}

/** Coverage scope for a consumed session. "A" is conversation and "C" is
 *  work; the existing claim ledger and native payload keep these values. */
export function scopeOfSession(sessionId: string | null | undefined): "A" | "C" {
  return purposeOfSession(sessionId) === "work" ? "C" : "A";
}

/** Durable memory types a work-purpose source may yield: technical lessons
 *  and decisions only. Owner-side enforcement of the Dreamy work policy; the
 *  prompt guidance alone would let a model store personal facts from work. */
/** #1980: work-source types come from the one registry. */
const WORK_DURABLE_TYPES: ReadonlySet<string> = new Set(
  Object.entries(MEMORY_TYPE_REGISTRY).filter(([, rules]) => rules.workSource).map(([type]) => type),
);

/** Whether a durable of `memoryType` may be learned from a `purpose` source. */
export function isDurableTypeAllowedForPurpose(purpose: SessionPurpose, memoryType: string): boolean {
  return purpose === "conversation" || WORK_DURABLE_TYPES.has(memoryType);
}

/** Stored session id for one lifecycle conversation purpose. */
export function storageSessionIdFor(conversationId: string, purpose: SessionPurpose | undefined): string {
  return purpose === "work" ? `${WORK_SESSION_PREFIX}${conversationId}` : conversationId;
}

// ── SQL twin ────────────────────────────────────────────────────────────────
// `instr` is case-sensitive like the TypeScript predicate; LIKE would make
// markers case-insensitive and drift from the code rule.

const SESSION_BASE_SQL =
  `(CASE WHEN instr(session_id, '${PRECOMPRESS_SEPARATOR}') > 0
     THEN substr(session_id, 1, instr(session_id, '${PRECOMPRESS_SEPARATOR}') - 1)
     ELSE session_id END)`;

const EXCLUSION_SQL = NON_CONVERSATION_MARKERS
  .map((marker) => `instr(${SESSION_BASE_SQL}, '${marker}') = 0`)
  .join(" AND ");

/** SQL fragment matching every session sleep consumes. */
export const CONSUMED_SESSION_SQL = `(${EXCLUSION_SQL})`;

const WORK_MARKER_SQL =
  `(substr(${SESSION_BASE_SQL}, 1, ${WORK_SESSION_PREFIX.length}) = '${WORK_SESSION_PREFIX}'
    OR (instr(${SESSION_BASE_SQL}, '_C_') > 0 AND instr(${SESSION_BASE_SQL}, '_A_') = 0))`;

/** SQL fragment matching consumed work-purpose sessions. */
export const WORK_SESSION_SQL = `(${CONSUMED_SESSION_SQL} AND ${WORK_MARKER_SQL})`;

/** SQL fragment matching consumed conversation-purpose sessions. */
export const CONVERSATION_SESSION_SQL = `(${CONSUMED_SESSION_SQL} AND NOT ${WORK_MARKER_SQL})`;

// ── #1968 tool evidence shares the one read rule ───────────────────────────
// The marked row lives in its conversation's session, but it is technical
// evidence: personal extraction from conversation sessions never offers it,
// while work summaries and technical lessons may read it. Both fragments are
// exported so the daily summary and extraction use the same definition.

/** Personal (conversation) input: conversation sessions minus tool evidence. */
export const PERSONAL_EXTRACTION_SQL =
  `(${CONVERSATION_SESSION_SQL} AND content NOT LIKE '${TOOL_EVIDENCE_MARKER}%')`;

/** Work/technical input: work sessions plus tool-evidence rows from any
 *  consumed session. */
export const WORK_EXTRACTION_SQL =
  `(${WORK_SESSION_SQL} OR (${CONSUMED_SESSION_SQL} AND content LIKE '${TOOL_EVIDENCE_MARKER}%'))`;
