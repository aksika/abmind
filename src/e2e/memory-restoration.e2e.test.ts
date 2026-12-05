/**
 * Epic 37 / Lane A — abmind personal memory model, final E2E.
 *
 * Real composition: SQLite and the single writer, HostMemoryLifecycle and the
 * volatile session state, the shared projection and vector maintainer, owned
 * recall, the sleep orchestrator with proposal application, and backup/restore.
 * Only the model output, the embedder and the clock are fixtures.
 *
 * Run alone:
 *   npx vitest run src/e2e/memory-restoration.e2e.test.ts
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { MemoryManager, getMemoryDb } from "../memory-manager.js";
import { makeMemoryTestConfig } from "../test-helpers.js";
import { _resetAbmindEnv } from "../env-schema.js";
import { AbmindService } from "../abmind-service.js";
import { AbmindClient } from "../abmind-client.js";
import { EmbeddedTransport } from "../embedded-transport.js";
import { HostMemoryLifecycle } from "../host-integration/lifecycle.js";
import { HostSessionStateStore } from "../host-integration/session-state.js";
import type { ExecutionIdentity } from "../host-integration/types.js";
import { buildRecallProjection, recallProjectionStatus } from "../recall-projection-build.js";
import { RecallVectorMaintainer } from "../recall-vector-maintenance.js";
import { runOwnedPipeline } from "../owned-pipeline.js";
import { OWNED_RECALL_CONTRACT } from "../owned-recall-contract.js";
import { ownedRefKey } from "../owned-recall-contract.js";
import { listForgetCandidates } from "../personal-strength.js";
import { storeDurable, closeDurable, getDurable } from "../personal-durable.js";
import { setPersonalState } from "../personal-schema.js";
import { inspectPersonal } from "../personal-controls.js";
import { isSuppressedByForget } from "../personal-forget.js";
import { loadSessionTone } from "../personal-emotion.js";
import { buildWakeUp } from "../wake-up-builder.js";
import { notifyRecallVectorDaemon } from "../../cli/lib/recall-vector-notify.js";
import { localDate } from "../local-time.js";
import { runSleepCycle } from "../sleep/orchestrator.js";
import { setupTestEnv, cannedQuietFencedResponses, type TestEnv } from "../sleep/test-harness.js";
import { applyProposals, emptySnapshot } from "../sleep/proposals.js";
import { createBackup, restoreBackup } from "../backup.js";
import { applyLegacyBackfill, inspectLegacyBackfill } from "../personal-backfill.js";
import { initializeDatabase } from "../memory-db.js";
import { ensureInitialized } from "../ensure-initialized.js";

const OWNER = "lane-a-owner";
const CONVERSATION = "lane-a-conversation";
const DIM = 8;

function axis(index: number): Float32Array {
  const vector = new Float32Array(DIM);
  vector[index] = 1;
  return vector;
}

function embedFor(text: string): Float32Array {
  return /(harbor|ferry|terminal|boat|pier)/iu.test(text) ? axis(1) : axis(2);
}

function identity(executionId: string, overrides: Partial<ExecutionIdentity> = {}): ExecutionIdentity {
  return {
    principalId: OWNER,
    conversationId: CONVERSATION,
    executionId,
    host: "lane-a",
    origin: "main",
    purpose: "conversation",
    automaticWriteOwner: OWNER,
    ...overrides,
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("timed out waiting for the lane-A condition");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function provider() {
  return {
    name: "lane-a-fixture",
    dimensions: DIM,
    async embedText(text: string): Promise<Float32Array | null> { return embedFor(text); },
    async batchEmbed(texts: string[]): Promise<Array<Float32Array | null>> { return texts.map(embedFor); },
  };
}

function laneAContext(tmpDir: string) {
  const manager = new MemoryManager(makeMemoryTestConfig(join(tmpDir, "memory")));
  const state = new HostSessionStateStore();
  const lifecycle = new HostMemoryLifecycle(manager, { writerId: OWNER, sessionState: state });
  return { manager, state, lifecycle };
}

async function storeGoal(lifecycle: HostMemoryLifecycle, executionId = "store"): Promise<{ id: number; ref: string }> {
  const content = "The owner's harbor goal is to open the north harbor ferry terminal by spring.";
  const stored = await lifecycle.store({
    identity: identity(executionId),
    contentEn: content,
    contentOriginal: content,
    memoryType: "goal",
    emotionScore: 3,
    emotionTags: "hope,pride",
    emotionContext: "determined about the harbor project",
    confidence: 4,
    topic: "harbor-project",
    keywords: ["harbor", "ferry", "terminal", "spring"],
    importanceFlags: ["milestone"],
  });
  if (!stored.stored) throw new Error(stored.message);
  return { id: stored.memoryId, ref: `db:durable:${stored.memoryId}:${OWNER}:${stored.semanticRevision}` };
}

describe("Lane A — abmind personal memory restoration", () => {
  let tmpDir: string;
  let manager: MemoryManager;
  let db: Database.Database;
  let state: HostSessionStateStore;
  let lifecycle: HostMemoryLifecycle;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "lane-a-"));
    ({ manager, state, lifecycle } = laneAContext(tmpDir));
    await manager.initialize({ skipEmbeddingCheck: true });
    db = getMemoryDb(manager)!;
    setPersonalState(db, "ready", { reason: "lane-a" });
    process.env["ABMIND_USER_ID"] = OWNER;
  });

  afterEach(() => {
    manager.close();
    rmSync(tmpDir, { recursive: true, force: true });
    delete process.env["ABMIND_USER_ID"];
    delete process.env["EMBEDDING_ENABLED"];
    delete process.env["EMBEDDING_DIMENSIONS"];
    _resetAbmindEnv();
  });

  it("A1 stores a goal with metadata, embeds it, recalls it three ways and counts delivery and citation", async () => {
    const stored = await storeGoal(lifecycle);
    expect(buildRecallProjection(db, OWNER, { verifiedBackup: true }).ok).toBe(true);

    process.env["EMBEDDING_ENABLED"] = "true";
    process.env["EMBEDDING_DIMENSIONS"] = String(DIM);
    _resetAbmindEnv();
    const maintainer = new RecallVectorMaintainer(db, OWNER, async (text) => embedFor(text));
    maintainer.requestRun("lane-a");
    await waitFor(() => recallProjectionStatus(db).vectorsIndexed >= 1);
    maintainer.stop();
    expect(recallProjectionStatus(db).vectorsIndexed).toBeGreaterThanOrEqual(1);

    const packet = await lifecycle.prepareTurn({
      identity: identity("recall-auto"),
      prompt: "where is my harbor ferry terminal project?",
    });
    const delivered = packet.packet.items.find((item) =>
      item.ref.kind === "db" && item.ref.layer === "durable" && item.ref.recordId === stored.id);
    expect(delivered).toBeDefined();
    expect(packet.packet.text).toContain("harbor");
    expect(packet.packet.text).toContain("topic harbor-project");
    const ref = delivered === undefined ? stored.ref : ownedRefKey(delivered.ref);

    const built = buildRecallProjection(db, OWNER, { verifiedBackup: true });
    const request = {
      db,
      owner: OWNER,
      profile: "recall_normal" as const,
      anchorText: "terminal",
      keywords: ["terminal"],
      contextTerms: [] as string[],
      filters: {} as Record<string, string>,
      generation: built.generation!,
      maxItems: 10,
      deadlineAt: Date.now() + 5_000,
      memoryDir: null,
      embeddingProvider: provider(),
    };
    const keyword = await runOwnedPipeline(request);
    expect(keyword.items.some((item) => item.ref.kind === "db" && item.ref.recordId === stored.id)).toBe(true);
    const topic = await runOwnedPipeline({ ...request, filters: { topic: "harbor-project" } });
    expect(topic.items.some((item) => item.ref.kind === "db" && item.ref.recordId === stored.id)).toBe(true);
    await lifecycle.prepareTurn({ identity: identity("recall-keyword"), prompt: "terminal" });

    const completed = lifecycle.completeTurn({
      identity: identity("recall-auto"),
      user: { content: "where is my harbor ferry terminal project?" },
      assistant: { content: `The harbor goal is the north ferry terminal. [SUPPORT: ${ref}]` },
    });
    expect(completed.status).toBe("recorded");
    lifecycle.completeTurn({
      identity: identity("recall-auto"),
      user: { content: "where is my harbor ferry terminal project?" },
      assistant: { content: `The harbor goal is the north ferry terminal. [SUPPORT: ${ref}]` },
    });

    const row = getDurable(db, OWNER, stored.id)!;
    expect(row.recall_count).toBeGreaterThanOrEqual(2);
    expect(row.cited_count).toBe(1);
    expect(row.revision).toBe(1);
    const inspected = inspectPersonal(db, OWNER, { layer: "durable", id: stored.id });
    expect(inspected).toMatchObject({
      found: true,
      record: {
        memoryType: "goal",
        topic: "harbor-project",
        emotionScore: 3,
        confidence: 4,
        importanceFlags: expect.arrayContaining(["milestone"]),
      },
    });
  }, 30_000);

  it("A2 applies one owner reaction, ignores redelivery, foreign and closed refs, and keeps the revision", async () => {
    const goal = await storeGoal(lifecycle);
    expect(buildRecallProjection(db, OWNER, { verifiedBackup: true }).ok).toBe(true);
    const prepared = await lifecycle.prepareTurn({ identity: identity("react"), prompt: "harbor ferry terminal" });
    const item = prepared.packet.items.find((candidate) =>
      candidate.ref.kind === "db" && candidate.ref.layer === "durable" && candidate.ref.recordId === goal.id);
    expect(item).toBeDefined();
    const ref = item === undefined ? goal.ref : ownedRefKey(item.ref);

    const closed = await storeDurable(db, {
      userId: OWNER,
      memoryType: "fact",
      content: "The old harbor plan was cancelled.",
      authority: "inference",
      authorityBasis: "lane-a closed fixture",
      evidence: [{ kind: "direct", ref: "direct", excerpt: "closed fixture", classification: 1 }],
      actorId: "lane-a",
    });
    closeDurable(db, { userId: OWNER, memoryId: closed.id, expectedRevision: closed.revision, actorId: "lane-a" });
    const closedRef = `db:durable:${closed.id}:${OWNER}:${closed.revision}`;
    const foreignRef = `db:durable:${goal.id}:other-owner:1`;

    const service = new AbmindService({
      serverInstanceId: "lane-a",
      mode: "embedded",
      manager,
      operational: null,
      requestLedgerDb: db,
      lifecycleWriteOwners: [OWNER],
    });
    const client = new AbmindClient(new EmbeddedTransport(service, {
      principalId: OWNER,
      role: "local_user",
      grantedDomains: new Set(["private", "system"]),
      authenticatedBy: "embedded",
    }));

    const first = await client.lifecycle.react({
      identity: identity("react"),
      emojis: ["❤️"],
      supportRefs: [ref, foreignRef, closedRef],
    }, "react-key");
    expect(first).toMatchObject({ status: "applied", applied: 1, ignored: 2 });
    let row = getDurable(db, OWNER, goal.id)!;
    expect(row.emotion_score).toBe(5);
    expect(row.emotion_tags).toContain("love");
    expect(row.cited_count).toBe(1);
    expect(row.revision).toBe(1);

    const replay = await client.lifecycle.react({
      identity: identity("react"),
      emojis: ["❤️"],
      supportRefs: [ref, foreignRef, closedRef],
    }, "react-key");
    expect(replay).toEqual(first);
    row = getDurable(db, OWNER, goal.id)!;
    expect(row.emotion_score).toBe(5);
    expect(row.cited_count).toBe(1);
    expect(row.revision).toBe(1);
    expect(getDurable(db, OWNER, closed.id)?.emotion_score).toBeNull();
    await client.close();
  }, 30_000);

  it("A4 applies only the owner user-turn correction; scheduled and restarted corrections write nothing", async () => {
    const goal = await storeGoal(lifecycle);
    expect(buildRecallProjection(db, OWNER, { verifiedBackup: true }).ok).toBe(true);

    const scheduled = await lifecycle.prepareTurn({
      identity: identity("scheduled", { origin: "cron" }),
      prompt: "harbor goal correction",
      turn: { kind: "scheduled" },
    });
    const scheduledItem = scheduled.packet.items.find((item) =>
      item.ref.kind === "db" && item.ref.layer === "durable" && item.ref.recordId === goal.id);
    const scheduledRef = scheduledItem === undefined ? goal.ref : ownedRefKey(scheduledItem.ref);
    const scheduledHeld = lifecycle.correct({
      identity: identity("scheduled", { origin: "cron" }),
      ref: scheduledRef,
      action: "correct",
      text: "The goal moved to the east pier.",
    });
    expect(scheduledHeld).toMatchObject({ status: "rejected", reason: "not_owner" });

    const restarted = await lifecycle.prepareTurn({ identity: identity("restart"), prompt: "harbor goal correction" });
    const restartedItem = restarted.packet.items.find((item) =>
      item.ref.kind === "db" && item.ref.layer === "durable" && item.ref.recordId === goal.id);
    const restartedRef = restartedItem === undefined ? goal.ref : ownedRefKey(restartedItem.ref);
    expect(lifecycle.correct({ identity: identity("restart"), ref: restartedRef, action: "correct", text: "The goal moved south." }))
      .toMatchObject({ status: "pending" });
    const restartedLifecycle = new HostMemoryLifecycle(manager, { writerId: OWNER, sessionState: new HostSessionStateStore() });
    const discarded = restartedLifecycle.completeTurn({
      identity: identity("restart"),
      user: { content: "The goal moved south." },
      assistant: { content: "Noted." },
    });
    expect(discarded.status).toBe("recorded");
    expect(getDurable(db, OWNER, goal.id)?.revision).toBe(1);

    const owner = await lifecycle.prepareTurn({ identity: identity("owner-correction"), prompt: "harbor goal correction" });
    const ownerItem = owner.packet.items.find((item) =>
      item.ref.kind === "db" && item.ref.layer === "durable" && item.ref.recordId === goal.id);
    const ownerRef = ownerItem === undefined ? goal.ref : ownedRefKey(ownerItem.ref);
    expect(lifecycle.correct({
      identity: identity("owner-correction"),
      ref: ownerRef,
      action: "correct",
      text: "The owner's harbor goal is to open the north pier ferry terminal by spring.",
    })).toMatchObject({ status: "pending" });
    const completed = lifecycle.completeTurn({
      identity: identity("owner-correction"),
      user: { content: "Correct the goal to the north pier." },
      assistant: { content: "Corrected." },
    });
    expect(completed.status).toBe("recorded");
    if (completed.status === "recorded") expect(completed.diagnostics).toBeUndefined();

    const corrected = inspectPersonal(db, OWNER, { layer: "durable", id: goal.id });
    expect(corrected).toMatchObject({
      found: true,
      record: {
        revision: 2,
        authority: "user_statement",
        memoryType: "goal",
        topic: "harbor-project",
        emotionScore: 3,
        confidence: 4,
      },
      evidence: expect.arrayContaining([
        expect.objectContaining({ kind: "user_message", ref: expect.stringMatching(/^messages:\d+$/u) }),
      ]),
    });
  }, 30_000);

  it("A9 keeps lexical recall while the embedder is down, catches vectors up, and completes a CLI write without the daemon", async () => {
    const goal = await storeGoal(lifecycle);
    expect(buildRecallProjection(db, OWNER, { verifiedBackup: true }).ok).toBe(true);
    process.env["EMBEDDING_ENABLED"] = "true";
    process.env["EMBEDDING_DIMENSIONS"] = String(DIM);
    _resetAbmindEnv();

    const down = new RecallVectorMaintainer(db, OWNER, async () => null);
    down.requestRun("down");
    await waitFor(() => !down.isRunning);
    expect(recallProjectionStatus(db).vectorsIndexed).toBe(0);
    down.stop();

    const built = buildRecallProjection(db, OWNER, { verifiedBackup: true });
    const lexical = await runOwnedPipeline({
      db, owner: OWNER, profile: "recall_normal", anchorText: "harbor ferry", keywords: ["harbor", "ferry"],
      contextTerms: [], filters: {}, generation: built.generation!, maxItems: 5,
      deadlineAt: Date.now() + 5_000, memoryDir: null, embeddingProvider: null,
    });
    expect(lexical.items.some((item) => item.ref.kind === "db" && item.ref.recordId === goal.id)).toBe(true);

    const up = new RecallVectorMaintainer(db, OWNER, async (text) => embedFor(text));
    up.requestRun("up");
    await waitFor(() => recallProjectionStatus(db).vectorsIndexed >= 1);
    up.stop();

    const messageId = Number(db.prepare(
      "INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES (?, 'lane-a-cli', 'user', ?, ?)",
    ).run(OWNER, "The goal moved to the north pier.", Date.now()).lastInsertRowid);
    const store = manager.editor.getMutationStore();
    const changed = store.supersedePersonalDurable({
      userId: OWNER,
      memoryId: goal.id,
      expectedRevision: 1,
      content: "The owner's harbor goal is to open the north pier ferry terminal by spring.",
      authority: "user_statement",
      authorityBasis: "lane-a CLI write",
      evidence: [{ kind: "user_message", ref: `messages:${messageId}`, excerpt: "The goal moved to the north pier.", classification: 1 }],
      actorId: "cli:lane-a",
    });
    expect(changed.id).toBe(goal.id);
    process.env["ABMIND_ENDPOINT"] = join(tmpDir, "missing-daemon.sock");
    _resetAbmindEnv();
    await expect(notifyRecallVectorDaemon(join(tmpDir, "memory"))).resolves.toBeUndefined();
    expect(getDurable(db, OWNER, goal.id)?.revision).toBe(2);
  }, 30_000);
});

describe("Lane A — sleep, forgetting and maintenance", () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await setupTestEnv({ seedMessages: 0, today: "2026-04-18", now: new Date("2026-04-18T12:00:00").getTime() });
    setPersonalState(getMemoryDb(env.memory)!, "ready", { reason: "lane-a-sleep" });
  });

  afterEach(() => {
    env.cleanup();
  });

  function seedMessage(content: string, role: "user" | "assistant" = "user", timestamp = env.now): number {
    return Number(getMemoryDb(env.memory)!.prepare(
      "INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES ('master', 'master_A_01', ?, ?, ?)",
    ).run(role, content, timestamp).lastInsertRowid);
  }

  function seedDurable(input: {
    content: string;
    memoryType: string;
    authority?: "inference" | "user_statement";
    topic?: string;
    keywords?: string[];
    emotion?: number;
    createdAt?: number;
    provenance?: Record<string, unknown>;
    evidenceMessageId?: number;
    evidenceExcerpt?: string;
    validFrom?: string;
  }): number {
    const at = input.createdAt ?? env.now;
    const stored = storeDurable(getMemoryDb(env.memory)!, {
      userId: "master",
      memoryType: input.memoryType,
      content: input.content,
      authority: input.authority ?? "inference",
      authorityBasis: "lane-a fixture",
      applicabilityScope: { scope: "general" },
      topic: input.topic,
      keywords: input.keywords,
      ...(input.validFrom !== undefined ? { validFrom: input.validFrom } : {}),
      emotionScore: input.emotion ?? 0,
      evidence: input.evidenceMessageId !== undefined
        ? [{ kind: "user_message", ref: `messages:${input.evidenceMessageId}`, excerpt: input.evidenceExcerpt ?? input.content, classification: 1 }]
        : [{ kind: "direct", ref: "direct", excerpt: input.content, classification: 1 }],
      provenance: input.provenance,
      actorId: "lane-a",
    });
    getMemoryDb(env.memory)!.prepare("UPDATE long_term_memories SET created_at = ?, updated_at = ? WHERE id = ?").run(at, at, stored.id);
    return stored.id;
  }

  async function runSleep(builder?: (prompt: string) => string): Promise<Awaited<ReturnType<typeof runSleepCycle>>> {
    env.runtime.setDefault("ok");
    cannedQuietFencedResponses(env.runtime);
    env.runtime.setBuilder("PROPOSAL-EXTRACTION-V1", (prompt: string) => {
      const ids = [...prompt.matchAll(/\[src=(\d+)\]/gu)].map((match) => match[1]);
      return ids.map((id) => `DECLINE srcmsg=${id} reason="lane-a fixture"`).join("\n") || "NO_EXTRACTIONS\n";
    });
    if (builder !== undefined) env.runtime.setBuilder("Clarification Questions", builder);
    return runSleepCycle({
      runtime: env.runtime,
      now: () => env.now,
      timeoutMs: 5 * 60_000,
      fresh: true,
      betweenStepBackoffMs: () => 0,
      retryDelays: [0],
      memoryManager: env.memory,
    });
  }

  it("A3 records a goal outcome from owner evidence, closes the goal, excludes it from later readers and replays once", async () => {
    expect(buildRecallProjection(getMemoryDb(env.memory)!, "master", { verifiedBackup: true }).ok).toBe(true);
    const goalId = seedDurable({
      content: "Ship release 9 to the owner's production harbor.",
      memoryType: "goal",
      topic: "release",
      keywords: ["release", "ship", "harbor"],
      createdAt: env.now - 5_000,
    });
    const ownerMessage = seedMessage("Release 9 is shipped and live.", "user", env.now - 1_000);
    const run = await runSleep((prompt) => {
      const goal = /\[id=(\d+)\] \(goal, release[^\n]*Ship release 9/u.exec(prompt)?.[1];
      const msg = new RegExp(`\\[msg=(${ownerMessage})\\] \\[user\\] Release 9 is shipped`, "u").exec(prompt)?.[1];
      return goal !== undefined && msg !== undefined
        ? `OUTCOME memory=${goal} result=success evidence=msg=${msg} text="Release 9 shipped"\n`
        : "NO_QUESTIONS\n";
    });
    expect(["completed", "partial"]).toContain(run.status);
    expect(getDurable(getMemoryDb(env.memory)!, "master", goalId)?.valid_to).not.toBeNull();
    const events = getMemoryDb(env.memory)!.prepare(
      "SELECT id, content, topic, applicability_scope FROM long_term_memories WHERE user_id = 'master' AND memory_type = 'event'",
    ).all() as Array<{ id: number; content: string; topic: string; applicability_scope: string }>;
    expect(events.some((event) => event.content === "Release 9 shipped" && event.topic === "release")).toBe(true);
    expect(events.some((event) => event.applicability_scope === '{"scope":"general"}')).toBe(true);
    const eventCount = events.length;

    const projection = buildRecallProjection(getMemoryDb(env.memory)!, "master", { verifiedBackup: true });
    const recalled = await runOwnedPipeline({
      db: getMemoryDb(env.memory)!, owner: "master", profile: "recall_normal",
      anchorText: "release", keywords: ["release"], contextTerms: [], filters: {},
      generation: projection.generation!, maxItems: 10, deadlineAt: Date.now() + 5_000,
      memoryDir: null, embeddingProvider: null,
    });
    expect(recalled.items.some((item) => item.excerpt.includes("Release 9 shipped"))).toBe(true);
    expect(recalled.items.some((item) => item.ref.kind === "db" && item.ref.recordId === goalId)).toBe(false);
    expect(buildWakeUp(getMemoryDb(env.memory)!, "master")).not.toContain("Ship release 9");

    const replay = await runSleep((prompt) => /\[id=(\d+)\] \(goal, release[^\n]*Ship release 9/u.test(prompt)
      ? `OUTCOME memory=${goalId} result=success evidence=msg=${ownerMessage} text="Release 9 shipped again"\n`
      : "NO_QUESTIONS\n");
    expect(["completed", "partial", "no_work"]).toContain(replay.status);
    const after = getMemoryDb(env.memory)!.prepare(
      "SELECT COUNT(*) AS c FROM long_term_memories WHERE user_id = 'master' AND memory_type = 'event'",
    ).get() as { c: number };
    expect(after.c).toBe(eventCount);
  }, 90_000);

  it("A5 links a midnight change with as-of beliefs and asks a question for an independent conflict", async () => {
    expect(buildRecallProjection(getMemoryDb(env.memory)!, "master", { verifiedBackup: true }).ok).toBe(true);
    const old = seedDurable({
      content: "The owner lives in Munich.",
      memoryType: "fact",
      topic: "home",
      createdAt: env.now - 86_400_000,
      validFrom: "2026-04-17",
    });
    const changeMessage = seedMessage("I no longer live in Munich; I moved to Berlin.", "user", env.now - 500);
    const next = seedDurable({
      content: "The owner no longer lives in Munich; they live in Berlin.",
      memoryType: "fact",
      authority: "user_statement",
      topic: "home",
      createdAt: env.now - 400,
      evidenceMessageId: changeMessage,
      evidenceExcerpt: "I moved to Berlin",
      validFrom: "2026-04-18",
    });
    const changeRun = await runSleep((prompt) => {
      const pair = new RegExp(`\\[change-candidate old=${old} new=${next}\\]`, "u").test(prompt);
      return pair && prompt.includes("I no longer live in Munich")
        ? `CHANGE old=${old} new=${next} evidence=msg=${changeMessage}\n`
        : "NO_QUESTIONS\n";
    });
    expect(["completed", "partial"]).toContain(changeRun.status);
    const oldRow = getDurable(getMemoryDb(env.memory)!, "master", old)!;
    expect(oldRow.valid_to).toBe(localDate(new Date(env.now - 500)));
    expect(oldRow.superseded_by_id).toBe(next);

    const { resolveBeliefAsOf, resolveCurrentBelief } = await import("../personal-beliefs.js");
    expect(resolveBeliefAsOf(getMemoryDb(env.memory)!, "master", { scope: "general" }, "2026-04-17")).toMatchObject({
      status: "resolved",
      memory: { content: "The owner lives in Munich." },
    });
    expect(resolveBeliefAsOf(getMemoryDb(env.memory)!, "master", { scope: "general" }, "2026-04-18")).toMatchObject({
      status: "resolved",
      memory: { content: "The owner no longer lives in Munich; they live in Berlin." },
    });
    expect(resolveCurrentBelief(getMemoryDb(env.memory)!, "master", { scope: "general" })).toMatchObject({
      memory: { content: "The owner no longer lives in Munich; they live in Berlin." },
    });

    // A fresh, independent conflict goes to a Dreamy question and closes neither row.
    // Move the clock past the first run's watermark so this is a real new window.
    env.now += 1_000;
    const blue = seedDurable({ content: "The owner's favorite color is blue.", memoryType: "fact", topic: "color", createdAt: env.now - 500 });
    getMemoryDb(env.memory)!.prepare("UPDATE long_term_memories SET last_recalled_at = ?, recall_count = 1 WHERE id = ?").run(Date.now(), blue);
    const greenMessage = seedMessage("My favorite color is green.", "user", env.now - 1);
    const green = seedDurable({
      content: "The owner's favorite color is green.",
      memoryType: "fact",
      topic: "color",
      createdAt: env.now,
      evidenceMessageId: greenMessage,
      evidenceExcerpt: "My favorite color is green",
    });
    expect(buildRecallProjection(getMemoryDb(env.memory)!, "master", { verifiedBackup: true }).ok).toBe(true);
    rmSync(join(env.sleepDir, `sleep_${env.todayStr}.lock`), { force: true });
    const conflictRun = await runSleep((prompt) => {
      const pair = prompt.includes(`[id=${blue}]`) && prompt.includes(`[id=${green}]`);
      return pair && prompt.includes("favorite color")
        ? `ASK old_id=${blue} new_id=${green} question="Is your favorite color blue or green?"\n`
        : "NO_QUESTIONS\n";
    });
    expect(["completed", "partial"]).toContain(conflictRun.status);
    const questions = getMemoryDb(env.memory)!.prepare(
      "SELECT COUNT(*) AS c FROM dream_questions WHERE user_id = 'master' AND status = 'pending'",
    ).get() as { c: number };
    expect(questions.c).toBeGreaterThanOrEqual(1);
    expect(getDurable(getMemoryDb(env.memory)!, "master", blue)?.valid_to).toBeNull();
    expect(getDurable(getMemoryDb(env.memory)!, "master", green)?.valid_to).toBeNull();
    void greenMessage;
  }, 90_000);

  it("A6 reports a faded observation, keeps a protected peer, and removes a forgotten row from every reader", async () => {
    const old = env.now - 130 * 86_400_000;
    const observation = seedDurable({
      content: "An old observation about the harbor café.",
      memoryType: "observation",
      topic: "harbor",
      emotion: 0,
      createdAt: old,
    });
    const protectedId = seedDurable({
      content: "A protected harbor decision.",
      memoryType: "fact",
      topic: "harbor",
      emotion: 4,
      createdAt: old,
    });
    expect(listForgetCandidates(getMemoryDb(env.memory)!, "master", 50).map((candidate) => candidate.id)).toContain(observation);
    expect(listForgetCandidates(getMemoryDb(env.memory)!, "master", 50).map((candidate) => candidate.id)).not.toContain(protectedId);

    const stats = managerStats(env);
    expect(stats.forgetCandidates).toBeGreaterThanOrEqual(1);

    managerForget(env, observation);
    expect(isSuppressedByForget(getMemoryDb(env.memory)!, "master", { durableId: observation })).toBe(true);
    expect(inspectPersonal(getMemoryDb(env.memory)!, "master", { layer: "durable", id: observation })).toMatchObject({ found: false });
    expect(listForgetCandidates(getMemoryDb(env.memory)!, "master", 50).map((candidate) => candidate.id)).not.toContain(observation);
    expect(buildWakeUp(getMemoryDb(env.memory)!, "master")).not.toContain("harbor café");
    expect(loadSessionTone(getMemoryDb(env.memory)!, "master", old, env.now)).toBeNull();
    expect(getDurable(getMemoryDb(env.memory)!, "master", protectedId)?.valid_to).toBeNull();

    const firstRun = await runSleep();
    const secondRun = await runSleep();
    expect(["completed", "partial", "no_work"]).toContain(firstRun.status);
    expect(["completed", "partial", "no_work"]).toContain(secondRun.status);
  }, 90_000);

  it("A7 merges duplicates and settles graph extraction once on replay", async () => {
    const keep = seedDurable({
      content: "The owner drinks tea.",
      memoryType: "fact",
      topic: "drinks",
      keywords: ["tea", "morning"],
      createdAt: env.now - 2_000,
    });
    const drop = seedDurable({
      content: "The owner drinks tea.",
      memoryType: "fact",
      topic: "drinks",
      keywords: ["tea", "evening"],
      createdAt: env.now - 1_000,
    });
    const graph = seedDurable({
      content: "Acme and Beta signed the harbor agreement.",
      memoryType: "fact",
      topic: "work",
      createdAt: env.now - 500,
      provenance: { legacyId: 7 },
    });
    const db = getMemoryDb(env.memory)!;
    db.prepare("UPDATE long_term_memories SET recall_count = 2, cited_count = 3 WHERE id = ?").run(keep);
    db.prepare("UPDATE long_term_memories SET recall_count = 4, rejected_count = 1 WHERE id = ?").run(drop);
    const snapshot = emptySnapshot("lane-a-run", "contradiction-and-graph", "master",
      ["merge", "relate", "change", "invalidate", "relevance", "outcome"]);
    for (const id of [keep, drop, graph]) snapshot.shown.set(id, 1);
    snapshot.learning = {
      relevanceIds: [],
      outcomeIds: [],
      changePairs: [],
      mergePairs: [{ keepId: keep, dropId: drop }],
    };
    snapshot.graphCandidates.set(graph, { revision: 1, content: "Acme and Beta signed the harbor agreement.", evidence: "" });
    const response = `MERGE keep=${keep} drop=${drop}\nRELATE memory=${graph} entities="Acme;Beta" relations="Acme|related|Beta"`;
    const first = await applyProposals({ db, sleepData: env.memory.getSleepData(), memoryDir: env.memoryDir, snapshot, alreadyAccepted: new Map() }, response);
    expect(first.receipts.filter((receipt) => receipt.disposition === "accepted")).toHaveLength(2);
    const replay = await applyProposals({
      db, sleepData: env.memory.getSleepData(), memoryDir: env.memoryDir, snapshot,
      alreadyAccepted: new Map(first.receipts.filter((receipt) => receipt.disposition === "accepted").map((receipt) => [receipt.opId, receipt])),
    }, response);
    expect(replay.receipts.filter((receipt) => receipt.disposition === "accepted")).toHaveLength(2);
    expect(getDurable(db, "master", keep)).toMatchObject({ recall_count: 6, cited_count: 3, rejected_count: 1, revision: 1 });
    expect(getDurable(db, "master", drop)?.superseded_by_id).toBe(keep);
    const graphProvenance = JSON.parse(getDurable(db, "master", graph)!.provenance) as { graph?: { entities?: string[] } };
    expect(graphProvenance.graph?.entities).toEqual(expect.arrayContaining(["Acme", "Beta"]));
    expect(buildRecallProjection(db, "master", { verifiedBackup: true }).ok).toBe(true);
    const edges = db.prepare("SELECT COUNT(*) AS c FROM recall_graph_edges").get() as { c: number };
    expect(edges.c).toBeGreaterThanOrEqual(1);
  }, 90_000);

  it("A8 backfills only NULL fields, is idempotent, and survives backup/restore", async () => {
    const db = getMemoryDb(env.memory)!;
    const legacy = new Database(join(env.memoryDir, "legacy.db"));
    legacy.exec(`CREATE TABLE extracted_memories (
      id INTEGER PRIMARY KEY, user_id TEXT, emotion_score INTEGER, emotion_tags TEXT,
      emotion_context TEXT, confidence INTEGER, importance_flags TEXT, topic TEXT,
      preserved_keyword TEXT, created_by TEXT, edited_by TEXT, edited_at INTEGER, tier TEXT,
      recall_count INTEGER, last_recalled_at INTEGER, recall_timestamps TEXT,
      cited_count INTEGER, rejected_count INTEGER, relevance_score INTEGER
    );`);
    legacy.prepare(`INSERT INTO extracted_memories
      (id, user_id, emotion_score, emotion_tags, confidence, importance_flags, topic,
       preserved_keyword, created_by, tier)
      VALUES (1, 'master', 4, 'pride', 5, 'technical', 'coding', 'typescript,strict', 'legacy:writer', 'core')`).run();
    const live = storeDurable(db, {
      userId: "master", memoryType: "fact", content: "legacy fact",
      authority: "inference", authorityBasis: "legacy", classification: 1,
      provenance: { legacyId: 1 },
      evidence: [{ kind: "direct", ref: "direct", excerpt: "legacy fact", classification: 1 }],
      actorId: "lane-a",
    });
    const inspection = inspectLegacyBackfill(db, legacy);
    expect(inspection.mapped).toBe(1);
    expect(inspection.perField.emotion_score).toBe(1);
    const backupBefore = join(env.memoryDir, "before.abm");
    createBackup(db, env.memoryDir, "lane-a-pass", backupBefore, { dbOnly: true });
    const first = applyLegacyBackfill(db, legacy);
    expect(first.updated).toBe(1);
    const second = applyLegacyBackfill(db, legacy);
    expect(second.updated).toBe(0);
    expect(second.skipped).toBe(1);
    const backfilled = getDurable(db, "master", live.id)!;
    expect(backfilled.emotion_score).toBe(4);
    expect(backfilled.topic).toBe("coding");
    const backupAfter = join(env.memoryDir, "after.abm");
    createBackup(db, env.memoryDir, "lane-a-pass", backupAfter, { dbOnly: true });

    const restored = initializeDatabase(join(env.memoryDir, "restore.db"));
    ensureInitialized(restored, join(env.memoryDir, "restore"));
    restoreBackup(restored, join(env.memoryDir, "restore"), "lane-a-pass", backupAfter, "replace");
    const restoredRow = restored.prepare("SELECT emotion_score, topic FROM long_term_memories WHERE id = ?").get(live.id) as { emotion_score: number; topic: string };
    expect(restoredRow).toEqual({ emotion_score: 4, topic: "coding" });
    restored.close();

    const oldRestore = initializeDatabase(join(env.memoryDir, "old-restore.db"));
    ensureInitialized(oldRestore, join(env.memoryDir, "old-restore"));
    restoreBackup(oldRestore, join(env.memoryDir, "old-restore"), "lane-a-pass", backupBefore, "replace");
    const oldRow = oldRestore.prepare("SELECT emotion_score, topic FROM long_term_memories WHERE id = ?").get(live.id) as { emotion_score: number | null; topic: string | null };
    expect(oldRow).toEqual({ emotion_score: null, topic: null });
    oldRestore.close();
    legacy.close();
  }, 90_000);
});

function managerStats(env: TestEnv): { forgetCandidates: number } {
  return env.memory.getStats("master") as { forgetCandidates: number };
}

function managerForget(env: TestEnv, durableId: number): void {
  env.memory.editor.getMutationStore().forgetPersonal({
    owner: "master",
    targets: [{ kind: "durable", id: durableId }],
    memoryDir: env.memoryDir,
    actorId: "lane-a:forget",
  });
}
