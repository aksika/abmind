import type {
  AbmindMethod, AbmindMethodMap, AbmindRequestV1, AbmindErrorBodyV1,
} from "./abmind-protocol.js";
import {
  ABMIND_PROTOCOL_VERSION, METHOD_REGISTRY, REQUEST_MAX_BYTES,
  REQUEST_ID_MAX, IDEMPOTENCY_KEY_MAX,
  SESSION_ORIGIN_MAX, PRINCIPAL_ID_MAX, CONTEXT_SESSION_ID_MAX,
  QUESTION_ID_MAX, ACTION_ID_MAX,
} from "./abmind-protocol.js";
import { validateOwnedRecallRequest } from "./owned-recall-contract.js";
import { isDirectStoreMemoryType } from "./mem-types.js";
import {
  IMPORTANCE_FLAGS,
  isValidConfidence,
  isValidEmotionScore,
  MAX_EMOTION_CONTEXT_CHARS,
  MAX_KEYWORDS,
  MAX_KEYWORD_CHARS,
  MAX_TOPIC_CHARS,
} from "./personal-metadata.js";

// ── Request validation (#1695) ─────────────────────────────────────────────
// Pure functions extracted from AbmindService. They report failure codes and
// messages; the service still builds protocol responses (via this.err), so
// failure stage and message text cannot drift by moving them here.

export type EnvelopeFailure = {
  ok: false;
  code: AbmindErrorBodyV1["code"];
  message: string;
};

export type EnvelopeResult<K extends AbmindMethod> =
  | { ok: true; method: K; payload: AbmindMethodMap[K]["input"] }
  | EnvelopeFailure;

/** Envelope admission: version, method, request ID, context, payload size. */
export function parseEnvelope<K extends AbmindMethod>(
  request: AbmindRequestV1<K>,
): EnvelopeResult<K> {
  if (request.version !== ABMIND_PROTOCOL_VERSION) {
    return { ok: false, code: "unsupported_version", message: `Unsupported protocol version: ${request.version}` };
  }

  if (!request.method) {
    return { ok: false, code: "unsupported_method", message: "Method is required" };
  }

  const entry = METHOD_REGISTRY[request.method];
  if (!entry) {
    return { ok: false, code: "unsupported_method", message: `Unsupported method: ${request.method}` };
  }

  if (typeof request.requestId !== "string" || request.requestId.length > REQUEST_ID_MAX) {
    return { ok: false, code: "validation_error", message: "Invalid or oversized requestId" };
  }

  if (request.idempotencyKey != null && (typeof request.idempotencyKey !== "string" || request.idempotencyKey.length > IDEMPOTENCY_KEY_MAX)) {
    return { ok: false, code: "validation_error", message: "Invalid or oversized idempotencyKey" };
  }

  if (request.context) {
    if (typeof request.context !== "object" || request.context === null) {
      return { ok: false, code: "validation_error", message: "context must be an object" };
    }
    if (request.context.sessionId != null && (typeof request.context.sessionId !== "string" || request.context.sessionId.length > SESSION_ORIGIN_MAX)) {
      return { ok: false, code: "validation_error", message: "Invalid sessionId" };
    }
    if (request.context.origin != null && (typeof request.context.origin !== "string" || request.context.origin.length > SESSION_ORIGIN_MAX)) {
      return { ok: false, code: "validation_error", message: "Invalid origin" };
    }
  }

  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(request.payload);
  } catch {
    return { ok: false, code: "validation_error", message: "Payload must be JSON-serializable" };
  }
  if (typeof serialized !== "string") {
    return { ok: false, code: "validation_error", message: "Payload is required" };
  }
  if (Buffer.byteLength(serialized, "utf-8") > Math.min(REQUEST_MAX_BYTES, entry.maxInputBytes)) {
    return { ok: false, code: "validation_error", message: "Request payload exceeds maximum size" };
  }

  return { ok: true, method: request.method, payload: request.payload as AbmindMethodMap[K]["input"] };
}

// ── Per-method payload validators (#1885) ──────────────────────────────────
// One pure function per method with rules; methods without per-method rules
// share the pass-through no-op, reproducing exactly the old switch fall-through
// (which applied only the private./operational. object-shape gate in
// validatePayload below). Adding real field checks to a no-op entry would
// reject payloads current callers send and is a behavior change, not a refactor.

type PayloadValidator = (payload: unknown) => string | null;

function payloadRequiredString(p: Record<string, unknown>, name: string): string | null {
  return typeof p[name] === "string" && (p[name] as string).trim().length > 0 ? null : `${name} must be a non-empty string`;
}

function isFiniteNumber(v: unknown): boolean {
  return typeof v === "number" && Number.isFinite(v);
}

