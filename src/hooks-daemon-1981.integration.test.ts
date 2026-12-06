/**
 * #1981 — daemon-backed wake-up and turn capture regressions.
 *
 * Proves the shipped hook commands through the built CLI, a real Unix socket,
 * and the production service dispatch. The daemon owns owner/hydration/
 * MEMORY_TEST policy; the child hook only resolves the primary identity and
 * speaks the negotiated lifecycle contract.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync, readFileSync, utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile, spawn } from "node:child_process";
import { createConnection, createServer, type Socket } from "node:net";
import Database from "better-sqlite3";
import { MemoryManager, getMemoryDb } from "./memory-manager.js";
import { AbmindService } from "./abmind-service.js";
import { LocalEndpointServer } from "./local-endpoint-server.js";
import { makeMemoryTestConfig } from "./test-helpers.js";
import { setPersonalState } from "./personal-schema.js";
import { storeDurable } from "./personal-durable.js";
import { _resetAbmindEnv } from "./env-schema.js";
import { isolatedChildEnv } from "./test-support/runtime-isolation.js";
import {
  ABMIND_PROTOCOL_VERSION,
  CLI_HOOK_COMPLETION_CONTRACT,
  CLI_HOOK_COMPLETION_FEATURE,
  errorBodyV1,
} from "./abmind-protocol.js";
import type { AbmindRequestV1 } from "./abmind-protocol.js";
import { createFrameAccumulator, encodeFrame } from "./abmind-frame-codec.js";
import {
  abmindHooksDir,
  hookErrorLogPath,
  hookTurnPromptSidecarPath,
  hookTurnToolsSidecarPath,
} from "./mem-paths.js";

const CLI = resolve(__dirname, "../dist/cli/abmind.js");
const OWNER = "hook-owner";
const FOREIGN = "hook-foreign";

const MARK = {
  soul: "HOOK-SOUL-1",
  profile: "HOOK-PROFILE-1",
  notes: "HOOK-NOTES-1",
  tools: "HOOK-TOOLS-1",
  facts: "HOOK-FACTS-1",
  flashback: "HOOK-FLASHBACK-1",
};

function writeCoreFiles(memoryDir: string): void {
  const core = join(memoryDir, "core");
  mkdirSync(core, { recursive: true });
  writeFileSync(join(core, "SOUL.md"), `# Soul\n\n${MARK.soul}`, "utf-8");
  writeFileSync(join(core, "user_profile.md"), `# Profile\n\n${MARK.profile}`, "utf-8");
  writeFileSync(join(core, "agent_notes.md"), `# Notes\n\n${MARK.notes}`, "utf-8");
  writeFileSync(join(core, "memory-tools.md"), `# Tools\n\n${MARK.tools}`, "utf-8");
  writeFileSync(join(core, "core_facts.md"), `# Facts\n\n${MARK.facts}`, "utf-8");
}

function insertFlashback(manager: MemoryManager): void {
  storeDurable(getMemoryDb(manager)!, {
    userId: OWNER,
    memoryType: "event",
    content: MARK.flashback,
    authority: "inference",
    authorityBasis: "hook wake-up fixture",
    evidence: [{ kind: "direct", ref: "direct", excerpt: MARK.flashback.slice(0, 500), classification: 1 }],
    actorId: "test",
  });
}

function expectedCore(): string {
  return [
    `# Soul\n\n${MARK.soul}`,
    `# Tools\n\n${MARK.tools}`,
    `# Profile\n\n${MARK.profile}`,
    `# Notes\n\n${MARK.notes}`,
    `# Facts\n\n${MARK.facts}`,
  ].join("\n\n---\n\n");
}

function capabilityResponse(methods: string[], features: Record<string, string>) {
  return {
    version: ABMIND_PROTOCOL_VERSION,
    methods,
    domains: ["system", "private"],
    features,
  };
}

interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

function ledgerSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS abmind_service_requests (
      principal_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      method TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('reserved','dispatch_started','in_flight','completed','outcome_unknown')),
      response_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (principal_id, idempotency_key)
    );
  `);
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("condition was not met before the deadline");
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
}

describe("daemon-backed hooks (#1981)", () => {
  let root: string;
  let home: string;
  let socketPath: string;
  let manager: MemoryManager;
  let ledgerDb: Database.Database;
  let service: AbmindService;
  let server: LocalEndpointServer;
  const savedEnv = new Map<string, string | undefined>();
  const ENV_KEYS = [
    "MEMORY_TEST", "ABMIND_HOME", "ABMIND_USER_ID", "ABMIND_ENDPOINT",
    "ABMIND_HOOKS_DISABLED", "KIRO_SESSION_ID",
  ] as const;

  beforeEach(async () => {
    for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
    root = mkdtempSync(join(tmpdir(), "abmind-hooks-1981-"));
    home = join(root, "home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "manifest.json"), JSON.stringify({ encryptionUser: OWNER }), "utf-8");

    const memoryDir = join(home, "memory");
    writeCoreFiles(memoryDir);
    manager = new MemoryManager(makeMemoryTestConfig(memoryDir), { ownerSnapshot: OWNER });
    await manager.initialize({ skipEmbeddingCheck: true });
    setPersonalState(getMemoryDb(manager)!, "ready", { reason: "hook test ready" });
    insertFlashback(manager);

    ledgerDb = new Database(join(root, "ledger.db"));
    ledgerSchema(ledgerDb);
    service = new AbmindService({
      serverInstanceId: "hooks-1981-test",
      mode: "daemon",
      manager,
      operational: null,
      requestLedgerDb: ledgerDb,
      lifecycleWriteOwners: [OWNER, FOREIGN],
    });
    socketPath = join(root, "run", "abmind.sock");
    mkdirSync(join(root, "run"), { recursive: true });
    server = new LocalEndpointServer({
      socketPath,
      service,
      principalMapping: "self",
      allowPrivateDelegation: true,
    });
    await server.start();

    process.env.ABMIND_HOME = home;
    process.env.ABMIND_USER_ID = OWNER;
    process.env.ABMIND_ENDPOINT = socketPath;
    delete process.env.ABMIND_HOOKS_DISABLED;
    _resetAbmindEnv();
  });

  afterEach(async () => {
    await server.stop();
    service.close();
    manager.close();
    ledgerDb.close();
    if (savedEnv.get("MEMORY_TEST") === undefined) delete process.env.MEMORY_TEST;
    else process.env.MEMORY_TEST = savedEnv.get("MEMORY_TEST");
    for (const key of ENV_KEYS) {
      const value = savedEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    savedEnv.clear();
    _resetAbmindEnv();
    rmSync(root, { recursive: true, force: true });
  });

  function childEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    return isolatedChildEnv({
      ABMIND_HOME: home,
      ABMIND_ENDPOINT: socketPath,
      ABMIND_USER_ID: OWNER,
      ...overrides,
    });
  }

  function runCli(args: string[], overrides: NodeJS.ProcessEnv = {}): Promise<CliResult> {
    return new Promise((resolveCli) => {
      execFile("node", [CLI, ...args], {
        encoding: "utf8",
        timeout: 12_000,
        env: childEnv(overrides),
      }, (error, stdout, stderr) => {
        const status = error && typeof error.code === "number" ? error.code : error ? 1 : 0;
        resolveCli({ status, stdout: stdout ?? "", stderr: stderr ?? "" });
      });
    });
  }

  function runCliInput(input: string, overrides: NodeJS.ProcessEnv = {}, command = "hook-store"): Promise<CliResult> {
    return new Promise((resolveCli) => {
      const child = spawn("node", [CLI, command], { env: childEnv(overrides) });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), 12_000);
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf-8"); });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf-8"); });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolveCli({ status: code ?? 1, stdout, stderr });
      });
      child.stdin.end(input);
    });
  }

  function errorLog(): string {
    const path = hookErrorLogPath();
    return existsSync(path) ? readFileSync(path, "utf-8") : "";
  }

  function writePair(sessionId: string, turnId: string, prompt: string, tools?: string): void {
    mkdirSync(abmindHooksDir(), { recursive: true });
    writeFileSync(hookTurnPromptSidecarPath(sessionId, turnId), prompt, "utf-8");
    if (tools !== undefined) {
      writeFileSync(hookTurnToolsSidecarPath(sessionId, turnId), tools, "utf-8");
    }
  }

  function stopPayload(sessionId: string, turnId: string, reply: string, field: "prompt_id" | "turn_id" = "prompt_id"): string {
    return JSON.stringify({
      hook_event_name: "Stop",
      cwd: root,
      session_id: sessionId,
      [field]: turnId,
      last_assistant_message: reply,
    });
  }

  function promptSidecar(sessionId: string, turnId: string): string {
    return hookTurnPromptSidecarPath(sessionId, turnId);
  }

  function toolsSidecar(sessionId: string, turnId: string): string {
    return hookTurnToolsSidecarPath(sessionId, turnId);
  }

  async function withFakeService(
    handle: (request: AbmindRequestV1) => Promise<unknown>,
    run: (endpoint: string) => Promise<void>,
  ): Promise<void> {
    const fakeSocket = join(root, "run", `fake-${Math.random().toString(36).slice(2)}.sock`);
    const fakeServer = new LocalEndpointServer({
      socketPath: fakeSocket,
      service: { handle } as unknown as AbmindService,
      principalMapping: "self",
      allowPrivateDelegation: true,
    });
    await fakeServer.start();
    try { await run(fakeSocket); }
    finally { await fakeServer.stop(); }
  }

  it("emits the core parts then the wake-up block in raw and Codex envelopes", async () => {
    const raw = await runCli(["hook-wakeup"]);
    expect(raw.status).toBe(0);
    expect(raw.stdout.startsWith(`${expectedCore()}\n\n`)).toBe(true);
    expect(raw.stdout).toContain("[Current time:");
    expect(raw.stdout).toContain(MARK.flashback);

    const codex = await runCli(["hook-wakeup", "--format", "codex"]);
    expect(codex.status).toBe(0);
    expect(JSON.parse(codex.stdout)).toEqual({ systemMessage: raw.stdout });
  });

  it("delivers a larger piped wake-up output in full", async () => {
    const largeFacts = "PIPED-FACT-".repeat(3_500);
    writeFileSync(join(home, "memory", "core", "core_facts.md"), largeFacts, "utf-8");
    const result = await runCli(["hook-wakeup"]);
    expect(result.status).toBe(0);
    expect(result.stdout.length).toBeGreaterThan(38_000);
    expect(result.stdout).toContain("PIPED-FACT-".repeat(3_500));
    expect(result.stdout).toContain("[Current time:");
  });

  it("caps only the wake-up block with ABMIND_HOOK_WAKEUP_MAX_CHARS", async () => {
    const result = await runCli(["hook-wakeup"], { ABMIND_HOOK_WAKEUP_MAX_CHARS: "60" });
    expect(result.status).toBe(0);
    expect(result.stdout.startsWith(`${expectedCore()}\n\n`)).toBe(true);
    expect(result.stdout).toContain("[Current time:");
    expect(result.stdout).not.toContain("[Flashback]");
    expect(result.stdout).not.toContain(MARK.flashback);
  });

  it("honors MEMORY_TEST in the daemon alone", async () => {
    process.env.MEMORY_TEST = "ON";
    _resetAbmindEnv();
    const result = await runCli(["hook-wakeup"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(MARK.tools);
    expect(result.stdout).toContain("[Current time:");
    for (const marker of [MARK.soul, MARK.profile, MARK.notes, MARK.facts, MARK.flashback]) {
      expect(result.stdout).not.toContain(marker);
    }
  });

  it("keeps stdout empty and logs a reason when the daemon is absent", async () => {
    const result = await runCli(["hook-wakeup"], {
      ABMIND_ENDPOINT: join(root, "run", "missing.sock"),
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(errorLog()).toContain("abmind daemon is not running");
    expect(errorLog()).toContain("abmind start");
  });

  it("publishes nothing when either projection fails", async () => {
    await withFakeService(async (request) => {
      if (request.method === "system.negotiate") {
        return {
          ok: true,
          requestId: request.requestId,
          serverInstanceId: "fake",
          result: capabilityResponse(["system.negotiate", "private.modelContext"], {}),
        };
      }
      if (request.method === "private.modelContext") {
        const payload = request.payload as { projection?: string };
        if (payload.projection === "core") {
          return { ok: true, requestId: request.requestId, result: { text: "CORE-ONLY", memoryTest: false } };
        }
        return {
          ok: false,
          requestId: request.requestId,
          error: errorBodyV1("unavailable", "wake_up projection refused", "pre_dispatch"),
        };
      }
      throw new Error(`unexpected method ${request.method}`);
    }, async (endpoint) => {
      const result = await runCli(["hook-wakeup"], { ABMIND_ENDPOINT: endpoint });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
      expect(errorLog()).toContain("wake_up projection refused");
    });
  });

  it("refuses a foreign principal without publishing context", async () => {
    const result = await runCli(["hook-wakeup"], { ABMIND_USER_ID: FOREIGN });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(errorLog()).toContain("non_primary_memory_owner");
  });

  it("keeps wake-up silent on a daemon hydration refusal", async () => {
    setPersonalState(getMemoryDb(manager)!, "legacy", { reason: "hook hydration refusal" });
    const result = await runCli(["hook-wakeup"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(errorLog()).toContain("personal hydration refused");
  });

  it("does not inject retired maintenance or missing-persona blocks", async () => {
    rmSync(join(home, "memory", "core", "SOUL.md"));
    rmSync(join(home, "memory", "core", "agent_notes.md"));
    const sleepDir = join(home, "memory", "sleep");
    mkdirSync(sleepDir, { recursive: true });
    const oldSleep = join(sleepDir, "sleep_old.md");
    writeFileSync(oldSleep, "old cycle", "utf-8");
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(oldSleep, old, old);

    const result = await runCli(["hook-wakeup"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(MARK.tools);
    expect(result.stdout).toContain("[Current time:");
    expect(result.stdout).not.toContain("MEMORY MAINTENANCE");
    expect(result.stdout).not.toContain("SOUL BUNDLE MISSING");
    expect(errorLog()).not.toContain("extraction-pending");
  });

  it("times out a stalled wake-up read without publishing the core block", async () => {
    await withFakeService(async (request) => {
      if (request.method === "system.negotiate") {
        return {
          ok: true,
          requestId: request.requestId,
          serverInstanceId: "wakeup-stall",
          result: capabilityResponse(["system.negotiate", "private.modelContext"], {}),
        };
      }
      if (request.method === "private.modelContext") {
        const payload = request.payload as { projection?: string };
        if (payload.projection === "core") {
          return { ok: true, requestId: request.requestId, result: { text: "CORE-ONLY", memoryTest: false } };
        }
        return new Promise(() => {});
      }
      throw new Error(`unexpected method ${request.method}`);
    }, async (endpoint) => {
      const started = Date.now();
      const result = await runCli(["hook-wakeup"], { ABMIND_ENDPOINT: endpoint });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
      expect(Date.now() - started).toBeGreaterThanOrEqual(4_500);
    });
    expect(errorLog()).toContain("timed out after 5000ms");
  }, 15_000);

  it("keeps the disabled path silent and still removes stale prompt and tools sidecars", async () => {
    mkdirSync(abmindHooksDir(), { recursive: true });
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const stalePrompt = join(abmindHooksDir(), "last-prompt-old.txt");
    const staleTools = join(abmindHooksDir(), "tools-old.sidecar");
    const freshPrompt = join(abmindHooksDir(), "last-prompt-fresh.txt");
    writeFileSync(stalePrompt, "old", "utf-8");
    writeFileSync(staleTools, "old tool", "utf-8");
    writeFileSync(freshPrompt, "fresh", "utf-8");
    utimesSync(stalePrompt, old, old);
    utimesSync(staleTools, old, old);

    const result = await runCli(["hook-wakeup"], {
      ABMIND_HOOKS_DISABLED: "true",
      ABMIND_ENDPOINT: join(root, "run", "missing.sock"),
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(existsSync(stalePrompt)).toBe(false);
    expect(existsSync(staleTools)).toBe(false);
    expect(existsSync(freshPrompt)).toBe(true);
  });

  it("leaves the sidecars unchanged when hooks are disabled", async () => {
    writePair("sess-disabled", "turn-disabled", "prompt", "bash: disabled");
    const result = await runCliInput(stopPayload("sess-disabled", "turn-disabled", "reply"), {
      ABMIND_HOOKS_DISABLED: "true",
      ABMIND_ENDPOINT: join(root, "run", "missing.sock"),
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(existsSync(promptSidecar("sess-disabled", "turn-disabled"))).toBe(true);
    expect(existsSync(toolsSidecar("sess-disabled", "turn-disabled"))).toBe(true);
    expect(manager.loadRecentMessages(OWNER, "sess-disabled", 10)).toEqual([]);
  });

  it("captures a Stop turn with the exact session+turn pair and clears both sidecars", async () => {
    const recall = await runCliInput(JSON.stringify({
      hook_event_name: "UserPromptSubmit",
      session_id: "sess-ok",
      prompt_id: "turn-ok",
      prompt: "the user prompt",
    }), {}, "hook-recall");
    expect(recall.status).toBe(0);
    expect(readFileSync(promptSidecar("sess-ok", "turn-ok"), "utf-8")).toBe("the user prompt");
    const tool = await runCliInput(JSON.stringify({
      hook_event_name: "PostToolUse",
      session_id: "sess-ok",
      prompt_id: "turn-ok",
      tool_name: "shell",
      tool_input: { command: "ls" },
    }), {}, "hook-postToolUse");
    expect(tool.status).toBe(0);
    expect(readFileSync(toolsSidecar("sess-ok", "turn-ok"), "utf-8")).toBe("bash: ls\n");
    const result = await runCliInput(stopPayload("sess-ok", "turn-ok", "the reply"));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(existsSync(promptSidecar("sess-ok", "turn-ok"))).toBe(false);
    expect(existsSync(toolsSidecar("sess-ok", "turn-ok"))).toBe(false);

    const rows = manager.loadRecentMessages(OWNER, "sess-ok", 10);
    expect(rows.map((row) => [row.role, row.content])).toEqual([
      ["user", "the user prompt"],
      ["assistant", "the reply\n\n[tools used]\nbash: ls"],
    ]);
  });

  it("uses the tools block as assistant content when the reply is empty", async () => {
    writePair("sess-tools", "turn-tools", "prompt", "bash: pwd");
    const result = await runCliInput(stopPayload("sess-tools", "turn-tools", ""));
    expect(result.status).toBe(0);
    const rows = manager.loadRecentMessages(OWNER, "sess-tools", 10);
    expect(rows.map((row) => [row.role, row.content])).toEqual([
      ["user", "prompt"],
      ["assistant", "[tools used]\nbash: pwd"],
    ]);
    expect(existsSync(promptSidecar("sess-tools", "turn-tools"))).toBe(false);
  });

  it("skips a Stop with no matching prompt sidecar and leaves other turns alone", async () => {
    writePair("sess-other", "turn-other", "other prompt", "bash: other");
    const result = await runCliInput(stopPayload("sess-missing", "turn-missing", "reply"));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(manager.loadRecentMessages(OWNER, "sess-missing", 10)).toEqual([]);
    expect(existsSync(promptSidecar("sess-other", "turn-other"))).toBe(true);
    expect(existsSync(toolsSidecar("sess-other", "turn-other"))).toBe(true);
    expect(errorLog()).toContain("no matching prompt sidecar");
  });

  it("keeps identical successive turns distinct and a late Stop away from the next pair", async () => {
    writePair("sess-distinct", "turn-1", "same prompt", "bash: one");
    expect((await runCliInput(stopPayload("sess-distinct", "turn-1", "same reply"))).status).toBe(0);

    writePair("sess-distinct", "turn-2", "same prompt", "bash: two");
    expect((await runCliInput(stopPayload("sess-distinct", "turn-2", "same reply", "turn_id"))).status).toBe(0);
    expect(existsSync(promptSidecar("sess-distinct", "turn-2"))).toBe(false);

    expect(manager.loadRecentMessages(OWNER, "sess-distinct", 10)).toHaveLength(4);

    writePair("sess-distinct", "turn-3", "next prompt", "bash: three");
    expect((await runCliInput(stopPayload("sess-distinct", "turn-1", "same reply"))).status).toBe(0);
    expect(existsSync(promptSidecar("sess-distinct", "turn-3"))).toBe(true);
    expect(existsSync(toolsSidecar("sess-distinct", "turn-3"))).toBe(true);
    expect(manager.loadRecentMessages(OWNER, "sess-distinct", 10)).toHaveLength(4);
  });

  it("keeps concurrent sessions in the same working directory separate", async () => {
    writePair("sess-concurrent-a", "turn-1", "A prompt", "bash: a");
    writePair("sess-concurrent-b", "turn-1", "B prompt", "bash: b");
    expect((await runCliInput(stopPayload("sess-concurrent-a", "turn-1", "A reply"))).status).toBe(0);
    expect((await runCliInput(stopPayload("sess-concurrent-b", "turn-1", "B reply", "turn_id"))).status).toBe(0);

    expect(manager.loadRecentMessages(OWNER, "sess-concurrent-a", 10).map((row) => row.content))
      .toEqual(["A prompt", "A reply\n\n[tools used]\nbash: a"]);
    expect(manager.loadRecentMessages(OWNER, "sess-concurrent-b", 10).map((row) => row.content))
      .toEqual(["B prompt", "B reply\n\n[tools used]\nbash: b"]);
  });

  it("refuses an allowlisted foreign identity and preserves the sidecars", async () => {
    writePair("sess-foreign", "turn-foreign", "foreign prompt", "bash: secret");
    const result = await runCliInput(stopPayload("sess-foreign", "turn-foreign", "reply"), {
      ABMIND_USER_ID: FOREIGN,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(manager.loadRecentMessages(OWNER, "sess-foreign", 10)).toEqual([]);
    expect(existsSync(promptSidecar("sess-foreign", "turn-foreign"))).toBe(true);
    expect(existsSync(toolsSidecar("sess-foreign", "turn-foreign"))).toBe(true);
    expect(errorLog()).toContain("not_owner");
  });

  it("sends no mutation to an older daemon without the completion contract", async () => {
    let completions = 0;
    await withFakeService(async (request) => {
      if (request.method === "system.negotiate") {
        return {
          ok: true,
          requestId: request.requestId,
          serverInstanceId: "old",
          result: capabilityResponse(["system.negotiate", "private.lifecycleCompleteTurn"], {}),
        };
      }
      if (request.method === "private.lifecycleCompleteTurn") {
        completions++;
        return { ok: true, requestId: request.requestId, result: { status: "recorded" } };
      }
      throw new Error(`unexpected method ${request.method}`);
    }, async (endpoint) => {
      writePair("sess-old", "turn-old", "prompt", "bash: old");
      const result = await runCliInput(stopPayload("sess-old", "turn-old", "reply"), {
        ABMIND_ENDPOINT: endpoint,
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
    });
    expect(completions).toBe(0);
    expect(existsSync(promptSidecar("sess-old", "turn-old"))).toBe(true);
    expect(errorLog()).toContain("match CLI and daemon versions");
  });

  it("does not replay a completion on an unnegotiated replacement connection", async () => {
    const endpoint = join(root, "run", "replacement.sock");
    let connections = 0;
    const completionConnections: number[] = [];
    const fakeDaemon = createServer((socket) => {
      const connection = ++connections;
      const frames = createFrameAccumulator();
      socket.on("data", (chunk: Buffer) => {
        frames.push(chunk);
        let frame: ReturnType<typeof frames.readFrame>;
        while ((frame = frames.readFrame()) !== null) {
          const request = JSON.parse(frame.payload.toString("utf-8")) as AbmindRequestV1;
          if (request.method === "private.lifecycleCompleteTurn") {
            completionConnections.push(connection);
            socket.destroy();
            return;
          }
          const features: Record<string, string> = connection === 1
            ? { [CLI_HOOK_COMPLETION_FEATURE]: CLI_HOOK_COMPLETION_CONTRACT }
            : {};
          const response = {
            ok: true,
            requestId: request.requestId,
            result: capabilityResponse(["system.negotiate", "private.lifecycleCompleteTurn"], features),
          };
          socket.write(encodeFrame(Buffer.from(JSON.stringify(response))));
        }
      });
    });
    await new Promise<void>((ready) => fakeDaemon.listen(endpoint, ready));
    try {
      writePair("sess-reconnect", "turn-reconnect", "prompt", "bash: reconnect");
      const result = await runCliInput(stopPayload("sess-reconnect", "turn-reconnect", "reply"), {
        ABMIND_ENDPOINT: endpoint,
      });
      expect(result).toEqual({ status: 0, stdout: "", stderr: "" });
      expect(completionConnections).toEqual([1]);
      expect(existsSync(promptSidecar("sess-reconnect", "turn-reconnect"))).toBe(true);
      expect(existsSync(toolsSidecar("sess-reconnect", "turn-reconnect"))).toBe(true);
      expect(errorLog()).toContain("Daemon connection lost");
    } finally {
      await new Promise<void>((closed) => fakeDaemon.close(() => closed()));
    }
  });

  it("preserves sidecars on a rejected or failed lifecycle result", async () => {
    const cases = [
      { session: "sess-rejected", turn: "turn-rejected", result: { status: "skipped", reason: "rejected" } },
      {
        session: "sess-failed",
        turn: "turn-failed",
        result: { status: "failed", diagnostic: { operation: "completeTurn", code: "BOOM", message: "boom" } },
      },
    ];
    for (const testCase of cases) {
      await withFakeService(async (request) => {
        if (request.method === "system.negotiate") {
          return {
            ok: true,
            requestId: request.requestId,
            serverInstanceId: "refusal",
            result: capabilityResponse(["system.negotiate", "private.lifecycleCompleteTurn"], {
              [CLI_HOOK_COMPLETION_FEATURE]: CLI_HOOK_COMPLETION_CONTRACT,
            }),
          };
        }
        if (request.method === "private.lifecycleCompleteTurn") {
          return { ok: true, requestId: request.requestId, result: testCase.result };
        }
        throw new Error(`unexpected method ${request.method}`);
      }, async (endpoint) => {
        writePair(testCase.session, testCase.turn, "prompt", "bash: refusal");
        const result = await runCliInput(stopPayload(testCase.session, testCase.turn, "reply"), {
          ABMIND_ENDPOINT: endpoint,
        });
        expect(result.status).toBe(0);
        expect(result.stdout).toBe("");
      });
      expect(existsSync(promptSidecar(testCase.session, testCase.turn))).toBe(true);
      expect(existsSync(toolsSidecar(testCase.session, testCase.turn))).toBe(true);
    }
    expect(errorLog()).toContain("capture skipped: rejected");
    expect(errorLog()).toContain("capture failed: BOOM");
  });

  it("preserves both sidecars on a partial recorded result", async () => {
    await withFakeService(async (request) => {
      if (request.method === "system.negotiate") {
        return {
          ok: true,
          requestId: request.requestId,
          serverInstanceId: "partial",
          result: capabilityResponse(["system.negotiate", "private.lifecycleCompleteTurn"], {
            [CLI_HOOK_COMPLETION_FEATURE]: CLI_HOOK_COMPLETION_CONTRACT,
          }),
        };
      }
      if (request.method === "private.lifecycleCompleteTurn") {
        return {
          ok: true,
          requestId: request.requestId,
          result: { status: "recorded", messageIds: [1], reconciled: 0, rejected: 1, executionId: "turn-partial" },
        };
      }
      throw new Error(`unexpected method ${request.method}`);
    }, async (endpoint) => {
      writePair("sess-partial", "turn-partial", "prompt", "bash: partial");
      const result = await runCliInput(stopPayload("sess-partial", "turn-partial", "reply"), {
        ABMIND_ENDPOINT: endpoint,
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
    });
    expect(existsSync(promptSidecar("sess-partial", "turn-partial"))).toBe(true);
    expect(existsSync(toolsSidecar("sess-partial", "turn-partial"))).toBe(true);
    expect(errorLog()).toContain("partial capture");
  });

  it("preserves both sidecars when a recorded result omits the rejected count", async () => {
    await withFakeService(async (request) => {
      if (request.method === "system.negotiate") {
        return {
          ok: true,
          requestId: request.requestId,
          serverInstanceId: "no-count",
          result: capabilityResponse(["system.negotiate", "private.lifecycleCompleteTurn"], {
            [CLI_HOOK_COMPLETION_FEATURE]: CLI_HOOK_COMPLETION_CONTRACT,
          }),
        };
      }
      if (request.method === "private.lifecycleCompleteTurn") {
        return {
          ok: true,
          requestId: request.requestId,
          result: { status: "recorded", messageIds: [1], reconciled: 0, executionId: "turn-no-count" },
        };
      }
      throw new Error(`unexpected method ${request.method}`);
    }, async (endpoint) => {
      writePair("sess-no-count", "turn-no-count", "prompt", "bash: no-count");
      const result = await runCliInput(stopPayload("sess-no-count", "turn-no-count", "reply"), {
        ABMIND_ENDPOINT: endpoint,
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
    });
    expect(existsSync(promptSidecar("sess-no-count", "turn-no-count"))).toBe(true);
    expect(existsSync(toolsSidecar("sess-no-count", "turn-no-count"))).toBe(true);
    expect(errorLog()).toContain("without a rejected count");
  });

  it("preserves sidecars when the completion response is lost, then replays once", async () => {
    const proxyPath = join(root, "run", "drop.sock");
    const proxy = await startResponseDroppingProxy(socketPath, proxyPath);
    try {
      writePair("sess-replay", "turn-a", "A prompt", "bash: a");
      const first = await runCliInput(stopPayload("sess-replay", "turn-a", "A reply"), {
        ABMIND_ENDPOINT: proxyPath,
      });
      expect(first.status).toBe(0);
      expect(first.stdout).toBe("");
      expect(existsSync(promptSidecar("sess-replay", "turn-a"))).toBe(true);
      expect(existsSync(toolsSidecar("sess-replay", "turn-a"))).toBe(true);
      await waitFor(() => manager.loadRecentMessages(OWNER, "sess-replay", 10).length === 2);
      expect(errorLog()).toContain("timed out");

      writePair("sess-replay", "turn-b", "B prompt", "bash: b");
      const later = await runCliInput(stopPayload("sess-replay", "turn-b", "B reply"), {
        ABMIND_ENDPOINT: socketPath,
      });
      expect(later.status).toBe(0);
      expect(manager.loadRecentMessages(OWNER, "sess-replay", 10)).toHaveLength(4);
      expect(existsSync(promptSidecar("sess-replay", "turn-a"))).toBe(true);

      const retry = await runCliInput(stopPayload("sess-replay", "turn-a", "A reply"), {
        ABMIND_ENDPOINT: socketPath,
      });
      expect(retry.status).toBe(0);
      expect(retry.stdout).toBe("");
      expect(existsSync(promptSidecar("sess-replay", "turn-a"))).toBe(false);
      expect(existsSync(toolsSidecar("sess-replay", "turn-a"))).toBe(false);
      expect(manager.loadRecentMessages(OWNER, "sess-replay", 10)).toHaveLength(4);
    } finally {
      await proxy.close();
    }
  }, 20_000);

  it("preserves sidecars when a completion stalls past the store deadline", async () => {
    await withFakeService(async (request) => {
      if (request.method === "system.negotiate") {
        return {
          ok: true,
          requestId: request.requestId,
          serverInstanceId: "stall",
          result: capabilityResponse(["system.negotiate", "private.lifecycleCompleteTurn"], {
            [CLI_HOOK_COMPLETION_FEATURE]: CLI_HOOK_COMPLETION_CONTRACT,
          }),
        };
      }
      if (request.method === "private.lifecycleCompleteTurn") {
        return new Promise(() => {});
      }
      throw new Error(`unexpected method ${request.method}`);
    }, async (endpoint) => {
      writePair("sess-stall", "turn-stall", "prompt", "bash: stall");
      const result = await runCliInput(stopPayload("sess-stall", "turn-stall", "reply"), {
        ABMIND_ENDPOINT: endpoint,
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
    });
    expect(existsSync(promptSidecar("sess-stall", "turn-stall"))).toBe(true);
    expect(existsSync(toolsSidecar("sess-stall", "turn-stall"))).toBe(true);
    expect(errorLog()).toContain("timed out");
  }, 15_000);
});

async function startResponseDroppingProxy(upstreamPath: string, proxyPath: string): Promise<{ close: () => Promise<void> }> {
  const proxy = createServer((client: Socket) => {
    const upstream = createConnection(upstreamPath);
    let dropResponses = false;
    const clientFrames = createFrameAccumulator();

    client.on("data", (chunk: Buffer) => {
      try { clientFrames.push(chunk); }
      catch { client.destroy(); upstream.destroy(); return; }
      let frame: ReturnType<typeof clientFrames.readFrame>;
      while ((frame = clientFrames.readFrame()) !== null) {
        try {
          const request = JSON.parse(frame.payload.toString("utf-8")) as { method?: string };
          if (request.method === "private.lifecycleCompleteTurn") dropResponses = true;
        } catch { /* malformed client frame: forward it and let the daemon reject */ }
        upstream.write(encodeFrame(frame.payload));
      }
    });
    upstream.on("data", (chunk: Buffer) => {
      if (!dropResponses) client.write(chunk);
    });
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    proxy.once("error", rejectListen);
    proxy.listen(proxyPath, () => {
      proxy.off("error", rejectListen);
      resolveListen();
    });
  });

  return {
    close: () => new Promise<void>((resolveClose) => {
      proxy.close(() => resolveClose());
    }),
  };
}
