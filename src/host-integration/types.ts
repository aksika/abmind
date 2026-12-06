import type { SessionPurpose } from "../sleep/session-classification.js";

export type { SessionPurpose } from "../sleep/session-classification.js";

export interface ExecutionIdentity {
  readonly principalId: string;
  readonly conversationId: string;
  readonly executionId: string;
  readonly parentExecutionId?: string;
  /** Session generation bound by the host; bumped on switch/rewind/reset so
   * turn-number reuse across generations cannot collide. Defaults to 0. */
  readonly generation?: number;
  /** How Dreamy treats this session. Absent means conversation. Work turns
   * are stored under the owner-owned `work:` session prefix. */
  readonly purpose?: SessionPurpose;
  readonly host: string;
  readonly origin: string;
  readonly automaticWriteOwner: string;
}

/** Origins for which automatic conversation capture is disabled owner-side.
 * Deliberate explicit stores carry their own authority and are unaffected. */
export const NON_PRIMARY_ORIGINS: ReadonlySet<string> = new Set([
  "subagent",
  "cron",
  "flush",
  "maintenance",
]);

/** The sleep fact session refresh compares against. */
export interface SleepMarkerRun {
  readonly status: string;
  readonly finishedAt?: number;
}

export interface HostLifecycleOptions {
  readonly writerId: string;
  readonly failOpen?: boolean;
  /** Daemon-shared volatile session state. Absent keeps lifecycle calls
   * stateless (unit callers and older embeddings). */
  readonly sessionState?: import("./session-state.js").HostSessionStateStore;
  /** Best-effort notification after a correction changes the durable projection. */
  readonly onDurableCorrection?: (() => void) | undefined;
  /** Latest coordinator run, or null. Absent disables post-sleep refresh. */
  readonly lastSleepRun?: () => SleepMarkerRun | null;
  /** #1972: owner/read-grant boundary for wiki offers and live filing links. */
  readonly wikiAllowed?: boolean;
  /** Test seams; production uses `$ABMIND_HOME/topics` and `wiki-state`. */
  readonly wikiTopicsDir?: string;
  readonly wikiStateDir?: string;
}

export interface StartSessionInput {
  identity: ExecutionIdentity;
  maxChars: number;
  /** Why the session started (`startup`, `resume`, `fork`, `compact`, ...).
   * Content is identical for every reason; the field is informational. */
  reason?: string;
  /** Ask for the full session blocks. Absent keeps today's wake-up-only
   * response exactly. */
  fullContext?: boolean;
  /** Optional model context size for the session-start history budget. */
  modelContextTokens?: number;
}

/** Plain-text blocks for a host to place (system prompt or message). abmind
 * never varies them by harness. */
export interface SessionContextBlocks {
  /** Soul plus memory tools. */
  persona: string;
  /** Owner file; empty unless the principal passes the owner check. */
  profile: string;
  /** Owner file; empty unless the principal passes the owner check. */
  notes: string;
  /** Owner file; empty unless the principal passes the owner check. */
  coreFacts: string;
  /** Session-start history for this principal. */
  recall: string;
  wakeUp: string;
  /** Opaque version of the owner files above. A host that keeps the version
   * of the owner files it placed and passes it back as
   * `PrepareTurnInput.contextVersion` gets `refresh` after any newer sleep,
   * across idle gaps, daemon restarts and session resumes. */
  version: string;
}

export type StartSessionResult =
  | {
      ok: true;
      context: string;
      diagnostics: readonly HostDiagnostic[];
      /** Present only when the caller requested the full context. */
      blocks?: SessionContextBlocks;
    }
  | { ok: false; context: ""; diagnostics: readonly HostDiagnostic[] };

/** Turn facts decide recall intent. Absent means a genuine user turn. */
export type TurnKind = "user" | "scheduled" | "synthetic";

export interface TurnFacts {
  kind: TurnKind;
}

