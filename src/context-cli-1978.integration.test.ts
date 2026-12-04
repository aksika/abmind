/**
 * #1978 — daemon-backed context CLI regressions.
 *
 * Proves `abmind bundle` and `abmind wake-up` through the built dispatcher,
 * a real Unix socket, and the production service dispatch. The service owns
 * the manager, so MEMORY_TEST is evaluated daemon-side; the child CLI only
 * resolves the primary identity and requests one projection.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { MemoryManager, getMemoryDb } from "./memory-manager.js";
import { AbmindService } from "./abmind-service.js";
import { LocalEndpointServer } from "./local-endpoint-server.js";
import { makeMemoryTestConfig } from "./test-helpers.js";
import { setPersonalState } from "./personal-schema.js";
import { storeDurable } from "./personal-durable.js";
import { _resetAbmindEnv } from "./env-schema.js";
import { isolatedChildEnv } from "./test-support/runtime-isolation.js";
import { ABMIND_PROTOCOL_VERSION, errorBodyV1 } from "./abmind-protocol.js";
import type { AbmindRequestV1 } from "./abmind-protocol.js";

const CLI = resolve(__dirname, "../dist/cli/abmind.js");
const OWNER = "context-cli-owner";
const FOREIGN = "context-cli-foreign";

const MARK = {
  soul: "CTXCLI-SOUL-1",
  profile: "CTXCLI-PROFILE-1",
  notes: "CTXCLI-NOTES-1",
  tools: "CTXCLI-TOOLS-1",
  facts: "CTXCLI-FACTS-1",
  flashback: "CTXCLI-FLASHBACK-1",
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
    authorityBasis: "context-cli wake-up fixture",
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

function splitWakeUpFooter(stdout: string): { body: string; footer: string } {
  const start = stdout.lastIndexOf("\n\n--- ");
  return { body: stdout.slice(0, start), footer: stdout.slice(start) };
}

function makeOldDaemonService(): AbmindService {
  // An older daemon still advertises private.modelContext but its strict
  // validator rejects the new projection field. This is the version mismatch
  // the CLI must translate into actionable advice.
  return {
    handle: async (request: AbmindRequestV1) => {
      if (request.method === "system.negotiate") {
        return {
          ok: true,
          requestId: request.requestId,
          serverInstanceId: "old-daemon",
          result: {
            version: ABMIND_PROTOCOL_VERSION,
            methods: ["system.negotiate", "private.modelContext"],
            domains: ["system", "private"],
            features: {},
          },
        };
      }
      return {
        ok: false,
        requestId: request.requestId,
        error: errorBodyV1("validation_error", "unknown field: projection", "pre_dispatch"),
      };
    },
  } as unknown as AbmindService;
}

describe("daemon-backed context CLI (#1978)", () => {
  let root: string;
  let home: string;
  let socketPath: string;
  let manager: MemoryManager;
  let service: AbmindService;
  let server: LocalEndpointServer;
  let savedMemoryTest: string | undefined;

  beforeEach(async () => {
    savedMemoryTest = process.env["MEMORY_TEST"];
    root = mkdtempSync(join(tmpdir(), "abmind-context-cli-"));
    home = join(root, "home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "manifest.json"), JSON.stringify({ encryptionUser: OWNER }), "utf-8");

    const memoryDir = join(home, "memory");
    writeCoreFiles(memoryDir);
    manager = new MemoryManager(makeMemoryTestConfig(memoryDir), { ownerSnapshot: OWNER });
    await manager.initialize({ skipEmbeddingCheck: true });
    setPersonalState(getMemoryDb(manager)!, "ready", { reason: "context CLI test ready" });
    insertFlashback(manager);

    service = new AbmindService({
      serverInstanceId: "context-cli-test",
      mode: "daemon",
      manager,
      operational: null,
      requestLedgerDb: null,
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
  });

  afterEach(async () => {
    await server.stop();
    service.close();
    manager.close();
    if (savedMemoryTest === undefined) delete process.env["MEMORY_TEST"];
    else process.env["MEMORY_TEST"] = savedMemoryTest;
    _resetAbmindEnv();
    rmSync(root, { recursive: true, force: true });
  });

  function runCli(args: string[], overrides: NodeJS.ProcessEnv = {}): Promise<{ status: number; stdout: string; stderr: string }> {
    return new Promise((resolveCli) => {
      execFile("node", [CLI, ...args], {
        encoding: "utf8",
        timeout: 10_000,
        env: isolatedChildEnv({
          ABMIND_HOME: home,
          ABMIND_ENDPOINT: socketPath,
          ...overrides,
        }),
      }, (error, stdout, stderr) => {
        const status = error && typeof error.code === "number" ? error.code : error ? 1 : 0;
        resolveCli({ status, stdout: stdout ?? "", stderr: stderr ?? "" });
      });
    });
  }

  it("serves the exact bundle and wake-up body/footer from the daemon", async () => {
    const bundle = await runCli(["bundle"]);
    expect(bundle.status).toBe(0);
    expect(bundle.stdout).toBe(`${expectedCore()}\n`);

    const wakeUp = await runCli(["wake-up"]);
    expect(wakeUp.status).toBe(0);
    const { body, footer } = splitWakeUpFooter(wakeUp.stdout);
    expect(body).toContain("[Current time:");
    expect(body).toContain(MARK.flashback);
    expect(footer).toBe(`\n\n--- ${body.length} chars, maxChars=5000 ---\n`);
  });

  it("bounds the wake-up body with --max-chars and keeps the empty message for a zero budget", async () => {
    const budgeted = await runCli(["wake-up", "--max-chars", "60"]);
    expect(budgeted.status).toBe(0);
    const { body, footer } = splitWakeUpFooter(budgeted.stdout);
    expect(body.length).toBeLessThanOrEqual(60);
    expect(body).toContain("[Current time:");
    expect(body).not.toContain("[Flashback]");
    expect(footer).toBe(`\n\n--- ${body.length} chars, maxChars=60 ---\n`);

    const empty = await runCli(["wake-up", "--max-chars", "0"]);
    expect(empty.status).toBe(0);
    expect(empty.stdout).toBe("No wake-up context available.\n");
  });

  it("lets the daemon decide MEMORY_TEST suppression while the CLI flag is off", async () => {
    process.env["MEMORY_TEST"] = "ON";
    _resetAbmindEnv();

    const bundle = await runCli(["bundle"]);
    expect(bundle.status).toBe(0);
    expect(bundle.stdout).toBe(`# Tools\n\n${MARK.tools}\n`);

    const wakeUp = await runCli(["wake-up"]);
    expect(wakeUp.status).toBe(0);
    const { body } = splitWakeUpFooter(wakeUp.stdout);
    expect(body).toContain("[Current time:");
    expect(body).not.toContain("[Flashback]");
    expect(body).not.toContain(MARK.flashback);
  });

  it("keeps stdout empty for a malformed --max-chars value", async () => {
    const result = await runCli(["wake-up", "--max-chars", "nope"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("requires a number");
  });

  it("fails the absent-socket path without initializing a CLI memory directory", async () => {
    const freshHome = join(root, "fresh-home");
    mkdirSync(freshHome, { recursive: true });
    writeFileSync(join(freshHome, "manifest.json"), JSON.stringify({ encryptionUser: OWNER }), "utf-8");

    for (const command of ["bundle", "wake-up"]) {
      const result = await runCli([command], {
        ABMIND_HOME: freshHome,
        ABMIND_ENDPOINT: join(freshHome, "run", "missing.sock"),
      });
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("abmind start");
    }
    expect(existsSync(join(freshHome, "memory"))).toBe(false);
  });

  it("refuses a foreign principal on a delegation-permitting socket", async () => {
    for (const command of ["bundle", "wake-up"]) {
      const result = await runCli([command], { ABMIND_USER_ID: FOREIGN });
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("non_primary_memory_owner");
    }
  });

  it("reports the daemon's hydration refusal for both projections", async () => {
    setPersonalState(getMemoryDb(manager)!, "legacy", { reason: "context CLI refusal test" });
    for (const command of ["bundle", "wake-up"]) {
      const result = await runCli([command]);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("personal hydration refused");
    }
  });

  it("preserves the daemon's response-size refusal", async () => {
    writeFileSync(join(home, "memory", "core", "core_facts.md"), "X".repeat(140 * 1024), "utf-8");
    const result = await runCli(["bundle"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("exceeds maximum size");
  });

  it("advises matching versions when an older daemon rejects the projection field", async () => {
    const oldSocket = join(root, "run", "old.sock");
    const oldServer = new LocalEndpointServer({
      socketPath: oldSocket,
      service: makeOldDaemonService(),
      principalMapping: "self",
      allowPrivateDelegation: true,
    });
    await oldServer.start();
    try {
      for (const command of ["bundle", "wake-up"]) {
        const result = await runCli([command], { ABMIND_ENDPOINT: oldSocket });
        expect(result.status).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain("match CLI and daemon versions");
      }
    } finally {
      await oldServer.stop();
    }
  });
});
