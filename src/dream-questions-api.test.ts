/**
 * dream-questions-api.test.ts — #1515/#1965 private protocol API.
 *
 * Proves validation/bounds, read-vs-mutation classification, required
 * idempotency, and two-principal isolation over AbmindService + the embedded
 * client, with a real memory DB. Asking (offer) is abmind-owned and covered by
 * the store and sleep E2E tests; the host protocol keeps only list/dismiss.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { abmindHome } from "./mem-paths.js";
import { AbmindService } from "./abmind-service.js";
import { ABMIND_PROTOCOL_VERSION, type AbmindMethod, type AbmindRequestV1, type ServiceCallContext } from "./abmind-protocol.js";
import { createEmbeddedAbmind } from "./abmind-service-host.js";
import { InjectableProcessIdentity } from "./abmind-owner-lease.js";
import { MemoryManager, getMemoryDb } from "./memory-manager.js";
import { loadMemoryConfig } from "./memory-config.js";
import type { MemoryConfig } from "./memory-config.js";

function makeContext(overrides?: Partial<ServiceCallContext>): ServiceCallContext {
  return {
    principalId: "master",
    role: "local_user",
    grantedDomains: new Set(["system", "private"]),
    authenticatedBy: "embedded",
    ...overrides,
  };
}

function makeRequest<K extends AbmindMethod>(method: K, payload: unknown, idempotencyKey?: string): AbmindRequestV1<K> {
  return {
    version: ABMIND_PROTOCOL_VERSION,
    requestId: "test-req-1",
    method,
    payload: payload as never,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
}

const MEM_CONFIG: MemoryConfig = {
  memoryEnabled: true,
  memoryDir: "",
  maxMessagesPerChat: 100,
  diskBudgetBytes: 1048576,
  stalenessThresholdMs: 86400000,
  restoreMessageCount: 50,
  embeddingModel: "nomic-embed-text",
  forgetThreshold: 0.8,
  searchEnhancements: {
    searchTimeoutMs: 1000,
    decayHalflifeDays: 30,
    mmrLambda: 0.7,
    compactThresholdPct: 85,
  },
};

interface ApiEnv {
  dir: string;
  manager: MemoryManager;
  service: AbmindService;
  cleanup: () => void;
}

async function setupApiEnv(): Promise<ApiEnv> {
  const dir = mkdtempSync(join(tmpdir(), "dream-q-api-"));
  const memoryConfig: MemoryConfig = { ...MEM_CONFIG, memoryDir: dir };
  const manager = new MemoryManager(memoryConfig);
  await manager.initialize({ skipEmbeddingCheck: true });
  const db = getMemoryDb(manager)!;
  const service = new AbmindService({
    serverInstanceId: "test",
    mode: "embedded",
    manager,
    operational: null,
    requestLedgerDb: db,
  });
  return {
    dir, manager, service,
    cleanup() { manager.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

function seedEvidence(db: ReturnType<typeof getMemoryDb> & object, id: number, userId = "master"): void {
  // #1937 D1: question evidence rows are long_term_memories durables.
  db!.prepare(
    `INSERT INTO long_term_memories
       (id, user_id, memory_type, content, authority, applicability_scope, provenance, evidence,
        classification, encrypted, sealed_format_version, valid_to, revision, semantic_revision,
        created_at, updated_at)
     VALUES (?, ?, 'fact', ?, 'inference', '{"scope":"general"}', '{}', '[]',
        1, 0, 0, NULL, 1, 1, ?, ?)`,
  ).run(id, userId, `fact ${id}`, Date.now(), Date.now());
}

function insertQuestion(
  db: ReturnType<typeof getMemoryDb> & object,
  id: string,
  userId: string,
  opts?: { status?: string; createdAt?: number; askedAt?: number | null; deliveryKey?: string | null; dismissedAt?: number | null; memoryA?: number; memoryB?: number },
): void {
  const status = opts?.status ?? "pending";
  const createdAt = opts?.createdAt ?? Date.now();
  const memoryA = opts?.memoryA ?? 10;
  const memoryB = opts?.memoryB ?? 20;
  db!.prepare(
    `INSERT INTO dream_questions
       (id, user_id, memory_a_id, memory_b_id, memory_a_revision, memory_b_revision,
        question, status, source_run_id, source_step, created_at, expires_at,
        asked_at, dismissed_at, delivery_key)
     VALUES (?, ?, ?, ?, 1, 1, ?, ?, 'run-1', 'contradiction-and-graph', ?, ?, ?, ?, ?)`,
  ).run(
    id, userId, memoryA, memoryB, "test question?", status, createdAt, createdAt + 7 * 86400_000,
    opts?.askedAt ?? null, opts?.dismissedAt ?? null,
    opts?.deliveryKey ?? (status === "asked" ? "packet:test" : null),
  );
}

describe("dreamQuestions protocol methods", () => {
  it("registers only list and dismiss", async () => {
    const env = await setupApiEnv();
    try {
      const res = await env.service.handle(makeRequest("system.negotiate", {}), makeContext());
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.result.methods).toContain("private.dreamQuestions.list");
        expect(res.result.methods).toContain("private.dreamQuestions.dismiss");
        expect(res.result.methods).not.toContain("private.dreamQuestions.nextPending");
        expect(res.result.methods).not.toContain("private.dreamQuestions.markAsked");
      }
    } finally { env.cleanup(); }
  });

  it("returns validation errors for bounded payloads", async () => {
    const env = await setupApiEnv();
    try {
      const badLimit = await env.service.handle(makeRequest("private.dreamQuestions.list", { userId: "master", limit: 999 }), makeContext());
      expect(badLimit.ok).toBe(false);
      if (!badLimit.ok) expect(badLimit.error.code).toBe("validation_error");

      const badStatus = await env.service.handle(makeRequest("private.dreamQuestions.list", { userId: "master", status: "bogus" }), makeContext());
      if (!badStatus.ok) expect(badStatus.error.code).toBe("validation_error");

      const badQuestionId = await env.service.handle(makeRequest("private.dreamQuestions.dismiss", { userId: "master", questionId: "" }, "idem-2"), makeContext());
      if (!badQuestionId.ok) expect(badQuestionId.error.code).toBe("validation_error");

      const noUser = await env.service.handle(makeRequest("private.dreamQuestions.list", {}), makeContext());
      if (!noUser.ok) expect(noUser.error.code).toBe("validation_error");
    } finally { env.cleanup(); }
  });

  it("enforces owner scope — principal cannot read or mutate another user's rows", async () => {
    const env = await setupApiEnv();
    try {
      const db = getMemoryDb(env.manager)!;
      seedEvidence(db, 10, "master");
      seedEvidence(db, 20, "master");
      insertQuestion(db, "q-master", "master");
      insertQuestion(db, "q-other", "other");

      // Master reads only their own rows.
      const masterList = await env.service.handle(makeRequest("private.dreamQuestions.list", { userId: "master" }), makeContext());
      expect(masterList.ok).toBe(true);
      if (masterList.ok) expect(masterList.result.questions).toHaveLength(1);

      // "other" principal cannot see or mutate master's rows — not_found, no leakage.
      const otherCtx = makeContext({ principalId: "other" });
      const otherAsked = await env.service.handle(
        makeRequest("private.dreamQuestions.dismiss", { userId: "other", questionId: "q-master" }, "idem-other"),
        otherCtx,
      );
      expect(otherAsked.ok).toBe(true);
      if (otherAsked.ok) expect(otherAsked.result.status).toBe("not_found");

      const masterRow = db.prepare("SELECT status FROM dream_questions WHERE id = 'q-master'").get() as { status: string };
      expect(masterRow.status).toBe("pending");

      // Passing a userId that is not the principal is unauthorized.
      const forged = await env.service.handle(makeRequest("private.dreamQuestions.list", { userId: "master" }), otherCtx);
      expect(forged.ok).toBe(false);
      if (!forged.ok) expect(forged.error.code).toBe("unauthorized");
    } finally { env.cleanup(); }
  });

  it("mutating methods require an idempotency key", async () => {
    const env = await setupApiEnv();
    try {
      const db = getMemoryDb(env.manager)!;
      seedEvidence(db, 10);
      seedEvidence(db, 20);
      insertQuestion(db, "q-1", "master");
      const noKey = await env.service.handle(makeRequest("private.dreamQuestions.dismiss", { userId: "master", questionId: "q-1" }), makeContext());
      expect(noKey.ok).toBe(false);
      if (!noKey.ok) expect(noKey.error.code).toBe("validation_error");
    } finally { env.cleanup(); }
  });

  it("dismiss settles pending/asked rows and is terminal; repeated new keys report already_terminal", async () => {
    const env = await setupApiEnv();
    try {
      const db = getMemoryDb(env.manager)!;
      seedEvidence(db, 10);
      seedEvidence(db, 20);
      insertQuestion(db, "q-1", "master");
      const dismissed = await env.service.handle(makeRequest("private.dreamQuestions.dismiss", { userId: "master", questionId: "q-1" }, "idem-d-1"), makeContext());
      expect(dismissed.ok).toBe(true);
      if (dismissed.ok) expect(dismissed.result.status).toBe("dismissed");
      const again = await env.service.handle(makeRequest("private.dreamQuestions.dismiss", { userId: "master", questionId: "q-1" }, "idem-d-2"), makeContext());
      expect(again.ok).toBe(true);
      if (again.ok) expect(again.result.status).toBe("already_terminal");
      const row = db.prepare("SELECT status, dismissed_at FROM dream_questions WHERE id = 'q-1'").get() as { status: string; dismissed_at: number };
      expect(row.status).toBe("dismissed");
      expect(row.dismissed_at).toBeGreaterThan(0);
    } finally { env.cleanup(); }
  });
});

describe("dreamQuestions client round-trip", () => {
  // #1863 Step 0: embedded host resolves its owner snapshot from the
  // isolated test home's manifest.
  beforeAll(() => {
    const home = abmindHome();
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "manifest.json"), JSON.stringify({ encryptionUser: "test-user" }));
  });

  it("works over the embedded transport with typed methods", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dream-q-embedded-"));
    try {
      const identity = new InjectableProcessIdentity({ pid: 7001, startToken: "boot-ask" });
      const embedded = await createEmbeddedAbmind({
        mode: "embedded",
        memory: { ...MEM_CONFIG, memoryDir: dir },
        policy: { principalId: "app", role: "host_agent", grantedDomains: ["system", "private", "operational"], authenticatedBy: "embedded" },
        leaseRoot: dir,
        processIdentity: identity,
      }, { principalId: "app", role: "host_agent" });

      const db = getMemoryDb(embedded.host.manager!)!;
      seedEvidence(db, 10, "app");
      seedEvidence(db, 20, "app");
      insertQuestion(db, "q-1", "app", { status: "asked", askedAt: Date.now() });

      const list = await embedded.client.privateMemory.dreamQuestions.list("app");
      expect(list.questions).toHaveLength(1);
      expect(list.questions[0]!.id).toBe("q-1");

      const dismissed = await embedded.client.privateMemory.dreamQuestions.dismiss({ userId: "app", questionId: "q-1" }, "client-idem-2");
      expect(dismissed.status).toBe("dismissed");

      await embedded.host.stop();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