/** Pass-through reproducing the old `default: return null` acceptance. */
const acceptAnyPayload: PayloadValidator = () => null;

function validateRecallPayload(payload: unknown): string | null {
  // #1928 — the RPC boundary applies the one owned-v1 request contract, so a
  // malformed request (any field, including session generation) is a
  // validation_error before dispatch rather than a core throw that the
  // service would surface as retriable `unavailable`.
  return validateOwnedRecallRequest(payload);
}

function validateInstantStorePayload(payload: unknown): string | null {
  const p = payload as Record<string, unknown>;
  // #1660: class-3 sealed stores carry the label in sealedLabel, not
  // contentEn; contentEn is required only for class 0-2.
  if (payloadRequiredString(p, "userId")) return payloadRequiredString(p, "userId");
  if (!Number.isSafeInteger(p.classification ?? 1) || (p.classification as number | undefined ?? 1) < 0 || (p.classification as number | undefined ?? 1) > 3) {
    return "classification must be 0-3";
  }
  if ((p.classification as number | undefined ?? 1) < 3 && payloadRequiredString(p, "contentEn")) return payloadRequiredString(p, "contentEn");
  if (payloadRequiredString(p, "contentOriginal")) return payloadRequiredString(p, "contentOriginal");
  return payloadRequiredString(p, "memoryType");
}

function validateEditPayload(payload: unknown): string | null {
  const p = payload as Record<string, unknown>;
  if (payloadRequiredString(p, "userId")) return payloadRequiredString(p, "userId");
  if (!Number.isSafeInteger(p.memoryId) || (p.memoryId as number) < 1) return "memoryId must be a positive integer";
  if (!Number.isSafeInteger(p.expectedRevision) || (p.expectedRevision as number) < 1) return "expectedRevision must be a positive integer";
  return null;
}

function validateReclassifyPayload(payload: unknown): string | null {
  const p = payload as Record<string, unknown>;
  if (payloadRequiredString(p, "userId")) return payloadRequiredString(p, "userId");
  if (!Number.isSafeInteger(p.memoryId) || (p.memoryId as number) < 1) return "memoryId must be a positive integer";
  if (!Number.isSafeInteger(p.expectedRevision) || (p.expectedRevision as number) < 1) return "expectedRevision must be a positive integer";
  if (!Number.isInteger(p.classification) || (p.classification as number) < 0 || (p.classification as number) > 3) return "classification must be 0-3";
  return null;
}

function validateMergePayload(payload: unknown): string | null {
  const p = payload as Record<string, unknown>;
  if (payloadRequiredString(p, "userId")) return payloadRequiredString(p, "userId");
  if (!p.first || !p.second || typeof p.first !== "object" || typeof p.second !== "object") return "first and second refs are required";
  for (const name of ["first", "second"] as const) {
    const ref = p[name] as Record<string, unknown>;
    if (!Number.isSafeInteger(ref.memoryId) || (ref.memoryId as number) < 1) return `${name}.memoryId must be a positive integer`;
    if (!Number.isSafeInteger(ref.semanticRevision) || (ref.semanticRevision as number) < 1) return `${name}.semanticRevision must be a positive integer`;
  }
  return null;
}

function validateCascadeDeletePayload(payload: unknown): string | null {
  const p = payload as Record<string, unknown>;
  if (payloadRequiredString(p, "userId")) return payloadRequiredString(p, "userId");
  if (!Array.isArray(p.messageIds) || (p.messageIds as number[]).length < 1 || (p.messageIds as number[]).length > 512) {
    return "messageIds must contain 1-512 message IDs";
  }
  const seen = new Set<number>();
  for (const v of p.messageIds as number[]) {
    if (!Number.isSafeInteger(v) || v < 1) return "messageIds must be positive safe integers";
    if (seen.has(v)) return "messageIds must be unique";
    seen.add(v);
  }
  return null;
}

function validateLifecycleIdentityPayload(payload: unknown): string | null {
  const p = payload as Record<string, unknown>;
  if (typeof p.identity !== "object" || p.identity === null) {
    return "identity must be an object";
  }
  // #1928 C7 (folded #1910): a malformed session generation is rejected at
  // the RPC boundary exactly like the owned recall contract requires, so
  // in-process, local-unix and signed-WSS behave alike. Absent stays absent
  // (the documented default 0 applies at use sites).
  const generation = (p.identity as Record<string, unknown>).generation;
  if (generation !== undefined
    && (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0)) {
    return "identity.generation must be a non-negative integer";
  }
  // #1967: purpose is a closed two-value declaration at every transport.
  const purpose = (p.identity as Record<string, unknown>).purpose;
  if (purpose !== undefined && purpose !== "conversation" && purpose !== "work") {
    return "identity.purpose must be 'conversation' or 'work'";
  }
  return null;
}

