/**
 * host-integration/shared-tools.ts — tool definitions and handlers a harness
 * registers as-is (#1968).
 *
 * The definitions are host-neutral JSON-schema objects; the handlers take the
 * public client plus the current ExecutionIdentity. Policy stays owner-side:
 * memory_store has no quota and accepts class 3 only from the main origin,
 * secret_find is main-origin and local-transport only, and a plaintext value
 * never reaches the model — the tool returns opaque handles that the
 * harness's shell boundary resolves into a child process environment.
 */

import { randomUUID } from "node:crypto";
import type { AbmindClient } from "../abmind-client.js";
import type { InstantStoreResult } from "../mem-types.js";
import { DIRECT_STORE_MEMORY_TYPES, isDirectStoreMemoryType } from "../mem-types.js";
import {
  acceptedEmotionTags,
  acceptedImportanceFlags,
  IMPORTANCE_FLAGS,
  isValidConfidence,
  isValidEmotionScore,
  MAX_EMOTION_CONTEXT_CHARS,
  MAX_EMOTION_TAGS,
  MAX_KEYWORDS,
  MAX_KEYWORD_CHARS,
  MAX_TOPIC_CHARS,
  normalizeKeywords,
  normalizeTopic,
} from "../personal-metadata.js";
import { OWNED_PROFILE_BOUNDS, OWNED_RECALL_CONTRACT } from "../owned-recall-contract.js";
import type { OwnedRecallPacket, OwnedRecallProfile } from "../owned-recall-contract.js";
import type { SealedSecretRefV1 } from "../sealed-secret-service.js";
import type { ExecutionIdentity, TurnKind } from "./types.js";
import type {
  WikiDeclareResult, WikiIdentity, WikiPendingResult, WikiReadResult,
  WikiSearchResult, WikiWriteResult,
} from "../wiki/types.js";
import { NON_PRIMARY_ORIGINS } from "./types.js";

export type SharedToolName =
  | "memory_recall"
  | "memory_store"
  | "memory_correct"
  | "secret_find"
  | "wiki_declare"
  | "wiki_read"
  | "wiki_search"
  | "wiki_write";

export interface SharedToolDefinition {
  readonly name: SharedToolName;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface SharedToolContext {
  readonly client: AbmindClient;
  readonly identity: ExecutionIdentity;
  readonly turnKind?: TurnKind;
}

export type SharedToolErrorCode = "unauthorized" | "validation_error" | "unavailable" | "not_found";

export type SharedToolResult<T> =
  | { ok: true; result: T }
  | { ok: false; code: SharedToolErrorCode; message: string };

export const MEMORY_RECALL_TOOL: SharedToolDefinition = {
  name: "memory_recall",
  description: "Search the owner's long-term memory deliberately. Returns the owner-rendered recall packet.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["keywords"],
    properties: {
      keywords: {
        type: "array",
        minItems: 1,
        maxItems: 50,
        items: { type: "string", minLength: 1 },
        description: "Discrete search keywords, in the owner's words.",
      },
      text: { type: "string", minLength: 1, description: "Optional verbatim anchor." },
      profile: { type: "string", enum: ["recall_normal", "recall_full"] },
      wikiTopic: { type: "string", minLength: 1, description: "Optional declared topic wiki selector (separate from personal filters.topic)." },
      limit: { type: "integer", minimum: 1, maximum: 50 },
    },
  },
};

export const MEMORY_STORE_TOOL: SharedToolDefinition = {
  name: "memory_store",
  description: "Store one durable memory. There is no store quota; class-3 sealed stores are main-origin only.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["emotionScore"],
    properties: {
      text: { type: "string", minLength: 1, description: "English memory text; required below class 3." },
      original: { type: "string", minLength: 1, description: "The owner's original wording; defaults to text." },
      memoryType: {
        type: "string",
        enum: [...DIRECT_STORE_MEMORY_TYPES],
        description: "One registry type that permits direct stores.",
      },
      emotionScore: {
        type: "integer",
        minimum: -5,
        maximum: 5,
        description: "Emotional charge; required. 0 is neutral, never unknown.",
      },
      emotionTags: {
        type: "array",
        maxItems: MAX_EMOTION_TAGS,
        items: { type: "string" },
        description: "Emotion vocabulary tags. Unknown tags are dropped and reported.",
      },
      emotionContext: { type: "string", maxLength: MAX_EMOTION_CONTEXT_CHARS },
      confidence: {
        type: "integer",
        minimum: 1,
        maximum: 5,
        description: "Certainty of the claim; defaults to 3.",
      },
      topic: { type: "string", maxLength: MAX_TOPIC_CHARS, description: "Lower-case claim topic." },
      keywords: {
        type: "array",
        maxItems: MAX_KEYWORDS,
        items: { type: "string", maxLength: MAX_KEYWORD_CHARS },
        description: "Retrieval keywords. Class 3: non-sensitive and never containing the value.",
      },
      importance: {
        type: "array",
        items: { type: "string", enum: [...IMPORTANCE_FLAGS] },
        description: "Salience flags.",
      },
      classification: { type: "integer", minimum: 0, maximum: 3 },
      sealedLabel: { type: "string", minLength: 1, description: "Required for class 3: the label shown to the model." },
    },
  },
};

