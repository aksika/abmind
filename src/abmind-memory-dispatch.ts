import type Database from "better-sqlite3";
import type {
  AbmindMethod,
  AbmindMethodMap,
  AbmindErrorBodyV1,
  ServiceCallContext,
  DreamQuestionsListInput,
  DreamQuestionsDismissInput,
  MemoryActionsListInput,
  MemoryActionsDismissInput,
} from "./abmind-protocol.js";
import { errorBodyV1, METHOD_REGISTRY } from "./abmind-protocol.js";
import type {
  EffectivePrivateMutationContext, PrivateMutationStatusV1,
  EditPrivateMemoryInputV1, ReclassifyPrivateMemoryInputV1,
  CascadeDeletePrivateMessagesInputV1,
  MergePrivateMemoriesInputV1, InstantStoreParams,
} from "./mem-types.js";
import type { MemoryManager } from "./memory-manager.js";
import { getMemoryDb } from "./memory-manager.js";
import type {
  FindSealedSecretsInput, ResolveSealedSecretInput,
  SealedSecretRefV1, ResolveSealedSecretResult,
} from "./sealed-secret-service.js";
import { DreamQuestionStore } from "./dream-question-store.js";
import type {
  ListResult,
  DismissResult,
} from "./dream-question-store.js";
import { MemoryActionStore } from "./memory-action-store.js";
import type {
  MemoryActionDismissResult,
  MemoryActionProjection,
} from "./memory-action-store.js";
import type { ServiceDispatchDeps } from "./abmind-service.js";
import { logDebug, logInfo } from "./mem-logger.js";
import { composeSessionContext } from "./session-context.js";
import { isMemoryTestMode, joinCoreParts } from "./core-composition.js";
import { assertPrimaryMemoryOwner, assertSnapshotOwner, PrimaryIdentityError } from "./user-utils.js";
import { getPersonalState } from "./personal-schema.js";
import { episodeSourceVersion, recallProjectionStatus } from "./recall-projection-build.js";
import { isSuppressedByForget } from "./personal-forget.js";
import { WikiStore, WikiStoreError } from "./wiki/index.js";
import type { WikiIdentity } from "./wiki/types.js";
import { parseWikiEpisodeRef } from "./wiki/types.js";

type RecallProjectionStatus = ReturnType<typeof recallProjectionStatus>;

// ── Private-memory domain handlers (#1695) ─────────────────────────────────
// Domain logic for private.* methods, extracted from AbmindService. Each
// handler takes the manager (or a narrow dependency) plus a method-accurate
// input; the service holds the single routing cast per method. Handlers never
// touch the ledger, never decide idempotency, and never build top-level
// protocol responses — they throw PrivateMutationError for typed failures.

/** Custom error that can carry a typed conflict response. */
export class PrivateMutationError extends Error {
  constructor(readonly errorBody: AbmindErrorBodyV1) {
    super(errorBody.message);
    this.name = "PrivateMutationError";
  }
}

function buildPrivateMutationContext(context: ServiceCallContext, payload: { userId?: string }): EffectivePrivateMutationContext {
  return {
    userId: payload.userId ?? context.principalId,
    actorId: context.principalId,
    operationKey: `srv-${context.principalId}-${Date.now()}`,
    canDeclassifySecret: context.capabilities?.has("private_declassify") === true,
    origin: context.authenticatedBy === "embedded" ? "local" : "remote",
  };
}

function storeOkOrThrow(storeResult: PrivateMutationStatusV1): void {
  if (storeResult.ok) return;
  let message: string;
  switch (storeResult.code) {
    case "conflict": message = "Semantic revision conflict"; break;
    case "not_found": message = "Memory not found"; break;
    case "unauthorized": message = "Not authorized"; break;
    case "validation_error": message = storeResult.message; break;
    default: message = "Mutation unavailable";
  }
  // Typed store rejections are definitive pre-dispatch failures.
  const error = errorBodyV1(storeResult.code, message, "pre_dispatch");
  if (storeResult.code === "conflict" && storeResult.current) {
    error.current = { kind: "private_memory", memoryId: storeResult.current.memoryId, semanticRevision: storeResult.current.semanticRevision };
  }
  throw new PrivateMutationError(error);
}