// #1383 — shape-level validation for lifecycle payloads. Semantic checks
// (identity fields, ownership, policy bounds) belong to the lifecycle
// service, which returns diagnostics-bearing results instead of errors.
function validateLifecycleStartSessionPayload(payload: unknown): string | null {
  const identityError = validateLifecycleIdentityPayload(payload);
  if (identityError) return identityError;
  const p = payload as Record<string, unknown>;
  if (!isFiniteNumber(p.maxChars)) return "maxChars must be a finite number";
  if (p.reason !== undefined && (typeof p.reason !== "string" || p.reason.length > 128)) {
    return "reason must be a string within 128 chars";
  }
  if (p.fullContext !== undefined && typeof p.fullContext !== "boolean") {
    return "fullContext must be a boolean";
  }
  if (p.modelContextTokens !== undefined
    && (typeof p.modelContextTokens !== "number" || !Number.isFinite(p.modelContextTokens) || p.modelContextTokens < 1)) {
    return "modelContextTokens must be a positive finite number";
  }
  return null;
}

function validateLifecyclePrepareTurnPayload(payload: unknown): string | null {
  const identityError = validateLifecycleIdentityPayload(payload);
  if (identityError) return identityError;
  const p = payload as Record<string, unknown>;
  if (typeof p.prompt !== "string") return "prompt must be the verbatim current turn";
  const contextError = validateAmbientContextPayload(p.context);
  if (contextError) return contextError;
  const cap = p.capacity as Record<string, unknown> | undefined;
  if (cap !== undefined) {
    for (const field of ["maxItems", "maxOutputBytes", "deadlineMs"] as const) {
      if (cap[field] !== undefined && !isFiniteNumber(cap[field])) return `capacity.${field} must be a finite number`;
    }
  }
  if (p.turn !== undefined) {
    if (typeof p.turn !== "object" || p.turn === null || Array.isArray(p.turn)) {
      return "turn must be an object";
    }
    const kind = (p.turn as Record<string, unknown>).kind;
    if (kind !== "user" && kind !== "scheduled" && kind !== "synthetic") {
      return "turn.kind must be user, scheduled, or synthetic";
    }
  }
  if (p.contextVersion !== undefined
    && (typeof p.contextVersion !== "string" || p.contextVersion.length > 64)) {
    return "contextVersion must be a string within 64 chars";
  }
  return null;
}

function validateAmbientContextPayload(context: unknown): string | null {
  if (context === undefined) return null;
  if (!Array.isArray(context)) return "context must be an array of completed-turn snapshots";
  if (context.length > 8) return "context must contain at most 8 snapshots";
  for (const entry of context) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return "context entries must be objects";
    }
    const e = entry as Record<string, unknown>;
    if (typeof e.text !== "string" || typeof e.principal !== "string"
      || typeof e.host !== "string" || typeof e.conversation !== "string") {
      return "context entries need string text, principal, host, and conversation";
    }
    if (e.text.length > 16384) return "context entry text must fit 16 KiB";
    if (typeof e.complete !== "boolean") return "context entries need a boolean complete flag";
    // #1928 C7: snapshot generation/execution types are validated here too;
    // semantic binding (stale/current/foreign) stays owner-side.
    if (e.generation !== undefined
      && (typeof e.generation !== "number" || !Number.isSafeInteger(e.generation) || e.generation < 0)) {
      return "context entry generation must be a non-negative integer";
    }
    if (e.executionId !== undefined && typeof e.executionId !== "string") {
      return "context entry executionId must be a string";
    }
  }
  return null;
}