export const MEMORY_CORRECT_TOOL: SharedToolDefinition = {
  name: "memory_correct",
  description: "Correct, scope or close one durable memory. Applied when the owner's turn completes; returns pending until then.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["ref", "action"],
    properties: {
      ref: { type: "string", minLength: 1, description: "A durable recall ref from this session." },
      action: { type: "string", enum: ["correct", "scope", "close"] },
      text: { type: "string", minLength: 1, maxLength: 1000, description: "One-line corrected text for action=correct." },
      scope: { type: "object", description: "Applicability scope for action=scope." },
      outcome: { type: "string", minLength: 1, maxLength: 1000, description: "Optional close outcome, stored as a separate event." },
    },
  },
};

export const SECRET_FIND_TOOL: SharedToolDefinition = {
  name: "secret_find",
  description: "Find sealed secret labels. Returns opaque handles only; plaintext never reaches the model. Local transport and main origin only.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["query"],
    properties: {
      query: { type: "string", minLength: 1, description: "Label text to search for." },
      limit: { type: "integer", minimum: 1, maximum: 25 },
    },
  },
};

export const WIKI_DECLARE_TOOL: SharedToolDefinition = {
  name: "wiki_declare",
  description: "Declare one research topic wiki. Creates the topic folder, schema, index and log. Only at the owner's request.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["title"],
    properties: {
      title: { type: "string", minLength: 1, description: "Human-readable topic title." },
      profile: { type: "string", minLength: 1, description: "Short English topic description used by sleep labeling." },
    },
  },
};

export const WIKI_READ_TOOL: SharedToolDefinition = {
  name: "wiki_read",
  description: "Read one page from a declared topic wiki and return its content version for a later wiki_write.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["topic"],
    properties: {
      topic: { type: "string", minLength: 1, description: "Topic identifier, for example ai-alignment." },
      page: { type: "string", minLength: 1, description: "Topic-relative page, defaults to index.md." },
    },
  },
};

export const WIKI_SEARCH_TOOL: SharedToolDefinition = {
  name: "wiki_search",
  description: "Search one or all declared topic wikis using the topic index and Markdown pages. Returns bounded matches without a persistent index.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["query"],
    properties: {
      query: { type: "string", minLength: 1, description: "Search words from the owner's question." },
      topic: { type: "string", minLength: 1, description: "Optional topic identifier." },
      limit: { type: "integer", minimum: 1, maximum: 20 },
    },
  },
};

export const WIKI_WRITE_TOOL: SharedToolDefinition = {
  name: "wiki_write",
  description: "Propose versioned changes, removals, source ingestion or episode filing for a declared topic wiki. Writes that consume an episode, a live exchange or source bytes are staged for local owner approval; never claim they were published before approval.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["topic"],
    properties: {
      topic: { type: "string", minLength: 1, description: "Topic identifier." },
      operationId: { type: "string", minLength: 8, description: "Stable retry identity returned by a previous call." },
      changes: {
        type: "array",
        maxItems: 20,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["page", "content"],
          properties: {
            page: { type: "string", minLength: 1 },
            content: { type: "string" },
            expectedVersion: { type: "string", minLength: 64, maxLength: 64 },
          },
        },
      },
      removals: {
        type: "array",
        maxItems: 20,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["page"],
          properties: {
            page: { type: "string", minLength: 1 },
            expectedVersion: { type: "string", minLength: 64, maxLength: 64 },
          },
        },
      },
      episodeRefs: {
        type: "array",
        maxItems: 20,
        items: { type: "string", minLength: 1 },
        description: "Owner-bound versioned episode refs (db:episode:<id>:<owner>:<version>).",
      },
      liveExchange: {
        type: "object",
        additionalProperties: false,
        description: "File the current exchange before sleep. The host fills conversation, generation and execution from the session identity.",
        properties: {
          conversation: { type: "string", minLength: 1 },
          generation: { type: "integer", minimum: 0 },
          execution: { type: "string", minLength: 1 },
        },
      },
      source: {
        type: "object",
        additionalProperties: false,
        required: ["filename", "content"],
        properties: {
          filename: { type: "string", minLength: 1 },
          content: { type: "string", minLength: 1 },
          citation: { type: "string", minLength: 1 },
        },
      },
      summary: { type: "string", minLength: 1, maxLength: 300 },
    },
  },
};

