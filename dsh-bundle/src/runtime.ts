/**
 * The dsh seam map. Each dsh lifecycle boundary is translated into one
 * abmind entry point; placement and policy live here, memory behavior lives
 * in the daemon.
 */

import type { Context } from "@deepseek-ai/cordis";
import type { Agent, PreStepDecision } from "@deepseek-ai/dsh-agent";
import type { Session, SessionEvent, UserMessage } from "@deepseek-ai/dsh-session";
import type {} from "@deepseek-ai/dsh-compaction";
import type {} from "@deepseek-ai/dsh-system-prompt";
import type {} from "@deepseek-ai/dsh-session-projection";
import type { ProjectionHandle } from "@deepseek-ai/dsh-session-projection";
import type { ExecutionIdentity } from "abmind";
import {
  buildIdentity,
  classifySession,
  completeTurnKey,
  isOwnerInput,
  isOwnerSession,
  memoryToolDenies,
  originForTurn,
  stepInput,
  turnOf,
} from "./session-policy.js";
import type { ImLookupLike, SessionPolicy, StepInput } from "./session-policy.js";
import type { AbmindConnection, ConnectionLogger } from "abmind";
import {
  placedVersion,
  recallCapacity,
  recallMessage,
  refreshMessage,
  startMessage,
} from "./placement.js";
import { memoryProjectionDefinition } from "./projection.js";
import type { MemoryProjectionState } from "./projection.js";
import { registerMemorySkill } from "./skill.js";
import type { ResolvedConfig } from "./config.js";
import { extractTextContent } from "./text.js";

/** dsh's default automatic-compaction threshold (compaction-basic thresholdRatio). */
const COMPACTION_PRESSURE_RATIO = 0.8;

interface TurnText {
  readonly user: string[];
  readonly assistant: string[];
  /** #1980: the turn facts reported on completion, never guessed there. */
  kind?: "user" | "scheduled" | "synthetic";
  origin?: string;
}

interface SessionRuntime {
  readonly agent: Agent;
  readonly policy: SessionPolicy;
  /** Visible text of turns that have not ended yet. */
  readonly turns: Map<number, TurnText>;
  /** Why session-start blocks are still owed (the creation source, or
   * `compact`); null once the daemon answered. */
  pendingStart: string | null;
  personaPlaced: boolean;
  currentTurn: number;
  lastActiveAt: number;
  /** The current turn, when its opening input was schedule-sourced. */
  scheduledTurn: number | null;
}

type StartOutcome =
  | { readonly kind: "unavailable" }
  | { readonly kind: "settled"; readonly message: UserMessage | null };