function validateLifecycleStorePayload(payload: unknown): string | null {
  const identityError = validateLifecycleIdentityPayload(payload);
  if (identityError) return identityError;
  const p = payload as Record<string, unknown>;
  if (typeof p.contentEn !== "string" || !p.contentEn.trim()) return "contentEn must be a non-empty string";
  if (typeof p.contentOriginal !== "string" || !p.contentOriginal.trim()) return "contentOriginal must be a non-empty string";
  if (typeof p.memoryType !== "string" || !isDirectStoreMemoryType(p.memoryType)) {
    return "memoryType must be a direct-store memory type";
  }
  if (!isValidEmotionScore(p.emotionScore)) return "emotionScore must be an integer from -5 to 5";
  if (p.emotionTags !== undefined && (typeof p.emotionTags !== "string" || p.emotionTags.length > 256)) {
    return "emotionTags must be a comma-separated string within 256 chars";
  }
  if (p.emotionContext !== undefined && (typeof p.emotionContext !== "string" || p.emotionContext.length > MAX_EMOTION_CONTEXT_CHARS)) {
    return `emotionContext must be a string within ${MAX_EMOTION_CONTEXT_CHARS} chars`;
  }
  if (p.confidence !== undefined && !isValidConfidence(p.confidence)) {
    return "confidence must be an integer from 1 to 5";
  }
  if (p.topic !== undefined && (typeof p.topic !== "string" || p.topic.length > MAX_TOPIC_CHARS)) {
    return `topic must be a string within ${MAX_TOPIC_CHARS} chars`;
  }
  if (p.keywords !== undefined) {
    if (!Array.isArray(p.keywords) || p.keywords.length > MAX_KEYWORDS
      || p.keywords.some((keyword) => typeof keyword !== "string" || !keyword.trim() || keyword.length > MAX_KEYWORD_CHARS)) {
      return `keywords must be at most ${MAX_KEYWORDS} non-blank strings within ${MAX_KEYWORD_CHARS} chars`;
    }
  }
  if (p.importanceFlags !== undefined) {
    if (!Array.isArray(p.importanceFlags)
      || p.importanceFlags.some((flag) => typeof flag !== "string" || !IMPORTANCE_FLAGS.includes(flag))) {
      return "importanceFlags must contain only documented flags";
    }
  }
  if (p.sealedLabel !== undefined && (typeof p.sealedLabel !== "string" || !p.sealedLabel.trim() || p.sealedLabel.length > 512)) {
    return "sealedLabel must be a non-empty string within 512 chars";
  }
  if (p.sealedKeyword !== undefined && (typeof p.sealedKeyword !== "string" || p.sealedKeyword.length > 128)) {
    return "sealedKeyword must be a string within 128 chars";
  }
  return null;
}

function validateLifecycleCompleteTurnPayload(payload: unknown): string | null {
  const identityError = validateLifecycleIdentityPayload(payload);
  if (identityError) return identityError;
  const p = payload as Record<string, unknown>;
  if (p.purpose !== undefined && p.purpose !== "conversation" && p.purpose !== "work") {
    return "purpose must be 'conversation' or 'work'";
  }
  if (p.turn !== undefined) {
    if (typeof p.turn !== "object" || p.turn === null || Array.isArray(p.turn)) return "turn must be an object";
    const kind = (p.turn as Record<string, unknown>).kind;
    if (kind !== "user" && kind !== "scheduled" && kind !== "synthetic") {
      return "turn.kind must be user, scheduled, or synthetic";
    }
  }
  if (p.tools !== undefined) {
    if (!Array.isArray(p.tools) || p.tools.length > 32) return "tools must be an array of at most 32 summaries";
    for (const entry of p.tools) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        return "tool summaries must be objects";
      }
      const t = entry as Record<string, unknown>;
      if (typeof t.tool !== "string" || !t.tool.trim() || t.tool.length > 128) {
        return "tool name must be a non-empty string within 128 chars";
      }
      if (typeof t.outcome !== "string" || !t.outcome.trim() || t.outcome.length > 1024) {
        return "tool outcome must be a non-empty string within 1024 chars";
      }
      if (t.status !== "ok" && t.status !== "error") return "tool status must be ok or error";
    }
  }
  return null;
}

function validateLifecycleObserveToolPayload(payload: unknown): string | null {
  const identityError = validateLifecycleIdentityPayload(payload);
  if (identityError) return identityError;
  const p = payload as Record<string, unknown>;
  if (typeof p.tool !== "string" || !p.tool.trim() || p.tool.length > 128) {
    return "tool must be a non-empty string within 128 chars";
  }
  if (typeof p.outcome !== "string" || !p.outcome.trim() || p.outcome.length > 1024) {
    return "outcome must be a non-empty string within 1024 chars";
  }
  if (p.status !== "ok" && p.status !== "error") return "status must be ok or error";
  if (p.executionId !== undefined && (typeof p.executionId !== "string" || !p.executionId.trim())) {
    return "executionId must be a non-empty string";
  }
  return null;
}

function validateLifecycleCheckpointPayload(payload: unknown): string | null {
  const identityError = validateLifecycleIdentityPayload(payload);
  if (identityError) return identityError;
  const p = payload as Record<string, unknown>;
  if (!Array.isArray(p.messages)) return "messages must be an array";
  if ((p.messages as unknown[]).length > 50) return "messages must contain at most 50 entries";
  return null;
}

