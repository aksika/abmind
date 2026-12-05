/**
 * #1983 acceptance — daemon-owned recall vector upkeep.
 *
 * The external boundary is a deterministic local HTTP endpoint implementing
 * the Ollama embed shape. Everything else runs the real daemon host,
 * projection, store and owned-recall composition.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { AbmindServiceHost } from "./abmind-service-host.js";
import { canonicalDatabaseIdentity, InjectableProcessIdentity } from "./abmind-owner-lease.js";
import { AbmindClient } from "./abmind-client.js";
import { LocalEndpointServer } from "./local-endpoint-server.js";
import { LocalTransport } from "./local-transport.js";
import { ABMIND_PROTOCOL_VERSION, type AbmindRequestV1, type ServiceCallContext } from "./abmind-protocol.js";
import { _resetAbmindEnv } from "./env-schema.js";
import { initializeDatabase } from "./memory-db.js";
import { ensureInitialized } from "./ensure-initialized.js";
import { getLogLevel, setLogLevel } from "./mem-logger.js";
import { getMemoryDb } from "./memory-manager.js";
import { makeMemoryTestConfig } from "./test-helpers.js";
import { setPersonalState } from "./personal-schema.js";
import { storeDurable } from "./personal-durable.js";
import { backfillRecallVectors, buildRecallProjection, recallProjectionStatus } from "./recall-projection-build.js";
import { RecallVectorMaintainer } from "./recall-vector-maintenance.js";
import { ownedRecall } from "./owned-recall.js";
import { OWNED_RECALL_CONTRACT } from "./owned-recall-contract.js";
import { runDiagnostics } from "./operator-diagnostics.js";
import { resetContinuationsForTests } from "./owned-continuation.js";
import { resetEmbedGateForTests } from "./owned-embedding-gate.js";

const OWNER = "vector-owner";
const DIM = 8;

function axis(index: number): Float32Array {
  const vector = new Float32Array(DIM);
  vector[index] = 1;
  return vector;
}

/** Paraphrase fixture: lexical tokens differ, the vectors agree. */
function vectorFor(text: string): Float32Array {
  return /(boat|harbor|ferry|schedule)/i.test(text) ? axis(1) : axis(2);
}

interface EmbedFixture {
  url: string;
  mode: "ok" | "fail" | "hang";
  requests: number;
  aborted: number;
  close: () => Promise<void>;
}

async function createEmbedFixture(): Promise<EmbedFixture> {
  const fixture: EmbedFixture = {
    url: "",
    mode: "ok",
    requests: 0,
    aborted: 0,
    close: async () => {},
  };
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let raw = "";
    request.setEncoding("utf-8");
    request.on("data", (chunk: string) => { raw += chunk; });
    request.on("end", () => {
      if (!request.url?.startsWith("/api/embed")) {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ models: [{ name: "nomic-embed-text" }] }));
        return;
      }
      fixture.requests++;
      if (fixture.mode === "fail") {
        response.writeHead(500).end("fixture failure");
        return;
      }
      if (fixture.mode === "hang") {
        response.on("close", () => { if (!response.writableEnded) fixture.aborted++; });
        return;
      }
      let input: string[] = [];
      try {
        const body = JSON.parse(raw) as { input?: unknown };
        input = Array.isArray(body.input)
          ? body.input.filter((value): value is string => typeof value === "string")
          : [];
      } catch {
        // Malformed fixture input returns an empty embedding list below.
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ embeddings: input.map((text) => [...vectorFor(text)]) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  fixture.url = `http://127.0.0.1:${address.port}`;
  fixture.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return fixture;
}

const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  "ABMIND_HOME",
  "ABMIND_USER_ID",
  "EMBEDDING_ENABLED",
  "EMBEDDING_URL",
  "EMBEDDING_MODEL",
  "EMBEDDING_DIMENSIONS",
  "EMBEDDING_SIMILARITY_THRESHOLD",
] as const;

let fixture: EmbedFixture;
let tmpDir: string;
let savedLogLevel: ReturnType<typeof getLogLevel>;