export interface RuntimeDeps {
  readonly ctx: Context;
  readonly config: ResolvedConfig;
  readonly connection: AbmindConnection;
  readonly logger: ConnectionLogger;
  /** The IM service, read when a session is classified: it may load after this bundle. */
  readonly im: () => ImLookupLike | undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class BundleRuntime {
  private readonly deps: RuntimeDeps;
  private projectionHandle: ProjectionHandle<MemoryProjectionState> | null = null;
  private readonly sessions = new Map<string, SessionRuntime>();
  private readonly maintenanceIds = new Set<string>();
  /** Captures still in flight; dispose waits for them (each is RPC-bounded). */
  private readonly captures = new Set<Promise<void>>();

  constructor(deps: RuntimeDeps) {
    this.deps = deps;
  }

  async install(): Promise<void> {
    this.projectionHandle = await this.deps.ctx.sessionProjections.register(memoryProjectionDefinition);
    this.deps.ctx.on("agent/created", async ({ agent, source }) => {
      await this.onAgentCreated(agent, source);
      return undefined;
    });
    this.deps.ctx.on("agent/pre-step", (payload, next) => this.onPreStep(payload, next));
    this.deps.ctx.on("agent/disposed", ({ agent }) => {
      this.sessions.delete(agent.session.id);
    });
    this.deps.ctx.on("session/event", (session, event) => this.onSessionEvent(session, event));
  }

  /** Wait for in-flight captures: a dsh exit right after a turn (headless)
   * must not cut off that turn's capture. */
  async drain(): Promise<void> {
    await Promise.all([...this.captures]);
  }

  /** Mark a session as the bundle's maintenance session before it is created. */
  markMaintenance(sessionId: string): void {
    this.maintenanceIds.add(sessionId);
  }

  forgetMaintenance(sessionId: string): void {
    this.maintenanceIds.delete(sessionId);
  }

  policyFor(agent: Agent): SessionPolicy {
    return this.sessions.get(agent.session.id)?.policy
      ?? classifySession(agent.session, this.deps.config, this.deps.im(), this.maintenanceIds);
  }

  /** Policy and identity of a tool call in `agent`'s current turn. */
  identityFor(agent: Agent): { policy: SessionPolicy; identity: ExecutionIdentity; turnKind?: TurnText["kind"] } {
    const policy = this.policyFor(agent);
    const turn = turnOf(agent);
    const runtime = this.sessions.get(agent.session.id);
    const scheduled = runtime?.scheduledTurn === turn;
    return {
      policy,
      identity: this.identity(agent, policy, turn, originForTurn(policy, scheduled)),
      turnKind: runtime?.turns.get(turn)?.kind,
    };
  }

  /** Identity of an operator command: the owner acting outside any model turn. */
  commandIdentity(agent: Agent): ExecutionIdentity {
    return this.identity(agent, this.policyFor(agent), turnOf(agent), "main");
  }

  /**
   * The sleep report target: the most recently active owner session that is
   * not an IM chat, because IM users see only published replies.
   */
  reportTarget(): Agent | null {
    let selected: SessionRuntime | null = null;
    for (const runtime of this.sessions.values()) {
      if (runtime.policy.class !== "owner") continue;
      if (selected === null || runtime.lastActiveAt > selected.lastActiveAt) selected = runtime;
    }
    return selected?.agent ?? null;
  }

  private identity(agent: Agent, policy: SessionPolicy, turn: number, origin: string): ExecutionIdentity {
    return buildIdentity({
      principalId: this.deps.config.principalId,
      sessionId: agent.session.id,
      turn,
      origin,
      purpose: policy.purpose,
    });
  }

  private projectionState(session: Session): MemoryProjectionState {
    return this.projectionHandle?.stateOf(session) ?? { startBlocksInContext: false, ownerVersion: null };
  }

  private fail(what: string, error: unknown): void {
    this.deps.logger.warn(`${what}: ${errorMessage(error)}`);
    this.deps.connection.drop(error);
  }

  private async onAgentCreated(agent: Agent, source: string): Promise<void> {
    const policy = classifySession(agent.session, this.deps.config, this.deps.im(), this.maintenanceIds);
    const runtime: SessionRuntime = {
      agent,
      policy,
      turns: new Map(),
      pendingStart: policy.injectSessionStart ? source : null,
      personaPlaced: false,
      currentTurn: turnOf(agent),
      lastActiveAt: Date.now(),
      scheduledTurn: null,
    };
    this.sessions.set(agent.session.id, runtime);

    // Agent-scoped registrations unwind with the agent.
    const deny = memoryToolDenies(policy, this.deps.connection.remote);
    if (deny.length > 0) agent.ctx.tools.restrict({ deny });
    if (isOwnerSession(policy)) registerMemorySkill(agent.ctx);

    if (runtime.pendingStart === null) return;
    // Awaited: dsh holds queued input until agent/created listeners finish, so
    // the persona and the start blocks reach the session's first step.
    const start = await this.fetchStart(runtime, runtime.pendingStart);
    if (start.kind === "unavailable") return;
    runtime.pendingStart = null;
    if (start.message !== null) agent.inject(start.message);
  }

  /**
   * Ask abmind for the session-start blocks. The persona goes to the system
   * prompt; the other blocks come back as a message unless the uncompacted
   * transcript (including a fork's inherited prefix) still holds them.
   */
  private async fetchStart(runtime: SessionRuntime, reason: string): Promise<StartOutcome> {
    const { agent } = runtime;
    const connected = await this.deps.connection.get(this.deps.logger);
    if (connected === null) {
      this.deps.logger.warn(`memory session start skipped for ${agent.session.id}: daemon unavailable`);
      return { kind: "unavailable" };
    }
    let result: Awaited<ReturnType<typeof connected.client.lifecycle.startSession>>;
    try {
      result = await this.deps.connection.call(connected.client.lifecycle.startSession({
        identity: this.identity(agent, runtime.policy, turnOf(agent), "main"),
        maxChars: this.deps.config.sessionContextMaxChars,
        fullContext: true,
        reason,
      }), "memory session start");
    } catch (error: unknown) {
      this.fail(`memory session start failed for ${agent.session.id}`, error);
      return { kind: "unavailable" };
    }
    if (!result.ok || result.blocks === undefined) {
      // The daemon answered: a refusal is reported once, not retried every step.
      const reasons = result.diagnostics.map(diagnostic => diagnostic.message).join("; ");
      this.deps.logger.warn(`memory session start refused for ${agent.session.id}: ${reasons || "no blocks"}`);
      return { kind: "settled", message: null };
    }
    this.placePersona(runtime, result.blocks.persona);
    if (this.projectionState(agent.session).startBlocksInContext) return { kind: "settled", message: null };
    return { kind: "settled", message: startMessage(result.blocks) };
  }

  private placePersona(runtime: SessionRuntime, persona: string): void {
    if (runtime.personaPlaced || persona.trim() === "") return;
    // Owner text verbatim: no prompt-variable interpolation.
    runtime.agent.ctx.systemPrompt.section({ name: "abmind:persona", order: 1, text: persona, interpolate: false });
    runtime.personaPlaced = true;
  }

  private async onPreStep(
    payload: { agent: Agent; turn: number; step: number; signal: AbortSignal },
    next: () => Promise<PreStepDecision>,
  ): Promise<PreStepDecision> {
    const decision = await next();
    if (decision.kind !== "enter" || payload.signal.aborted) return decision;
    const runtime = this.sessions.get(payload.agent.session.id);
    if (runtime === undefined || (!runtime.policy.injectSessionStart && !runtime.policy.automaticRecall)) return decision;
    // An empty opening step closes its turn without a model call; placing
    // context there would start one.
    if (payload.step === 1 && decision.messages.length === 0) return decision;
    try {
      const messages = await this.placeForStep(runtime, payload.turn, payload.step === 1, decision.messages);
      return messages === decision.messages ? decision : { ...decision, messages };
    } catch (error: unknown) {
      // Memory adaptation never fails a dsh turn; the step proceeds without it.
      this.deps.logger.warn(`memory pre-step skipped for ${payload.agent.session.id}: ${errorMessage(error)}`);
      return decision;
    }
  }

  /**
   * Owed start blocks (after a compaction, or a daemon that was down at
   * creation), then the post-sleep refresh and recall, all as new messages
   * right before the step's input. Earlier messages are never mutated.
   */
  private async placeForStep(
    runtime: SessionRuntime,
    turn: number,
    openingStep: boolean,
    messages: UserMessage[],
  ): Promise<UserMessage[]> {
    const placed: UserMessage[] = [];
    if (runtime.pendingStart !== null) {
      const start = await this.fetchStart(runtime, runtime.pendingStart);
      if (start.kind === "settled") {
        runtime.pendingStart = null;
        if (start.message !== null) placed.push(start.message);
      }
    }
    const input = stepInput(messages, openingStep);
    if (input !== null) {
      runtime.lastActiveAt = Date.now();
      if (openingStep) runtime.scheduledTurn = input.kind === "scheduled" ? turn : null;
      const entry = this.turnText(runtime, turn);
      entry.kind = input.kind;
      entry.origin = originForTurn(runtime.policy, input.kind === "scheduled");
      placed.push(...await this.recall(runtime, turn, input, [...messages, ...placed]));
    }
    if (placed.length === 0) return messages;
    const at = input?.index ?? messages.length;
    return [...messages.slice(0, at), ...placed, ...messages.slice(at)];
  }

  private async recall(runtime: SessionRuntime, turn: number, input: StepInput, pending: readonly UserMessage[]): Promise<UserMessage[]> {
    const { agent } = runtime;
    if (!runtime.policy.automaticRecall || input.prompt.trim() === "") return [];
    if (this.overCompactionPressure(agent.session)) return [];
    const connected = await this.deps.connection.get(this.deps.logger);
    if (connected === null) {
      this.deps.logger.warn(`memory recall skipped for ${agent.session.id}: daemon unavailable`);
      return [];
    }
    // MEMORY_TEST suppresses automatic recall host-side; explicit recall stays.
    if (connected.memoryTest) return [];
    // The newest owner-file version this session holds: one placed in this
    // step, else the last one the transcript recorded (#1968 contextVersion).
    const contextVersion = pending.map(placedVersion).filter(version => version !== undefined).at(-1)
      ?? this.projectionState(agent.session).ownerVersion
      ?? undefined;
    let prepared: Awaited<ReturnType<typeof connected.client.lifecycle.prepareTurn>>;
    try {
      prepared = await this.deps.connection.call(connected.client.lifecycle.prepareTurn({
        identity: this.identity(agent, runtime.policy, turn, originForTurn(runtime.policy, input.kind === "scheduled")),
        prompt: input.prompt,
        turn: { kind: input.kind },
        capacity: recallCapacity(),
        ...(contextVersion !== undefined ? { contextVersion } : {}),
      }), "memory recall");
    } catch (error: unknown) {
      this.fail(`memory recall failed for ${agent.session.id}`, error);
      return [];
    }
    const placed: UserMessage[] = [];
    const refresh = prepared.refresh !== undefined ? refreshMessage(prepared.refresh) : null;
    if (refresh !== null) placed.push(refresh);
    const recalled = recallMessage(prepared.packet.text);
    if (recalled !== null) placed.push(recalled);
    return placed;
  }

  private onSessionEvent(session: Session, event: SessionEvent): void {
    const runtime = this.sessions.get(session.id);
    if (runtime === undefined) return;
    switch (event.type) {
      case "turn/start":
        runtime.currentTurn = event.data.turn;
        return;
      case "compaction/end":
        // The next step places fresh start blocks; the persona section stays.
        if (runtime.policy.injectSessionStart && event.data.error === undefined) runtime.pendingStart = "compact";
        return;
      case "user/message": {
        // Only owner text is captured: never this bundle's placements, runtime
        // context, reminders or other host scaffolding.
        if (!runtime.policy.capture || !isOwnerInput(event.data)) return;
        const text = extractTextContent(event.data.content);
        if (text.trim() !== "") this.turnText(runtime, runtime.currentTurn).user.push(text);
        return;
      }
      case "assistant/message": {
        if (!runtime.policy.capture) return;
        // Visible text only; reasoning and tool calls are other block types.
        const text = extractTextContent(event.data.message.content);
        if (text.trim() !== "") this.turnText(runtime, event.data.turn).assistant.push(text);
        return;
      }
      case "turn/end": {
        const turn = event.data.turn;
        const entry = runtime.turns.get(turn);
        runtime.turns.delete(turn);
        // No owner text: a turn of only bundle messages, a schedule-sourced or
        // a relayed turn. None of them is captured.
        if (entry === undefined || entry.user.length === 0 || runtime.scheduledTurn === turn) return;
        // capture() reports its own failures and never rejects.
        const capture = this.capture(runtime, turn, entry).finally(() => this.captures.delete(capture));
        this.captures.add(capture);
        return;
      }
      default:
        return;
    }
  }

  private turnText(runtime: SessionRuntime, turn: number): TurnText {
    let entry = runtime.turns.get(turn);
    if (entry === undefined) {
      entry = { user: [], assistant: [] };
      runtime.turns.set(turn, entry);
    }
    return entry;
  }

  private async capture(runtime: SessionRuntime, turn: number, entry: TurnText): Promise<void> {
    const { agent } = runtime;
    const connected = await this.deps.connection.get(this.deps.logger);
    if (connected === null) {
      this.deps.logger.warn(`memory capture skipped for ${agent.session.id} turn ${turn}: daemon unavailable`);
      return;
    }
    try {
      const origin = entry.origin ?? originForTurn(runtime.policy, false);
      const result = await this.deps.connection.call(connected.client.lifecycle.completeTurn({
        identity: this.identity(agent, runtime.policy, turn, origin),
        purpose: runtime.policy.purpose,
        turn: { kind: entry.kind ?? "user" },
        user: { content: entry.user.join("\n\n") },
        ...(entry.assistant.length > 0 ? { assistant: { content: entry.assistant.join("\n\n") } } : {}),
      }, completeTurnKey(agent.session.id, turn)), "memory capture");
      if (result.status === "failed") {
        this.deps.logger.warn(`memory capture failed for ${agent.session.id} turn ${turn}: ${result.diagnostic.message}`);
      } else {
        for (const diagnostic of result.diagnostics ?? []) this.deps.logger.warn(diagnostic.message);
      }
    } catch (error: unknown) {
      this.fail(`memory capture failed for ${agent.session.id} turn ${turn}`, error);
    }
  }

  private overCompactionPressure(session: Session): boolean {
    // tokenMeter is optional; without it there is no budget signal to honor.
    const meter: unknown = this.deps.ctx.get("tokenMeter");
    if (typeof meter !== "object" || meter === null || !("contextPressure" in meter) || typeof meter.contextPressure !== "function") {
      return false;
    }
    const pressure = (meter.contextPressure as (subject: Session) => { pressureTokens?: number; contextWindow?: number })(session);
    if (pressure.pressureTokens === undefined || pressure.contextWindow === undefined) return false;
    return pressure.pressureTokens >= pressure.contextWindow * COMPACTION_PRESSURE_RATIO;
  }
}