function validateLifecycleCorrectPayload(payload: unknown): string | null {
  const identityError = validateLifecycleIdentityPayload(payload);
  if (identityError) return identityError;
  const p = payload as Record<string, unknown>;
  if (typeof p.ref !== "string" || !p.ref.trim() || p.ref.length > 1024) {
    return "ref must be a durable recall ref";
  }
  if (p.action !== "correct" && p.action !== "scope" && p.action !== "close") {
    return "action must be correct, scope, or close";
  }
  if (p.text !== undefined && (typeof p.text !== "string" || !p.text.trim() || p.text.length > 1000)) {
    return "text must be a non-empty string within 1000 chars";
  }
  if (p.scope !== undefined) {
    if (typeof p.scope !== "object" || p.scope === null || Array.isArray(p.scope)) return "scope must be an object";
    if (p.action !== "scope") return "scope is only valid for action=scope";
  } else if (p.action === "scope") {
    return "scope requires an applicability object";
  }
  if (p.outcome !== undefined && (typeof p.outcome !== "string" || !p.outcome.trim() || p.outcome.length > 1000)) {
    return "outcome must be a non-empty string within 1000 chars";
  }
  if (p.action !== "close" && p.outcome !== undefined) return "outcome is only valid for action=close";
  if (p.action === "correct" && p.text === undefined) return "correct requires text";
  return null;
}

function validateLifecycleReactPayload(payload: unknown): string | null {
  const identityError = validateLifecycleIdentityPayload(payload);
  if (identityError) return identityError;
  const p = payload as Record<string, unknown>;
  if (!Array.isArray(p.emojis) || p.emojis.length < 1 || p.emojis.length > 8
    || p.emojis.some((emoji) => typeof emoji !== "string" || !emoji.trim() || emoji.length > 16)) {
    return "emojis must be 1-8 non-empty strings";
  }
  if (!Array.isArray(p.supportRefs) || p.supportRefs.length > 20
    || p.supportRefs.some((ref) => typeof ref !== "string" || ref.length > 1024)) {
    return "supportRefs must be at most 20 strings";
  }
  return null;
}

function validateLifecycleObservePayload(payload: unknown): string | null {
  const identityError = validateLifecycleIdentityPayload(payload);
  if (identityError) return identityError;
  const p = payload as Record<string, unknown>;
  if (typeof p.eventId !== "string" || !p.eventId.trim()) return "eventId must be a non-empty string";
  if (typeof p.kind !== "string" || !p.kind.trim()) return "kind must be a non-empty string";
  return null;
}

function validateUserIdOnlyPayload(payload: unknown): string | null {
  return payloadRequiredString(payload as Record<string, unknown>, "userId");
}

// #1384 — strict single-field owner projection input: unknown fields are
// rejected so a caller cannot smuggle options the owner does not implement.
// #1978 — the context CLIs select a single projection; the character budget
// applies only to the wake-up projection.
function validateModelContextPayload(payload: unknown): string | null {
  const p = payload as Record<string, unknown>;
  const userIdError = payloadRequiredString(p, "userId");
  if (userIdError) return userIdError;
  if ((p.userId as string).length > PRINCIPAL_ID_MAX) return `userId exceeds ${PRINCIPAL_ID_MAX} characters`;
  for (const key of Object.keys(p)) {
    if (key !== "userId" && key !== "projection" && key !== "maxChars") {
      return `unknown field: ${key}`;
    }
  }
  if (p.projection !== undefined && p.projection !== "core" && p.projection !== "wake_up") {
    return 'projection must be "core" or "wake_up"';
  }
  if (p.maxChars !== undefined) {
    if (p.projection !== "wake_up") return "maxChars is only valid for the wake_up projection";
    if (typeof p.maxChars !== "number" || !Number.isFinite(p.maxChars)) {
      return "maxChars must be a finite number";
    }
  }
  return null;
}

function validateAssembleSessionContextPayload(payload: unknown): string | null {
  const p = payload as Record<string, unknown>;
  if (payloadRequiredString(p, "userId")) return payloadRequiredString(p, "userId");
  if (p["modelContextTokens"] !== undefined) {
    const v = p["modelContextTokens"];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 1) {
      return "modelContextTokens must be a positive finite number";
    }
  }
  if (p["wakeUpMaxChars"] !== undefined) {
    const v = p["wakeUpMaxChars"];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      return "wakeUpMaxChars must be a finite number";
    }
  }
  if (p["includeHistory"] !== undefined && typeof p["includeHistory"] !== "boolean") {
    return "includeHistory must be a boolean";
  }
  return null;
}

function validateFindSealedSecretsPayload(payload: unknown): string | null {
  const p = payload as Record<string, unknown>;
  if (payloadRequiredString(p, "userId")) return payloadRequiredString(p, "userId");
  if (payloadRequiredString(p, "query")) return "query must be a non-empty string";
  if (p.limit !== undefined && (!Number.isSafeInteger(p.limit) || (p.limit as number) < 1 || (p.limit as number) > 25)) {
    return "limit must be an integer between 1 and 25";
  }
  return null;
}

