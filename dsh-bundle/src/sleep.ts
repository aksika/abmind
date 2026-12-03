/**
 * Sleep provider. abmind owns when a run happens; this module only holds the
 * standing lease and runs each completion as one turn of a hidden maintenance
 * session on the configured model.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import { setSandboxMode } from "@deepseek-ai/dsh-sandbox-policy";
import { setApprovalPolicy } from "@deepseek-ai/dsh-user-approval";
import { loadMemoryConfig, serveSleep } from "abmind";
import type { AbmindClient, ServeSleepHandle, ServeSleepPromptResult, ServeSleepRequest } from "abmind";
import type { AbmindConnection, ConnectionLogger } from "./connection.js";
import type { ResolvedConfig } from "./config.js";
import type { BundleRuntime } from "./runtime.js";
import { reportMessage } from "./placement.js";
import { extractTextContent } from "./text.js";

const MAINTENANCE_SOURCE = "abmind-maintenance";
/** Proposal-only steps may read memory and nothing else (#1859). */
const PROPOSAL_TOOLS = ["memory_recall"];
/** Other steps also append to the daily file; shell and every other tool stay hidden. */
const MAINTENANCE_TOOLS = ["memory_recall", "memory_store", "read", "write", "edit"];
const BUSY_RETRY_MS = 15_000;
/** Status cadence while a served run is in progress. */
const RUN_POLL_MS = 1_000;
/** Reconnect cadence while the daemon is down; above the connection's retry cooldown. */
const SERVE_RETRY_MS = 5_000;

declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap {
    "abmind-maintenance": { kind: "abmind-maintenance"; form: "relay" };
  }
}

/** Fields serveSleep reads from a thrown completion failure. */
class MaintenanceFailure extends Error {
  constructor(
    message: string,
    readonly failureClass: "transient" | "permanent",
    readonly reachedModel: boolean,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "AbmindMaintenanceFailure";
  }
}

interface Maintenance {
  readonly agent: Agent;
  readonly runId: string;
  dispose(): Promise<void>;
}

export interface SleepDeps {
  readonly ctx: Context;
  readonly config: ResolvedConfig;
  readonly connection: AbmindConnection;
  readonly logger: ConnectionLogger;
  readonly runtime: BundleRuntime;
}

export class SleepProvider {
  private readonly deps: SleepDeps;
  private handle: ServeSleepHandle | null = null;
  private starting: Promise<void> | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  /** Runs this provider served, each waiting for its end. */
  private readonly watchers = new Map<string, Promise<void>>();
  private maintenance: Maintenance | null = null;
  /** The run of the completion being served. */
  private servingRun: string | null = null;
  private lastError = "";

  constructor(deps: SleepDeps) {
    this.deps = deps;
  }

  statusText(): string {
    const { maintenanceProvider, maintenanceModel } = this.deps.config;
    const model = maintenanceProvider !== undefined && maintenanceModel !== undefined
      ? `${maintenanceProvider}/${maintenanceModel}`
      : "not configured";
    return [
      `sleep provider: ${this.handle !== null ? "serving" : "not serving"}`,
      `maintenance model: ${model}`,
      `daily directory: ${this.dailyDir()}`,
      ...(this.lastError !== "" ? [`last error: ${this.lastError}`] : []),
    ].join("\n");
  }

  /** Start holding the standing lease if this process can serve sleep. Safe to
   * call repeatedly: every (re)connection calls it. */
  async ensureServing(): Promise<void> {
    if (this.stopped || this.handle !== null) return;
    this.starting ??= this.startServing().finally(() => { this.starting = null; });
    await this.starting;
  }