export async function dispatchPrivateRecall(
  manager: MemoryManager,
  params: Parameters<MemoryManager["recall"]>[0],
  context?: {
    principalId?: string;
    allowPrivateDelegation?: boolean;
    authenticatedBy?: ServiceCallContext["authenticatedBy"];
    allowedMethods?: ReadonlySet<AbmindMethod>;
  },
  sessionState?: import("./host-integration/session-state.js").HostSessionStateStore,
): Promise<Awaited<ReturnType<MemoryManager["recall"]>>> {
  // #1928 M4 — the wire carries the owned-v1 request; the owner core plans,
  // searches, selects and renders. Payload identity must match the
  // authenticated transport principal (enforced by the service layer, and
  // re-checked here for transports that do not delegate).
  logDebug("recall", `entry: profile=${params.profile} contract=${params.contract}`);
  const packet = await manager.recall(params, {
    ...(context && context.allowPrivateDelegation !== true && context.principalId !== undefined
      ? { transportPrincipal: context.principalId }
      : {}),
    ...(context !== undefined
      ? { wikiAllowed: context.authenticatedBy !== "signed_peer" || context.allowedMethods?.has("private.wikiRead") === true }
      : {}),
  });
  const db = getMemoryDb(manager);
  if (db && sessionState) {
    const { recordPacketDeliveries } = await import("./personal-usage.js");
    recordPacketDeliveries(db, sessionState, {
      principalId: params.identity.principal,
      ...(params.identity.host !== undefined ? { host: params.identity.host } : {}),
      ...(params.identity.conversation !== undefined ? { conversationId: params.identity.conversation } : {}),
      ...(params.identity.execution !== undefined ? { executionId: params.identity.execution } : {}),
    }, packet);
  }
  logDebug("recall", `exit: ${packet.status} items=${packet.items.length} packet=${packet.packetId}`);
  return packet;
}

export async function dispatchPrivateInstantStore(
  manager: MemoryManager,
  context: ServiceCallContext | undefined,
  input: InstantStoreParams,
): Promise<AbmindMethodMap["private.instantStore"]["output"]> {
  if (!context) throw new Error("Context required for private mutation");
  const ctx = buildPrivateMutationContext(context, input);
  const result = await manager.editor.instantStore({
    ...input,
    userId: ctx.userId,
    createdBy: ctx.actorId,
  });
  if (!result.stored) {
    // A typed instant-store rejection is a definitive pre-dispatch
    // failure: it never began a mutation.
    throw new PrivateMutationError(errorBodyV1(result.code, result.message, "pre_dispatch"));
  }
  return result;
}

export function dispatchPrivateEdit(
  manager: MemoryManager,
  context: ServiceCallContext | undefined,
  input: EditPrivateMemoryInputV1,
): AbmindMethodMap["private.edit"]["output"] {
  if (!context) throw new Error("Context required for private mutation");
  const ctx = buildPrivateMutationContext(context, input);
  const result = manager.editor.getMutationStore().edit(ctx, input);
  storeOkOrThrow(result);
  return {
    ...result,
    memoriesUpdated: 1,
    ids: [input.memoryId],
    semanticRevision: result.ok ? result.ref.semanticRevision : undefined,
  } as unknown as AbmindMethodMap["private.edit"]["output"];
}

export function dispatchPrivateReclassify(
  manager: MemoryManager,
  context: ServiceCallContext | undefined,
  input: ReclassifyPrivateMemoryInputV1,
): AbmindMethodMap["private.reclassify"]["output"] {
  if (!context) throw new Error("Context required for private mutation");
  const result = manager.editor.getMutationStore().reclassify(
    buildPrivateMutationContext(context, input), input,
  );
  storeOkOrThrow(result);
  return result;
}