function validateResolveSealedSecretPayload(payload: unknown): string | null {
  const p = payload as Record<string, unknown>;
  if (payloadRequiredString(p, "userId")) return payloadRequiredString(p, "userId");
  if (!Number.isSafeInteger(p.memoryId) || (p.memoryId as number) < 1) return "memoryId must be a positive integer";
  if (!Number.isSafeInteger(p.expectedRevision) || (p.expectedRevision as number) < 1) return "expectedRevision must be a positive integer";
  return null;
}

function validateDreamUserPayload(payload: unknown): string | null {
  const p = payload as Record<string, unknown>;
  const userIdError = payloadRequiredString(p, "userId");
  if (userIdError) return userIdError;
  if ((p.userId as string).length > PRINCIPAL_ID_MAX) return `userId exceeds ${PRINCIPAL_ID_MAX} characters`;
  return null;
}

function validateDreamListPayload(payload: unknown): string | null {
  const userError = validateDreamUserPayload(payload);
  if (userError) return userError;
  const p = payload as { limit?: unknown; status?: unknown };
  if (p.limit !== undefined && (!Number.isSafeInteger(p.limit) || (p.limit as number) < 1 || (p.limit as number) > 50)) {
    return "limit must be a safe integer within 1-50";
  }
  if (p.status !== undefined
    && !["pending", "asked", "resolved", "expired", "dismissed"].includes(p.status as string)) {
    return "status must be a valid lifecycle status";
  }
  return null;
}

function validateDreamDismissPayload(payload: unknown): string | null {
  const p = payload as Record<string, unknown>;
  const userIdError = payloadRequiredString(p, "userId");
  if (userIdError) return userIdError;
  if ((p.userId as string).length > PRINCIPAL_ID_MAX) return `userId exceeds ${PRINCIPAL_ID_MAX} characters`;
  if (payloadRequiredString(p, "questionId")) return payloadRequiredString(p, "questionId");
  if ((p.questionId as string).length > QUESTION_ID_MAX) return `questionId exceeds ${QUESTION_ID_MAX} characters`;
  return null;
}

const MEMORY_ACTION_STATES = ["open", "eligible", "offered", "resolved", "dismissed", "superseded"] as const;

function validateActionsListPayload(payload: unknown): string | null {
  const userError = validateDreamUserPayload(payload);
  if (userError) return userError;
  const p = payload as { limit?: unknown; status?: unknown; kind?: unknown; all?: unknown };
  if (p.limit !== undefined && (!Number.isSafeInteger(p.limit) || (p.limit as number) < 1 || (p.limit as number) > 50)) {
    return "limit must be a safe integer within 1-50";
  }
  if (p.status !== undefined && !MEMORY_ACTION_STATES.includes(p.status as typeof MEMORY_ACTION_STATES[number])) {
    return "status must be a valid action state";
  }
  if (p.kind !== undefined && (typeof p.kind !== "string" || p.kind.length < 1 || p.kind.length > 64)) {
    return "kind must be a string of 1-64 characters";
  }
  if (p.all !== undefined && typeof p.all !== "boolean") return "all must be a boolean";
  return null;
}

function validateActionsDismissPayload(payload: unknown): string | null {
  const p = payload as Record<string, unknown>;
  const userIdError = payloadRequiredString(p, "userId");
  if (userIdError) return userIdError;
  if ((p.userId as string).length > PRINCIPAL_ID_MAX) return `userId exceeds ${PRINCIPAL_ID_MAX} characters`;
  const actionError = payloadRequiredString(p, "actionId");
  if (actionError) return actionError;
  if ((p.actionId as string).length > ACTION_ID_MAX) return `actionId exceeds ${ACTION_ID_MAX} characters`;
  return null;
}

function validateEmbedPayload(payload: unknown): string | null {
  const p = payload as Record<string, unknown>;
  if (!Array.isArray(p.texts) || p.texts.length < 1 || p.texts.length > 100 || p.texts.some((v) => typeof v !== "string" || v.length > 8192)) {
    return "texts must contain 1-100 strings of at most 8192 characters";
  }
  return null;
}

function validateRepairPayload(payload: unknown): string | null {
  const p = payload as Record<string, unknown>;
  const validActions = ["rebuild_fts", "checkpoint_wal", "backfill_embeddings", "clear_corrupt_embeddings"];
  return validActions.includes(p.action as string) ? null : `unknown repair action: ${p.action}`;
}

function validateRecallVectorRequest(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return "Payload must be an object";
  const databaseId = (payload as Record<string, unknown>)["databaseId"];
  return typeof databaseId === "string" && /^[a-f0-9]{64}$/.test(databaseId) ? null : "Invalid database identity";
}

// #1885: the validator map replaces the old per-method switch. It is
// exhaustive over AbmindMethod: adding or removing a registry method fails
// compilation until its entry is added or removed here.
function validateWikiIdentity(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "identity must be an object";
  const p = value as Record<string, unknown>;
  return payloadRequiredString(p, "principal");
}

