/**
 * #1980 — the one memory-type registry. Every surface and sleep path derives
 * its list from here; adding a type means adding one row.
 */
export const MEMORY_TYPE_REGISTRY = {
  fact: { directStore: true, sleepExtraction: true, workSource: false },
  decision: { directStore: true, sleepExtraction: true, workSource: true },
  preference: { directStore: true, sleepExtraction: true, workSource: false },
  event: { directStore: true, sleepExtraction: true, workSource: false },
  lesson: { directStore: true, sleepExtraction: true, workSource: true },
  feedback: { directStore: true, sleepExtraction: false, workSource: false },
  story: { directStore: true, sleepExtraction: false, workSource: false },
  goal: { directStore: true, sleepExtraction: true, workSource: false },
  observation: { directStore: false, sleepExtraction: true, workSource: false },
  secret: { directStore: true, sleepExtraction: false, workSource: false },
} as const;

export type MemoryType = keyof typeof MEMORY_TYPE_REGISTRY;
export type DirectStoreMemoryType = {
  [K in MemoryType]: (typeof MEMORY_TYPE_REGISTRY)[K]["directStore"] extends true ? K : never
}[MemoryType];
export type SleepExtractionMemoryType = {
  [K in MemoryType]: (typeof MEMORY_TYPE_REGISTRY)[K]["sleepExtraction"] extends true ? K : never
}[MemoryType];
export type WorkSourceMemoryType = {
  [K in MemoryType]: (typeof MEMORY_TYPE_REGISTRY)[K]["workSource"] extends true ? K : never
}[MemoryType];

export const MEMORY_TYPES: readonly MemoryType[] = Object.keys(MEMORY_TYPE_REGISTRY) as MemoryType[];
export const DIRECT_STORE_MEMORY_TYPES: readonly DirectStoreMemoryType[] =
  MEMORY_TYPES.filter((type) => MEMORY_TYPE_REGISTRY[type].directStore) as DirectStoreMemoryType[];
export const SLEEP_EXTRACTION_MEMORY_TYPES: readonly SleepExtractionMemoryType[] =
  MEMORY_TYPES.filter((type) => MEMORY_TYPE_REGISTRY[type].sleepExtraction) as SleepExtractionMemoryType[];

export function isDirectStoreMemoryType(value: string): value is DirectStoreMemoryType {
  return (MEMORY_TYPE_REGISTRY as Record<string, { directStore: boolean }>)[value]?.directStore === true;
}

export function isWorkSourceMemoryType(value: string): value is WorkSourceMemoryType {
  return (MEMORY_TYPE_REGISTRY as Record<string, { workSource: boolean }>)[value]?.workSource === true;
}

/** A single conversation turn stored in a transcript and indexed for search. */
export type MessageRecord = {
  role: "user" | "assistant" | "compaction";
  content: string;
  /** Unix timestamp in milliseconds */
  timestamp: number;
  userId: string;
  sessionId: string;
  /** Platform-specific message ID (e.g. Telegram message_id) for reaction tracking */
  platformMessageId?: number | string;
};

/** A search result from the FTS5 index. */
export type SearchResult = {
  record: MessageRecord;
  /** BM25 relevance score */
  score: number;
};

/** Options for filtering search results. */
export type SearchOptions = {
  userId?: string;
  startTime?: number;
  endTime?: number;
  limit?: number;
  topic?: string;
  tier?: "core" | "general";
  includeExpired?: boolean;
};

/** Assembled LLM context with per-tier token usage breakdown. */

/** Input for the revision-safe private cascade deletion operation (#1511). */
export interface CascadeDeletePrivateMessagesInputV1 {
  userId: string;
  messageIds: number[];
}

/** Result of a revision-safe private cascade deletion operation (#1511). */
export interface CascadeDeleteResultV1 {
  messagesRemoved: number;
  linkedMemoriesRemoved: number;
  embeddingsRemoved: number;
}

