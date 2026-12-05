/**
 * Per-session policy: origin, purpose, memory visibility, and deterministic
 * execution identity. Classification reads the IM session record, never the
 * dsh session-id shape.
 */

import type { Agent } from "@deepseek-ai/dsh-agent";
import type { Session, UserMessage } from "@deepseek-ai/dsh-session";
import type { ExecutionIdentity, SessionPurpose } from "abmind";
import { buildHostIdentity, hostOperationKey } from "abmind";
import type { Config } from "./config.js";
import { isBundleMessage } from "./placement.js";
import { extractTextContent } from "./text.js";

export type SessionClass = "owner" | "im-direct" | "im-shared" | "subagent" | "maintenance";

export interface SessionPolicy {
  readonly class: SessionClass;
  readonly purpose: SessionPurpose;
  /** Whether persona and session-start blocks are placed. */
  readonly injectSessionStart: boolean;
  /** Whether automatic per-turn recall runs. */
  readonly automaticRecall: boolean;
  /** Whether completed turns are captured. */
  readonly capture: boolean;
}

/** The slice of the dsh IM service (`ctx.im`) classification reads. */
export interface ImLookupLike {
  readonly sessions: {
    get(id: string): { readonly key?: unknown; readonly bindings?: readonly { readonly chat?: unknown }[] } | undefined;
  };
  chat(key: string): { readonly ref?: { readonly type?: unknown } } | undefined;
}

const OWNER_POLICY: SessionPolicy = {
  class: "owner",
  purpose: "work",
  injectSessionStart: true,
  automaticRecall: true,
  capture: true,
};

const IM_DIRECT_POLICY: SessionPolicy = { ...OWNER_POLICY, class: "im-direct", purpose: "conversation" };

const NO_MEMORY = { injectSessionStart: false, automaticRecall: false, capture: false } as const;

const IM_SHARED_POLICY: SessionPolicy = { class: "im-shared", purpose: "conversation", ...NO_MEMORY };
const SUBAGENT_POLICY: SessionPolicy = { class: "subagent", purpose: "work", ...NO_MEMORY };
const MAINTENANCE_POLICY: SessionPolicy = { class: "maintenance", purpose: "work", ...NO_MEMORY };

export function classifySession(
  session: Session,
  config: Config,
  im: ImLookupLike | undefined,
  maintenanceSessionIds: ReadonlySet<string>,
): SessionPolicy {
  if (maintenanceSessionIds.has(session.id)) return MAINTENANCE_POLICY;
  if (session.header.origin === "subagent") return withPurpose(SUBAGENT_POLICY, config, session);
  const record = im?.sessions.get(session.id);
  if (im !== undefined && record !== undefined) return withPurpose(classifyIm(record, im), config, session);
  return withPurpose(OWNER_POLICY, config, session);
}

/**
 * Only a `conversation:` session bound exclusively to direct chats is the
 * owner's conversation. Group and topic chats carry other people's messages,
 * so a session bound to any of them (or to an unknown chat) gets no memory.
 */
function classifyIm(
  record: { readonly key?: unknown; readonly bindings?: readonly { readonly chat?: unknown }[] },
  im: ImLookupLike,
): SessionPolicy {
  const key = typeof record.key === "string" ? record.key : "";
  if (key.startsWith("task:") || key.startsWith("oneshot:")) return SUBAGENT_POLICY;
  if (!key.startsWith("conversation:")) return IM_SHARED_POLICY;
  const bindings = record.bindings ?? [];
  const direct = bindings.length > 0 && bindings.every(binding =>
    typeof binding.chat === "string" && im.chat(binding.chat)?.ref?.type === "direct");
  return direct ? IM_DIRECT_POLICY : IM_SHARED_POLICY;
}

function withPurpose(policy: SessionPolicy, config: Config, session: Session): SessionPolicy {
  if (policy.class === "im-shared") return policy;
  const preset = session.header.agentPreset;
  const cwd = session.header.cwd;
  const purpose = (preset !== undefined ? config.purposeByPreset?.[preset] : undefined)
    ?? (cwd !== undefined ? config.purposeByWorkspace?.[cwd] : undefined)
    ?? config.purpose
    ?? policy.purpose;
  return purpose === policy.purpose ? policy : { ...policy, purpose };
}