export function dispatchPrivateMerge(
  manager: MemoryManager,
  context: ServiceCallContext | undefined,
  input: MergePrivateMemoriesInputV1,
): AbmindMethodMap["private.merge"]["output"] {
  if (!context) throw new Error("Context required for private mutation");
  if (!input.first || !input.second) throw new Error("merge requires first and second refs");
  const ctx = buildPrivateMutationContext(context, input);
  const result = manager.editor.getMutationStore().merge(ctx, {
    userId: ctx.userId,
    first: { memoryId: input.first.memoryId, semanticRevision: input.first.semanticRevision },
    second: { memoryId: input.second.memoryId, semanticRevision: input.second.semanticRevision },
  });
  storeOkOrThrow(result);
  return result;
}

export function dispatchPrivateCascadeDelete(
  manager: MemoryManager,
  context: ServiceCallContext | undefined,
  input: CascadeDeletePrivateMessagesInputV1,
): AbmindMethodMap["private.cascadeDelete"]["output"] {
  if (!context) throw new Error("Context required for private mutation");
  const ctx = buildPrivateMutationContext(context, input);
  return manager.editor.getMutationStore().cascadeDelete(ctx, input);
}

export function dispatchPrivateRebuildFts(
  manager: MemoryManager,
): AbmindMethodMap["private.rebuildFts"]["output"] {
  return manager.rebuildFtsIndexes();
}

export async function dispatchPrivateEmbed(
  manager: MemoryManager,
  input: AbmindMethodMap["private.embed"]["input"],
): Promise<AbmindMethodMap["private.embed"]["output"]> {
  const provider = manager.getEmbeddingProvider();
  if (!provider) throw new Error("Embeddings are not configured");
  const vectors = await provider.batchEmbed(input.texts);
  return { vectors: vectors.map(v => v ? Array.from(v) : null), model: provider.name };
}

export async function dispatchFindSealedSecrets(
  manager: MemoryManager,
  context: ServiceCallContext | undefined,
  input: FindSealedSecretsInput,
): Promise<SealedSecretRefV1[]> {
  const auth = context?.authenticatedBy;
  if (auth !== "embedded" && auth !== "local_peer") {
    throw new PrivateMutationError(errorBodyV1("unauthorized", "Sealed search requires a local trusted context", "pre_dispatch"));
  }
  const db = getMemoryDb(manager);
  if (!db) throw new PrivateMutationError(errorBodyV1("unavailable", "Memory is not initialized", "pre_dispatch"));
  const { findSealedSecrets } = await import("./sealed-secret-service.js");
  return findSealedSecrets(db, input);
}

export async function dispatchResolveSealedSecret(
  manager: MemoryManager,
  context: ServiceCallContext | undefined,
  input: ResolveSealedSecretInput,
): Promise<ResolveSealedSecretResult> {
  // #1660: plaintext resolution is not model-callable and is unavailable
  // to signed peers, Dreamy, scheduled/swarm workers, peer-originated
  // sessions and missing-session contexts. Rejected again here even if a
  // forged frame bypasses capability negotiation.
  const auth = context?.authenticatedBy;
  if (auth !== "embedded" && auth !== "local_peer") {
    throw new PrivateMutationError(errorBodyV1("unauthorized", "Sealed resolution requires a local trusted context", "pre_dispatch"));
  }
  const db = getMemoryDb(manager);
  if (!db) throw new PrivateMutationError(errorBodyV1("unavailable", "Memory is not initialized", "pre_dispatch"));
  const { resolveSealedSecret } = await import("./sealed-secret-service.js");
  return resolveSealedSecret(db, input);
}

export function dispatchRecordMessage(
  manager: MemoryManager,
  input: AbmindMethodMap["private.recordMessage"]["input"],
): AbmindMethodMap["private.recordMessage"]["output"] {
  // The wire contract accepts role: string plus hint fields the store
  // ignores; the manager types the narrow record. This preserves the
  // historical acceptance exactly (validation still checks only userId):
  // narrowing the map or validating role would reject payloads live
  // callers send and is out of scope for this refactor.
  const id = manager.recordMessage(input as Parameters<MemoryManager["recordMessage"]>[0]);
  return { id };
}

export function dispatchGetRecentConversation(
  manager: MemoryManager,
  input: AbmindMethodMap["private.getRecentConversation"]["input"],
): AbmindMethodMap["private.getRecentConversation"]["output"] {
  return manager.getRecentConversation(input.userId, input.since, input.limit);
}