function validateWikiDeclarePayload(payload: unknown): string | null {
  const p = payload as Record<string, unknown>;
  const identity = validateWikiIdentity(p.identity);
  if (identity !== null) return identity;
  if (payloadRequiredString(p, "title")) return payloadRequiredString(p, "title");
  if (p.profile !== undefined && (typeof p.profile !== "string" || p.profile.length > 400)) {
    return "profile must be a string within 400 chars";
  }
  return null;
}

function validateWikiReadPayload(payload: unknown): string | null {
  const p = payload as Record<string, unknown>;
  const identity = validateWikiIdentity(p.identity);
  if (identity !== null) return identity;
  if (payloadRequiredString(p, "topic")) return payloadRequiredString(p, "topic");
  if (p.page !== undefined && (typeof p.page !== "string" || p.page.length > 200)) {
    return "page must be a string within 200 chars";
  }
  return null;
}

function validateWikiSearchPayload(payload: unknown): string | null {
  const p = payload as Record<string, unknown>;
  const identity = validateWikiIdentity(p.identity);
  if (identity !== null) return identity;
  if (payloadRequiredString(p, "query")) return payloadRequiredString(p, "query");
  if (p.topic !== undefined && typeof p.topic !== "string") return "topic must be a string";
  if (p.limit !== undefined && (!Number.isSafeInteger(p.limit) || (p.limit as number) < 1 || (p.limit as number) > 20)) {
    return "limit must be an integer between 1 and 20";
  }
  return null;
}

function validateWikiWritePayload(payload: unknown): string | null {
  const p = payload as Record<string, unknown>;
  const identity = validateWikiIdentity(p.identity);
  if (identity !== null) return identity;
  if (payloadRequiredString(p, "topic")) return payloadRequiredString(p, "topic");
  if (p.operationId !== undefined && (typeof p.operationId !== "string" || p.operationId.length > 128)) {
    return "operationId must be a string within 128 chars";
  }
  if (p.changes !== undefined && (!Array.isArray(p.changes) || (p.changes as unknown[]).length > 20)) {
    return "changes must be an array of at most 20 entries";
  }
  for (const change of (p.changes as unknown[] | undefined) ?? []) {
    if (typeof change !== "object" || change === null) return "each change must be an object";
    const entry = change as Record<string, unknown>;
    if (payloadRequiredString(entry, "page")) return payloadRequiredString(entry, "page");
    if (typeof entry.content !== "string") return "change content must be a string";
    if (entry.expectedVersion !== undefined && typeof entry.expectedVersion !== "string") {
      return "expectedVersion must be a string";
    }
  }
  if (p.removals !== undefined && (!Array.isArray(p.removals) || (p.removals as unknown[]).length > 20)) {
    return "removals must be an array of at most 20 entries";
  }
  for (const removal of (p.removals as unknown[] | undefined) ?? []) {
    if (typeof removal !== "object" || removal === null) return "each removal must be an object";
    const entry = removal as Record<string, unknown>;
    if (payloadRequiredString(entry, "page")) return payloadRequiredString(entry, "page");
  }
  if (p.episodeRefs !== undefined) {
    if (!Array.isArray(p.episodeRefs) || (p.episodeRefs as unknown[]).some((ref) => typeof ref !== "string")) {
      return "episodeRefs must be an array of strings";
    }
  }
  if (p.source !== undefined) {
    if (typeof p.source !== "object" || p.source === null) return "source must be an object";
    const source = p.source as Record<string, unknown>;
    if (payloadRequiredString(source, "filename")) return payloadRequiredString(source, "filename");
    if (typeof source.content !== "string") return "source content must be a string";
    if (source.citation !== undefined && typeof source.citation !== "string") return "source citation must be a string";
  }
  if (p.liveExchange !== undefined) {
    if (typeof p.liveExchange !== "object" || p.liveExchange === null) return "liveExchange must be an object";
    const live = p.liveExchange as Record<string, unknown>;
    if (payloadRequiredString(live, "conversation")) return payloadRequiredString(live, "conversation");
    if (live.generation !== undefined && (!Number.isSafeInteger(live.generation) || (live.generation as number) < 0)) {
      return "liveExchange generation must be a non-negative integer";
    }
  }
  if (p.summary !== undefined && (typeof p.summary !== "string" || p.summary.length > 300)) {
    return "summary must be a string within 300 chars";
  }
  return null;
}

function validateWikiPendingPayload(payload: unknown): string | null {
  const p = payload as Record<string, unknown>;
  const identity = validateWikiIdentity(p.identity);
  if (identity !== null) return identity;
  if (p.operationId !== undefined && (typeof p.operationId !== "string" || p.operationId.length > 128)) {
    return "operationId must be a string within 128 chars";
  }
  return null;
}