export const SHARED_TOOL_DEFINITIONS: readonly SharedToolDefinition[] = [

  MEMORY_RECALL_TOOL,
  MEMORY_STORE_TOOL,
  MEMORY_CORRECT_TOOL,
  SECRET_FIND_TOOL,
  WIKI_DECLARE_TOOL,
  WIKI_READ_TOOL,
  WIKI_SEARCH_TOOL,
  WIKI_WRITE_TOOL,
];

function isMainOrigin(identity: ExecutionIdentity): boolean {
  return !NON_PRIMARY_ORIGINS.has(identity.origin);
}

function stringField(input: Record<string, unknown>, name: string, max = 8192): string | null {
  const value = input[name];
  if (typeof value !== "string" || !value.trim() || value.length > max) return null;
  return value;
}

function boundedLimit(input: Record<string, unknown>, max: number): number | null | undefined {
  const value = input["limit"];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) return null;
  return value;
}

function ownedIdentity(identity: ExecutionIdentity): {
  principal: string;
  host: string;
  conversation: string;
  execution: string;
  generation?: number;
} {
  return {
    principal: identity.principalId,
    host: identity.host,
    conversation: identity.conversationId,
    execution: identity.executionId,
    ...(identity.generation !== undefined ? { generation: identity.generation } : {}),
  };
}

function error<T>(code: SharedToolErrorCode, message: string): SharedToolResult<T> {
  return { ok: false, code, message };
}

export async function handleMemoryRecallTool(
  input: Record<string, unknown>,
  context: SharedToolContext,
): Promise<SharedToolResult<OwnedRecallPacket>> {
  const rawKeywords = input["keywords"];
  if (!Array.isArray(rawKeywords) || rawKeywords.length < 1 || rawKeywords.length > 50
    || rawKeywords.some((keyword) => typeof keyword !== "string" || !keyword.trim() || keyword.length > 4096)) {
    return error("validation_error", "keywords must be 1-50 non-blank strings");
  }
  const keywords = rawKeywords.map((keyword) => (keyword as string).trim());
  const text = input["text"] === undefined ? undefined : stringField(input, "text", 16_384);
  if (input["text"] !== undefined && text === null) {
    return error("validation_error", "text must be a non-empty string within 16 KiB");
  }
  const requestedProfile = input["profile"];
  if (requestedProfile !== undefined && requestedProfile !== "recall_normal" && requestedProfile !== "recall_full") {
    return error("validation_error", "profile must be recall_normal or recall_full");
  }
  const profile: OwnedRecallProfile = requestedProfile ?? "recall_normal";
  const limit = boundedLimit(input, 50);
  if (limit === null) return error("validation_error", "limit must be an integer between 1 and 50");
  const wikiTopic = input["wikiTopic"] === undefined ? undefined : stringField(input, "wikiTopic", 200);
  if (input["wikiTopic"] !== undefined && wikiTopic === null) {
    return error("validation_error", "wikiTopic must be a non-empty string within 200 chars");
  }
  const bound = OWNED_PROFILE_BOUNDS[profile];
  try {
    const packet = await context.client.privateMemory.recall({
      contract: OWNED_RECALL_CONTRACT,
      profile,
      // Explicit tool: never Dreamy-eligible.
      intent: "explicit",
      identity: ownedIdentity(context.identity),
      query: {
        keywords,
        ...(text !== null && text !== undefined ? { text } : {}),
      },
      ...(wikiTopic !== null && wikiTopic !== undefined ? { wikiTopic } : {}),
      ...(limit !== undefined
        ? { capacity: { maxItems: Math.min(limit, bound.maxItems) } }
        : {}),
    });
    return { ok: true, result: packet };
  } catch (err) {
    return error("unavailable", err instanceof Error ? err.message : String(err));
  }
}