export function dispatchAssembleSessionContext(
  manager: MemoryManager,
  input: AbmindMethodMap["private.assembleSessionContext"]["input"],
): AbmindMethodMap["private.assembleSessionContext"]["output"] {
  // #1869 — suppression is enforced at the model-bound assembly boundary,
  // never inside the file readers: readCoreKnowledge (operator `/facts`) and
  // getSessionBundle stay truthful under the flag.
  const includeHistory = input.includeHistory ?? true;
  const modelContextTokens = input.modelContextTokens == null ? undefined : Math.floor(input.modelContextTokens);
  const composed = composeSessionContext(manager, input.userId, {
    ...(modelContextTokens !== undefined ? { modelContextTokens } : {}),
    ...(input.wakeUpMaxChars !== undefined ? { wakeUpMaxChars: input.wakeUpMaxChars } : {}),
    includeHistory,
  });
  if (includeHistory) {
    logInfo("session-context",
      `modelContextTokens=${modelContextTokens ?? 128000} historyBudgetChars=${composed.stats.budget} usedChars=${composed.stats.usedBytes} ` +
      `pairs=${composed.stats.messages} dailies=${composed.stats.dailies} weeklies=${composed.stats.weeklies} quarterlies=${composed.stats.quarterlies}` +
      `${composed.memoryTest ? " memoryTest=on" : ""}`);
  }
  if (composed.memoryTest) {
    logInfo("session-context", "MEMORY_TEST=ON — assembled context carries no memory-derived content (memoryTools only)");
  }
  // One composition, two projections: legacy fields keep serving older peers
  // while new peers prefer the addressable parts map. Identical content.
  return {
    wakeUp: composed.wakeUp,
    recall: composed.memoryTest ? "" : composed.recall,
    coreKnowledge: composed.memoryTest ? "" : manager.readCoreKnowledge(),
    soulBundle: { ...composed.parts },
    parts: { ...composed.parts },
  };
}

export function dispatchGetRuntimeStatus(
  manager: MemoryManager,
  input: AbmindMethodMap["private.getRuntimeStatus"]["input"],
): AbmindMethodMap["private.getRuntimeStatus"]["output"] {
  const stats = manager.getStats(input.userId);
  if (stats === null) return null;
  const snapshot = dispatchProjectionSnapshot(manager);
  return { ...stats, memoryTest: isMemoryTestMode(), ...snapshot };
}

/**
 * #1928 M2 — personal content state and projection/build state ride the
 * existing authenticated status surface; no recall attempt or new
 * endpoint is required. Both remain available behind personal serving
 * barriers and carry no memory text or secret values.
 */
function dispatchProjectionSnapshot(manager: MemoryManager): {
  personal: { state: string; reason: string | null } | null;
  projection: RecallProjectionStatus | null;
} {
  const db = getMemoryDb(manager);
  if (!db) return { personal: null, projection: null };
  let personal: { state: string; reason: string | null } | null = null;
  try {
    const state = getPersonalState(db);
    personal = state ? { state: state.state, reason: state.reason } : null;
  } catch {
    personal = null;
  }
  let projection: RecallProjectionStatus | null = null;
  try {
    projection = recallProjectionStatus(db);
  } catch {
    projection = null;
  }
  return { personal, projection };
}

export function dispatchGetCoreKnowledge(
  manager: MemoryManager,
): AbmindMethodMap["private.getCoreKnowledge"]["output"] {
  return manager.readCoreKnowledge();
}

/**
 * #1384 — the single safe owner context projection. Primary-owner gated
 * (non-primary maps to permanent unauthorized; only a missing primary
 * identity is unavailable), history-free, MEMORY_TEST-aware. Composes wakeup
 * plus each selected core part exactly once via the canonical join; never
 * appends the legacy coreKnowledge/soulBundle projections to the same
 * content. Existing notes/wakeup budgets apply; an over-limit response
 * fails visibly at the service boundary instead of truncating here.
 */
