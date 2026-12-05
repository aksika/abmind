/**
 * abmind memory for the Pi coding agent (and every host that embeds it).
 *
 * One in-process extension: Pi lifecycle hooks map to abmind's universal host
 * entry points, the shared tools are registered natively, and the extension
 * holds the sleep lease for its lifetime when the host supplies a model
 * runner. Memory behavior stays in abmind behind those entry points.
 *
 * Plain Pi uses the defaults in the hook matrix: work purpose, main origin,
 * genuine user turns. abtars supplies the per-session/per-turn host seam.
 */

import type {
  AgentSettledEvent,
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  ContextEvent,
  ExtensionAPI,
  ExtensionContext,
  SessionBeforeCompactEvent,
  SessionCompactEvent,
  SessionShutdownEvent,
  SessionStartEvent,
  ToolResultEvent,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import type {
  AbmindClient,
} from "../src/abmind-client.js";
import type {
  ExecutionIdentity,
  SessionPurpose,
  ToolSummary,
  TurnKind,
} from "../src/host-integration/types.js";
import type { StartSessionResult } from "../src/host-integration/types.js";
import type { OwnedRecallPacket } from "../src/owned-recall-contract.js";
import {
  buildHostIdentity,
  ContextVersionHolder,
  hostOperationKey,
} from "../src/host-integration/adapters.js";
import { AbmindConnection } from "../src/host-integration/connection.js";
import { SecretHandleStore } from "../src/host-integration/shared-tools.js";
import type { AbmindPiOptions, PiHostSessionContext, PiHostTurnContext } from "./types.js";
import { registerSharedTools } from "./tools.js";
import { ConfidentialScrubber, messageText } from "./scrub.js";
import { PiSleepProvider } from "./sleep.js";

const DEFAULT_RPC_TIMEOUT_MS = 10_000;
const SESSION_END_TIMEOUT_MS = 2_000;
const DEFAULT_SESSION_CONTEXT_MAX_CHARS = 60_000;
const TAG = "abmind-pi";

interface SessionState {
  readonly sessionId: string;
  readonly principalId: string;
  /** Automatic-write owner for lifecycle capture; the principal stays the
   *  message author when a host delegates on behalf of its owner. */
  owner: string;
  readonly conversationId: string;
  readonly generation: number;
  readonly purpose: SessionPurpose;
  /** Host default origin; scheduled turns temporarily use `cron`. */
  readonly baseOrigin: string;
  origin: string;
  readonly memory: boolean;
  readonly serveSleep: boolean;
  readonly personaTransform?: (text: string) => string;
  readonly scrubber: ConfidentialScrubber;
  started: boolean;
  startReason: string;
  personaPlaced: boolean;
  pendingBlocks: string[];
  pendingPersona?: string;
  turn: number;
  turnKind: TurnKind;
  /** Per-turn memory admission; a group or guest turn can be off while the
   *  session itself remains memory-enabled for later owner turns. */
  turnMemory: boolean;
  userText: string;
  assistantText: string;
  tools: ToolSummary[];
  executionId: string;
  recallObserver?: (packet: import("../src/index.js").OwnedRecallPacket) => void;
}

function warn(message: string): void {
  try {
    process.stderr.write(`${TAG}: ${message}\n`);
  } catch {
    // A closed stderr must never fail a Pi turn.
  }
}

function defaultPrincipal(): string {
  return process.env["ABMIND_PRINCIPAL_ID"]?.trim() || "owner";
}

function identityFor(state: SessionState, turn: number, origin: string): ExecutionIdentity {
  const executionId = `pi:${state.conversationId}:g${state.generation}:turn:${turn}`;
  const identity = buildHostIdentity({
    host: "pi",
    principalId: state.principalId,
    conversationId: state.conversationId,
    executionId,
    origin,
    purpose: state.purpose,
    generation: state.generation,
  });
  // The host may delegate the automatic write to its configured owner while
  // the identity principal remains the message author. The daemon accepts
  // this only for callers that hold private delegation.
  return { ...identity, automaticWriteOwner: state.owner };
}

function joinBlocks(parts: readonly string[]): string {
  return parts.map(part => part.trim()).filter(part => part.length > 0).join("\n\n");
}

function startBody(blocks: NonNullable<Extract<StartSessionResult, { ok: true }>["blocks"]>): string {
  return joinBlocks([
    blocks.profile,
    blocks.notes,
    blocks.coreFacts,
    blocks.recall,
    blocks.wakeUp,
  ]);
}

function toolSummary(toolName: string, isError: boolean, content: readonly unknown[]): ToolSummary | null {
  const text = content
    .filter((block): block is { type: "text"; text: string } => (
      typeof block === "object"
      && block !== null
      && (block as { type?: unknown }).type === "text"
      && typeof (block as { text?: unknown }).text === "string"
    ))
    .map(block => block.text)
    .join("\n")
    .trim();
  if (text === "") return null;
  return {
    tool: toolName,
    outcome: text.slice(0, 1024),
    status: isError ? "error" : "ok",
  };
}

export function createAbmindPiExtension(options: AbmindPiOptions = {}): (pi: ExtensionAPI) => void {
  const connectionHolder = new AbmindConnectionHolder(options);
  const contextVersions = new ContextVersionHolder();
  const states = new Map<string, SessionState>();
  const secretStore = new SecretHandleStore();
  const sleep = new PiSleepProvider(options.sleepRunner, warn, options.onSleepEvent);

  function stateFor(ctx: ExtensionContext): SessionState {
    const sessionId = ctx.sessionManager.getSessionId();
    const existing = states.get(sessionId);
    if (existing !== undefined) return existing;
    const host = options.host?.session(ctx);
    const principalId = host?.principalId ?? options.principalId ?? defaultPrincipal();
    const state: SessionState = {
      sessionId,
      principalId,
      owner: principalId,
      conversationId: host?.conversationId ?? sessionId,
      generation: host?.generation ?? 0,
      purpose: host?.purpose ?? "work",
      baseOrigin: host?.origin ?? "main",
      origin: host?.origin ?? "main",
      memory: host?.memory ?? true,
      serveSleep: host?.serveSleep ?? true,
      ...(host?.personaTransform !== undefined ? { personaTransform: host.personaTransform } : {}),
      scrubber: new ConfidentialScrubber(),
      started: false,
      startReason: "startup",
      personaPlaced: false,
      pendingBlocks: [],
      turn: 0,
      turnKind: "user",
      turnMemory: host?.memory ?? true,
      userText: "",
      assistantText: "",
      tools: [],
      executionId: "",
    };
    state.executionId = identityFor(state, 0, state.origin).executionId;
    states.set(sessionId, state);
    return state;
  }

  async function connectedFor(state: SessionState): Promise<AbmindClient | null> {
    if (!state.memory) return null;
    const connection = connectionHolder.forPrincipal(state.principalId);
    const connected = await connection.get({ warn });
    if (connected === null) return null;
    if (state.serveSleep) {
      void sleep.ensureServing(connected.client, !connection.remote).catch(err => {
        warn(`sleep service failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
    return connected.client;
  }

  async function fetchStart(state: SessionState, reason: string): Promise<void> {
    const client = await connectedFor(state);
    if (client === null) return;
    const identity = identityFor(state, state.turn, state.origin);
    let result: StartSessionResult;
    try {
      result = await connectionHolder.call(
        client.lifecycle.startSession({
          identity,
          maxChars: options.sessionContextMaxChars ?? DEFAULT_SESSION_CONTEXT_MAX_CHARS,
          fullContext: true,
          reason,
        }),
        "memory session start",
      );
    } catch (error: unknown) {
      warn(`memory session start failed for ${state.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    state.started = true;
    if (!result.ok || result.blocks === undefined) {
      const reasons = result.diagnostics.map(diagnostic => diagnostic.message).join("; ");
      warn(`memory session start refused for ${state.sessionId}: ${reasons || "no blocks"}`);
      return;
    }
    contextVersions.set(state.sessionId, result.blocks.version);
    state.pendingBlocks.push(startBody(result.blocks));
    if (!state.personaPlaced && result.blocks.persona.trim() !== "") {
      // The host places the persona on the first run; before_agent_start
      // returns it as the augmented system prompt.
      state.pendingPersona = state.personaTransform?.(result.blocks.persona) ?? result.blocks.persona;
    }
  }

  function hostTurn(state: SessionState, ctx: ExtensionContext, event: BeforeAgentStartEvent): PiHostTurnContext {
    if (event.messageType === "user") {
      return options.host?.turn?.(ctx, { messageType: "user", prompt: event.prompt })
        ?? { kind: "user", prompt: event.prompt };
    }
    return options.host?.turn?.(ctx, { messageType: "custom" })
      ?? { kind: "synthetic", prompt: "" };
  }

  async function prepareTurn(state: SessionState, ctx: ExtensionContext, turn: PiHostTurnContext): Promise<void> {
    if (!state.memory || !state.turnMemory || turn.prompt.trim() === "") return;
    const client = await connectedFor(state);
    if (client === null) return;
    const identity = identityFor(state, state.turn, state.origin);
    try {
      const prepared = await connectionHolder.call(
        client.lifecycle.prepareTurn({
          identity,
          prompt: turn.prompt,
          turn: { kind: turn.kind },
          capacity: { maxOutputBytes: 1_500 },
          ...(contextVersions.get(state.sessionId) !== undefined
            ? { contextVersion: contextVersions.get(state.sessionId)! }
            : {}),
        }),
        "memory recall",
      );
      if (prepared.refresh !== undefined) {
        state.pendingBlocks.push(joinBlocks([
          prepared.refresh.profile,
          prepared.refresh.notes,
          prepared.refresh.coreFacts,
        ]));
        contextVersions.set(state.sessionId, prepared.refresh.version);
      }
      if (prepared.packet.text.trim() !== "") state.pendingBlocks.push(prepared.packet.text);
      turn.recallObserver?.(prepared.packet);
    } catch (error: unknown) {
      warn(`memory recall failed for ${state.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function checkpoint(state: SessionState, event: SessionBeforeCompactEvent): Promise<void> {
    const client = await connectedFor(state);
    if (client === null) return;
    const messages: Array<{ role: "user" | "assistant"; content: string }> = [];
    for (const entry of event.branchEntries) {
      if (entry.type !== "message") continue;
      const message = entry.message;
      const role = (message as { role?: unknown }).role;
      if (role !== "user" && role !== "assistant") continue;
      const content = messageText(message);
      if (content.trim() === "") continue;
      messages.push({ role, content });
    }
    const bounded = messages.slice(-50);
    if (bounded.length === 0) return;
    try {
      await connectionHolder.call(
        client.lifecycle.checkpoint({ identity: identityFor(state, state.turn, state.origin), messages: bounded }),
        "memory checkpoint",
      );
    } catch (error: unknown) {
      warn(`memory checkpoint failed for ${state.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function captureTurn(state: SessionState): Promise<void> {
    const client = await connectedFor(state);
    if (client === null) return;
    const identity = identityFor(state, state.turn, state.origin);
    const user = state.userText.trim();
    if (user === "") return;
    try {
      const result = await connectionHolder.call(
        client.lifecycle.completeTurn({
          identity,
          purpose: state.purpose,
          turn: { kind: state.turnKind },
          user: { content: user },
          ...(state.assistantText.trim() !== "" ? { assistant: { content: state.assistantText.trim() } } : {}),
          ...(state.tools.length > 0 ? { tools: state.tools } : {}),
        }, hostOperationKey(identity.executionId, "complete")),
        "memory capture",
      );
      if (result.status === "failed") {
        warn(`memory capture failed for ${state.sessionId}: ${result.diagnostic.message}`);
      } else {
        for (const diagnostic of result.diagnostics ?? []) warn(diagnostic.message);
      }
    } catch (error: unknown) {
      warn(`memory capture failed for ${state.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return (pi: ExtensionAPI): void => {
    const access = {
      client: (): AbmindClient | null => connectionHolder.current(),
      identity: (): ExecutionIdentity | null => {
        const state = [...states.values()].at(-1);
        if (state === undefined || !state.memory || !state.turnMemory) return null;
        return identityFor(state, state.turn, state.origin);
      },
      turnKind: (): TurnKind | undefined => [...states.values()].at(-1)?.turnKind,
      secretStore,
      ...(options.onRecallDelivered !== undefined ? { onRecallDelivered: options.onRecallDelivered } : {}),
    };
    registerSharedTools(pi, access);

    pi.on("session_start", async (event: SessionStartEvent, ctx: ExtensionContext) => {
      const state = stateFor(ctx);
      state.startReason = event.reason;
      state.started = false;
      state.pendingBlocks = [];
      await fetchStart(state, event.reason);
      return undefined;
    });

    pi.on("before_agent_start", async (event: BeforeAgentStartEvent, ctx: ExtensionContext): Promise<BeforeAgentStartEventResult | undefined> => {
      const state = stateFor(ctx);
      const turn = hostTurn(state, ctx, event);
      state.turn += 1;
      state.turnKind = turn.kind;
      // A schedule-sourced turn is main-origin only for recall; capture and
      // owner mutations close, exactly as the dsh bundle's cron origin does.
      state.origin = turn.kind === "scheduled" ? "cron" : state.baseOrigin;
      state.turnMemory = turn.memory ?? state.memory;
      state.owner = turn.owner?.trim() || state.principalId;
      state.userText = turn.captureText ?? turn.prompt;
      state.assistantText = "";
      state.tools = [];
      state.recallObserver = turn.recallObserver;
      state.executionId = identityFor(state, state.turn, state.origin).executionId;
      if (!state.started) await fetchStart(state, state.startReason);
      await prepareTurn(state, ctx, turn);
      // A session-start hydration may already be queued. Never place owner
      // memory or the persona into a group/guest/skill turn; keep it pending
      // for the next owner turn in the same session.
      if (!state.turnMemory) return undefined;

      const result: BeforeAgentStartEventResult = {};
      if (state.pendingPersona !== undefined && !state.personaPlaced) {
        result.systemPrompt = `${event.systemPrompt}\n\n${state.pendingPersona}`;
        state.personaPlaced = true;
        state.pendingPersona = undefined;
      }
      const body = state.pendingBlocks.filter(block => block.trim() !== "").join("\n\n");
      state.pendingBlocks = [];
      if (body !== "") {
        result.message = {
          customType: "abmind-memory",
          content: `[ABMIND MEMORY - context, do not reply to this section]\n${body}\n[/ABMIND MEMORY]`,
          display: false,
        };
      }
      return Object.keys(result).length > 0 ? result : undefined;
    });

    pi.on("tool_result", (event: ToolResultEvent) => {
      // Confidential stores are class-3: scrub the literal from every later
      // provider request in this session. Tool evidence itself is observed at
      // turn_end, where the full round is known.
      if (event.toolName !== "memory_store") return undefined;
      const input = event.input;
      if (input["classification"] !== 3) return undefined;
      const state = [...states.values()].at(-1);
      if (state === undefined) return undefined;
      const text = input["text"];
      const original = input["original"];
      if (typeof text === "string") state.scrubber.add(text);
      if (typeof original === "string") state.scrubber.add(original);
      return undefined;
    });

    pi.on("context", (event: ContextEvent) => {
      const state = [...states.values()].at(-1);
      if (state === undefined || state.scrubber.empty) return undefined;
      // Structural deep scrub: only string values change; the message shape
      // stays Pi's.
      return { messages: state.scrubber.scrubMessages(event.messages) as typeof event.messages };
    });

    pi.on("turn_end", async (event: TurnEndEvent) => {
      const state = [...states.values()].at(-1);
      if (state === undefined || !state.memory || !state.turnMemory) return;
      const text = messageText(event.message);
      if (text.trim() !== "") state.assistantText = state.assistantText === "" ? text : `${state.assistantText}\n\n${text}`;
      const client = connectionHolder.current();
      if (client === null) return;
      const identity = identityFor(state, state.turn, state.origin);
      for (const result of event.toolResults) {
        const summary = toolSummary(result.toolName, result.isError, result.content);
        if (summary === null) continue;
        state.tools.push(summary);
        try {
          await connectionHolder.call(
            client.lifecycle.observeTool({
              identity,
              executionId: identity.executionId,
              tool: summary.tool,
              outcome: summary.outcome,
              status: summary.status,
            }),
            "memory tool observation",
          );
        } catch {
          // Tool evidence is best-effort; completeTurn carries the inline
          // summaries as its fallback.
        }
      }
    });

    pi.on("session_before_compact", async (event: SessionBeforeCompactEvent, ctx: ExtensionContext) => {
      await checkpoint(stateFor(ctx), event);
      return undefined;
    });

    pi.on("session_compact", async (event: SessionCompactEvent, ctx: ExtensionContext) => {
      const state = stateFor(ctx);
      state.pendingBlocks = [];
      await fetchStart(state, "compact");
      return undefined;
    });

    pi.on("session_shutdown", async (_event: SessionShutdownEvent, ctx: ExtensionContext) => {
      const state = stateFor(ctx);
      const client = connectionHolder.current();
      if (client !== null && state.memory) {
        try {
          // End is best-effort and must not delay session replacement when the
          // daemon is slow or unreachable; the daemon expires idle state.
          await withTimeout(
            connectionHolder.call(
              client.lifecycle.endSession({ identity: identityFor(state, state.turn, state.origin) }),
              "memory session end",
            ),
            "memory session end",
            SESSION_END_TIMEOUT_MS,
          );
        } catch {
          // Best-effort cleanup: a stale daemon session expires on its own.
        }
      }
      states.delete(state.sessionId);
      contextVersions.clear(state.sessionId);
      try {
        await withTimeout(sleep.stop(), "sleep stop", SESSION_END_TIMEOUT_MS);
      } catch {
        // The pump is already aborted; an unreachable daemon expires the lease.
      }
      await connectionHolder.close();
    });

    pi.on("agent_settled", async (_event: AgentSettledEvent) => {
      const state = [...states.values()].at(-1);
      if (state === undefined) return;
      const syntheticCapture = state.turnKind === "synthetic"
        && !state.userText.startsWith("[SESSION START]");
      if (state.memory && state.turnMemory
        && (state.turnKind === "user" || state.turnKind === "scheduled" || syntheticCapture)) {
        await captureTurn(state);
      }
      state.turnMemory = state.memory;
      state.userText = "";
      state.assistantText = "";
      state.tools = [];
      state.recallObserver = undefined;
    });
  };
}

interface ExtensionConnection {
  readonly remote: boolean;
  get(logger: { warn(message: string): void }): Promise<{ client: AbmindClient; version: string; memoryTest: boolean } | null>;
  call<T>(operation: Promise<T>, label: string): Promise<T>;
  currentClient(): AbmindClient | null;
  close(): Promise<void>;
}

/** Per-principal lazy connection. One extension instance serves one session,
 * but a reload may start the next session with the same principal. */
class AbmindConnectionHolder {
  private readonly options: AbmindPiOptions;
  private connection: ExtensionConnection | null = null;
  private principal = "";

  constructor(options: AbmindPiOptions) {
    this.options = options;
  }

  forPrincipal(principalId: string): ExtensionConnection {
    if (this.options.getClient !== undefined || this.options.client !== undefined) {
      if (this.connection === null) {
        this.connection = new HostClientConnection(
          this.options.getClient ?? (() => this.options.client ?? null),
        );
      }
      return this.connection;
    }
    if (this.connection !== null && this.principal === principalId) return this.connection;
    const previous = this.connection;
    if (previous !== null) void previous.close();
    this.connection = new AbmindConnection({
      principalId,
      ...(this.options.clientProfile !== undefined ? { clientProfile: this.options.clientProfile } : {}),
      rpcTimeoutMs: this.options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS,
    });
    this.principal = principalId;
    return this.connection;
  }

  current(): AbmindClient | null {
    return this.options.getClient?.() ?? this.options.client ?? this.connection?.currentClient() ?? null;
  }

  async call<T>(operation: Promise<T>, label: string): Promise<T> {
    return this.connection?.call(operation, label) ?? operation;
  }

  async close(): Promise<void> {
    if (this.options.getClient !== undefined || this.options.client !== undefined) return;
    const connection = this.connection;
    this.connection = null;
    this.principal = "";
    if (connection !== null) await connection.close();
  }
}

/** Structural stand-in used when the embedding host owns the client: the
 * extension must not close a connection it did not open. */
class HostClientConnection implements ExtensionConnection {
  private readonly getClient: () => AbmindClient | null;
  constructor(getClient: () => AbmindClient | null) {
    this.getClient = getClient;
  }
  get remote(): boolean {
    // Only a client that explicitly declares local trust may hold the sleep
    // lease. Host-owned remote clients do not carry the abmind flag.
    const client = this.getClient() as (AbmindClient & { hasLocalTrust?: boolean }) | null;
    return client?.hasLocalTrust !== true;
  }
  async get(_logger: { warn(message: string): void }): Promise<{ client: AbmindClient; version: string; memoryTest: boolean } | null> {
    const client = this.getClient();
    return client === null ? null : { client, version: "host", memoryTest: false };
  }
  call<T>(operation: Promise<T>, label: string): Promise<T> {
    return withTimeout(operation, label, DEFAULT_RPC_TIMEOUT_MS);
  }
  currentClient(): AbmindClient | null {
    return this.getClient();
  }
  async close(): Promise<void> {}
}

function withTimeout<T>(operation: Promise<T>, label: string, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref();
  });
  return Promise.race([operation, timeout]).finally(() => clearTimeout(timer));
}

export default createAbmindPiExtension();