export async function handleMemoryStoreTool(
  input: Record<string, unknown>,
  context: SharedToolContext,
): Promise<SharedToolResult<InstantStoreResult>> {
  const classification = input["classification"] === undefined ? 1 : input["classification"];
  if (typeof classification !== "number" || !Number.isSafeInteger(classification) || classification < 0 || classification > 3) {
    return error("validation_error", "classification must be 0-3");
  }
  const sealed = classification === 3;
  if (sealed && !isMainOrigin(context.identity)) {
    return error("unauthorized", "class-3 memory_store is main-origin only");
  }
  const text = input["text"] === undefined ? undefined : stringField(input, "text", 32_768);
  if (input["text"] !== undefined && text === null) {
    return error("validation_error", "text must be a non-empty string within 32 KiB");
  }
  const sealedLabel = input["sealedLabel"] === undefined ? undefined : stringField(input, "sealedLabel", 512);
  if (input["sealedLabel"] !== undefined && sealedLabel === null) {
    return error("validation_error", "sealedLabel must be a non-empty string within 512 chars");
  }
  if (sealed && !sealedLabel) return error("validation_error", "class-3 memory_store requires sealedLabel");
  if (!sealed && !text) return error("validation_error", "text is required below class 3");
  const content = sealed ? sealedLabel! : text!;
  const original = input["original"] === undefined
    ? (sealed ? null : content)
    : stringField(input, "original", 32_768);
  if (original === null) {
    return error("validation_error", sealed
      ? "class-3 memory_store requires the exact value in original"
      : "original must be a non-empty string within 32 KiB");
  }
  const memoryType = input["memoryType"] === undefined ? "fact" : input["memoryType"];
  if (typeof memoryType !== "string" || !isDirectStoreMemoryType(memoryType)) {
    return error("validation_error", "memoryType is not a direct-store memory type");
  }
  if (!isValidEmotionScore(input["emotionScore"])) {
    return error("validation_error", "emotionScore is required and must be an integer from -5 to 5");
  }
  const rawTags = input["emotionTags"];
  if (rawTags !== undefined && (!Array.isArray(rawTags) || rawTags.length > MAX_EMOTION_TAGS
    || rawTags.some((tag) => typeof tag !== "string"))) {
    return error("validation_error", `emotionTags must be an array of at most ${MAX_EMOTION_TAGS} strings`);
  }
  const tagResult = acceptedEmotionTags((rawTags as string[] | undefined) ?? []);
  const rawContext = input["emotionContext"];
  if (rawContext !== undefined && (typeof rawContext !== "string" || rawContext.length > MAX_EMOTION_CONTEXT_CHARS)) {
    return error("validation_error", `emotionContext must be a string within ${MAX_EMOTION_CONTEXT_CHARS} chars`);
  }
  const confidence = input["confidence"] === undefined ? 3 : input["confidence"];
  if (!isValidConfidence(confidence)) return error("validation_error", "confidence must be an integer from 1 to 5");
  const rawTopic = input["topic"];
  if (rawTopic !== undefined && (typeof rawTopic !== "string" || rawTopic.length > MAX_TOPIC_CHARS)) {
    return error("validation_error", `topic must be a string within ${MAX_TOPIC_CHARS} chars`);
  }
  const keywords = input["keywords"];
  if (keywords !== undefined) {
    if (!Array.isArray(keywords) || keywords.length > MAX_KEYWORDS
      || keywords.some((keyword) => typeof keyword !== "string" || !keyword.trim() || keyword.length > MAX_KEYWORD_CHARS)) {
      return error("validation_error", `keywords must be at most ${MAX_KEYWORDS} non-blank strings within ${MAX_KEYWORD_CHARS} chars`);
    }
    if (sealed && (keywords as string[]).some((keyword) => keyword.includes(original))) {
      return error("validation_error", "class-3 keywords must not contain the exact value");
    }
  }
  const importance = input["importance"];
  if (importance !== undefined) {
    if (!Array.isArray(importance) || importance.length > IMPORTANCE_FLAGS.length
      || importance.some((flag) => typeof flag !== "string" || !IMPORTANCE_FLAGS.includes(flag))) {
      return error("validation_error", "importance must contain only documented flags");
    }
  }
  try {
    const stored = await context.client.lifecycle.store({
      identity: context.identity,
      contentEn: content,
      contentOriginal: original,
      memoryType,
      emotionScore: input["emotionScore"] as number,
      confidence,
      classification,
      ...(tagResult.accepted.length > 0 ? { emotionTags: tagResult.accepted.join(",") } : {}),
      ...(typeof rawContext === "string" && rawContext.trim() ? { emotionContext: rawContext.trim() } : {}),
      ...(rawTopic !== undefined ? { topic: normalizeTopic(rawTopic) ?? undefined } : {}),
      ...(keywords !== undefined ? { keywords: normalizeKeywords(keywords as string[]) } : {}),
      ...(importance !== undefined ? { importanceFlags: acceptedImportanceFlags(importance as string[]) } : {}),
      ...(sealedLabel ? { sealedLabel } : {}),
    });
    if (stored.stored && tagResult.dropped.length > 0) {
      return { ok: true, result: { ...stored, droppedTags: tagResult.dropped } };
    }
    return { ok: true, result: stored };
  } catch (err) {
    return error("unavailable", err instanceof Error ? err.message : String(err));
  }
}