beforeAll(async () => {
  fixture = await createEmbedFixture();
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env["EMBEDDING_ENABLED"] = "true";
  process.env["EMBEDDING_URL"] = fixture.url;
  process.env["EMBEDDING_MODEL"] = "nomic-embed-text";
  process.env["EMBEDDING_DIMENSIONS"] = String(DIM);
  process.env["EMBEDDING_SIMILARITY_THRESHOLD"] = "0.5";
  savedLogLevel = getLogLevel();
  _resetAbmindEnv();
});

afterAll(async () => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  setLogLevel(savedLogLevel);
  _resetAbmindEnv();
  await fixture.close();
});

beforeEach(() => {
  fixture.mode = "ok";
  fixture.requests = 0;
  fixture.aborted = 0;
  tmpDir = mkdtempSync(join(tmpdir(), "recall-vectors-"));
  const home = join(tmpDir, "home");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "manifest.json"), JSON.stringify({ encryptionUser: OWNER }));
  process.env["ABMIND_HOME"] = home;
  delete process.env["ABMIND_USER_ID"];
  _resetAbmindEnv();
  resetContinuationsForTests();
  resetEmbedGateForTests();
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function openReadyDb(memoryDir: string): Database.Database {
  const db = initializeDatabase(join(memoryDir, "memory.db"));
  ensureInitialized(db, memoryDir);
  setPersonalState(db, "ready", { reason: "vector maintenance test ready" });
  return db;
}

function seedDurable(db: Database.Database, content: string): number {
  return storeDurable(db, {
    userId: OWNER,
    memoryType: "fact",
    content,
    authority: "inference",
    authorityBasis: "test evidence",
    applicabilityScope: { scope: "general" },
    provenance: {},
    evidence: [{ kind: "direct", ref: "direct", excerpt: content, classification: 1 }],
    actorId: "test",
  }).id;
}

function vectorCount(db: Database.Database): number {
  return (db.prepare("SELECT COUNT(*) AS c FROM recall_vectors").get() as { c: number }).c;
}

