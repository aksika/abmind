/**
 * Shared host connection. One lazy strict abmind client for every in-process
 * harness bundle; a missing daemon means memory is unavailable for that call
 * and later calls retry. The host never opens the database and never falls
 * back to embedded memory.
 */

import { AbmindClient } from "../abmind-client.js";
import type { AbmindCapabilitiesV1 } from "../abmind-protocol.js";
import { createLocalClient } from "../backend-factory.js";
import { SignedWssTransport } from "../remote/signed-wss-transport.js";
import { loadClientProfiles } from "../remote/remote-config.js";

/** The universal host contract; a daemon missing any of these is unavailable. */
const REQUIRED_METHODS = [
  "private.lifecycleStartSession",
  "private.lifecyclePrepareTurn",
  "private.lifecycleCompleteTurn",
  "private.lifecycleStore",
  "private.lifecycleObserveTool",
  "private.lifecycleEndSession",
] as const;

/** A failed connect is not retried for this long, so a down daemon costs one
 * attempt per window instead of one per hook. */
const RETRY_COOLDOWN_MS = 2_000;

export interface ConnectionLogger {
  warn(message: string): void;
}

export interface HostConnectionConfig {
  readonly principalId: string;
  readonly clientProfile?: string;
  readonly rpcTimeoutMs: number;
}

export interface Connected {
  readonly client: AbmindClient;
  readonly version: string;
  readonly memoryTest: boolean;
}

export type ConnectionSnapshot =
  | { readonly status: "connected"; readonly version: string; readonly memoryTest: boolean }
  | { readonly status: "unavailable"; readonly reason: string }
  | { readonly status: "idle" };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function contractProblem(capabilities: AbmindCapabilitiesV1): string | null {
  const methods = new Set(capabilities.methods);
  const missing = REQUIRED_METHODS.filter(method => !methods.has(method));
  if (missing.length > 0) return `daemon lacks the universal host contract (${missing.join(", ")})`;
  if (capabilities.features["personal_recall_contract"] !== "owned-v1") {
    return "daemon lacks the owned recall contract (personal_recall_contract=owned-v1)";
  }
  return null;
}

export class AbmindConnection {
  /** A client profile is a SignedWssTransport, which never has local trust. */
  readonly remote: boolean;
  private readonly config: HostConnectionConfig;
  private readonly connectListeners: (() => void)[] = [];
  private client: AbmindClient | null = null;
  private connected: Connected | null = null;
  private connecting: Promise<Connected | null> | null = null;
  private lastError = "";
  private retryAfter = 0;

  constructor(config: HostConnectionConfig) {
    this.config = config;
    this.remote = config.clientProfile !== undefined && config.clientProfile !== "";
  }

  snapshot(): ConnectionSnapshot {
    if (this.connected !== null) {
      return { status: "connected", version: this.connected.version, memoryTest: this.connected.memoryTest };
    }
    if (this.lastError !== "") return { status: "unavailable", reason: this.lastError };
    return { status: "idle" };
  }

  /** Why memory is unavailable, for operator-facing text. */
  unavailableReason(): string {
    return this.lastError !== "" ? this.lastError : "not connected";
  }

  /** Current memory-test suppression. Unknown or unavailable reads as off. */
  memoryTest(): boolean {
    return this.connected?.memoryTest === true;
  }

  /** The connected client, or null. Hooks that already saw a successful
   * connection use this to avoid a second await. */
  currentClient(): AbmindClient | null {
    return this.connected?.client ?? null;
  }

  /** Run `listener` every time the connection is (re)established. */
  onConnect(listener: () => void): void {
    this.connectListeners.push(listener);
  }

  /** Bound one RPC by the configured timeout. The transport keeps the
   * request; only this caller stops waiting. */
  call<T>(operation: Promise<T>, label: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${this.config.rpcTimeoutMs}ms`)), this.config.rpcTimeoutMs);
      timer.unref();
    });
    return Promise.race([operation, timeout]).finally(() => clearTimeout(timer));
  }

  async get(logger: ConnectionLogger): Promise<Connected | null> {
    if (this.connected !== null) return this.connected;
    if (Date.now() < this.retryAfter) return null;
    // Single flight: concurrent hooks share one connect, so the transport
    // never carries two negotiations at once.
    this.connecting ??= this.connect(logger).finally(() => { this.connecting = null; });
    return this.connecting;
  }

  private async connect(logger: ConnectionLogger): Promise<Connected | null> {
    try {
      const client = this.client ?? await this.call(this.open(), "abmind connect");
      // Kept across failures: the transport reconnects in place, so the next
      // attempt renegotiates on the same client.
      this.client = client;
      const capabilities = await this.call(client.negotiate(), "abmind negotiate");
      const problem = contractProblem(capabilities);
      if (problem !== null) throw new Error(problem);
      const status = await this.call(client.system.status(), "abmind status");
      const runtime = await this.call(
        client.privateMemory.getRuntimeStatus({ userId: this.config.principalId }),
        "abmind runtime status",
      );
      this.connected = { client, version: status.version, memoryTest: runtime?.memoryTest === true };
      this.lastError = "";
      this.retryAfter = 0;
    } catch (error: unknown) {
      this.lastError = errorMessage(error);
      this.retryAfter = Date.now() + RETRY_COOLDOWN_MS;
      logger.warn(`memory unavailable: ${this.lastError}`);
      return null;
    }
    for (const listener of this.connectListeners) listener();
    return this.connected;
  }

  /** Mark the connection unavailable after a failed call; the next call renegotiates. */
  drop(error: unknown): void {
    this.connected = null;
    this.lastError = errorMessage(error);
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = null;
    this.connected = null;
    if (client !== null) await client.close();
  }

  private async open(): Promise<AbmindClient> {
    if (!this.remote) return createLocalClient();
    const profile = loadClientProfiles().find(candidate => candidate.name === this.config.clientProfile);
    if (profile === undefined) {
      throw new Error(`client profile "${this.config.clientProfile}" not found in client-profiles.json`);
    }
    return new AbmindClient(new SignedWssTransport(profile));
  }
}
