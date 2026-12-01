/**
 * Headless E2E harness: a real abmind daemon on a scratch home and headless
 * dsh processes with this bundle. Only the model (tests/fixtures) is a
 * fixture; assertions read the model's requests, dsh's NDJSON stream and
 * owner reads through the public client, never the database.
 *
 * Hermetic: scratch homes for abmind and dsh, a private socket, telemetry
 * off, no service install. The scratch tree sits outside the platform temp
 * areas so the maintenance sandbox's temp-area exception cannot mask a write
 * outside the daily folder.
 */

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { createLocalClient } from "abmind";
import type { AbmindClient } from "abmind";

export const BUNDLE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ABMIND_ROOT = resolve(BUNDLE_ROOT, "..");
const DSH_BIN = join(BUNDLE_ROOT, "node_modules", ".bin", "dsh");
const ABMIND_CLI = join(ABMIND_ROOT, "dist", "cli", "abmind.js");
const DAEMON_CLI = join(ABMIND_ROOT, "dist", "cli", "abmind-daemon.js");
const FIXTURES = join(BUNDLE_ROOT, "tests", "fixtures");

export const PRINCIPAL = "e2e-owner";

export interface ModelRequest {
  readonly task: string;
  readonly system: string;
  readonly messages: readonly { readonly role: string; readonly text: string }[];
  readonly tools: readonly string[];
}

export interface DshRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly events: readonly Record<string, unknown>[];
  readonly requests: readonly ModelRequest[];
  readonly commands: readonly { line: string; result: { kind: string; text?: string } | null }[];
  /** Warnings and errors dsh plugins logged (headless prints none). */
  readonly warnings: readonly string[];
  readonly sessionId: string;
  readonly finalText: string;
}

export interface DshOptions {
  readonly sessionId?: string;
  /** Follow-up messages; `{ text, kind }` delivers another producer's kind. */
  readonly followups?: readonly (string | { readonly text: string; readonly kind: string })[];
  /** The bundle's session purpose override. */
  readonly purpose?: "conversation" | "work";
  /** Serve sleep: configure the maintenance model. */
  readonly sleep?: boolean;
  readonly timeoutMs?: number;
  /** Called while dsh runs, with the sync directory, to drive WAIT:<name> gates. */
  readonly during?: (sync: SyncDir) => Promise<void>;
}

export interface SyncDir {
  called(name: string, timeoutMs?: number): Promise<void>;
  go(name: string): void;
}

function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function readJsonLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(line => line.trim() !== "").map(line => JSON.parse(line) as T);
}

async function waitUntil(what: string, probe: () => Promise<boolean> | boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

function hostEnv(): NodeJS.ProcessEnv {
  // Nothing from the developer's own abmind or dsh setup leaks in.
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith("ABMIND_") && !key.startsWith("DSH_") && key !== "MEMORY_TEST"));
}

export class E2EEnvironment {
  readonly scratch: string;
  readonly home: string;
  private readonly socketDir: string;
  readonly socket: string;
  private readonly dshHome: string;
  private readonly work: string;
  private readonly logs: string;
  private daemon: ChildProcess | null = null;
  private runs = 0;
  readonly daemonLog: string;

  constructor() {
    check(existsSync(DSH_BIN), `dsh CLI missing at ${DSH_BIN}: run npm ci in dsh-bundle`);
    check(existsSync(join(BUNDLE_ROOT, "lib", "index.js")), "bundle not built: run npm run build in dsh-bundle");
    check(existsSync(DAEMON_CLI), "abmind not built: run npm run build in the abmind root");
    check(!existsSync(join(homedir(), "Library", "LaunchAgents", "abmind.plist")),
      "refusing: a host abmind launch agent exists; this E2E never touches host services");
    this.scratch = mkdtempSync(join(BUNDLE_ROOT, ".test-e2e-"));
    this.home = join(this.scratch, "abmind");
    this.socketDir = mkdtempSync(join(tmpdir(), "abm-"));
    this.socket = join(this.socketDir, "d.sock");
    this.dshHome = join(this.scratch, "dsh");
    this.work = join(this.scratch, "work");
    this.logs = join(this.scratch, "logs");
    this.daemonLog = join(this.logs, "daemon.log");
    for (const dir of [this.home, this.dshHome, this.work, this.logs]) mkdirSync(dir, { recursive: true });
  }

  abmindEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    return {
      ...hostEnv(),
      ABMIND_HOME: this.home,
      ABMIND_USER_ID: PRINCIPAL,
      ABMIND_ENDPOINT: this.socket,
      EMBEDDING_ENABLED: "false",
      ...extra,
    };
  }

  /**
   * A fresh install: the daemon initializes the empty store first, which
   * readiness records as a new-model dataset, then the core files and sleep
   * prompts arrive from the same templates `abmind install` reconciles.
   * Files present at first initialization would mark the dataset legacy.
   */
  async initHome(core: Record<string, string>): Promise<void> {
    // The primary identity the daemon serves (install writes it with encryption setup).
    writeFileSync(join(this.home, "manifest.json"), JSON.stringify({ encryptionUser: PRINCIPAL }));
    await this.startDaemon();
    await this.stopDaemon();
    const templates = join(ABMIND_ROOT, "templates");
    cpSync(join(templates, "prompts", "sleep"), join(this.home, "prompts", "sleep"), { recursive: true });
    cpSync(join(templates, "memory", "core"), join(this.home, "memory", "core"), { recursive: true });
    cpSync(join(templates, "config"), join(this.home, "config"), { recursive: true });
    for (const [file, text] of Object.entries(core)) writeFileSync(join(this.home, "memory", "core", file), text);
  }

  async cli(args: readonly string[]): Promise<string> {
    const { code, stdout, stderr } = await this.exec(process.execPath, [ABMIND_CLI, ...args], this.abmindEnv(), 120_000).done;
    check(code === 0, `abmind ${args.join(" ")} failed (${code}): ${stderr || stdout}`);
    return stdout;
  }

  async startDaemon(extra: NodeJS.ProcessEnv = {}): Promise<void> {
    check(this.daemon === null, "daemon already running");
    const log = (chunk: Buffer): void => writeFileSync(this.daemonLog, chunk, { flag: "a" });
    const child = spawn(process.execPath, [DAEMON_CLI, "--foreground", "--socket", this.socket, "--lifecycle-write-owners", PRINCIPAL], {
      env: this.abmindEnv(extra),
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", log);
    child.stderr?.on("data", log);
    this.daemon = child;
    await waitUntil("daemon readiness", async () => {
      if (child.exitCode !== null) throw new Error(`daemon exited (${child.exitCode}); see ${this.daemonLog}`);
      try {
        const client = await createLocalClient(this.socket);
        await client.close();
        return true;
      } catch {
        return false;
      }
    }, 60_000);
  }

  async stopDaemon(): Promise<void> {
    const child = this.daemon;
    this.daemon = null;
    if (child === null || child.exitCode !== null) return;
    const exited = new Promise<void>(done => child.once("exit", () => done()));
    child.kill("SIGTERM");
    const killed = await Promise.race([exited.then(() => true), sleep(20_000).then(() => false)]);
    if (!killed) {
      child.kill("SIGKILL");
      await exited;
    }
  }

  /** One pending Dreamy question over two seeded durables (the Hermes lane's fixture). */
  async seedDreamQuestion(): Promise<void> {
    const { code, stdout, stderr } = await this.exec(process.execPath, [join(ABMIND_ROOT, "scripts", "seed-dream-question.mjs")], this.abmindEnv(), 60_000).done;
    check(code === 0, `seed-dream-question failed: ${stderr || stdout}`);
  }

  async client(): Promise<AbmindClient> {
    return createLocalClient(this.socket);
  }

  /** Maintained recall serves built projections: back up through the running
   * daemon, stop it for the single-writer build, then serve again. */
  async activateRecallProjection(): Promise<void> {
    const backup = join(this.scratch, "projection-backup.abm");
    await this.cli(["backup", "--database", "--output", backup]);
    await this.stopDaemon();
    await this.cli(["personal", "--action", "projection-build", "--backup", backup]);
    await this.startDaemon();
  }

  async dsh(task: string, options: DshOptions = {}): Promise<DshRun> {
    const run = ++this.runs;
    const requests = join(this.logs, `requests-${run}.jsonl`);
    const commands = join(this.logs, `commands-${run}.jsonl`);
    const warnings = join(this.logs, `warnings-${run}.log`);
    const sync = join(this.scratch, `sync-${run}`);
    mkdirSync(sync, { recursive: true });
    const patch = join(this.scratch, `patch-${run}.yml`);
    // JSON is YAML: one overlay with the model fixture, the driver and the bundle.
    writeFileSync(patch, JSON.stringify([
      { id: "agent-default-model", config: { provider: "scripted", model: "scripted" } },
      { id: "session-title-llm", disabled: true },
      // Real compaction, tuned to the fixture model's small window: a short
      // verbatim tail and headroom that leaves a pressure budget.
      { id: "compaction-basic", config: { headroomTokens: 512, retainTokens: 64 } },
      {
        insert: [
          { id: "e2e-scripted-llm", name: join(FIXTURES, "scripted-llm.mjs") },
          { id: "e2e-driver", name: join(FIXTURES, "e2e-driver.mjs") },
          {
            id: "abmind-memory",
            name: join(BUNDLE_ROOT, "lib", "index.js"),
            config: {
              principalId: PRINCIPAL,
              ...(options.purpose !== undefined ? { purpose: options.purpose } : {}),
              ...(options.sleep === true ? { maintenanceProvider: "scripted", maintenanceModel: "scripted" } : {}),
            },
          },
        ],
      },
    ], null, 2));
    const args = ["--profile", "headless", "--patch", patch, "--json",
      ...(options.sessionId !== undefined ? ["--session-id", options.sessionId] : []), task];
    const env = this.abmindEnv({
      DSH_HOME: this.dshHome,
      DSH_TELEMETRY_DISABLED: "1",
      ABMIND_E2E_REQUESTS: requests,
      ABMIND_E2E_SYNC: sync,
      ABMIND_E2E_FOLLOWUPS: JSON.stringify(options.followups ?? []),
      ABMIND_E2E_DRIVER_LOG: commands,
      ABMIND_E2E_WARN_LOG: warnings,
    });
    const syncDir: SyncDir = {
      called: (name, timeoutMs = 60_000) => waitUntil(`${name}.called`, () => existsSync(join(sync, `${name}.called`)), timeoutMs),
      go: name => writeFileSync(join(sync, `${name}.go`), "1"),
    };
    const running = this.exec(DSH_BIN, args, env, options.timeoutMs ?? 120_000);
    if (options.during !== undefined) {
      try {
        await options.during(syncDir);
      } catch (error: unknown) {
        // Never leave a dsh process behind a failed scenario; keep its output.
        running.child.kill("SIGKILL");
        const killed = await running.done.catch(() => null);
        if (killed !== null) writeFileSync(join(this.logs, `dsh-${run}.out`), `${killed.stdout}\n--- stderr ---\n${killed.stderr}`);
        throw error;
      }
    }
    const { code, stdout, stderr } = await running.done;
    writeFileSync(join(this.logs, `dsh-${run}.out`), `${stdout}\n--- stderr ---\n${stderr}`);
    const events = stdout.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line) as Record<string, unknown>);
    const session = events.find(event => event["type"] === "session");
    const final = events.find(event => event["type"] === "final");
    return {
      code,
      stdout,
      stderr,
      events,
      requests: readJsonLines<ModelRequest>(requests),
      commands: readJsonLines(commands),
      warnings: existsSync(warnings) ? readFileSync(warnings, "utf8").split("\n").filter(line => line !== "") : [],
      sessionId: typeof session?.["sessionId"] === "string" ? session["sessionId"] : "",
      finalText: typeof final?.["text"] === "string" ? final["text"] : "",
    };
  }

  /** Every persisted dsh session log (the durable transcripts), as one string. */
  sessionLogs(): string {
    const collect = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const path = join(dir, entry.name);
      return entry.isDirectory() ? collect(path) : [readFileSync(path, "utf8")];
    });
    const root = join(this.dshHome, "sessions");
    return existsSync(root) ? collect(root).join("\n") : "";
  }

  async dispose(keep: boolean): Promise<void> {
    await this.stopDaemon();
    rmSync(this.socketDir, { recursive: true, force: true });
    if (!keep) rmSync(this.scratch, { recursive: true, force: true });
  }

  private exec(bin: string, args: readonly string[], env: NodeJS.ProcessEnv, timeoutMs: number): {
    child: ChildProcess;
    done: Promise<{ code: number | null; stdout: string; stderr: string }>;
  } {
    const child = spawn(bin, args, { cwd: this.work, env, stdio: ["ignore", "pipe", "pipe"] });
    const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveRun, reject) => {
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`${bin} ${args.slice(-1)[0] ?? ""} timed out after ${timeoutMs}ms\n${stderr.slice(-2000)}`));
      }, timeoutMs);
      child.once("error", error => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("close", code => {
        clearTimeout(timer);
        resolveRun({ code, stdout, stderr });
      });
    });
    return { child, done };
  }
}

/** Every text the model saw, across all requests of a run. */
export function seenTexts(run: DshRun): string[] {
  return run.requests.flatMap(request => request.messages.map(message => message.text));
}

export function ownerRequests(run: DshRun): ModelRequest[] {
  return run.requests.filter(request => request.task.startsWith("E2E"));
}