export async function handleMemoryCorrectTool(
  input: Record<string, unknown>,
  context: SharedToolContext,
): Promise<SharedToolResult<import("./types.js").CorrectMemoryResult>> {
  const ref = stringField(input, "ref", 1024);
  if (ref === null) return error("validation_error", "ref must be a durable recall ref");
  const action = input["action"];
  if (action !== "correct" && action !== "scope" && action !== "close") {
    return error("validation_error", "action must be correct, scope, or close");
  }
  const text = input["text"] === undefined ? undefined : stringField(input, "text", 1000);
  if (input["text"] !== undefined && (text === null || text!.includes("\n") || text!.includes("\r"))) {
    return error("validation_error", "text must be one non-empty line within 1000 chars");
  }
  if (action === "correct" && !text) return error("validation_error", "correct requires text");
  const scope = input["scope"];
  if (action === "scope") {
    if (typeof scope !== "object" || scope === null || Array.isArray(scope)) {
      return error("validation_error", "scope requires an applicability scope object");
    }
  } else if (scope !== undefined) {
    return error("validation_error", "scope is only valid for action=scope");
  }
  const outcome = input["outcome"] === undefined ? undefined : stringField(input, "outcome", 1000);
  if (input["outcome"] !== undefined && outcome === null) {
    return error("validation_error", "outcome must be a non-empty string within 1000 chars");
  }
  if (action !== "close" && outcome !== undefined) {
    return error("validation_error", "outcome is only valid for action=close");
  }
  try {
    const result = await context.client.lifecycle.correct({
      identity: context.identity,
      ref,
      action,
      ...(text !== null && text !== undefined ? { text } : {}),
      ...(scope !== undefined ? { scope: scope as Record<string, unknown> } : {}),
      ...(outcome !== null && outcome !== undefined ? { outcome } : {}),
    });
    return { ok: true, result };
  } catch (err) {
    return error("unavailable", err instanceof Error ? err.message : String(err));
  }
}

function wikiIdentity(identity: ExecutionIdentity): WikiIdentity {
  return {
    principal: identity.principalId,
    ...(identity.origin !== undefined ? { origin: identity.origin } : {}),
    ...(identity.host !== undefined ? { host: identity.host } : {}),
    ...(identity.conversationId !== undefined ? { conversation: identity.conversationId } : {}),
    ...(identity.executionId !== undefined ? { execution: identity.executionId } : {}),
    ...(identity.generation !== undefined ? { generation: identity.generation } : {}),
  };
}

export async function handleWikiDeclareTool(
  input: Record<string, unknown>,
  context: SharedToolContext,
): Promise<SharedToolResult<WikiDeclareResult>> {
  if (!isMainOrigin(context.identity) || (context.turnKind !== undefined && context.turnKind !== "user")) {
    return error("unauthorized", "wiki mutations require an interactive owner turn");
  }
  const title = stringField(input, "title", 120);
  if (title === null) return error("validation_error", "title must be a non-empty string within 120 chars");
  const profile = input["profile"] === undefined ? undefined : stringField(input, "profile", 400);
  if (input["profile"] !== undefined && profile === null) {
    return error("validation_error", "profile must be a non-empty string within 400 chars");
  }
  try {
    const result = await context.client.wiki.declare({
      identity: wikiIdentity(context.identity),
      title,
      ...(profile !== null && profile !== undefined ? { profile } : {}),
    });
    return { ok: true, result };
  } catch (err) {
    return error("unavailable", err instanceof Error ? err.message : String(err));
  }
}

