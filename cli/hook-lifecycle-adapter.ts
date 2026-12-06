import type { MemoryManager } from "../src/memory-manager.js";
import type { AbmindClient } from "../src/abmind-client.js";
import { SleepDataAccess } from "../src/sleep-data-access.js";
import { requirePrimaryUserId } from "../src/user-utils.js";
import { hookSidecarKey } from "../src/mem-paths.js";
import { HostMemoryLifecycle } from "../src/host-integration/lifecycle.js";
import { resolveHookFormat } from "./hook-output.js";
import type { ExecutionIdentity, HostLifecycleOptions } from "../src/host-integration/types.js";
import { OWNED_RECALL_CONTRACT, OWNED_PROFILE_BOUNDS } from "../src/owned-recall-contract.js";
import type { OwnedRecallPacket } from "../src/owned-recall-contract.js";
import { getMemoryDb } from "../src/memory-manager.js";
import { CLI_HOOK_HOST } from "../src/abmind-protocol.js";

export interface HookAdapterContext {
  lifecycle?: HostMemoryLifecycle;
  client?: AbmindClient;
  identity: ExecutionIdentity;
  format: ReturnType<typeof resolveHookFormat>;
  recall(params: { query: string; limit?: number; maxChars?: number }): Promise<HookRecallOutcome>;
}

/** Hook recall outcome: the owner packet plus the text hosts inject.
 * Hosts deliver `context` verbatim; it is already owner-rendered. */
export interface HookRecallOutcome {
  count: number;
  context: string;
  packet: OwnedRecallPacket;
}

/** #1981 — a host-supplied session/turn pair overrides the legacy key. */
export interface HookSessionIdentity {
  readonly conversationId: string;
  readonly executionId: string;
}

/**
 * Host wrapper overhead reserved before requesting capacity: the hook
 * output envelope around the owner text. The owner packet accounts the
 * rest; hooks never clip owner text locally.
 */
const HOOK_WRAPPER_RESERVE_BYTES = 256;

/**
 * #1928 M4 — the common fast core owns planning, search, selection and
 * rendering. The hook supplies the verbatim turn and capacity; no token
 * preparation, compact-selection reconstruction, score floors, or local
 * clipping. The owner text travels intact.
 */
async function recallFastCore(
  recall: (params: { rawTurn: string; maxItems: number; maxOutputBytes: number }) => Promise<OwnedRecallPacket>,
  params: { query: string; limit?: number; maxChars?: number },
): Promise<HookRecallOutcome> {
  const maxChars = params.maxChars ?? 2000;
  const packet = await recall({
    rawTurn: params.query,
    // Host capacity never expands profile work: clamp to the fast ceiling.
    maxItems: Math.max(1, Math.min(params.limit ?? OWNED_PROFILE_BOUNDS.recall_fast.maxItems, OWNED_PROFILE_BOUNDS.recall_fast.maxItems)),
    maxOutputBytes: Math.max(64, Math.min(maxChars - HOOK_WRAPPER_RESERVE_BYTES, OWNED_PROFILE_BOUNDS.recall_fast.maxOutputBytes)),
  });
  return { count: packet.items.length, context: packet.text, packet };
}

function buildIdentity(userId: string, session: HookSessionIdentity): ExecutionIdentity {
  return {
    principalId: userId,
    conversationId: session.conversationId,
    executionId: session.executionId,
    // #1981 — `host` is the reserved CLI-hook marker the daemon owner-check
    // keys on. The primary owner (not the marker) is the automatic writer, so
    // the existing lifecycle writer allowlist still applies.
    host: CLI_HOOK_HOST,
    origin: "interactive",
    automaticWriteOwner: userId,
  };
}

export function buildHookAdapterContext(
  memory: MemoryManager,
  override?: HookSessionIdentity,
): HookAdapterContext | null {
  const db = getMemoryDb(memory);
  if (!db) return null;

  const sleepData = new SleepDataAccess(db);
  let userId: string;
  try { userId = sleepData.getPrimaryUserId(); }
  catch { return null; }

  const sessionKey = override?.conversationId ?? hookSidecarKey();
  const executionKey = override?.executionId ?? sessionKey;
  const format = resolveHookFormat();
  const identity = buildIdentity(userId, { conversationId: sessionKey, executionId: executionKey });

  const options: HostLifecycleOptions = {
    writerId: userId,
  };

  const lifecycle = new HostMemoryLifecycle(memory, options);

  return {
    lifecycle,
    identity,
    format,
    async recall(params: { query: string; limit?: number; maxChars?: number }) {
      return recallFastCore(
        ({ rawTurn, maxItems, maxOutputBytes }) =>
          memory.recall({
            contract: OWNED_RECALL_CONTRACT,
            profile: "recall_fast",
            intent: "automatic",
            identity: {
              principal: identity.principalId,
              conversation: identity.conversationId,
              execution: identity.executionId,
              host: CLI_HOOK_HOST,
            },
            rawTurn,
            capacity: { maxItems, maxOutputBytes },
          }),
        params,
      );
    },
  };
}

export function buildHookClientContext(
  client: AbmindClient,
  override?: HookSessionIdentity,
): HookAdapterContext | null {
  const userId = requirePrimaryUserId();
  const sessionKey = override?.conversationId ?? hookSidecarKey();
  const executionKey = override?.executionId ?? sessionKey;
  const format = resolveHookFormat();
  const identity = buildIdentity(userId, { conversationId: sessionKey, executionId: executionKey });

  return {
    client,
    identity,
    format,
    async recall(params: { query: string; limit?: number; maxChars?: number }) {
      return recallFastCore(
        ({ rawTurn, maxItems, maxOutputBytes }) =>
          client.privateMemory.recall({
            contract: OWNED_RECALL_CONTRACT,
            profile: "recall_fast",
            intent: "automatic",
            identity: {
              principal: identity.principalId,
              conversation: identity.conversationId,
              execution: identity.executionId,
              host: CLI_HOOK_HOST,
            },
            rawTurn,
            capacity: { maxItems, maxOutputBytes },
          }),
        params,
      );
    },
  };
}
