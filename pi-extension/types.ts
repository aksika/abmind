/**
 * Public seam for the Pi extension. The embedding host (plain Pi has no seam)
 * supplies per-session identity and per-turn facts; abmind returns text and
 * the extension places it. Memory behavior stays behind the lifecycle entry
 * points.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { OwnedRecallPacket } from "../src/owned-recall-contract.js";
import type { SessionPurpose, TurnKind } from "../src/host-integration/types.js";
import type { ServeSleepPromptResult, ServeSleepRequest } from "../src/sleep-service/serve-sleep.js";

export interface PiHostSessionContext {
  /** The single abmind principal this session acts for. */
  readonly principalId: string;
  /** Stable conversation id; defaults to Pi's session id. */
  readonly conversationId?: string;
  /** Session generation; bumped by the host on reset/switch. Defaults to 0. */
  readonly generation?: number;
  /** Storage purpose. Defaults to work, as the hook matrix specifies. */
  readonly purpose?: SessionPurpose;
  /** Turn origin. Defaults to main. */
  readonly origin?: string;
  /** Whether this session loads memory hooks and tools. Defaults to true. */
  readonly memory?: boolean;
  /** Whether this session may hold the sleep lease. Defaults to true. */
  readonly serveSleep?: boolean;
  /** Transform the abmind persona before the host places it. */
  readonly personaTransform?: (text: string) => string;
}

export interface PiHostTurnContext {
  /** Genuine user turn, scheduled announcement, or synthetic relay. */
  readonly kind: TurnKind;
  /** Raw inbound text to capture, before any host-added context. */
  readonly prompt: string;
  /** Configured automatic-write owner for this turn. Defaults to the
   *  session principal when absent. The host may keep a different principal
   *  as the message author (for example the individual chat participant). */
  readonly owner?: string;
  /** Text to archive when it differs from the live prompt (for example a
   *  scheduled announcement's historical form). Defaults to `prompt`. */
  readonly captureText?: string;
  /** Whether this particular turn may recall and capture. The session flag
   *  decides whether the extension is loaded; this flag keeps group and guest
   *  turns out of the owner conversation without disabling later turns. */
  readonly memory?: boolean;
  /** Receives the recall packet for answer-evidence tracking. */
  readonly recallObserver?: (packet: OwnedRecallPacket) => void;
}

export interface PiHostContextProvider {
  session(ctx: ExtensionContext): PiHostSessionContext;
  turn?(ctx: ExtensionContext, event: { messageType: "user" | "custom"; prompt?: string }): PiHostTurnContext;
}

/** The host's model runner for one sleep completion. */
export type PiSleepRunner = (request: ServeSleepRequest) => Promise<ServeSleepPromptResult>;

export interface PiSleepEvent {
  type: "lease_opened" | "waiting_for_lease" | "lease_lost" | "request" | "completed" | "failed" | "stopped";
  runId?: string;
  stepId?: string;
  reason?: string;
}

export interface AbmindPiOptions {
  readonly host?: PiHostContextProvider;
  /** Default when the host provider does not set one. */
  readonly principalId?: string;
  readonly clientProfile?: string;
  readonly rpcTimeoutMs?: number;
  readonly sessionContextMaxChars?: number;
  /** Host-supplied model runner; without it this session does not serve sleep. */
  readonly sleepRunner?: PiSleepRunner;
  /** Receives served-run lifecycle for host progress/cards. */
  readonly onSleepEvent?: (event: PiSleepEvent) => void;
  /** Receives each successful explicit memory_recall packet so the host can
   *  keep answer-support evidence for that execution. */
  readonly onRecallDelivered?: (packet: OwnedRecallPacket) => void;
  /** An already-connected client owned by the embedding host. When absent the
   * extension opens and closes its own lazy local client. */
  readonly client?: import("../src/abmind-client.js").AbmindClient;
  /** Late-bound client getter for hosts whose daemon connection may compose
   *  after the first extension session. Returns null while unavailable. */
  readonly getClient?: () => import("../src/abmind-client.js").AbmindClient | null;
  /** True when the host client is a signed remote transport. */
  readonly remote?: boolean;
}