function validateWikiApprovePayload(payload: unknown): string | null {
  const p = payload as Record<string, unknown>;
  const identity = validateWikiIdentity(p.identity);
  if (identity !== null) return identity;
  if (payloadRequiredString(p, "operationId")) return payloadRequiredString(p, "operationId");
  if (typeof p.approve !== "boolean") return "approve must be a boolean";
  if (p.approve && (typeof p.previewVersion !== "string" || !/^[a-f0-9]{64}$/u.test(p.previewVersion))) {
    return "approval requires the version of the reviewed preview";
  }
  return null;
}

const METHOD_VALIDATORS: { [K in AbmindMethod]: PayloadValidator } = {
  "system.negotiate": acceptAnyPayload,
  "system.health": acceptAnyPayload,
  "system.status": acceptAnyPayload,
  "system.capabilities": acceptAnyPayload,
  "private.recall": validateRecallPayload,
  "private.instantStore": validateInstantStorePayload,
  "private.edit": validateEditPayload,
  "private.reclassify": validateReclassifyPayload,
  "private.merge": validateMergePayload,
  "private.cascadeDelete": validateCascadeDeletePayload,
  "private.rebuildFts": acceptAnyPayload,
  "private.embed": validateEmbedPayload,
  "private.findSealedSecrets": validateFindSealedSecretsPayload,
  "private.resolveSealedSecret": validateResolveSealedSecretPayload,
  "operational.submitDraft": acceptAnyPayload,
  "operational.listDrafts": acceptAnyPayload,
  "operational.getMemory": acceptAnyPayload,
  "operational.getHistory": acceptAnyPayload,
  "operational.promoteDraft": acceptAnyPayload,
  "operational.rejectDraft": acceptAnyPayload,
  "operational.revise": acceptAnyPayload,
  "operational.retire": acceptAnyPayload,
  "operational.recall": acceptAnyPayload,
  "private.recordMessage": validateUserIdOnlyPayload,
  "private.getRecentConversation": acceptAnyPayload,
  "private.assembleSessionContext": validateAssembleSessionContextPayload,
  "private.getRuntimeStatus": acceptAnyPayload,
  "private.getCoreKnowledge": validateUserIdOnlyPayload,
  "private.modelContext": validateModelContextPayload,
  "private.lifecycleStartSession": validateLifecycleStartSessionPayload,
  "private.lifecyclePrepareTurn": validateLifecyclePrepareTurnPayload,
  "private.lifecycleCompleteTurn": validateLifecycleCompleteTurnPayload,
  "private.lifecycleStore": validateLifecycleStorePayload,
  "private.lifecycleCheckpoint": validateLifecycleCheckpointPayload,
  "private.lifecycleObserve": validateLifecycleObservePayload,
  "private.lifecycleObserveTool": validateLifecycleObserveToolPayload,
  "private.lifecycleEndSession": validateLifecycleIdentityPayload,
  "private.lifecycleCorrect": validateLifecycleCorrectPayload,
  "private.lifecycleReact": validateLifecycleReactPayload,
  "private.dreamQuestions.list": validateDreamListPayload,
  "private.dreamQuestions.dismiss": validateDreamDismissPayload,
  "private.actions.list": validateActionsListPayload,
  "private.actions.dismiss": validateActionsDismissPayload,
  "private.wikiDeclare": validateWikiDeclarePayload,
  "private.wikiRead": validateWikiReadPayload,
  "private.wikiSearch": validateWikiSearchPayload,
  "private.wikiWrite": validateWikiWritePayload,
  "private.wikiPending": validateWikiPendingPayload,
  "private.wikiApprove": validateWikiApprovePayload,
  "sleep.start": acceptAnyPayload,
  "sleep.status": acceptAnyPayload,
  "sleep.resume": acceptAnyPayload,
  "sleep.cancel": acceptAnyPayload,
  "sleep.events": acceptAnyPayload,
  "sleep.runtime.open": acceptAnyPayload,
  "sleep.runtime.next": acceptAnyPayload,
  "sleep.runtime.complete": acceptAnyPayload,
  "sleep.runtime.fail": acceptAnyPayload,
  "sleep.runtime.close": acceptAnyPayload,
  "operator.diagnose": acceptAnyPayload,
  "operator.repair": validateRepairPayload,
  "operator.requestRecallVectors": validateRecallVectorRequest,
};

export function validatePayload(method: AbmindMethod, payload: unknown): string | null {
  if (method.startsWith("private.") || method.startsWith("operational.")) {
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      return "Payload must be an object";
    }
  }

  return METHOD_VALIDATORS[method](payload);
}