export async function handleWikiReadTool(
  input: Record<string, unknown>,
  context: SharedToolContext,
): Promise<SharedToolResult<WikiReadResult>> {
  const topic = stringField(input, "topic", 64);
  if (topic === null) return error("validation_error", "topic must be a non-empty string within 64 chars");
  const page = input["page"] === undefined ? undefined : stringField(input, "page", 200);
  if (input["page"] !== undefined && page === null) return error("validation_error", "page must be within 200 chars");
  try {
    const result = await context.client.wiki.read({
      identity: wikiIdentity(context.identity),
      topic,
      ...(page !== null && page !== undefined ? { page } : {}),
    });
    return { ok: true, result };
  } catch (err) {
    return error("unavailable", err instanceof Error ? err.message : String(err));
  }
}

export async function handleWikiSearchTool(
  input: Record<string, unknown>,
  context: SharedToolContext,
): Promise<SharedToolResult<WikiSearchResult>> {
  const query = stringField(input, "query", 4096);
  if (query === null) return error("validation_error", "query must be a non-empty string");
  const topic = input["topic"] === undefined ? undefined : stringField(input, "topic", 64);
  if (input["topic"] !== undefined && topic === null) return error("validation_error", "topic must be within 64 chars");
  const limit = boundedLimit(input, 20);
  if (limit === null) return error("validation_error", "limit must be an integer between 1 and 20");
  try {
    const result = await context.client.wiki.search({
      identity: wikiIdentity(context.identity),
      query,
      ...(topic !== null && topic !== undefined ? { topic } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return { ok: true, result };
  } catch (err) {
    return error("unavailable", err instanceof Error ? err.message : String(err));
  }
}

export async function handleWikiWriteTool(
  input: Record<string, unknown>,
  context: SharedToolContext,
): Promise<SharedToolResult<WikiWriteResult>> {
  if (!isMainOrigin(context.identity) || (context.turnKind !== undefined && context.turnKind !== "user")) {
    return error("unauthorized", "wiki mutations require an interactive owner turn");
  }
  const topic = stringField(input, "topic", 64);
  if (topic === null) return error("validation_error", "topic must be a non-empty string within 64 chars");
  const operationId = input["operationId"] === undefined ? undefined : stringField(input, "operationId", 128);
  if (input["operationId"] !== undefined && operationId === null) return error("validation_error", "operationId is invalid");
  const changes = arrayOfObjects(input["changes"], 20, (entry) => {
    const page = stringField(entry, "page", 200);
    const content = typeof entry["content"] === "string" ? entry["content"] : null;
    if (page === null || content === null) return null;
    const expectedVersion = entry["expectedVersion"] === undefined
      ? undefined
      : typeof entry["expectedVersion"] === "string" && entry["expectedVersion"].length === 64
        ? entry["expectedVersion"]
        : null;
    if (expectedVersion === null) return null;
    return { page, content, ...(expectedVersion !== undefined ? { expectedVersion } : {}) };
  });
  if (changes === null) return error("validation_error", "changes must be 1-20 page/content entries");
  const removals = arrayOfObjects(input["removals"], 20, (entry) => {
    const page = stringField(entry, "page", 200);
    if (page === null) return null;
    const expectedVersion = entry["expectedVersion"] === undefined
      ? undefined
      : typeof entry["expectedVersion"] === "string" && entry["expectedVersion"].length === 64
        ? entry["expectedVersion"]
        : null;
    if (expectedVersion === null) return null;
    return { page, ...(expectedVersion !== undefined ? { expectedVersion } : {}) };
  });
  if (removals === null) return error("validation_error", "removals must be objects with a page");
  const episodeRefs = arrayOfStrings(input["episodeRefs"], 20);
  if (episodeRefs === null) return error("validation_error", "episodeRefs must be 1-20 strings");
  const source = recordOrNull(input["source"]);
  if (input["source"] !== undefined && source === null) return error("validation_error", "source must be an object");
  const sourceFilename = source === null || source === undefined ? null : stringField(source, "filename", 120);
  const sourceContent = source === null || source === undefined ? null : (typeof source["content"] === "string" ? source["content"] : null);
  if (source !== null && source !== undefined && (sourceFilename === null || sourceContent === null || sourceContent.length === 0)) {
    return error("validation_error", "source requires filename and content");
  }
  const liveExchange = recordOrNull(input["liveExchange"]);
  if (input["liveExchange"] !== undefined && liveExchange === null) return error("validation_error", "liveExchange must be an object");
  const liveConversation = liveExchange === null || liveExchange === undefined
    ? null
    : (stringField(liveExchange, "conversation", 256) ?? context.identity.conversationId);
  if (liveExchange !== null && liveExchange !== undefined && (liveConversation === null || liveConversation.trim() === "")) {
    return error("validation_error", "liveExchange requires the current conversation identity");
  }
  const summary = input["summary"] === undefined ? undefined : stringField(input, "summary", 300);
  if (input["summary"] !== undefined && summary === null) return error("validation_error", "summary must be within 300 chars");
  try {
    const result = await context.client.wiki.write({
      identity: wikiIdentity(context.identity),
      topic,
      ...(operationId !== null && operationId !== undefined ? { operationId } : {}),
      ...(changes.length > 0 ? { changes } : {}),
      ...(removals.length > 0 ? { removals } : {}),
      ...(episodeRefs.length > 0 ? { episodeRefs } : {}),
      ...(source !== null && source !== undefined
        ? { source: {
            filename: sourceFilename!,
            content: sourceContent!,
            ...(typeof source["citation"] === "string" ? { citation: source["citation"] } : {}),
          } }
        : {}),
      ...(liveExchange !== null && liveExchange !== undefined
        ? { liveExchange: {
            conversation: liveConversation!,
            generation: typeof liveExchange["generation"] === "number" ? liveExchange["generation"] : (context.identity.generation ?? 0),
            execution: typeof liveExchange["execution"] === "string" ? liveExchange["execution"] : context.identity.executionId,
          } }
        : {}),
      ...(summary !== null && summary !== undefined ? { summary } : {}),
    });
    return { ok: true, result };
  } catch (err) {
    return error("unavailable", err instanceof Error ? err.message : String(err));
  }
}

function arrayOfObjects<T>(
  value: unknown,
  max: number,
  map: (entry: Record<string, unknown>) => T | null,
): T[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) return null;
  const out: T[] = [];
  for (const entry of value) {
    const record = recordOrNull(entry);
    if (record === null) return null;
    const mapped = map(record);
    if (mapped === null) return null;
    out.push(mapped);
  }
  return out;
}

function arrayOfStrings(value: unknown, max: number): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) return null;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim() === "") return null;
    out.push(entry.trim());
  }
  return out;
}

