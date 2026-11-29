/**
 * orchestrator-e2e-1925.test.ts — #1925 open-loop continuity loop.
 *
 * Production composition (only the model edge is a fixture):
 *   Sleep A opens a loop -> Sleep B leaves it dormant -> Sleep C makes it
 *   eligible from evidence -> owner recall offers it once -> owner reply is
 *   recorded -> Sleep D resolves it -> no further offer. Runs through the
 *   private.recall and lifecycle paths with real SQLite, store, settlement and
 *   packet composer.
 */

import { describe, expect, it } from "vitest";
import { runSleepCycle } from "./orchestrator.js";
import { setupTestEnv, cannedQuietFencedResponses, type TestEnv } from "./test-harness.js";
import type { SleepRunOptions } from "./contracts.js";
import { getMemoryDb } from "../memory-manager.js";
import { AbmindService } from "../abmind-service.js";
import { EmbeddedTransport } from "../embedded-transport.js";
import { AbmindClient } from "../abmind-client.js";
import { MemoryActionStore } from "../memory-action-store.js";
import { setPersonalState } from "../personal-schema.js";
import { buildRecallProjection } from "../recall-projection-build.js";
import { OWNED_RECALL_CONTRACT } from "../owned-recall-contract.js";
import { buildHookAdapterContext } from "../../cli/hook-lifecycle-adapter.js";
import { DreamQuestionStore } from "../dream-question-store.js";

const OWNER = "master";
const INTENTION = "revisit the sidecar installer after the migration";
const CONDITION = "the migration is complete and verified";

function baseOpts(env: TestEnv, now: () => number, overrides: Partial<SleepRunOptions> = {}): SleepRunOptions {
  return {
    runtime: env.runtime,
    now,
    timeoutMs: 55 * 60_000,
    fresh: false,
    betweenStepBackoffMs: () => 0,
    retryDelays: [0],
    memoryConfigOverride: { memoryDir: env.memoryDir, memoryEnabled: true },
    ...overrides,
  };
}

function canned(env: TestEnv): void {
  env.runtime.setDefault("ok");
  env.runtime.setResponse("Update the summary incorporating", "- user asked about X\n- decision Y made\n- a second durable fact worth remembering across sessions");
  cannedQuietFencedResponses(env.runtime);
  env.runtime.setResponse("Mark small talk", "[]");
  // The loop spans three simulated hours; when that crosses a week boundary
  // the consolidation step becomes due and requires a complete artifact. This
  // fixture only exercises open-loop continuity, so return a valid summary.
  env.runtime.setResponse(
    "Write a weekly or quarterly summary",
    "# Weekly — open-loop fixture\n\nThe period contained only the open-loop continuity fixture.\n\n===CONSOLIDATION-COMPLETE===",
  );
}

function seedUserMessage(env: TestEnv, content: string, timestamp: number): number {
  const db = getMemoryDb(env.memory)!;
  const result = db.prepare(
    "INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES ('master', 'master_A_01', 'user', ?, ?)",
  ).run(content, timestamp);
  return Number(result.lastInsertRowid);
}

function loopIdFor(env: TestEnv): string {
  const row = getMemoryDb(env.memory)!.prepare(
    "SELECT id FROM memory_actions WHERE user_id = 'master' ORDER BY created_at ASC LIMIT 1",
  ).get() as { id: string } | undefined;
  if (!row) throw new Error("expected an open loop");
  return row.id;
}

function embeddedClient(env: TestEnv): { client: AbmindClient; service: AbmindService } {
  const service = new AbmindService({
    serverInstanceId: "e2e-1925",
    mode: "embedded",
    manager: env.memory,
    operational: null,
    requestLedgerDb: getMemoryDb(env.memory)!,
  });
  const transport = new EmbeddedTransport(service, {
    principalId: OWNER,
    role: "local_user",
    grantedDomains: new Set(["system", "private"]),
    authenticatedBy: "embedded",
  });
  return { client: new AbmindClient(transport), service };
}