async function waitFor(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("timed out waiting for vector upkeep");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function serviceContext(): ServiceCallContext {
  return {
    principalId: OWNER,
    role: "local_user",
    grantedDomains: new Set(["system", "private", "operational"]),
    authenticatedBy: "embedded",
  };
}

function storeRequest(key: string, content: string): AbmindRequestV1<"private.instantStore"> {
  return {
    version: ABMIND_PROTOCOL_VERSION,
    requestId: `request-${key}`,
    method: "private.instantStore",
    idempotencyKey: key,
    payload: {
      userId: OWNER,
      contentEn: content,
      contentOriginal: content,
      memoryType: "fact",
      emotionScore: 0,
    },
  };
}

async function startDaemonHost(memoryDir: string): Promise<AbmindServiceHost> {
  const host = new AbmindServiceHost({
    mode: "daemon",
    memory: makeMemoryTestConfig(memoryDir),
    policy: {
      principalId: OWNER,
      role: "local_user",
      grantedDomains: ["system", "private", "operational"],
      authenticatedBy: "embedded",
    },
    leaseRoot: join(memoryDir, "leases"),
    lifecycleWriteOwners: [OWNER],
    processIdentity: new InjectableProcessIdentity({ pid: 7101, startToken: "vector-boot" }),
  });
  await host.start();
  return host;
}

function diagnosticStatus(checks: Awaited<ReturnType<typeof runDiagnostics>>): string | undefined {
  return checks.find((check) => check.id === "recall-vectors")?.status;
}

describe("daemon recall vector upkeep", () => {
  it("embeds a stored durable and owned recall serves it without the CLI", async () => {
    const host = await startDaemonHost(tmpDir);
    try {
      const db = getMemoryDb(host.manager!);
      if (!db) throw new Error("host database missing");
      expect(buildRecallProjection(db, OWNER, { verifiedBackup: true }).ok).toBe(true);

      const stored = await host.service!.handle(
        storeRequest("store-paraphrase", "the boat leaves at nine"),
        serviceContext(),
      );
      expect(stored.ok).toBe(true);
      expect(vectorCount(db)).toBe(0);

      // Observability before upkeep catches up: a configured embedding
      // surface with indexed documents must report the gap.
      const before = await runDiagnostics({ manager: host.manager!, memoryDir: tmpDir });
      expect(diagnosticStatus(before)).toBe("warn");

      await waitFor(() => vectorCount(db) === 1);
      expect(recallProjectionStatus(db).vectorsIndexed).toBe(1);

      const after = await runDiagnostics({ manager: host.manager!, memoryDir: tmpDir });
      expect(diagnosticStatus(after)).toBe("ok");

      const packet = await ownedRecall(host.manager!, {
        contract: OWNED_RECALL_CONTRACT,
        profile: "recall_normal",
        identity: { principal: OWNER },
        query: { text: "harbor ferry schedule" },
      }, { skipAllowed: false });
      expect(packet.stageOutcomes.Se?.status).toBe("completed");
      expect(packet.stageOutcomes.Se?.hitCount).toBeGreaterThan(0);
      expect(packet.items.some((item) => item.rationale.includes("embedding"))).toBe(true);

      if (!stored.ok || !stored.result.stored) throw new Error("durable store failed");
      const { memoryId, semanticRevision } = stored.result;
      const identity = {
        principalId: OWNER, automaticWriteOwner: OWNER, host: "test",
        conversationId: "conversation", executionId: "correct-boat", origin: "main",
      };
      const held = await host.service!.handle({
        version: ABMIND_PROTOCOL_VERSION,
        requestId: "hold-correction",
        method: "private.lifecycleCorrect",
        idempotencyKey: "hold-correction",
        payload: { identity, ref: `db:durable:${memoryId}:${OWNER}:${semanticRevision}`,
          action: "correct", text: "the boat leaves at ten" },
      }, serviceContext());
      expect(held).toMatchObject({ ok: true, result: { status: "pending" } });
      const completed = await host.service!.handle({
        version: ABMIND_PROTOCOL_VERSION,
        requestId: "complete-correction",
        method: "private.lifecycleCompleteTurn",
        idempotencyKey: "complete-correction",
        payload: { identity, turn: { kind: "user" }, user: { content: "The boat leaves at ten now" } },
      }, serviceContext());
      expect(completed).toMatchObject({ ok: true, result: { status: "recorded" } });
      expect(vectorCount(db)).toBe(0);
      await waitFor(() => vectorCount(db) === 1);
      expect(recallProjectionStatus(db).vectorsIndexed).toBe(1);
    } finally {
      await host.stop();
    }
  });

  it("catches up documents that lack vectors when the daemon starts", async () => {
    const db = openReadyDb(tmpDir);
    seedDurable(db, "the boat leaves at nine");
    expect(buildRecallProjection(db, OWNER, { verifiedBackup: true }).ok).toBe(true);
    expect(vectorCount(db)).toBe(0);
    db.close();

    const host = await startDaemonHost(tmpDir);
    try {
      const live = getMemoryDb(host.manager!);
      if (!live) throw new Error("host database missing");
      await waitFor(() => vectorCount(live) === 1);
      expect(recallProjectionStatus(live).vectorsIndexed).toBe(1);
    } finally {
      await host.stop();
    }
  });

  it("triggers upkeep after a sleep run settles", async () => {
    const host = await startDaemonHost(tmpDir);
    try {
      const db = getMemoryDb(host.manager!);
      if (!db) throw new Error("host database missing");
      setPersonalState(db, "ready", { reason: "vector maintenance test ready" });
      expect(buildRecallProjection(db, OWNER, { verifiedBackup: true }).ok).toBe(true);
      // Seed directly: only the sleep-settled trigger can schedule this run.
      seedDurable(db, "the boat leaves at nine");
      expect(vectorCount(db)).toBe(0);

      const started = host.sleepCoordinator!.start("manual");
      expect(started.status).toBe("accepted");
      await waitFor(() => host.sleepCoordinator!.getStatus().state !== "running", 10_000);
      await waitFor(() => vectorCount(db) === 1);
    } finally {
      await host.stop();
    }
  });

  it("accepts local requests only for its database and schedules vector upkeep", async () => {
    const host = await startDaemonHost(tmpDir);
    const socketPath = join(tmpDir, "notify.sock");
    const server = new LocalEndpointServer({ socketPath, service: host.service! });
    const client = new AbmindClient(new LocalTransport(socketPath));
    try {
      const db = getMemoryDb(host.manager!);
      if (!db) throw new Error("host database missing");
      setPersonalState(db, "ready", { reason: "vector maintenance test ready" });
      expect(buildRecallProjection(db, OWNER, { verifiedBackup: true }).ok).toBe(true);
      seedDurable(db, "the boat leaves at nine");
      await server.start();

      const databaseId = canonicalDatabaseIdentity(join(tmpDir, "memory.db"));
      const remoteContext: ServiceCallContext = {
        principalId: "remote", role: "peer", authenticatedBy: "signed_peer",
        grantedDomains: new Set(["system", "operator"]), capabilities: new Set(["recall_vector_maintenance"]),
      };
      const negotiated = await host.service!.handle({
        version: ABMIND_PROTOCOL_VERSION, requestId: "remote-negotiate", method: "system.negotiate", payload: {},
      }, remoteContext);
      expect(negotiated.ok).toBe(true);
      if (negotiated.ok) expect(negotiated.result.methods).not.toContain("operator.requestRecallVectors");
      const denied = await host.service!.handle({
        version: ABMIND_PROTOCOL_VERSION, requestId: "remote", method: "operator.requestRecallVectors",
        idempotencyKey: "remote", payload: { databaseId },
      }, remoteContext);
      expect(denied).toMatchObject({ ok: false, error: { code: "unauthorized" } });
      const localContext: ServiceCallContext = {
        principalId: "local", role: "local_user", authenticatedBy: "local_peer",
        grantedDomains: new Set(["operator"]), capabilities: new Set(),
      };
      const withoutCapability = await host.service!.handle({
        version: ABMIND_PROTOCOL_VERSION, requestId: "no-capability", method: "operator.requestRecallVectors",
        idempotencyKey: "no-capability", payload: { databaseId },
      }, localContext);
      expect(withoutCapability).toMatchObject({ ok: false, error: { code: "unauthorized" } });
      const invalid = await host.service!.handle({
        version: ABMIND_PROTOCOL_VERSION, requestId: "invalid", method: "operator.requestRecallVectors",
        idempotencyKey: "invalid", payload: { databaseId: "invalid" },
      }, { ...localContext, capabilities: new Set(["recall_vector_maintenance"]) });
      expect(invalid).toMatchObject({ ok: false, error: { code: "validation_error" } });
      expect(await client.operator.requestRecallVectors({ databaseId: "0".repeat(64) }, "wrong-db"))
        .toEqual({ status: "wrong_database" });
      expect(vectorCount(db)).toBe(0);

      expect(await client.operator.requestRecallVectors({ databaseId }, "same-db"))
        .toEqual({ status: "scheduled" });
      await waitFor(() => vectorCount(db) === 1);
    } finally {
      await client.close();
      await server.stop();
      await host.stop();
    }
  });

  it("cancels the active provider request when the daemon shuts down", async () => {
    const db = openReadyDb(tmpDir);
    seedDurable(db, "first pending document");
    seedDurable(db, "second pending document");
    expect(buildRecallProjection(db, OWNER, { verifiedBackup: true }).ok).toBe(true);
    db.close();
    fixture.mode = "hang";

    const host = await startDaemonHost(tmpDir);
    try {
      await waitFor(() => fixture.requests === 1);
    } finally {
      await host.stop();
    }
    await waitFor(() => fixture.aborted === 1);
    expect(fixture.requests).toBe(1);
  });
});

describe("RecallVectorMaintainer", () => {
  it("logs a provider failure once per streak and fills vectors after recovery", async () => {
    const db = openReadyDb(tmpDir);
    seedDurable(db, "the boat leaves at nine");
    expect(buildRecallProjection(db, OWNER, { verifiedBackup: true }).ok).toBe(true);
    let providerUp = false;
    let embeds = 0;
    const maintainer = new RecallVectorMaintainer(db, OWNER, async () => {
      embeds++;
      return providerUp ? axis(1) : null;
    });
    setLogLevel("low");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      maintainer.requestRun("start");
      await waitFor(() => !maintainer.isRunning);
      maintainer.requestRun("still-down");
      await waitFor(() => !maintainer.isRunning);
      const unavailable = errors.mock.calls
        .map((args) => String(args[0]))
        .filter((line) => line.includes("embedding provider unavailable"));
      expect(unavailable).toHaveLength(1);
      expect(vectorCount(db)).toBe(0);

      providerUp = true;
      maintainer.requestRun("recovered");
      await waitFor(() => vectorCount(db) === 1);
      expect(embeds).toBe(3);
    } finally {
      maintainer.stop();
      errors.mockRestore();
      db.close();
    }
  });

  it("coalesces triggers during a run into exactly one re-run", async () => {
    const db = openReadyDb(tmpDir);
    seedDurable(db, "the boat leaves at nine");
    expect(buildRecallProjection(db, OWNER, { verifiedBackup: true }).ok).toBe(true);
    let embeds = 0;
    setLogLevel("off");
    const maintainer = new RecallVectorMaintainer(db, OWNER, async () => {
      embeds++;
      return null;
    });
    try {
      maintainer.requestRun("first");
      maintainer.requestRun("during-run-1");
      maintainer.requestRun("during-run-2");
      await waitFor(() => !maintainer.isRunning);
      // Two runs total: the original plus one coalesced re-run. Each run
      // probes the provider once because the first probe fails.
      expect(embeds).toBe(2);
    } finally {
      maintainer.stop();
      db.close();
    }
  });

  it("stops and reports a provider failure in the middle of a batch, then catches up on the next trigger", async () => {
    const db = openReadyDb(tmpDir);
    for (const text of ["first", "second", "third"]) seedDurable(db, text);
    expect(buildRecallProjection(db, OWNER, { verifiedBackup: true }).ok).toBe(true);
    let embeds = 0;
    let providerUp = false;
    const maintainer = new RecallVectorMaintainer(db, OWNER, async () => {
      embeds++;
      return providerUp || embeds === 1 ? axis(1) : null;
    });
    setLogLevel("low");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      maintainer.requestRun("partial");
      await waitFor(() => !maintainer.isRunning);
      expect(embeds).toBe(2);
      expect(vectorCount(db)).toBe(1);
      expect(errors.mock.calls.some((args) => String(args[0]).includes("embedding provider unavailable"))).toBe(true);

      providerUp = true;
      maintainer.requestRun("recovered");
      await waitFor(() => !maintainer.isRunning);
      expect(vectorCount(db)).toBe(3);
      expect(embeds).toBe(4);
    } finally {
      maintainer.stop();
      errors.mockRestore();
      db.close();
    }
  });

  it("rebuilds incompatible vectors and reports only vectors usable by the configured model and dimensions", async () => {
    const db = openReadyDb(tmpDir);
    for (const text of ["first", "second", "third"]) seedDurable(db, text);
    expect(buildRecallProjection(db, OWNER, { verifiedBackup: true }).ok).toBe(true);
    try {
      expect((await backfillRecallVectors(db, OWNER, async () => axis(1))).computed).toBe(3);
      const ids = db.prepare("SELECT id FROM recall_documents ORDER BY id").all() as Array<{ id: number }>;
      db.prepare("UPDATE recall_vectors SET model = 'old-model' WHERE doc_id = ?").run(ids[0]!.id);
      db.prepare("UPDATE recall_vectors SET dim = 4 WHERE doc_id = ?").run(ids[1]!.id);
      expect(recallProjectionStatus(db).vectorsIndexed).toBe(1);

      const outcome = await backfillRecallVectors(db, OWNER, async () => axis(1));
      expect(outcome).toMatchObject({ ok: true, computed: 2 });
      expect(recallProjectionStatus(db).vectorsIndexed).toBe(3);

      // A dimension-only change must be noticed even when every model and
      // source version still matches.
      db.prepare("UPDATE recall_vectors SET dim = 4 WHERE doc_id = ?").run(ids[1]!.id);
      expect(recallProjectionStatus(db).vectorsIndexed).toBe(2);
      expect((await backfillRecallVectors(db, OWNER, async () => axis(1))).computed).toBe(1);
      expect(recallProjectionStatus(db).vectorsIndexed).toBe(3);

      // An unexpected provider dimension must not erase the existing vectors.
      db.prepare("UPDATE recall_vectors SET model = 'old-model' WHERE doc_id = ?").run(ids[0]!.id);
      const mismatch = await backfillRecallVectors(db, OWNER, async () => new Float32Array(4));
      expect(mismatch).toMatchObject({ ok: false, reason: "dimension-mismatch" });
      expect(vectorCount(db)).toBe(3);
    } finally {
      db.close();
    }
  });
});