/** Parameters for the agent-initiated instant memory store tool. */
export type InstantStoreParams = {
  userId: string;
  contentEn: string;
  contentOriginal: string;
  // #1859: "observation" is a stored row kind (REM synthesis stores them via
  // the same CLI surface). #1980: the registry is the one type source.
  memoryType: MemoryType;
  /** Null means unknown (work-source and observation paths); 0 is neutral. */
  emotionScore: number | null;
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
  createdBy?: string;
  /** Class-3 only (#1660): descriptive label stored in `content_en` — never the value. */
  sealedLabel?: string;
  /** Class-3 only (#1660): non-sensitive retrieval keyword. */
  sealedKeyword?: string;
  /** #1928 C8: raw step-04 proposal graph (entities/relations strings). Validated downstream. */
  graphEntitiesRaw?: string;
  graphRelationsRaw?: string;
};

/** Result of an instant memory store operation. */
export type InstantStoreResult =
  | {
      readonly stored: true;
      readonly memoriesCount: number;
      readonly memoryId: number;
      readonly semanticRevision: number;
      readonly contradicted?: { readonly id: number; readonly content: string; readonly reason: string };
      /** #1980: unknown emotion tags dropped by the canonical store tool. */
      readonly droppedTags?: readonly string[];
    }
  | {
      readonly stored: false;
      readonly memoriesCount: 0;
      readonly code: "validation_error" | "unauthorized" | "unavailable";
      readonly message: string;
    };

// ── #1449: Semantic revision CAS types ──────────────────────────────────────

export interface PrivateMemoryRefV1 {
  memoryId: number;
  semanticRevision: number;
}

export type PrivateMutationStatusV1 =
  | { ok: true; ref: PrivateMemoryRefV1; deletedId?: number }
  | { ok: false; code: "conflict"; current: PrivateMemoryRefV1 }
  | { ok: false; code: "not_found" }
  | { ok: false; code: "unauthorized" }
  | { ok: false; code: "validation_error"; message: string };

export interface EffectivePrivateMutationContext {
  userId: string;
  actorId: string;
  operationKey: string;
  canDeclassifySecret: boolean;
  origin: "local" | "remote" | "dreamy" | "cli" | "adapter" | "internal";
}

export interface EditPrivateMemoryInputV1 {
  userId: string;
  memoryId: number;
  expectedRevision: number;
  contentEn?: string;
  contentOriginal?: string;
  /** Trusted maintenance operation: remove the preserved original value. */
  clearContentOriginal?: boolean;
  keyword?: string;
  memoryType?: "fact" | "decision" | "preference" | "event" | "lesson" | "feedback" | "story" | "secret";
  emotionScore?: number;
  emotionTags?: string;
  emotionContext?: string;
  confidence?: number;
  trust?: number;
  integrity?: number;
  credibility?: number;
  classification?: number;
  relevanceDelta?: number;
  relevanceScore?: number;
  topic?: string;
  tier?: "core" | "general";
  validTo?: string | null;
  /** Trusted owner-side curation field; not accepted from model tool callers. */
  emotionArc?: string | null;
  /** Class-3 promotion (#1660): descriptive label stored in `content_en`. */
  sealedLabel?: string;
  /** Class-3 promotion (#1660): non-sensitive retrieval keyword. */
  sealedKeyword?: string;
}

export interface ReclassifyPrivateMemoryInputV1 {
  userId: string;
  memoryId: number;
  expectedRevision: number;
  classification: 0 | 1 | 2 | 3;
  /** Class-3 promotion (#1660): descriptive label stored in `content_en`. */
  sealedLabel?: string;
  /** Class-3 promotion (#1660): non-sensitive retrieval keyword. */
  sealedKeyword?: string;
  /** Class-3 declassification (#1660): explicit non-sealed projection — both required. */
  declassifiedContentEn?: string;
  declassifiedContentOriginal?: string;
}

export interface MergePrivateMemoriesInputV1 {
  userId: string;
  first: PrivateMemoryRefV1;
  second: PrivateMemoryRefV1;
}

export const PRIVATE_MUTATION_CONTRACT_V1 = "revision-v1" as const;

export type PrivateMutationSafety =
  | "append-idempotent"
  | "semantic-revision-cas"
  | "owner-delete"
  | "owner-cascade-delete"
  | "atomic-counter"
  | "single-row-state-cas"
  | "unavailable";