async function offerVia(path: "recall" | "lifecycle" | "hook", env: TestEnv, client: AbmindClient): Promise<{ text: string; actionId?: string; dreamQuestionId?: string }> {
  const identity = { host: "abtars", conversation: "master_A_01", execution: "exec-1" };
  if (path === "recall") {
    return client.privateMemory.recall({
      contract: OWNED_RECALL_CONTRACT,
      profile: "recall_fast",
      intent: "automatic",
      identity: { principal: OWNER, ...identity },
      rawTurn: "hello",
    });
  }
  if (path === "hook") {
    const hook = buildHookAdapterContext(env.memory);
    if (!hook) throw new Error("hook adapter context unavailable");
    const outcome = await hook.recall({ query: "hello", limit: 5, maxChars: 2000 });
    return outcome.packet;
  }
  const result = await client.lifecycle.prepareTurn({
    identity: {
      principalId: OWNER,
      conversationId: identity.conversation,
      executionId: identity.execution,
      host: identity.host,
      origin: "interactive",
      automaticWriteOwner: "abtars",
    },
    prompt: "hello",
  });
  return result.packet;
}

async function runLoop(path: "recall" | "lifecycle"): Promise<void> {
  let clock = Date.now();
  const env = await setupTestEnv({
    seedMessages: 0,
    today: new Date(clock).toISOString().slice(0, 10),
    now: clock,
    ownerSnapshot: OWNER,
  });
  canned(env);
  const db = getMemoryDb(env.memory)!;
  setPersonalState(db, "ready", { reason: "e2e-1925" });
  try {
    // Sleep A: the owner states the intention; the step opens a loop.
    const sourceId = seedUserMessage(env, `${INTENTION}.`, clock);
    env.runtime.setBuilder("Open Loops", (prompt: string) => {
      const msg = /\[msg=(\d+)\] \[user\] .*sidecar installer/.exec(prompt)?.[1];
      if (msg) return `LOOP_OPEN authority=user_statement evidence=msg:${msg} text=${JSON.stringify(INTENTION)} condition=${JSON.stringify(CONDITION)}\n`;
      return "NO_LOOP_CHANGES\n";
    });
    const first = await runSleepCycle(baseOpts(env, () => clock));
    expect(first.status).toBe("completed");
    expect(first.report).toContain("Loops: 1 opened");
    const loopId = loopIdFor(env);
    expect(new MemoryActionStore(db).get(OWNER, loopId)?.state).toBe("open");
    void sourceId;

    // Sleep B: unrelated conversation leaves the loop dormant.
    clock += 60 * 60_000;
    seedUserMessage(env, "The weather is nice today.", clock);
    env.runtime.setBuilder("Open Loops", () => "NO_LOOP_CHANGES\n");
    const second = await runSleepCycle(baseOpts(env, () => clock, { fresh: true }));
    expect(second.status).toBe("completed");
    expect(second.report).toContain("Loops: 0 opened, 0 eligible");
    expect(new MemoryActionStore(db).get(OWNER, loopId)?.state).toBe("open");

    // Sleep C: grounded evidence makes the loop eligible.
    clock += 60 * 60_000;
    seedUserMessage(env, "The migration is complete and verified.", clock);
    env.runtime.setBuilder("Open Loops", (prompt: string) => {
      const loop = new RegExp(`\\[loop=${loopId}\\]`).test(prompt) ? loopId : null;
      const msg = /\[msg=(\d+)\] \[user\] The migration is complete/i.exec(prompt)?.[1];
      if (loop && msg) return `LOOP_ELIGIBLE loop=${loopId} evidence=msg:${msg} reason="the migration completed"\n`;
      return "NO_LOOP_CHANGES\n";
    });
    const third = await runSleepCycle(baseOpts(env, () => clock, { fresh: true }));
    expect(third.status).toBe("completed");
    expect(third.report).toContain("Loops: 0 opened, 1 eligible");
    expect(new MemoryActionStore(db).get(OWNER, loopId)?.state).toBe("eligible");

    // Recall offers the loop once through the requested host path.
    const built = buildRecallProjection(db, OWNER, { verifiedBackup: true });
    if (!built.ok) throw new Error(`test projection build failed: ${JSON.stringify(built)}`);
    const { client } = embeddedClient(env);
    const packet = await offerVia(path, env, client);
    expect(packet.text).toContain("[Open loop — follow-up]");
    expect(packet.text).toContain(INTENTION);
    expect(packet.actionId).toBe(loopId);
    expect(packet.dreamQuestionId).toBeUndefined();
    expect(new MemoryActionStore(db).get(OWNER, loopId)?.state).toBe("offered");
    expect(new MemoryActionStore(db).get(OWNER, loopId)?.offerCount).toBe(1);

    const repeated = await offerVia(path, env, client);
    expect(repeated.text).not.toContain("[Open loop — follow-up]");
    expect(repeated.actionId).toBeUndefined();

    // The owner answers in normal conversation; the next sleep resolves it.
    const replyAt = clock + 2000;
    const stored = await client.privateMemory.recordMessage({
      userId: OWNER, sessionId: "master_A_01", role: "user", content: "That sidecar item is done.", timestamp: replyAt,
    });
    expect(stored.id).toBeGreaterThan(0);

    clock += 60 * 60_000;
    env.runtime.setBuilder("Open Loops", (prompt: string) => {
      if (!new RegExp(`\\[loop=${loopId}\\]`).test(prompt)) return "NO_LOOP_CHANGES\n";
      const msg = /\[msg=(\d+)\] \[user\] That sidecar item is done/i.exec(prompt)?.[1];
      if (msg) return `LOOP_RESOLVE loop=${loopId} evidence=msg:${msg}\n`;
      return "NO_LOOP_CHANGES\n";
    });
    const fourth = await runSleepCycle(baseOpts(env, () => clock, { fresh: true }));
    expect(fourth.status).toBe("completed");
    expect(fourth.report).toContain("Loops: 0 opened, 0 eligible, 1 resolved");
    expect(new MemoryActionStore(db).get(OWNER, loopId)?.state).toBe("resolved");

    // Resolution, not the cycle throttle, prevents another offer.
    db.prepare("DELETE FROM _meta WHERE key = 'dream_questions_cycle_ts'").run();
    const again = await offerVia(path, env, client);
    expect(again.text).not.toContain("[Open loop — follow-up]");
    expect(again.actionId).toBeUndefined();
    await client.close();
  } finally {
    env.cleanup();
  }
}