/** The owner files a long-running session refreshes after a completed sleep. */
export interface SessionRefresh {
  profile: string;
  notes: string;
  coreFacts: string;
  /** Opaque version of these owner files; the host keeps it in place of the
   * version it held (see `SessionContextBlocks.version`). */
  version: string;
}

export interface PrepareTurnInput {
  identity: ExecutionIdentity;
  /** The verbatim current turn. Fast recall plans from this text directly;
   * no host translation, keywords, or semantic policy objects are accepted. */
  prompt: string;
  /** Verified completed-turn snapshots for contextual recall. Identity must
   * bind to the current turn; anything else plans raw-only. */
  context?: readonly AmbientContextOption[];
  /** Host capacity for this turn. The host reserves its own wrapper
   * overhead before requesting; abmind never expands work for capacity. */
  capacity?: {
    maxItems?: number;
    maxOutputBytes?: number;
    deadlineMs?: number;
  };
  /** Genuine user turn unless the host declares scheduled or synthetic. */
  turn?: TurnFacts;
  /** The `version` of the owner files the host last placed, from
   * `startSession` blocks or a `refresh`. When present, refresh is decided
   * from it alone; absent keeps the daemon session-state rule. */
  contextVersion?: string;
}

export interface PrepareTurnResult {
  /** The owner packet: ordered items, owner-rendered text, stage coverage,
   * effective limits, omission reasons, and optional continuation. Hosts
   * deliver `packet.text` and must not re-render, clip, or reselect. */
  packet: import("../owned-recall-contract.js").OwnedRecallPacket;
  diagnostics: readonly HostDiagnostic[];
  /** Present once after a newer completed/partial sleep, never repeatedly
   * for the same run. */
  refresh?: SessionRefresh;
}

export interface TurnAuthor {
  readonly id?: string;
  readonly name?: string;
}

/**
 * A host-supplied completed-turn snapshot: conversation text as evidence,
 * never authority. Identity binds to the current turn; anything else rejects.
 * Moved here from the retired ambient planner (#1939 2a): the owned pipeline
 * consumes these snapshots, and the type stays public for hosts.
 */
export interface AmbientContextOption {
  /** Verbatim completed-turn text (user and assistant turns). */
  readonly text: string;
  readonly principal: string;
  readonly host: string;
  readonly conversation: string;
  /** Reset generation of the turn; must equal the current generation.
   * Absent means 0 on both sides (the ExecutionIdentity default). */
  readonly generation?: number;
  /** Completed execution this text belongs to; must be present and differ
   * from the current execution. */
  readonly executionId?: string;
  /** True only for completed turns, never checkpoints or partial text. */
  readonly complete: boolean;
  /** Checkpoint-only evidence never establishes scope. */
  readonly checkpointOnly?: boolean;
  /** 0 = most recent. The newest eligible option wins deterministically. */
  readonly recencyRank: number;
}

export type ToolSummaryStatus = "ok" | "error";

export interface ToolSummary {
  readonly tool: string;
  readonly outcome: string;
  readonly status: ToolSummaryStatus;
}

export interface ToolSummaryInput extends ToolSummary {}

export interface CompleteTurnInput {
  identity: ExecutionIdentity;
  /** Execution this turn belongs to; defaults to identity.executionId.
   * Late arrivals keep their own execution — never rebound to the latest. */
  executionId?: string;
  /** Convenience mirror of `identity.purpose`; when both are present they
   * must agree. The storage rule itself is #1967's contract. */
  purpose?: SessionPurpose;
  /** Who wrote the user side; echoed back, never inferred. */
  author?: TurnAuthor;
  user?: { content: string; timestamp?: number };
  assistant?: { content: string; timestamp?: number };
  /** In-process harnesses may batch summaries here instead of calling
   * observeTool. Held and inline summaries for the same execution merge. */
  tools?: readonly ToolSummaryInput[];
  /** #1980: the host reports the real turn kind. Absent means a genuine user
   * turn; scheduled/synthetic turns never apply pending corrections. */
  turn?: TurnFacts;
}