/** Sessions that see the owner's memory tools, skill and commands. */
export function isOwnerSession(policy: SessionPolicy): boolean {
  return policy.class === "owner" || policy.class === "im-direct";
}

/** Memory tools hidden from a session. The maintenance session instead gets
 * a per-step allow list (sleep.ts). */
export function memoryToolDenies(policy: SessionPolicy, remote: boolean): string[] {
  switch (policy.class) {
    case "im-shared":
      return ["memory_recall", "memory_store", "memory_correct", "secret_find", "secret_exec",
        "wiki_declare", "wiki_read", "wiki_search", "wiki_write"];
    case "subagent":
      return ["memory_store", "memory_correct", "secret_find", "secret_exec", "wiki_declare", "wiki_write"];
    case "maintenance":
      return [];
    case "owner":
    case "im-direct":
      // secret_find refuses remotely (#1968), so its executor is not offered.
      return remote ? ["secret_exec"] : [];
  }
}

/** Turn-level origin. A schedule-sourced turn in an owner session is `cron`,
 * so the owner-side main-origin gates (class-3 stores, sealed secrets) close. */
export function originForTurn(policy: SessionPolicy, scheduled: boolean): string {
  if (policy.class === "maintenance") return "maintenance";
  if (policy.class === "subagent") return "subagent";
  if (scheduled) return "cron";
  return "main";
}

export type TurnKind = "user" | "scheduled" | "synthetic";

export interface StepInput {
  readonly kind: TurnKind;
  /** The input text, verbatim. */
  readonly prompt: string;
  /** Position of the first input message; placements go right before it. */
  readonly index: number;
}

/** A message's producer kind. Kinds are merge-extensible; reading the wire
 * string keeps the IM and schedule producers out of this bundle's type graph. */
function kindOf(message: UserMessage): string {
  return message.source.kind;
}

/** Owner text: typed input (`user`) and IM deliveries (`im`). */
export function isOwnerInput(message: UserMessage): boolean {
  const kind = kindOf(message);
  return kind === "user" || kind === "im";
}

function isRelay(message: UserMessage): boolean {
  return !isBundleMessage(message) && "form" in message.source && message.source.form === "relay";
}

/**
 * The step's turn input. Owner text is input at any step, which covers
 * steering. A schedule delivery or another agent's relay is input only when it
 * opens the turn; one joining a running turn, like every other user-role
 * message (runtime-context snapshots, reminders, tool contexts, this bundle's
 * placements), is harness context and never a recall prompt.
 */
export function stepInput(messages: readonly UserMessage[], openingStep: boolean): StepInput | null {
  const pick = (kind: TurnKind, match: (message: UserMessage) => boolean): StepInput | null => {
    const index = messages.findIndex(match);
    if (index === -1) return null;
    const prompt = messages.filter(match)
      .map(message => extractTextContent(message.content))
      .filter(text => text.trim() !== "")
      .join("\n\n");
    return { kind, prompt, index };
  };
  const owner = pick("user", isOwnerInput);
  if (owner !== null || !openingStep) return owner;
  return pick("scheduled", message => kindOf(message) === "schedule") ?? pick("synthetic", isRelay);
}

export function buildIdentity(input: {
  principalId: string;
  sessionId: string;
  turn: number;
  origin: string;
  purpose: SessionPurpose;
}): ExecutionIdentity {
  // dsh never clears a session in place (forks and IM resets get new ids), so
  // session id plus turn number is a stable execution id and generation stays unset.
  return buildHostIdentity({
    host: "dsh",
    principalId: input.principalId,
    conversationId: input.sessionId,
    executionId: `dsh:${input.sessionId}:turn:${input.turn}`,
    origin: input.origin,
    purpose: input.purpose,
  });
}

export function completeTurnKey(sessionId: string, turn: number): string {
  return hostOperationKey(`dsh:${sessionId}:turn:${turn}`, "complete");
}

/** The session's current (or last) turn number, from its durable log. */
export function turnOf(agent: Agent): number {
  const events = agent.session.snapshotEvents();
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event?.type === "turn/start") return event.data.turn;
  }
  return 0;
}