  /** Stop serving and release the maintenance session. A run watch ends at
   * its next poll; `settled()` waits for it after the client closes. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const handle = this.handle;
    this.handle = null;
    if (handle !== null) await handle.stop();
    await this.disposeMaintenance();
  }

  async settled(): Promise<void> {
    await Promise.all(this.watchers.values());
  }

  private async startServing(): Promise<void> {
    const { maintenanceProvider, maintenanceModel } = this.deps.config;
    if (maintenanceProvider === undefined || maintenanceModel === undefined) {
      this.lastError = "maintenance provider/model not configured; sleep is not served";
      return;
    }
    if (this.deps.connection.remote) {
      // serveSleep refuses a remote transport: sleep steps write on the daemon host (#1968).
      this.lastError = "remote transport; sleep is not served";
      return;
    }
    const connected = await this.deps.connection.get(this.deps.logger);
    if (connected === null) {
      // Nothing else may call abmind while the owner is idle, so the provider
      // keeps reconnecting on its own: the lease returns without a dsh restart.
      this.lastError = "daemon unavailable; sleep is not served yet";
      this.scheduleRetry();
      return;
    }
    const { client } = connected;
    this.handle = serveSleep(client, request => this.runPrompt(request), {
      proposalOnly: true,
      onProgress: event => {
        if (event.type === "lease_lost") this.lastError = `lease lost: ${event.reason}`;
        if (event.type === "lease_opened") this.lastError = "";
        if (event.type === "request") {
          this.servingRun = event.runId;
          this.watchRun(client, event.runId);
        }
      },
    });
    this.lastError = "";
  }

  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer !== null) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.ensureServing().catch((error: unknown) => {
        this.deps.logger.warn(`sleep provider start failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, SERVE_RETRY_MS);
    this.retryTimer.unref();
  }

  private async runPrompt(request: ServeSleepRequest): Promise<ServeSleepPromptResult> {
    // serveSleep reports each request, with its run, right before this call.
    const agent = await this.maintenanceAgent(this.servingRun ?? "unknown");
    if (agent.status !== "idle") {
      throw new MaintenanceFailure("maintenance session is still settling the previous completion", "transient", false, BUSY_RETRY_MS);
    }
    let release: () => void;
    try {
      release = agent.ctx.tools.restrict({ allow: request.proposalOnly ? PROPOSAL_TOOLS : MAINTENANCE_TOOLS });
    } catch (error: unknown) {
      // A missing tool must fail the completion, never run the step with a
      // wider or different tool set.
      throw new MaintenanceFailure(`maintenance tool policy could not be enforced: ${error instanceof Error ? error.message : String(error)}`, "permanent", false);
    }
    const startSeq = agent.session.seq;
    const cancel = (): void => {
      if (agent.status !== "idle") agent.cancel({ kind: "user" });
    };
    // The deadline cancels the maintenance turn itself, not only the wait.
    const timer = setTimeout(cancel, Math.max(0, request.deadline - Date.now()));
    timer.unref();
    request.signal.addEventListener("abort", cancel, { once: true });
    try {
      agent.followup(createUserMessage({
        content: [{ type: "text", text: request.prompt }],
        source: { kind: MAINTENANCE_SOURCE, form: "relay" },
      }));
      await agent.whenIdle();
      if (request.signal.aborted) throw new MaintenanceFailure("sleep completion cancelled", "transient", true);
      if (Date.now() >= request.deadline) throw new MaintenanceFailure("sleep maintenance turn reached its deadline", "transient", true);
      const text = finalAssistantText(agent, startSeq);
      return text === "" ? { text: "", outcome: "empty" } : text;
    } finally {
      clearTimeout(timer);
      request.signal.removeEventListener("abort", cancel);
      release();
    }
  }

  /** One hidden maintenance session per run. */
  private async maintenanceAgent(runId: string): Promise<Agent> {
    if (this.maintenance?.runId === runId) return this.maintenance.agent;
    await this.disposeMaintenance();

    const { maintenanceProvider: provider, maintenanceModel: model } = this.deps.config;
    // Unique per process and run: a resumed run after a dsh restart must not
    // collide with the persisted session of its first attempt.
    const sessionId = SessionId(`abmind-sleep-${randomUUID()}`);
    const daily = this.dailyDir();
    mkdirSync(daily, { recursive: true });
    this.deps.runtime.markMaintenance(sessionId);
    const handle = await this.deps.ctx.agents.create({
      sessionId,
      // dsh 0.2.2 has no `side` origin. A subagent-origin session is hidden
      // from the Web UI session tree on both 0.2.2 and 0.2.3; the maintenance
      // session never uses dsh's subagent API routing, so that distinction is
      // inert here.
      meta: { cwd: daily, origin: "subagent" },
      agentOptions: { provider, model },
    });
    // Unattended: writes only inside the daily folder (its working directory)
    // and temp areas, and anything needing approval is refused without a
    // prompt. Applied after creation, after permission presets pinned the
    // fresh session's defaults.
    setSandboxMode(handle.agent.session, "workspace-write");
    setApprovalPolicy(handle.agent.session, "never");
    this.maintenance = {
      agent: handle.agent,
      runId,
      dispose: async () => {
        this.deps.runtime.forgetMaintenance(sessionId);
        await handle.dispose();
      },
    };
    return handle.agent;
  }

  private async disposeMaintenance(): Promise<void> {
    const maintenance = this.maintenance;
    this.maintenance = null;
    await maintenance?.dispose();
  }

  /**
   * Follow a run this provider serves until it ends, then deliver its report
   * once. A run with no completion for this provider (a no-work run, or one
   * that finished before this process served) is reported by /sleep status
   * only. Nothing polls while no run is being served.
   */
  private watchRun(client: AbmindClient, runId: string): void {
    if (this.stopped || this.watchers.has(runId)) return;
    this.watchers.set(runId, this.reportWhenFinished(client, runId).finally(() => this.watchers.delete(runId)));
  }

  private async reportWhenFinished(client: AbmindClient, runId: string): Promise<void> {
    while (!this.stopped) {
      await delay(RUN_POLL_MS);
      let status: Awaited<ReturnType<typeof client.sleep.status>>;
      try {
        status = await this.deps.connection.call(client.sleep.status(), "sleep status");
      } catch {
        // Daemon unavailable: the run is left resumable; keep following it.
        continue;
      }
      if (status.active?.runId === runId) continue;
      if (this.maintenance?.runId === runId) await this.disposeMaintenance();
      const last = status.last;
      // Superseded or unrecorded runs have no report of their own; a run that
      // found nothing to do has nothing to report.
      if (last?.runId !== runId || last.status === "no_work" || last.report === undefined) return;
      const message = reportMessage(last.report);
      // Injected, never woken: an idle session reads it with the owner's next
      // message, a running turn at its next step; it starts no turn of its own.
      // With no target it stays in /sleep status.
      if (message !== null) this.deps.runtime.reportTarget()?.inject(message);
      return;
    }
  }

  private dailyDir(): string {
    return join(this.deps.config.memoryDir ?? loadMemoryConfig().memoryDir, "daily");
  }
}

/** The completion's answer: the last visible assistant text since it started. */
function finalAssistantText(agent: Agent, startSeq: number): string {
  let text = "";
  for (const event of agent.session.snapshotEvents()) {
    if (event.seq < startSeq || event.type !== "assistant/message") continue;
    const visible = extractTextContent(event.data.message.content).trim();
    if (visible !== "") text = visible;
  }
  return text;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms).unref();
  });
}