export function dispatchModelContext(
  manager: MemoryManager,
  input: AbmindMethodMap["private.modelContext"]["input"],
): AbmindMethodMap["private.modelContext"]["output"] {
  const requested = input.userId;
  try {
    const snapshot = manager.getOwnerSnapshot();
    if (snapshot) assertSnapshotOwner(requested, snapshot);
    else assertPrimaryMemoryOwner(requested);
  } catch (err) {
    if (err instanceof PrimaryIdentityError) {
      // Established mapping (see instant-store owner assertion):
      // a foreign principal is refused permanently; a missing primary
      // identity is a transient-looking unavailability only in the sense
      // that configuring an identity can resolve it — never redact the
      // refusal itself into unavailability.
      const code = err.code === "non_primary_memory_owner" ? "unauthorized" : "unavailable";
      throw new PrivateMutationError(errorBodyV1(code, `[${err.code}] ${err.message}`, "pre_dispatch"));
    }
    throw err;
  }
  const memoryTest = isMemoryTestMode();
  let text: string;
  if (input.projection === "core") {
    // Bundle projection: only the core builders run, so an unrelated
    // wake-up failure cannot break `abmind bundle`.
    text = joinCoreParts(manager.getSessionParts());
  } else if (input.projection === "wake_up") {
    // Wake-up projection: only the wake-up builder runs, with the daemon's
    // MEMORY_TEST suppression and the CLI's body budget.
    text = manager.buildWakeUp(input.userId, input.maxChars, memoryTest ? { suppressFlashback: true } : undefined);
  } else {
    const parts = manager.getSessionParts();
    const core = joinCoreParts(parts);
    const wakeUp = manager.buildWakeUp(requested, undefined, memoryTest ? { suppressFlashback: true } : undefined);
    text = [wakeUp, core].filter((s) => s.length > 0).join("\n\n---\n\n");
  }
  const result = { text, memoryTest };
  // The operation's 128 KiB output limit is enforced here, at the owner
  // boundary: an over-limit response fails visibly rather than being
  // truncated (adapter-side truncation is forbidden) or silently accepted.
  const limit = METHOD_REGISTRY["private.modelContext"].maxOutputBytes;
  if (Buffer.byteLength(JSON.stringify(result) ?? "", "utf-8") > limit) {
    throw new PrivateMutationError(errorBodyV1("validation_error", "Response exceeds maximum size", "pre_dispatch"));
  }
  return result;
}

function requireDreamStore(manager: MemoryManager): DreamQuestionStore {
  const db = getMemoryDb(manager);
  if (!db) {
    throw new PrivateMutationError(errorBodyV1("unavailable", "Memory is not initialized", "pre_dispatch"));
  }
  return new DreamQuestionStore(db);
}

/**
 * #1515: owner-scoped dream-question methods. Every mutation is a single-row
 * CAS whose outcome is data (asked/conflict/not_found, dismissed/
 * already_terminal/not_found); owner mismatch never reveals row existence.
 */
export function dispatchDreamList(
  manager: MemoryManager,
  input: DreamQuestionsListInput,
): ListResult {
  return requireDreamStore(manager).list(input.userId, input.status, input.limit);
}

export function dispatchDreamDismiss(
  manager: MemoryManager,
  input: DreamQuestionsDismissInput,
): DismissResult {
  return requireDreamStore(manager).dismiss(input.userId, input.questionId);
}

function requireActionStore(manager: MemoryManager): MemoryActionStore {
  const db = getMemoryDb(manager);
  if (!db) {
    throw new PrivateMutationError(errorBodyV1("unavailable", "Memory is not initialized", "pre_dispatch"));
  }
  return new MemoryActionStore(db);
}

/** #1925: owner-scoped open-loop lists. Active by default; `all` includes
 *  terminal rows. The store fences by user_id and caps the limit. */
export function dispatchMemoryActionsList(
  manager: MemoryManager,
  input: MemoryActionsListInput,
): { actions: MemoryActionProjection[] } {
  const store = requireActionStore(manager);
  const actions = input.all === true
    ? store.listAll(input.userId, input.limit, input.kind)
    : store.list(input.userId, input.status, input.limit, input.kind);
  return { actions };
}