export type CompleteTurnResult =
  | {
      status: "recorded";
      messageIds: readonly number[];
      /** Messages already checkpointed for this execution and skipped. */
      reconciled: number;
      /** #1981: submitted conversation messages the lifecycle refused. */
      rejected?: number;
      executionId: string;
      author?: TurnAuthor;
      /** #1980: pending-correction discards and apply failures. */
      diagnostics?: readonly HostDiagnostic[];
    }
  | { status: "skipped"; reason: "not_owner" | "empty" | "rejected"; diagnostics?: readonly HostDiagnostic[] }
  | { status: "failed"; diagnostic: HostDiagnostic };

export type ExplicitStoreInput = {
  identity: ExecutionIdentity;
  contentEn: string;
  contentOriginal: string;
  memoryType: import("../mem-types.js").DirectStoreMemoryType;
  emotionScore: number;
  emotionTags?: string;
  emotionContext?: string;
  keyword?: string;
  /** #1980: canonical retrieval keyword list. */
  keywords?: string[];
  importanceFlags?: string[];
  confidence?: number;
  sourceMessageIds?: string;
  classification?: number;
  trust?: number;
  integrity?: number;
  credibility?: number;
  topic?: string;
  /** #1968: class-3 stores carry a descriptive label, never the value. */
  sealedLabel?: string;
  sealedKeyword?: string;
};

/** #1980 — deferred owner correction held for the current execution. */
export interface CorrectMemoryInput {
  identity: ExecutionIdentity;
  /** A durable layer ref (`db:durable:<id>:<owner>:<revision>`). */
  ref: string;
  action: "correct" | "scope" | "close";
  text?: string;
  scope?: Record<string, unknown>;
  /** Optional close outcome, stored as a separate event durable. */
  outcome?: string;
}

export type CorrectMemoryResult =
  | { status: "pending"; ref: string; executionId: string }
  | { status: "rejected"; reason: string; executionId: string };

/** #1980 — owner reaction translation: newly added emojis on one answer. */
export interface ReactInput {
  identity: ExecutionIdentity;
  emojis: readonly string[];
  /** Durable refs from the answer record (`db:durable:<id>:<owner>:<rev>`). */
  supportRefs: readonly string[];
}

export interface ReactResult {
  status: "applied" | "ignored";
  applied: number;
  ignored: number;
}

export interface HostDiagnostic {
  operation: string;
  code: string;
  message: string;
}

/**
 * #1383 — pre-compress checkpoint input. Evidence messages are uncommitted
 * transcript content about to be discarded by the host. They are recorded
 * under a checkpoint-marked session for later extraction — never as
 * completed conversational turns.
 */
export interface CheckpointInput {
  identity: ExecutionIdentity;
  messages: ReadonlyArray<{
    role: "user" | "assistant";
    content: string;
    timestamp?: number;
  }>;
}

export type CheckpointResult =
  | { status: "checkpointed"; messageIds: readonly number[]; rejected: number; executionId: string }
  | { status: "skipped"; reason: "not_owner" | "empty" | "all_rejected" | "already_captured" }
  | { status: "failed"; diagnostic: HostDiagnostic };

/** #1968 — a host reports one finished tool call. The daemon holds the
 * bounded summary until the turn completes. */
export interface ObserveToolInput {
  identity: ExecutionIdentity;
  /** Execution the tool call belongs to; defaults to identity.executionId. */
  executionId?: string;
  tool: string;
  outcome: string;
  status: ToolSummaryStatus;
}

export type ObserveToolResult =
  | { status: "held"; executionId: string; held: number }
  | { status: "rejected"; executionId: string; reason: "invalid_identity" | "invalid_summary" | "limit" };

/** #1968 — release a session's volatile lifecycle state. Summaries held for
 * an execution that never completed are discarded: they are not a turn. */
export interface EndSessionInput {
  identity: ExecutionIdentity;
}

export interface EndSessionResult {
  status: "ended" | "skipped";
  discarded: number;
}
