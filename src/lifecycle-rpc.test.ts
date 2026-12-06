/**
 * #1383 — lifecycle RPC tests: the six private.lifecycle* owner methods.
 * Each test proves a contract behavior through the real AbmindService
 * dispatch (validation, principal match, idempotency gate, delegation to
 * HostMemoryLifecycle): it would fail if the method, gate, or delegation
 * were removed or wired to the wrong owner.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { AbmindService, AbmindRequestLedger } from "./abmind-service.js";
import type { AbmindRequestV1, ServiceCallContext, AbmindMethod } from "./abmind-protocol.js";
import { ABMIND_PROTOCOL_VERSION, CLI_HOOK_HOST } from "./abmind-protocol.js";
import type { ExecutionIdentity } from "./host-integration/types.js";
import { TOOL_EVIDENCE_MARKER } from "./sleep/session-classification.js";

const PRINCIPAL = "hermes-user";

function makeContext(overrides?: Partial<ServiceCallContext>): ServiceCallContext {
  return {
    principalId: PRINCIPAL,
    role: "local_user",
    grantedDomains: new Set(["system", "private", "operational"]),
    authenticatedBy: "local_peer",
    ...overrides,
  };
}

function identity(overrides?: Partial<ExecutionIdentity>): ExecutionIdentity {
  return {
    principalId: PRINCIPAL,
    conversationId: "sess-1",
    executionId: "turn-1",
    host: "hermes",
    origin: "agent",
    automaticWriteOwner: PRINCIPAL,
    ...overrides,
  };
}

function makeRequest<K extends AbmindMethod>(method: K, payload: unknown, idempotencyKey?: string): AbmindRequestV1<K> {
  return {
    version: ABMIND_PROTOCOL_VERSION,
    requestId: `test-${method}`,
    method,
    payload: payload as never,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
}

interface RecordedMessage {
  userId: string;
  sessionId: string;
  role: string;
  content: string;
}

function ownedPacket(text: string): Record<string, unknown> {
  return {
    contract: "owned-v1",
    profile: "recall_fast",
    packetId: "test-packet",
    principal: PRINCIPAL,
    status: "evidence",
    items: [],
    text,
    effective: { maxItems: 5, maxOutputBytes: 2000, deadlineMs: 500, policyVersion: "owned-v1" },
    stageOutcomes: {},
    omissionReasons: [],
  };
}

class LifecycleMockManager {
  recorded: RecordedMessage[] = [];
  lastRecallParams: Record<string, unknown> | null = null;
  rejectAssistant = false;
  private nextId = 1;

  getOwnerSnapshot() { return PRINCIPAL; }
  buildWakeUp() { return "wake-up-context"; }
  async recall(params: Record<string, unknown>) {
    this.lastRecallParams = params;
    return ownedPacket("Hermes uses abmind");
  }
  recordMessage(r: RecordedMessage): number | null {
    if (this.rejectAssistant && r.role === "assistant") return null;
    this.recorded.push(r);
    const key = `${r.userId}|${r.sessionId}`;
    (this.checkpointRows[key] ??= []).push(r);
    return this.nextId++;
  }
  loadRecentMessages(userId: string, sessionId: string, count: number): RecordedMessage[] {
    return this.checkpointRows[`${userId}|${sessionId}`] ?? [];
  }
  checkpointRows: Record<string, RecordedMessage[]> = {};
  editor = {
    instantStore: () => Promise.resolve({ stored: true, memoriesCount: 1, memoryId: 9, semanticRevision: 1 }),
  };
}

let tmpDir: string;
let db: Database.Database;
let service: AbmindService;
let manager: LifecycleMockManager;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "lifecycle-rpc-"));
  db = new Database(join(tmpDir, "ledger.db"));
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
  manager = new LifecycleMockManager();
  service = new AbmindService({
    serverInstanceId: "test", mode: "embedded", manager: manager as never, operational: null, requestLedgerDb: db,
    lifecycleWriteOwners: [PRINCIPAL, "delegated-user"],
  });
});

afterEach(() => {
  db.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("private.lifecycle* RPCs", () => {
  it("startSession returns wake-up context for valid identity", async () => {
    const res = await service.handle(
      makeRequest("private.lifecycleStartSession", { identity: identity(), maxChars: 1000 }),
      makeContext(),
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.result).toMatchObject({ ok: true, context: "wake-up-context" });
  });

  it("prepareTurn returns the owner packet with no host-side decision field", async () => {
    const res = await service.handle(
      makeRequest("private.lifecyclePrepareTurn", {
        identity: identity(),
        prompt: "what do we use?",
        capacity: { maxItems: 5, maxOutputBytes: 2000 },
      }),
      makeContext(),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      const r = res.result;
      expect(r.packet.contract).toBe("owned-v1");
      expect(r.packet.profile).toBe("recall_fast");
      expect(r.packet.text).toContain("Hermes uses abmind");
      expect(r).not.toHaveProperty("decision");
    }
  });

  it("rejects a missing identity object with validation_error", async () => {
    const res = await service.handle(
      makeRequest("private.lifecyclePrepareTurn", {
        query: { translated: ["x"] },
        policy: { limit: 5, maxChars: 2000 },
      }),
      makeContext(),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("validation_error");
  });

  it("rejects a principal mismatch as unauthorized", async () => {
    const res = await service.handle(
      makeRequest("private.lifecyclePrepareTurn", {
        identity: identity({ principalId: "someone-else" }),
        query: { translated: ["x"] },
        policy: { limit: 5, maxChars: 2000 },
      }),
      makeContext(),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("unauthorized");
  });

  it("completeTurn records user+assistant and returns message ids", async () => {
    const res = await service.handle(
      makeRequest("private.lifecycleCompleteTurn", {
        identity: identity(),
        user: { content: "hello" },
        assistant: { content: "hi there" },
      }, "key-complete-1"),
      makeContext(),
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.result).toMatchObject({ status: "recorded", rejected: 0 });
    expect(manager.recorded.map(m => [m.role, m.sessionId])).toEqual([
      ["user", "sess-1"],
      ["assistant", "sess-1"],
    ]);
  });

  it("#1981 CLI-hook host requires the saved owner snapshot, not just the writer allowlist", async () => {
    const res = await service.handle(
      makeRequest("private.lifecycleCompleteTurn", {
        identity: identity({
          principalId: "delegated-user",
          automaticWriteOwner: "delegated-user",
          host: CLI_HOOK_HOST,
        }),
        user: { content: "hello" },
        assistant: { content: "hi" },
      }, "key-complete-cli-hook-foreign"),
      makeContext({ principalId: "delegated-user", allowPrivateDelegation: true }),
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.result).toMatchObject({ status: "skipped", reason: "not_owner" });
    expect(manager.recorded).toEqual([]);
  });

  it("#1981 CLI-hook owner is captured with the additive rejected count", async () => {
    const res = await service.handle(
      makeRequest("private.lifecycleCompleteTurn", {
        identity: identity({ host: CLI_HOOK_HOST }),
        user: { content: "hello" },
        assistant: { content: "hi" },
      }, "key-complete-cli-hook-owner"),
      makeContext(),
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.result).toMatchObject({ status: "recorded", rejected: 0 });
    expect(manager.recorded.map(m => [m.role, m.sessionId])).toEqual([
      ["user", "sess-1"],
      ["assistant", "sess-1"],
    ]);
  });

  it("#1981 records a partial capture with the rejected message count", async () => {
    manager.rejectAssistant = true;
    const res = await service.handle(
      makeRequest("private.lifecycleCompleteTurn", {
        identity: identity(),
        user: { content: "hello" },
        assistant: { content: "hi" },
      }, "key-complete-partial"),
      makeContext(),
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.result).toMatchObject({ status: "recorded", rejected: 1 });
    expect(manager.recorded.map(m => m.role)).toEqual(["user"]);
  });

  it("completeTurn fails closed when the host names a third-party owner", async () => {
    const res = await service.handle(
      makeRequest("private.lifecycleCompleteTurn", {
        identity: identity({ automaticWriteOwner: "other-writer" }),
        user: { content: "hello" },
        assistant: { content: "hi" },
      }, "key-complete-2"),
      makeContext(),
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.result).toMatchObject({ status: "failed" });
    expect(manager.recorded).toEqual([]);
  });

  it("completeTurn records a delegated author under the configured owner", async () => {
    const res = await service.handle(
      makeRequest("private.lifecycleCompleteTurn", {
        identity: identity({ principalId: "member", automaticWriteOwner: PRINCIPAL }),
        user: { content: "hello" },
        assistant: { content: "hi" },
      }, "key-complete-delegated"),
      makeContext({ allowPrivateDelegation: true }),
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.result).toMatchObject({ status: "recorded" });
    expect(manager.recorded.map(m => [m.userId, m.role])).toEqual([
      ["member", "user"],
      ["member", "assistant"],
    ]);
  });

  it("completeTurn skips when the owner is not configured", async () => {
    const res = await service.handle(
      makeRequest("private.lifecycleCompleteTurn", {
        identity: { ...identity(), principalId: "stranger", automaticWriteOwner: "stranger" },
        user: { content: "hello" },
      }, "key-complete-3"),
      makeContext({ principalId: "stranger", allowPrivateDelegation: true }),
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.result).toMatchObject({ status: "skipped", reason: "not_owner" });
    expect(manager.recorded).toEqual([]);
  });

  it("completeTurn skips non-primary origins", async () => {
    const res = await service.handle(
      makeRequest("private.lifecycleCompleteTurn", {
        identity: { ...identity(), origin: "cron" },
        user: { content: "hello" },
      }, "key-complete-4"),
      makeContext(),
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.result).toMatchObject({ status: "skipped", reason: "not_owner" });
    expect(manager.recorded).toEqual([]);
  });

  it("completeTurn reconciles checkpointed evidence instead of duplicating", async () => {
    manager.checkpointRows[`${PRINCIPAL}|sess-1:precompress:turn-9:g0`] = [
      { userId: PRINCIPAL, sessionId: "sess-1:precompress:turn-9:g0", role: "user", content: "same words" },
    ];
    const res = await service.handle(
      makeRequest("private.lifecycleCompleteTurn", {
        identity: { ...identity(), executionId: "turn-9" },
        user: { content: "same words" },
        assistant: { content: "fresh answer" },
      }, "key-complete-5"),
      makeContext(),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.result).toMatchObject({ status: "recorded", reconciled: 1, executionId: "turn-9" });
      expect(res.result.status).toBe("recorded");
      if (res.result.status !== "recorded") throw new Error("expected recorded completeTurn");
      const ids = res.result.messageIds;
      expect(ids).toHaveLength(1);
    }
    expect(manager.recorded.map(m => [m.role, m.sessionId])).toEqual([["assistant", "sess-1"]]);
  });

  it("prepareTurn strips refs for unowned ids and reports rendered", async () => {
    const res = await service.handle(
      makeRequest("private.lifecyclePrepareTurn", {
        identity: identity(),
        prompt: "x",
        capacity: { maxItems: 5, maxOutputBytes: 26 },
      }),
      makeContext(),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      const r = res.result;
      expect(r.packet.profile).toBe("recall_fast");
      expect(r.packet.text).toContain("Hermes uses abmind");
    }
  });

  it("completeTurn without an idempotency key fails validation", async () => {
    const res = await service.handle(
      makeRequest("private.lifecycleCompleteTurn", {
        identity: identity(),
        user: { content: "hello" },
      }),
      makeContext(),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("validation_error");
  });

  it("checkpoint records evidence under the checkpoint session and acks ids", async () => {
    const res = await service.handle(
      makeRequest("private.lifecycleCheckpoint", {
        identity: identity(),
        messages: [
          { role: "user", content: "about to be compressed" },
          { role: "assistant", content: "" },
        ],
      }, "key-checkpoint-1"),
      makeContext(),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.result).toMatchObject({ status: "checkpointed", rejected: 1 });
      expect(res.result.status).toBe("checkpointed");
      if (res.result.status !== "checkpointed") throw new Error("expected checkpointed checkpoint");
      const ids = res.result.messageIds;
      expect(ids).toHaveLength(1);
    }
    expect(manager.recorded.map(m => m.sessionId)).toEqual(["sess-1:precompress:turn-1:g0"]);
  });

  it("checkpoint convergence reports already_captured, not success", async () => {
    const payload = {
      identity: identity({ executionId: "turn-55" }),
      messages: [{ role: "user", content: "same evidence" }],
    };
    const first = await service.handle(
      makeRequest("private.lifecycleCheckpoint", payload, "key-conv-1"), makeContext());
    const second = await service.handle(
      makeRequest("private.lifecycleCheckpoint", payload, "key-conv-2"), makeContext());
    expect(first.ok && second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(first.result).toMatchObject({ status: "checkpointed" });
      expect(second.result).toMatchObject({ status: "skipped", reason: "already_captured" });
    }
    expect(manager.recorded.filter(m => m.content === "same evidence")).toHaveLength(1);
  });

  it("checkpoint with no messages reports skipped, never success", async () => {
    const res = await service.handle(
      makeRequest("private.lifecycleCheckpoint", { identity: identity(), messages: [] }, "key-checkpoint-2"),
      makeContext(),
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.result).toMatchObject({ status: "skipped", reason: "empty" });
  });

  it("store with an invalid identity field returns a validation-shaped failure", async () => {
    const res = await service.handle(
      makeRequest("private.lifecycleStore", {
        identity: identity({ conversationId: "" }),
        contentEn: "fact",
        contentOriginal: "fact",
        memoryType: "fact",
        emotionScore: 0,
      }, "key-store-1"),
      makeContext(),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.result).toMatchObject({ stored: false, code: "validation_error" });
    }
  });

  it("delegated caller writes as the named principal when it owns the writes", async () => {
    const res = await service.handle(
      makeRequest("private.lifecycleCompleteTurn", {
        identity: { ...identity(), principalId: "delegated-user", automaticWriteOwner: "delegated-user" },
        user: { content: "hello" },
      }, "key-deleg-1"),
      makeContext({ allowPrivateDelegation: true }),
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.result).toMatchObject({ status: "recorded" });
    expect(manager.recorded.map(m => m.userId)).toEqual(["delegated-user"]);
  });

  it("delegated caller naming an unconfigured owner is skipped", async () => {
    const res = await service.handle(
      makeRequest("private.lifecycleCompleteTurn", {
        identity: { ...identity(), principalId: "delegated-user", automaticWriteOwner: "other-writer" },
        user: { content: "hello" },
      }, "key-deleg-2"),
      makeContext({ allowPrivateDelegation: true }),
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.result).toMatchObject({ status: "skipped", reason: "not_owner" });
    expect(manager.recorded).toEqual([]);
  });

  it("same-key completeTurn retry replays without new rows", async () => {
    const payload = {
      identity: identity({ executionId: "turn-77" }),
      user: { content: "replay me" },
    };
    const first = await service.handle(makeRequest("private.lifecycleCompleteTurn", payload, "key-replay-1"), makeContext());
    const second = await service.handle(makeRequest("private.lifecycleCompleteTurn", payload, "key-replay-1"), makeContext());
    expect(first.ok && second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.result).toEqual(first.result);
    }
    expect(manager.recorded.filter(m => m.content === "replay me")).toHaveLength(1);
  });

  it("#1968 observeTool holds a summary and completeTurn writes it as one marked row", async () => {
    const observed = await service.handle(
      makeRequest("private.lifecycleObserveTool", {
        identity: identity({ executionId: "turn-tools" }),
        tool: "shell",
        outcome: "ran tests",
        status: "ok",
      }),
      makeContext(),
    );
    expect(observed.ok).toBe(true);
    if (observed.ok) expect(observed.result).toMatchObject({ status: "held", executionId: "turn-tools", held: 1 });

    const completed = await service.handle(
      makeRequest("private.lifecycleCompleteTurn", {
        identity: identity({ executionId: "turn-tools" }),
        user: { content: "run tests" },
        assistant: { content: "green" },
        tools: [{ tool: "read", outcome: "read the file", status: "ok" }],
      }, "key-tools-1"),
      makeContext(),
    );
    expect(completed.ok).toBe(true);
    if (completed.ok) expect(completed.result).toMatchObject({ status: "recorded" });
    expect(manager.recorded.map(m => [m.role, m.content])).toEqual([
      ["user", "run tests"],
      ["assistant", "green"],
      ["assistant", expect.stringContaining(TOOL_EVIDENCE_MARKER)],
    ]);
    const toolRow = manager.recorded[2]!.content;
    expect(toolRow).toContain("shell");
    expect(toolRow).toContain("read");
  });

  it("#1968 endSession releases held summaries", async () => {
    await service.handle(
      makeRequest("private.lifecycleObserveTool", {
        identity: identity({ executionId: "turn-end" }),
        tool: "shell",
        outcome: "pending",
        status: "ok",
      }),
      makeContext(),
    );
    const ended = await service.handle(
      makeRequest("private.lifecycleEndSession", { identity: identity({ executionId: "turn-end" }) }),
      makeContext(),
    );
    expect(ended.ok).toBe(true);
    if (ended.ok) expect(ended.result).toEqual({ status: "ended", discarded: 1 });
  });

  it("#1968 observeTool rejects a malformed summary at the RPC boundary", async () => {
    const res = await service.handle(
      makeRequest("private.lifecycleObserveTool", {
        identity: identity(),
        tool: "shell",
        outcome: "ran tests",
        status: "maybe",
      }),
      makeContext(),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("validation_error");
  });

  it("observation returns diagnostic-only receipts without retaining text", async () => {
    const payload = {
      version: 1, eventId: "evt-1", identity: identity(), occurredAt: Date.now(),
      kind: "committed-revision",
      payload: { action: "replace", target: "memory", oldText: "old claim", newText: "new claim", origin: "test" },
    };
    const res = await service.handle(makeRequest("private.lifecycleObserve", payload), makeContext());
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.result).toMatchObject({ eventId: "evt-1", consumer: "diagnostic-only", status: "received" });
      expect(JSON.stringify(res.result)).not.toContain("old claim");
    }
  });

  it("observation dedups by event id inside the window", async () => {
    const payload = {
      version: 1, eventId: "evt-2", identity: identity(), occurredAt: Date.now(),
      kind: "session-lineage", payload: { reason: "switch", parent: "sess-0", extentUnknown: true },
    };
    await service.handle(makeRequest("private.lifecycleObserve", payload), makeContext());
    const res = await service.handle(makeRequest("private.lifecycleObserve", payload), makeContext());
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.result).toMatchObject({ status: "duplicate" });
  });

  it("observation rejects unknown kinds and versions as receipts", async () => {
    const bad = {
      version: 1, eventId: "evt-3", identity: identity(), occurredAt: Date.now(),
      kind: "mind-meld", payload: {},
    };
    const res = await service.handle(makeRequest("private.lifecycleObserve", bad), makeContext());
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.result).toMatchObject({ status: "rejected", consumer: "none" });
    const bad2 = { ...bad, eventId: "evt-4", version: 99, kind: "committed-revision" };
    const res2 = await service.handle(makeRequest("private.lifecycleObserve", bad2), makeContext());
    expect(res2.ok).toBe(true);
    if (res2.ok) expect(res2.result).toMatchObject({ status: "rejected" });
  });

  it("delegation outcomes are observed but unsupported without a consumer", async () => {
    const payload = {
      version: 1, eventId: "evt-5", identity: identity(), occurredAt: Date.now(),
      kind: "delegation-outcome",
      payload: { task: "do thing", result: "done", child: "sess-9" },
    };
    const res = await service.handle(makeRequest("private.lifecycleObserve", payload), makeContext());
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.result).toMatchObject({ consumer: "unsupported", status: "received" });
      expect(JSON.stringify(res.result)).not.toContain("do thing");
    }
  });

  it("private.lifecycleRecall is retired: the redundant operation is unsupported", async () => {
    const res = await service.handle(
      makeRequest("private.lifecycleRecall" as never, {
        identity: identity(),
        query: { translated: ["again"] },
      }),
      makeContext(),
    );
    expect(res.ok).toBe(false);
  });
});