export function dispatchMemoryActionsDismiss(
  manager: MemoryManager,
  input: MemoryActionsDismissInput,
): MemoryActionDismissResult {
  const store = requireActionStore(manager);
  try {
    return store.dismiss(input.userId, input.actionId);
  } catch (err) {
    // The store refuses before writing (dataset not ready, owner forget
    // pending). Report that as a typed refusal, not an unknown outcome.
    throw new PrivateMutationError(errorBodyV1(
      "unavailable",
      `action dismiss refused: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`,
      "pre_dispatch",
    ));
  }
}

// ── Topic wiki handlers (#1972) ────────────────────────────────────────────

function wikiStoreFor(principal: string): WikiStore {
  return new WikiStore({ owner: principal });
}

function wikiError(err: unknown): never {
  if (err instanceof WikiStoreError) {
    const code = err.code === "not_found"
      ? "not_found"
      : err.code === "conflict"
        ? "conflict"
        : err.code === "unauthorized"
          ? "unauthorized"
          : err.code === "unavailable"
            ? "unavailable"
            : "validation_error";
    throw new PrivateMutationError(errorBodyV1(code, err.message, "pre_dispatch"));
  }
  throw err;
}

function requireWikiIdentity(
  manager: MemoryManager,
  context: ServiceCallContext | undefined,
  identity: WikiIdentity,
  opts?: { write?: boolean; localOnly?: boolean },
): void {
  if (!context) throw new PrivateMutationError(errorBodyV1("unauthorized", "Wiki calls require an authenticated context", "pre_dispatch"));
  const owner = manager.getOwnerSnapshot();
  const localDelegation = context.authenticatedBy !== "signed_peer" && context.allowPrivateDelegation === true;
  if ((!localDelegation && identity.principal !== context.principalId) || owner !== identity.principal) {
    throw new PrivateMutationError(errorBodyV1("unauthorized", "Wiki identity does not match the transport principal", "pre_dispatch"));
  }
  if (opts?.localOnly === true && (context.authenticatedBy !== "local_peer" || context.role !== "local_user")) {
    throw new PrivateMutationError(errorBodyV1("unauthorized", "This wiki method is local-owner only", "pre_dispatch"));
  }
  if (opts?.localOnly === true && identity.origin !== "owner_cli") {
    throw new PrivateMutationError(errorBodyV1("unauthorized", "This wiki method requires the owner CLI", "pre_dispatch"));
  }
  if (opts?.write === true && identity.origin !== "main" && identity.origin !== "interactive"
    && (identity.origin !== "owner_cli" || context.authenticatedBy !== "local_peer" || context.role !== "local_user")) {
    throw new PrivateMutationError(errorBodyV1("unauthorized", "Wiki mutations require a main owner context", "pre_dispatch"));
  }
}

function validateWikiEpisodeRefs(
  manager: MemoryManager,
  identity: WikiIdentity,
  refs: readonly string[] | undefined,
): void {
  if (refs === undefined || refs.length === 0) return;
  const db = getMemoryDb(manager);
  if (!db) throw new PrivateMutationError(errorBodyV1("unavailable", "Memory is not initialized", "pre_dispatch"));
  for (const ref of refs) {
    const parsed = parseWikiEpisodeRef(ref, identity.principal);
    if (parsed === null) {
      throw new PrivateMutationError(errorBodyV1("validation_error", `invalid episode ref: ${ref}`, "pre_dispatch"));
    }
    const row = db.prepare(
      "SELECT user_id, classification, topic, outcomes, unresolved, evidence_excerpts FROM short_term_memories WHERE id = ?",
    ).get(parsed.episodeId) as
      | { user_id: string; classification: number; topic: string; outcomes: string | null; unresolved: string | null; evidence_excerpts: string }
      | undefined;
    if (row === undefined) {
      throw new PrivateMutationError(errorBodyV1("not_found", `episode ${parsed.episodeId} no longer exists`, "pre_dispatch"));
    }
    if (row.user_id !== identity.principal) {
      throw new PrivateMutationError(errorBodyV1("unauthorized", `episode ${parsed.episodeId} owner mismatch`, "pre_dispatch"));
    }
    if (row.classification > 1) {
      throw new PrivateMutationError(errorBodyV1("unauthorized", `episode ${parsed.episodeId} exceeds the wiki classification ceiling`, "pre_dispatch"));
    }
    if (episodeSourceVersion(row.topic, row.outcomes, row.unresolved, row.evidence_excerpts) !== parsed.version) {
      throw new PrivateMutationError(errorBodyV1("conflict", `episode ${parsed.episodeId} changed`, "pre_dispatch"));
    }
    if (isSuppressedByForget(db, identity.principal, { episodeId: parsed.episodeId })) {
      throw new PrivateMutationError(errorBodyV1("unauthorized", `episode ${parsed.episodeId} is forgotten`, "pre_dispatch"));
    }
  }
}

