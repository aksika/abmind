/** The built personal CLI notifies the real daemon after cross-process writes. */
import { describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { createServer as createSocketServer, type AddressInfo, type Server as SocketServer, type Socket } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AbmindServiceHost } from "./abmind-service-host.js";
import { InjectableProcessIdentity } from "./abmind-owner-lease.js";
import { createBackup } from "./backup.js";
import { _resetAbmindEnv } from "./env-schema.js";
import { ensureInitialized } from "./ensure-initialized.js";
import { LocalEndpointServer } from "./local-endpoint-server.js";
import { initializeDatabase } from "./memory-db.js";
import { getMemoryDb } from "./memory-manager.js";
import { storeDurable } from "./personal-durable.js";
import { setPersonalState } from "./personal-schema.js";
import { buildRecallProjection, recallProjectionStatus } from "./recall-projection-build.js";
import { makeMemoryTestConfig } from "./test-helpers.js";
import { isolatedChildEnv } from "./test-support/runtime-isolation.js";

const CLI = resolve(__dirname, "../dist/cli/abmind-personal.js");
const OWNER = "vector-cli-owner";

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for vector upkeep");
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
}

describe("personal CLI vector notification", () => {
  it("notifies after corrections, scope changes, and projection builds; offline writes still succeed", async () => {
    const root = mkdtempSync(join(tmpdir(), "vector-cli-"));
    const home = join(root, "home");
    const memoryDir = join(home, "memory");
    const socketPath = join(root, "daemon.sock");
    const keyFile = join(home, "secret", "abmind.key");
    mkdirSync(memoryDir, { recursive: true });
    mkdirSync(join(home, "secret"), { recursive: true });
    writeFileSync(join(home, "manifest.json"), JSON.stringify({ encryptionUser: OWNER }));
    writeFileSync(keyFile, "12".repeat(32));

    const envKeys = ["ABMIND_HOME", "ABMIND_USER_ID", "ABMIND_KEY_FILE", "EMBEDDING_ENABLED", "EMBEDDING_PROVIDER", "EMBEDDING_MODEL", "EMBEDDING_URL", "EMBEDDING_DIMENSIONS"] as const;
    const savedEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
    const provider = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify(request.url?.startsWith("/api/embed")
          ? { embeddings: [[0, 1, 0, 0, 0, 0, 0, 0]] }
          : { models: [{ name: "nomic-embed-text" }] }));
      });
    });
    await new Promise<void>((resolveServer) => provider.listen(0, "127.0.0.1", resolveServer));
    const url = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
    Object.assign(process.env, {
      ABMIND_HOME: home, ABMIND_USER_ID: OWNER, ABMIND_KEY_FILE: keyFile,
      EMBEDDING_ENABLED: "true", EMBEDDING_PROVIDER: "ollama", EMBEDDING_MODEL: "nomic-embed-text", EMBEDDING_URL: url, EMBEDDING_DIMENSIONS: "8",
    });
    _resetAbmindEnv();

    let host: AbmindServiceHost | undefined;
    let server: LocalEndpointServer | undefined;
    let stuckEndpoint: SocketServer | undefined;
    let stuckSocket: Socket | undefined;
    try {
      const initialDb = initializeDatabase(join(memoryDir, "memory.db"));
      ensureInitialized(initialDb, memoryDir);
      setPersonalState(initialDb, "ready", { reason: "CLI notification test" });
      const messageId = Number(initialDb.prepare(
        "INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES (?, 'session', 'user', ?, 1000)",
      ).run(OWNER, "the user provided the correction").lastInsertRowid);
      const durable = storeDurable(initialDb, {
        userId: OWNER, memoryType: "fact", content: "original memory", authority: "inference",
        authorityBasis: "test", applicabilityScope: { scope: "general" }, provenance: {},
        evidence: [{ kind: "direct", ref: "direct", excerpt: "original memory", classification: 1 }], actorId: "test",
      });
      expect(buildRecallProjection(initialDb, OWNER, { verifiedBackup: true }).ok).toBe(true);
      initialDb.close();

      host = new AbmindServiceHost({
        mode: "daemon", memory: makeMemoryTestConfig(memoryDir),
        policy: { principalId: OWNER, role: "local_user", grantedDomains: ["system", "private", "operator"], authenticatedBy: "embedded" },
        leaseRoot: join(root, "leases"),
        processIdentity: new InjectableProcessIdentity({ pid: 7201, startToken: "vector-cli-boot" }),
      });
      await host.start();
      const db = getMemoryDb(host.manager!);
      if (!db) throw new Error("host database missing");
      server = new LocalEndpointServer({ socketPath, service: host.service! });
      await server.start();
      await waitFor(() => recallProjectionStatus(db).vectorsIndexed === 1);

      const runCli = (args: string[]): Promise<{ stdout: string; stderr: string; status: number }> => new Promise((resolveCli) => {
        execFile(process.execPath, [CLI, ...args], {
          encoding: "utf8", timeout: 10_000,
          env: isolatedChildEnv({
            ABMIND_HOME: home, ABMIND_USER_ID: OWNER, ABMIND_KEY_FILE: keyFile,
            ABMIND_ENDPOINT: socketPath, MEMORY_DIR: memoryDir,
            EMBEDDING_ENABLED: "true", EMBEDDING_PROVIDER: "ollama", EMBEDDING_MODEL: "nomic-embed-text", EMBEDDING_URL: url, EMBEDDING_DIMENSIONS: "8",
          }),
        }, (error, stdout, stderr) => resolveCli({
          status: error && typeof error.code === "number" ? error.code : error ? 1 : 0,
          stdout: stdout ?? "", stderr: stderr ?? "",
        }));
      });
      const correctionArgs = ["--durable-id", String(durable.id), "--expected-revision", "1", "--evidence-message-ids", String(messageId)];
      const requestCount = host.service!.requestCount;
      const rejected = await runCli([
        "--action", "correct", "--durable-id", String(durable.id), "--expected-revision", "99",
        "--evidence-message-ids", String(messageId), "--content", "stale correction",
      ]);
      expect(rejected.status).toBe(1);
      expect(JSON.parse(rejected.stdout)).toMatchObject({ ok: false });
      expect(host.service!.requestCount).toBe(requestCount);

      const correction = await runCli(["--action", "correct", ...correctionArgs, "--content", "corrected memory"]);
      expect(correction.status).toBe(0);
      expect(JSON.parse(correction.stdout)).toMatchObject({ ok: true, result: { revision: 2 } });
      await waitFor(() => recallProjectionStatus(db).vectorsIndexed === 1
        && (db.prepare("SELECT source_version FROM recall_vectors LIMIT 1").get() as { source_version: string } | undefined)?.source_version === "2");

      const scope = await runCli([
        "--action", "scope", "--durable-id", String(durable.id), "--expected-revision", "2",
        "--evidence-message-ids", String(messageId), "--scope", '{"scope":"work"}',
      ]);
      expect(scope.status).toBe(0);
      expect(JSON.parse(scope.stdout)).toMatchObject({ ok: true });
      await waitFor(() => recallProjectionStatus(db).vectorsIndexed === 2);

      const backupPath = join(root, "backup.abm");
      createBackup(db, memoryDir, undefined, backupPath, { dbOnly: true });
      const build = await runCli(["--action", "projection-build", "--backup", backupPath]);
      expect(build.status).toBe(0);
      expect(JSON.parse(build.stdout)).toMatchObject({ ok: true, result: { ok: true, generation: 2 } });
      await waitFor(() => recallProjectionStatus(db).vectorsIndexed === 2);

      await server.stop();
      server = undefined;
      const offline = await runCli([
        "--action", "correct", "--durable-id", String(durable.id), "--expected-revision", "2",
        "--evidence-message-ids", String(messageId), "--content", "offline correction",
      ]);
      expect(offline.status).toBe(0);
      expect(JSON.parse(offline.stdout)).toMatchObject({ ok: true, result: { revision: 3 } });
      expect(offline.stderr).toContain("vector upkeep was not scheduled");

      stuckEndpoint = createSocketServer((socket) => {
        stuckSocket = socket;
        socket.resume();
      });
      await new Promise<void>((resolveServer) => stuckEndpoint!.listen(socketPath, resolveServer));
      const stalled = await runCli([
        "--action", "correct", "--durable-id", String(durable.id), "--expected-revision", "3",
        "--evidence-message-ids", String(messageId), "--content", "correction with stalled daemon",
      ]);
      expect(stalled.status).toBe(0);
      expect(JSON.parse(stalled.stdout)).toMatchObject({ ok: true, result: { revision: 4 } });
      expect(stalled.stderr).toContain("vector upkeep was not scheduled");
    } finally {
      stuckSocket?.destroy();
      if (stuckEndpoint) await new Promise<void>((resolveServer) => stuckEndpoint!.close(() => resolveServer()));
      await server?.stop();
      await host?.stop();
      await new Promise<void>((resolveServer) => provider.close(() => resolveServer()));
      for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      _resetAbmindEnv();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
