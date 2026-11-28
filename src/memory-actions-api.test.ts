/**
 * memory-actions-api.test.ts — #1925 private.actions protocol methods.
 *
 * Proves validation/bounds, owner isolation, list defaults, and the
 * single-row dismissal CAS over AbmindService. Transition creation itself is
 * covered by the store, proposal, and sleep E2E tests.
 */

import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AbmindService } from "./abmind-service.js";
import { ABMIND_PROTOCOL_VERSION, type AbmindMethod, type AbmindRequestV1, type ServiceCallContext } from "./abmind-protocol.js";
import { MemoryManager, getMemoryDb } from "./memory-manager.js";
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
    requestId: "test-req-actions",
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
  const dir = mkdtempSync(join(tmpdir(), "actions-api-"));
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

function insertAction(
  db: ReturnType<typeof getMemoryDb> & object,
  id: string,
  userId: string,
  opts?: { state?: string; text?: string },
): void {
  const state = opts?.state ?? "open";
  const terminal = state === "resolved" || state === "dismissed" || state === "superseded";
  db!.prepare(
    `INSERT INTO memory_actions
       (id, user_id, kind, state, authority, text, condition, payload, classification,
        dedupe_key, source_run_id, source_step, created_at, updated_at, closed_at)
     VALUES (?, ?, 'intention', ?, 'user_statement', ?, 'the condition holds', '{}', 1,
        ?, 'run-1', 'open-loops', ?, ?, ?)`,
  ).run(
    id, userId, state,
    opts?.text ?? `revisit ${id} after the migration`,
    `${userId}:${id}`,
    Date.now(), Date.now(),
    terminal ? Date.now() : null,
  );
}

describe("private.actions protocol methods", () => {
  it("registers list and dismiss without a host-side transition path", async () => {
    const env = await setupApiEnv();
    try {
      const res = await env.service.handle(makeRequest("system.negotiate", {}), makeContext());
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.result.methods).toContain("private.actions.list");
        expect(res.result.methods).toContain("private.actions.dismiss");
        expect(res.result.methods).not.toContain("private.actions.open");
      }
    } finally { env.cleanup(); }
  });

  it("returns validation errors for bounded payloads", async () => {
    const env = await setupApiEnv();
    try {
      const cases: Array<[AbmindMethod, unknown]> = [
        ["private.actions.list", { userId: "master", limit: 999 }],
        ["private.actions.list", { userId: "master", status: "bogus" }],
        ["private.actions.list", { userId: "master", kind: "" }],
        ["private.actions.list", {}],
        ["private.actions.dismiss", { userId: "master", actionId: "" }],
      ];
      for (const [method, payload] of cases) {
        const res = await env.service.handle(makeRequest(method, payload), makeContext());
        expect(res.ok, `${method} ${JSON.stringify(payload)}`).toBe(false);
        if (!res.ok) expect(res.error.code).toBe("validation_error");
      }
    } finally { env.cleanup(); }
  });

  it("lists active rows by default and all rows on request", async () => {
    const env = await setupApiEnv();
    try {
      const db = getMemoryDb(env.manager)!;
      insertAction(db, "a-open", "master");
      insertAction(db, "a-resolved", "master", { state: "resolved" });
      const active = await env.service.handle(makeRequest("private.actions.list", { userId: "master" }), makeContext());
      expect(active.ok).toBe(true);
      if (active.ok) expect(active.result.actions.map((row) => row.id)).toEqual(["a-open"]);
      const all = await env.service.handle(makeRequest("private.actions.list", { userId: "master", all: true }), makeContext());
      if (all.ok) expect(all.result.actions.map((row) => row.id)).toEqual(["a-open", "a-resolved"]);
    } finally { env.cleanup(); }
  });

  it("enforces owner scope and dismisses only the owner's row", async () => {
    const env = await setupApiEnv();
    try {
      const db = getMemoryDb(env.manager)!;
      insertAction(db, "a-master", "master");
      insertAction(db, "a-other", "other");
      const masterList = await env.service.handle(makeRequest("private.actions.list", { userId: "master" }), makeContext());
      expect(masterList.ok).toBe(true);
      if (masterList.ok) expect(masterList.result.actions.map((row) => row.id)).toEqual(["a-master"]);

      const otherCtx = makeContext({ principalId: "other" });
      const stolen = await env.service.handle(
        makeRequest("private.actions.dismiss", { userId: "other", actionId: "a-master" }, "idem-actions-steal"),
        otherCtx,
      );
      expect(stolen.ok).toBe(true);
      if (stolen.ok) expect(stolen.result.status).toBe("not_found");
      expect((db.prepare("SELECT state FROM memory_actions WHERE id = 'a-master'").get() as { state: string }).state).toBe("open");

      const own = await env.service.handle(
        makeRequest("private.actions.dismiss", { userId: "master", actionId: "a-master" }, "idem-actions-own"),
        makeContext(),
      );
      expect(own.ok).toBe(true);
      if (own.ok) expect(own.result.status).toBe("dismissed");
      expect((db.prepare("SELECT state FROM memory_actions WHERE id = 'a-master'").get() as { state: string }).state).toBe("dismissed");

      // Passing another userId is unauthorized at the service boundary.
      const spoofed = await env.service.handle(
        makeRequest("private.actions.list", { userId: "other" }, undefined),
        makeContext(),
      );
      expect(spoofed.ok).toBe(false);
      if (!spoofed.ok) expect(spoofed.error.code).toBe("unauthorized");
    } finally { env.cleanup(); }
  });
});