export function dispatchWikiDeclare(
  manager: MemoryManager,
  context: ServiceCallContext | undefined,
  input: AbmindMethodMap["private.wikiDeclare"]["input"],
): AbmindMethodMap["private.wikiDeclare"]["output"] {
  requireWikiIdentity(manager, context, input.identity, { write: true });
  try {
    return wikiStoreFor(input.identity.principal).declareTopic(input);
  } catch (err) {
    return wikiError(err);
  }
}

export function dispatchWikiRead(
  manager: MemoryManager,
  context: ServiceCallContext | undefined,
  input: AbmindMethodMap["private.wikiRead"]["input"],
): AbmindMethodMap["private.wikiRead"]["output"] {
  requireWikiIdentity(manager, context, input.identity);
  try {
    return wikiStoreFor(input.identity.principal).read(input, getMemoryDb(manager) ?? undefined);
  } catch (err) {
    return wikiError(err);
  }
}

export function dispatchWikiSearch(
  manager: MemoryManager,
  context: ServiceCallContext | undefined,
  input: AbmindMethodMap["private.wikiSearch"]["input"],
): AbmindMethodMap["private.wikiSearch"]["output"] {
  requireWikiIdentity(manager, context, input.identity);
  try {
    return wikiStoreFor(input.identity.principal).search(input, getMemoryDb(manager) ?? undefined);
  } catch (err) {
    return wikiError(err);
  }
}

export function dispatchWikiWrite(
  manager: MemoryManager,
  context: ServiceCallContext | undefined,
  input: AbmindMethodMap["private.wikiWrite"]["input"],
): AbmindMethodMap["private.wikiWrite"]["output"] {
  requireWikiIdentity(manager, context, input.identity, { write: true });
  try {
    return wikiStoreFor(input.identity.principal).write(input, (refs) => {
      validateWikiEpisodeRefs(manager, input.identity, refs);
    });
  } catch (err) {
    return wikiError(err);
  }
}

export function dispatchWikiPending(
  manager: MemoryManager,
  context: ServiceCallContext | undefined,
  input: AbmindMethodMap["private.wikiPending"]["input"],
): AbmindMethodMap["private.wikiPending"]["output"] {
  requireWikiIdentity(manager, context, input.identity, { localOnly: true });
  try {
    return wikiStoreFor(input.identity.principal).pending(input);
  } catch (err) {
    return wikiError(err);
  }
}

export function dispatchWikiApprove(
  manager: MemoryManager,
  context: ServiceCallContext | undefined,
  input: AbmindMethodMap["private.wikiApprove"]["input"],
): AbmindMethodMap["private.wikiApprove"]["output"] {
  requireWikiIdentity(manager, context, input.identity, { write: true, localOnly: true });
  try {
    return wikiStoreFor(input.identity.principal).approve(input, (refs) => {
      validateWikiEpisodeRefs(manager, input.identity, refs);
    });
  } catch (err) {
    return wikiError(err);
  }
}

