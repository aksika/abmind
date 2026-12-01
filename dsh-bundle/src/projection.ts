/**
 * Durable per-session fold for replay safety: whether the session-start blocks
 * are still in the uncompacted transcript, and the owner-file version last
 * placed. A fork folds its inherited prefix too, so it inherits both.
 *
 * Captured turns need no fold: capture runs from live `turn/end` events, which
 * a resume or fork never replays, and its idempotency key is the dsh turn.
 */

import { z } from "zod";
import type { ContextFormed } from "@deepseek-ai/dsh-llm";
import type {} from "@deepseek-ai/dsh-compaction";
import type {} from "@deepseek-ai/dsh-session-projection";
import type { SessionEvent, SessionHeader, SessionLogOffset } from "@deepseek-ai/dsh-session";

export type MemoryPlacement = "start" | "recall" | "refresh" | "report";

declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap {
    "abmind-memory": {
      kind: "abmind-memory";
      phase: MemoryPlacement;
      version?: string;
    } & ContextFormed;
  }
}

export interface MemoryProjectionState {
  /** Whether the session-start blocks are still in uncompacted context. */
  startBlocksInContext: boolean;
  /** Owner-file version last placed, if any. */
  ownerVersion: string | null;
}

export const memoryProjectionDefinition = {
  key: "abmindMemory",
  stateVersion: 1,
  stateSchema: z.object({
    startBlocksInContext: z.boolean(),
    ownerVersion: z.string().nullable(),
  }),
  init: (_header: SessionHeader, _inheritedEventCount: SessionLogOffset): MemoryProjectionState => ({
    startBlocksInContext: false,
    ownerVersion: null,
  }),
  apply: (state: MemoryProjectionState, event: SessionEvent): MemoryProjectionState => {
    if (event.type === "compaction/end") {
      // A failed compaction replaced nothing.
      if (event.data.error !== undefined || !state.startBlocksInContext) return state;
      return { ...state, startBlocksInContext: false };
    }
    if (event.type !== "user/message") return state;
    const placed = event.data.source;
    if (placed.kind !== "abmind-memory") return state;
    if (placed.phase === "start") {
      return { startBlocksInContext: true, ownerVersion: placed.version ?? state.ownerVersion };
    }
    if (placed.phase === "refresh" && placed.version !== undefined) {
      return { ...state, ownerVersion: placed.version };
    }
    return state;
  },
} as const;