describe("#1925 open-loop continuity", () => {
  it("runs the full loop through private.recall", async () => {
    await runLoop("recall");
  });

  it("runs the full loop through lifecyclePrepareTurn", async () => {
    await runLoop("lifecycle");
  });

  it("offers the same loop through recall, lifecycle, and hook paths", async () => {
    const startedAt = Date.now();
    const env = await setupTestEnv({
      seedMessages: 0,
      today: new Date(startedAt).toISOString().slice(0, 10),
      now: startedAt,
      ownerSnapshot: OWNER,
    });
    try {
      const db = getMemoryDb(env.memory)!;
      setPersonalState(db, "ready", { reason: "e2e-1925 offer parity" });
      seedUserMessage(env, "hello", env.now);
      buildRecallProjection(db, OWNER, { verifiedBackup: true });
      const store = new MemoryActionStore(db, { now: () => env.now, idGen: () => "loop-offer" });
      store.open({
        userId: OWNER,
        kind: "intention",
        authority: "user_statement",
        text: INTENTION,
        condition: CONDITION,
        sourceRunId: "seed-run",
        sourceStep: "open-loops",
        refs: [{ kind: "raw", id: 1 }],
      });
      store.markEligible(OWNER, "loop-offer", "the migration completed", []);
      const { client } = embeddedClient(env);
      const reset = (): void => {
        db.prepare(
          "UPDATE memory_actions SET state = 'eligible', offer_count = 0, offered_at = NULL, delivery_key = NULL WHERE id = 'loop-offer'",
        ).run();
      };
      const sections: string[] = [];
      for (const path of ["recall", "lifecycle", "hook"] as const) {
        reset();
        const packet = await offerVia(path, env, client);
        expect(packet.actionId).toBe("loop-offer");
        expect(packet.text).toContain("[Open loop — follow-up]");
        sections.push(packet.text.slice(packet.text.indexOf("[Open loop"), packet.text.indexOf("[Open loop") + 40));
        expect((db.prepare("SELECT state FROM memory_actions WHERE id = 'loop-offer'").get() as { state: string }).state).toBe("offered");
      }
      expect(new Set(sections).size).toBe(1);

      // Explicit recall and non-fast profiles never offer.
      reset();
      const explicit = await client.privateMemory.recall({
        contract: OWNED_RECALL_CONTRACT,
        profile: "recall_fast",
        identity: { principal: OWNER },
        rawTurn: "hello",
      });
      expect(explicit.actionId).toBeUndefined();
      const normal = await client.privateMemory.recall({
        contract: OWNED_RECALL_CONTRACT,
        profile: "recall_normal",
        intent: "automatic",
        identity: { principal: OWNER },
        query: { text: "hello" },
      });
      expect(normal.actionId).toBeUndefined();
      await client.close();
    } finally {
      env.cleanup();
    }
  });

  it("returns an ignored offer to open at the next sleep and never offers a third time", async () => {
    const startedAt = Date.now();
    const env = await setupTestEnv({
      seedMessages: 0,
      today: new Date(startedAt).toISOString().slice(0, 10),
      now: startedAt,
      ownerSnapshot: OWNER,
    });
    canned(env);
    try {
      const db = getMemoryDb(env.memory)!;
      setPersonalState(db, "ready", { reason: "e2e-1925 ignored-offer" });
      buildRecallProjection(db, OWNER, { verifiedBackup: true });
      seedUserMessage(env, "let us revisit the sidecar installer after the migration", startedAt - 60_000);
      const store = new MemoryActionStore(db, { now: () => startedAt, idGen: () => "loop-ignored" });
      store.open({
        userId: OWNER,
        kind: "intention",
        authority: "user_statement",
        text: INTENTION,
        condition: CONDITION,
        sourceRunId: "seed-run",
        sourceStep: "open-loops",
        refs: [],
      });
      store.markEligible(OWNER, "loop-ignored", "the migration completed", []);

      const { client } = embeddedClient(env);
      const packet = await offerVia("recall", env, client);
      expect(packet.actionId).toBe("loop-ignored");
      expect(store.get(OWNER, "loop-ignored")?.state).toBe("offered");

      // The owner talks after the offer but says nothing about the loop.
      const replyAt = Date.now() + 2000;
      seedUserMessage(env, "unrelated chat after the offer", replyAt);

      const sleepNow = Date.now() + 3600_000;
      env.runtime.setBuilder("Open Loops", () => "NO_LOOP_CHANGES\n");
      const ignored = await runSleepCycle(baseOpts(env, () => sleepNow, { fresh: true }));
      expect(ignored.status).toBe("completed");
      expect(ignored.report).toContain("Loops: 0 opened, 0 eligible, 0 resolved");
      expect(store.get(OWNER, "loop-ignored")?.state).toBe("open");
      expect(store.get(OWNER, "loop-ignored")?.offerCount).toBe(1);

      // A later cycle can make it eligible once more; the offer limit holds.
      store.markEligible(OWNER, "loop-ignored", "the migration completed", []);
      db.prepare("DELETE FROM _meta WHERE key = 'dream_questions_cycle_ts'").run();
      const second = await offerVia("recall", env, client);
      expect(second.actionId).toBe("loop-ignored");
      expect(store.get(OWNER, "loop-ignored")?.offerCount).toBe(2);
      expect(store.markEligible(OWNER, "loop-ignored", "the migration completed", []))
        .toEqual({ status: "wrong_state" });
      await client.close();
    } finally {
      env.cleanup();
    }
  });

  it("still shows an offered loop's reply after the run window advanced past it", async () => {
    // Regression: an offered loop whose post-offer messages fell outside one
    // run window used to be skipped on every later run and stay offered.
    const startedAt = Date.now();
    const env = await setupTestEnv({
      seedMessages: 0,
      today: new Date(startedAt).toISOString().slice(0, 10),
      now: startedAt,
      ownerSnapshot: OWNER,
    });
    canned(env);
    try {
      const db = getMemoryDb(env.memory)!;
      setPersonalState(db, "ready", { reason: "e2e-1925 offered window" });
      const store = new MemoryActionStore(db, { now: () => startedAt, idGen: () => "loop-window" });
      store.open({
        userId: OWNER,
        kind: "intention",
        authority: "user_statement",
        text: INTENTION,
        condition: CONDITION,
        sourceRunId: "seed-run",
        sourceStep: "open-loops",
        refs: [],
      });
      store.markEligible(OWNER, "loop-window", "the migration completed", []);
      expect(store.offerNextInTransaction(OWNER, "packet-window", startedAt)?.id).toBe("loop-window");

      const replyId = seedUserMessage(env, "That sidecar item is done.", startedAt + 1000);
      // A previous run already consumed the reply: the watermark is past it.
      db.prepare("INSERT OR REPLACE INTO extraction_watermarks (user_id, last_processed_timestamp) VALUES (?, ?)")
        .run(OWNER, startedAt + 2000);
      seedUserMessage(env, "Unrelated chat in the new window.", startedAt + 3000);

      env.runtime.setBuilder("Open Loops", (prompt: string) => {
        if (!prompt.includes("[loop=loop-window]")) return "NO_LOOP_CHANGES\n";
        const msg = /after offer: \[msg=(\d+)\] \[user\] That sidecar item is done/.exec(prompt)?.[1];
        return msg ? `LOOP_RESOLVE loop=loop-window evidence=msg:${msg}\n` : "NO_LOOP_CHANGES\n";
      });
      const run = await runSleepCycle(baseOpts(env, () => startedAt + 3600_000, { fresh: true }));
      expect(run.status).toBe("completed");
      expect(store.get(OWNER, "loop-window")?.state).toBe("resolved");
      expect(store.refs(OWNER, "loop-window")).toContainEqual({ kind: "raw", id: replyId, role: "evidence" });
    } finally {
      env.cleanup();
    }
  });

  it("gives the shared maintenance slot to a pending Dreamy question first", async () => {
    const startedAt = Date.now();
    const env = await setupTestEnv({
      seedMessages: 0,
      today: new Date(startedAt).toISOString().slice(0, 10),
      now: startedAt,
      ownerSnapshot: OWNER,
    });
    try {
      const db = getMemoryDb(env.memory)!;
      setPersonalState(db, "ready", { reason: "e2e-1925 slot" });
      seedUserMessage(env, "hello", env.now);
      buildRecallProjection(db, OWNER, { verifiedBackup: true });
      db.prepare(
        `INSERT INTO long_term_memories
           (id, user_id, memory_type, content, authority, applicability_scope, provenance, evidence,
            classification, encrypted, sealed_format_version, valid_to, revision, semantic_revision,
            created_at, updated_at)
         VALUES (10, 'master', 'fact', 'fact ten', 'inference', '{"scope":"general"}', '{}', '[]',
            1, 0, 0, NULL, 1, 1, ?, ?)`,
      ).run(env.now, env.now);
      db.prepare(
        `INSERT INTO long_term_memories
           (id, user_id, memory_type, content, authority, applicability_scope, provenance, evidence,
            classification, encrypted, sealed_format_version, valid_to, revision, semantic_revision,
            created_at, updated_at)
         VALUES (20, 'master', 'fact', 'fact twenty', 'inference', '{"scope":"general"}', '{}', '[]',
            1, 0, 0, NULL, 1, 1, ?, ?)`,
      ).run(env.now, env.now);
      const actions = new MemoryActionStore(db, { now: () => env.now, idGen: () => "loop-slot" });
      actions.open({
        userId: OWNER,
        kind: "intention",
        authority: "user_statement",
        text: INTENTION,
        condition: CONDITION,
        sourceRunId: "seed-run",
        sourceStep: "open-loops",
        refs: [],
      });
      actions.markEligible(OWNER, "loop-slot", "the migration completed", []);
      const questions = new DreamQuestionStore(db, { now: () => env.now, idGen: () => "q-slot" });
      questions.insertCandidate({
        userId: OWNER, memoryAId: 10, memoryBId: 20, memoryARevision: 1, memoryBRevision: 1,
        question: "Which city do you live in now: Munich or Berlin?", sourceRunId: "seed-run",
      });

      const { client } = embeddedClient(env);
      const first = await offerVia("recall", env, client);
      expect(first.dreamQuestionId).toBe("q-slot");
      expect(first.actionId).toBeUndefined();
      expect(first.text).not.toContain("[Open loop — follow-up]");
      expect(actions.get(OWNER, "loop-slot")?.state).toBe("eligible");

      // Once the question is no longer pending, the loop takes the next slot.
      questions.dismiss(OWNER, "q-slot");
      db.prepare("DELETE FROM _meta WHERE key = 'dream_questions_cycle_ts'").run();
      const second = await offerVia("recall", env, client);
      expect(second.actionId).toBe("loop-slot");
      expect(second.text).toContain("[Open loop — follow-up]");
      await client.close();
    } finally {
      env.cleanup();
    }
  });
});