// ── Typed handler table (#1885) ────────────────────────────────────────────
// The service dispatches through this table instead of a per-method switch.
// The method subset is declared explicitly: registry `domain` cannot define
// it, because system.* and private.lifecycle* handlers live in the ops
// module while the other private.* handlers live here. Coverage of all
// methods is asserted where the service composes both tables.
export type MemoryHandlerMethod =
  | "private.recall"
  | "private.instantStore"
  | "private.edit"
  | "private.reclassify"
  | "private.merge"
  | "private.cascadeDelete"
  | "private.rebuildFts"
  | "private.embed"
  | "private.findSealedSecrets"
  | "private.resolveSealedSecret"
  | "private.recordMessage"
  | "private.getRecentConversation"
  | "private.assembleSessionContext"
  | "private.getRuntimeStatus"
  | "private.getCoreKnowledge"
  | "private.modelContext"
  | "private.dreamQuestions.list"
  | "private.dreamQuestions.dismiss"
  | "private.actions.list"
  | "private.actions.dismiss"
  | "private.wikiDeclare"
  | "private.wikiRead"
  | "private.wikiSearch"
  | "private.wikiWrite"
  | "private.wikiPending"
  | "private.wikiApprove";

export const MEMORY_HANDLERS: {
  [K in MemoryHandlerMethod]: (
    deps: ServiceDispatchDeps,
    input: AbmindMethodMap[K]["input"],
  ) => Promise<AbmindMethodMap[K]["output"]> | AbmindMethodMap[K]["output"];
} = {
  "private.recall": (deps, input) => dispatchPrivateRecall(deps.manager, input, deps.context, deps.sessionState),
  "private.instantStore": (deps, input) => dispatchPrivateInstantStore(deps.manager, deps.context, input),
  "private.edit": (deps, input) => dispatchPrivateEdit(deps.manager, deps.context, input),
  "private.reclassify": (deps, input) => dispatchPrivateReclassify(deps.manager, deps.context, input),
  "private.merge": (deps, input) => dispatchPrivateMerge(deps.manager, deps.context, input),
  "private.cascadeDelete": (deps, input) => dispatchPrivateCascadeDelete(deps.manager, deps.context, input),
  "private.rebuildFts": (deps) => dispatchPrivateRebuildFts(deps.manager),
  "private.embed": (deps, input) => dispatchPrivateEmbed(deps.manager, input),
  "private.findSealedSecrets": (deps, input) => dispatchFindSealedSecrets(deps.manager, deps.context, input),
  "private.resolveSealedSecret": (deps, input) => dispatchResolveSealedSecret(deps.manager, deps.context, input),
  "private.recordMessage": (deps, input) => dispatchRecordMessage(deps.manager, input),
  "private.getRecentConversation": (deps, input) => dispatchGetRecentConversation(deps.manager, input),
  "private.assembleSessionContext": (deps, input) => dispatchAssembleSessionContext(deps.manager, input),
  "private.getRuntimeStatus": (deps, input) => dispatchGetRuntimeStatus(deps.manager, input),
  "private.getCoreKnowledge": (deps) => dispatchGetCoreKnowledge(deps.manager),
  "private.modelContext": (deps, input) => dispatchModelContext(deps.manager, input),
  "private.dreamQuestions.list": (deps, input) => dispatchDreamList(deps.manager, input),
  "private.dreamQuestions.dismiss": (deps, input) => dispatchDreamDismiss(deps.manager, input),
  "private.actions.list": (deps, input) => dispatchMemoryActionsList(deps.manager, input),
  "private.actions.dismiss": (deps, input) => dispatchMemoryActionsDismiss(deps.manager, input),
  "private.wikiDeclare": (deps, input) => dispatchWikiDeclare(deps.manager, deps.context, input),
  "private.wikiRead": (deps, input) => dispatchWikiRead(deps.manager, deps.context, input),
  "private.wikiSearch": (deps, input) => dispatchWikiSearch(deps.manager, deps.context, input),
  "private.wikiWrite": (deps, input) => dispatchWikiWrite(deps.manager, deps.context, input),
  "private.wikiPending": (deps, input) => dispatchWikiPending(deps.manager, deps.context, input),
  "private.wikiApprove": (deps, input) => dispatchWikiApprove(deps.manager, deps.context, input),
};

// Compile-time proof that the subset lists real methods (a typo fails here,
// not at the composition assertion in the service).
const _assertMemoryMethodsAreReal: Exclude<MemoryHandlerMethod, AbmindMethod> extends never ? true : never = true;