function recordOrNull(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export interface SecretHandleRef {
  readonly handle: string;
  readonly userId: string;
  readonly memoryId: number;
  readonly expectedRevision: number;
  readonly label: string;
  readonly memoryType: string;
  readonly createdAt: number;
}

export interface SecretHandleOptions {
  readonly now?: () => number;
  readonly ttlMs?: number;
  readonly maxHandles?: number;
}

export const SECRET_HANDLE_TTL_MS = 15 * 60_000;
export const SECRET_HANDLE_MAX = 256;

/**
 * Handles live in the harness process and are scoped to one execution id.
 * The model only ever sees the opaque handle; the resolver returns plaintext
 * to the shell boundary.
 */
export class SecretHandleStore {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxHandles: number;
  private readonly handles = new Map<string, SecretHandleRef & { issuedAt: number }>();
  private readonly executionBindings = new Map<string, string>();

  constructor(options: SecretHandleOptions = {}) {
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? SECRET_HANDLE_TTL_MS;
    this.maxHandles = options.maxHandles ?? SECRET_HANDLE_MAX;
  }

  issue(executionId: string, ref: Omit<SecretHandleRef, "handle">): SecretHandleRef {
    this.expire();
    const handle = `sealed-${randomUUID()}`;
    const stored = { ...ref, handle, issuedAt: this.now() };
    this.handles.set(handle, stored);
    while (this.handles.size > this.maxHandles) {
      const oldest = this.handles.keys().next();
      if (oldest.done) break;
      this.handles.delete(oldest.value);
      this.executionBindings.delete(oldest.value);
    }
    // executionId is bound by the caller's current context; a handle issued
    // for one execution is never resolved from another.
    this.executionBindings.set(handle, executionId);
    return stored;
  }

  resolve(handle: string, executionId: string): SecretHandleRef | null {
    this.expire();
    if (this.executionBindings.get(handle) !== executionId) return null;
    const stored = this.handles.get(handle);
    if (!stored) return null;
    return {
      handle: stored.handle,
      userId: stored.userId,
      memoryId: stored.memoryId,
      expectedRevision: stored.expectedRevision,
      label: stored.label,
      memoryType: stored.memoryType,
      createdAt: stored.createdAt,
    };
  }

  clearExecution(executionId: string): number {
    let removed = 0;
    for (const [handle, bound] of this.executionBindings) {
      if (bound !== executionId) continue;
      this.executionBindings.delete(handle);
      this.handles.delete(handle);
      removed++;
    }
    return removed;
  }

  size(): number {
    this.expire();
    return this.handles.size;
  }

  private expire(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [handle, stored] of this.handles) {
      if (stored.issuedAt >= cutoff) continue;
      this.handles.delete(handle);
      this.executionBindings.delete(handle);
    }
  }
}

export interface SecretFindSuccess {
  readonly secrets: ReadonlyArray<{
    readonly handle: string;
    readonly label: string;
    readonly memoryType: string;
    readonly createdAt: number;
  }>;
}

export async function handleSecretFindTool(
  input: Record<string, unknown>,
  context: SharedToolContext,
  store: SecretHandleStore,
): Promise<SharedToolResult<SecretFindSuccess>> {
  const query = stringField(input, "query", 2048);
  if (query === null) return error("validation_error", "query must be a non-empty string within 2048 chars");
  const limit = boundedLimit(input, 25);
  if (limit === null) return error("validation_error", "limit must be an integer between 1 and 25");
  if (!isMainOrigin(context.identity)) {
    return error("unauthorized", "secret_find is main-origin only");
  }
  if (!context.identity.executionId.trim()) {
    return error("unauthorized", "secret_find requires an execution id");
  }
  if (!context.client.hasLocalTrust) {
    return error("unauthorized", "secret_find requires a local transport; sealed values cannot be resolved over a signed peer");
  }
  try {
    const refs: SealedSecretRefV1[] = await context.client.privateMemory.findSealedSecrets({
      userId: context.identity.principalId,
      query,
      ...(limit !== undefined ? { limit } : {}),
    });
    const secrets = refs.map((ref) => {
      const issued = store.issue(context.identity.executionId, {
        userId: context.identity.principalId,
        memoryId: ref.memoryId,
        expectedRevision: ref.semanticRevision,
        label: ref.label,
        memoryType: ref.memoryType,
        createdAt: ref.createdAt,
      });
      return {
        handle: issued.handle,
        label: issued.label,
        memoryType: issued.memoryType,
        createdAt: issued.createdAt,
      };
    });
    return { ok: true, result: { secrets } };
  } catch (err) {
    return error("unavailable", err instanceof Error ? err.message : String(err));
  }
}

export type ResolveSecretHandleResult =
  | { ok: true; value: string }
  | { ok: false; code: "not_found" | "unavailable" };

/** Resolve one handle to plaintext. The harness passes the value only to the
 * shell child's environment, never back to the model. */
export async function resolveSealedSecretHandle(
  client: AbmindClient,
  store: SecretHandleStore,
  handle: string,
  executionId: string,
): Promise<ResolveSecretHandleResult> {
  const ref = store.resolve(handle, executionId);
  if (!ref) return { ok: false, code: "not_found" };
  try {
    const resolved = await client.privateMemory.resolveSealedSecret({
      userId: ref.userId,
      memoryId: ref.memoryId,
      expectedRevision: ref.expectedRevision,
    });
    if (!resolved.ok) return { ok: false, code: "unavailable" };
    return { ok: true, value: resolved.value };
  } catch {
    return { ok: false, code: "unavailable" };
  }
}

/** Stable environment variable name for a handle, so the shell tool can add
 * `{ [name]: value }` to the child environment. */
export function secretHandleEnvironmentVariable(handle: string): string {
  const safe = handle.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  return `ABMIND_SECRET_${safe}`;
}
