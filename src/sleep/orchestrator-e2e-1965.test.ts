/**
 * orchestrator-e2e-1965.test.ts — #1965 Dreamy questions that use the answer.
 *
 * Production composition (only the model edge is a fixture):
 *   real sleep ASK -> owner fast packet offer (asked) -> owner reply recorded
 *   -> next sleep QUESTION_CORRECT -> corrected durable -> resolved -> no
 *   further offer. The loop runs through the private.recall and lifecycle
 *   paths; the hook recall path is proven to share the same offer composer.
 */

import { describe, expect, it } from "vitest";
import { runSleepCycle } from "./orchestrator.js";
import { setupTestEnv, cannedQuietFencedResponses, type TestEnv } from "./test-harness.js";
import type { SleepRunOptions } from "./contracts.js";
import { getMemoryDb } from "../memory-manager.js";
import { buildRecallProjection } from "../recall-projection-build.js";
import { AbmindService } from "../abmind-service.js";
import { EmbeddedTransport } from "../embedded-transport.js";
import { AbmindClient } from "../abmind-client.js";
import { DreamQuestionStore } from "../dream-question-store.js";
import { setPersonalState } from "../personal-schema.js";
import { buildHookAdapterContext } from "../../cli/hook-lifecycle-adapter.js";
import { OWNED_RECALL_CONTRACT } from "../owned-recall-contract.js";

const OWNER = "master";
const DREAM_QUESTION = "Which city do you live in now: Munich or Berlin?";
const ANSWER = "I live in Berlin now.";
const CORRECTED_FACT = "The user lives in Berlin.";

function baseOpts(env: TestEnv, overrides: Partial<SleepRunOptions> = {}): SleepRunOptions {
  return {
    runtime: env.runtime,
    now: () => env.now,
    timeoutMs: 55 * 60_000,
    fresh: false,
    betweenStepBackoffMs: () => 0,
    retryDelays: [0],
    memoryConfigOverride: { memoryDir: env.memoryDir, memoryEnabled: true },
    ...overrides,
  };
}

function defaultCannedResponses(env: TestEnv): void {
  env.runtime.setDefault("ok");
  env.runtime.setResponse("Update the summary incorporating", "- user asked about X\n- decision Y made\n- a second durable fact worth remembering across sessions");
  cannedQuietFencedResponses(env.runtime);
  env.runtime.setResponse("Mark small talk", "[]");
}

function seedExistingMemory(env: TestEnv, id: number, content: string): void {
  const db = getMemoryDb(env.memory)!;
  const yesterday = env.now - 86_400_000;
  db.prepare(
    `INSERT INTO long_term_memories
       (id, user_id, memory_type, content, authority, applicability_scope, provenance, evidence,
        classification, encrypted, sealed_format_version, valid_to, revision, semantic_revision,
        created_at, updated_at)
     VALUES (?, 'master', 'fact', ?, 'inference', '{"scope":"general"}', '{}', '[]',
        1, 0, 0, NULL, 1, 1, ?, ?)`,
  ).run(id, content, yesterday, yesterday);
}

function buildProjection(env: TestEnv): void {
  const db = getMemoryDb(env.memory)!;
  const built = buildRecallProjection(db, OWNER, { verifiedBackup: true });
  if (!built.ok) throw new Error(`test projection build failed: ${JSON.stringify(built)}`);
}

/** #1906: extraction ids only exist after the run, so build the ASK lazily. */
function patchAskResponse(env: TestEnv): void {
  env.runtime.setBuilder("Clarification Questions", () => {
    const db = getMemoryDb(env.memory)!;
    const ids = (db.prepare(
      "SELECT id FROM long_term_memories WHERE user_id = 'master' AND content LIKE 'seeded fact from src %' ORDER BY id",
    ).all() as Array<{ id: number }>).map(r => r.id);
    const newId = ids[0];
    if (newId === undefined) return "NO_QUESTIONS\n";
    return `ASK old_id=1001 new_id=${newId} question="${DREAM_QUESTION}"\nNO_QUESTIONS\n`;
  });
}

function embeddedClient(env: TestEnv): { client: AbmindClient; service: AbmindService } {
  const service = new AbmindService({
    serverInstanceId: "e2e-1965",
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

function dreamSection(question: string): string {
  return `[Dreamy — memory maintenance]\nDreamy needs the user's help with one memory. In this reply, ask the user:\n"${question}"`;
}

async function offerVia(path: "recall" | "lifecycle" | "hook", env: TestEnv, client: AbmindClient): Promise<{ text: string; dreamQuestionId?: string }> {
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
  if (path === "lifecycle") {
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
  const hook = buildHookAdapterContext(env.memory);
  if (!hook) throw new Error("hook adapter context unavailable");
  const outcome = await hook.recall({ query: "hello", limit: 5, maxChars: 2000 });
  return outcome.packet;
}

async function runLoop(path: "recall" | "lifecycle"): Promise<void> {
  const startedAt = Date.now();
  const env = await setupTestEnv({
    seedMessages: 5,
    today: new Date(startedAt).toISOString().slice(0, 10),
    now: startedAt,
    ownerSnapshot: OWNER,
  });
  defaultCannedResponses(env);
  setPersonalState(getMemoryDb(env.memory)!, "ready", { reason: "e2e-1965" });
  seedExistingMemory(env, 1001, "seed fact: the user lives in Munich.");
  buildProjection(env);
  patchAskResponse(env);
  try {
    const first = await runSleepCycle(baseOpts(env));
    expect(first.status).toBe("completed");
    expect(first.report).toContain("Questions:");
    const db = getMemoryDb(env.memory)!;
    const row = db.prepare("SELECT id, status, question FROM dream_questions").get() as { id: string; status: string; question: string } | undefined;
    expect(row?.status).toBe("pending");
    expect(row?.question).toBe(DREAM_QUESTION);
    const questionId = row!.id;

    const { client } = embeddedClient(env);
    const packet = await offerVia(path, env, client);
    expect(packet.text).toContain(dreamSection(DREAM_QUESTION));
    expect(packet.dreamQuestionId).toBe(questionId);
    expect((db.prepare("SELECT status FROM dream_questions WHERE id = ?").get(questionId) as { status: string }).status).toBe("asked");

    // The owner answers in normal conversation. A future timestamp keeps the
    // fixture above the real-clock sleep audit written by the first run.
    const replyAt = Date.now() + 2000;
    const stored = await client.privateMemory.recordMessage({
      userId: OWNER, sessionId: "master_A_01", role: "user", content: ANSWER, timestamp: replyAt,
    });
    expect(stored.id).toBeGreaterThan(0);

    // Next sleep resolves the answer against the shown question.
    env.runtime.setBuilder("Clarification Questions", (prompt: string) => {
      const q = /\[question=([^\]\s]+)\]/.exec(prompt)?.[1];
      const userMsg = /\[msg=(\d+)\] \[user\]/.exec(prompt)?.[1];
      if (!q || !userMsg) return "NO_QUESTIONS\n";
      return `QUESTION_CORRECT question=${q} memory=1001 evidence=${userMsg} text="${CORRECTED_FACT}"\nNO_QUESTIONS\n`;
    });
    const second = await runSleepCycle(baseOpts(env, { fresh: true }));
    expect(second.status).toBe("completed");
    expect(second.report).toContain("Questions: 0 created");
    expect(second.report).toContain("1 corrected");
    expect(second.report).toContain("0 active");

    const corrected = db.prepare("SELECT content, revision, authority FROM long_term_memories WHERE id = 1001").get() as { content: string; revision: number; authority: string };
    expect(corrected.content).toBe(CORRECTED_FACT);
    expect(corrected.revision).toBe(2);
    expect(corrected.authority).toBe("user_statement");
    const resolved = db.prepare("SELECT status FROM dream_questions WHERE id = ?").get(questionId) as { status: string };
    expect(resolved.status).toBe("resolved");

    // Resolution — not the cycle throttle — prevents another offer: clear the
    // boundary and ask again; there is no pending question to offer.
    db.prepare("DELETE FROM _meta WHERE key = 'dream_questions_cycle_ts'").run();
    const again = await offerVia(path, env, client);
    expect(again.text).not.toContain("[Dreamy — memory maintenance]");
    expect(again.dreamQuestionId).toBeUndefined();

    await client.close();
  } finally {
    env.cleanup();
  }
}

describe("#1965 offer parity across owner recall paths", () => {
  it("offers the same question through private.recall, lifecycle, and hook recall", async () => {
    const startedAt = Date.now();
    const env = await setupTestEnv({
      seedMessages: 0,
      today: new Date(startedAt).toISOString().slice(0, 10),
      now: startedAt,
      ownerSnapshot: OWNER,
    });
    try {
      const db = getMemoryDb(env.memory)!;
      setPersonalState(db, "ready", { reason: "e2e-1965 offer parity" });
      db.prepare(
        "INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES ('master', 'master:telegram', 'user', 'hello', ?)",
      ).run(env.now);
      seedExistingMemory(env, 10, "fact ten");
      seedExistingMemory(env, 20, "fact twenty");
      buildProjection(env);
      const store = new DreamQuestionStore(db, { now: () => env.now, idGen: () => "q-offer" });
      store.insertCandidate({
        userId: OWNER, memoryAId: 10, memoryBId: 20, memoryARevision: 1, memoryBRevision: 1,
        question: DREAM_QUESTION, sourceRunId: "run-offer",
      });

      const reset = (): void => {
        db.prepare(
          "UPDATE dream_questions SET status = 'pending', asked_at = NULL, delivery_key = NULL, resolved_at = NULL WHERE id = 'q-offer'",
        ).run();
      };
      const { client } = embeddedClient(env);
      const sections: string[] = [];
      for (const path of ["recall", "lifecycle", "hook"] as const) {
        reset();
        const packet = await offerVia(path, env, client);
        expect(packet.dreamQuestionId).toBe("q-offer");
        expect(packet.text).toContain(dreamSection(DREAM_QUESTION));
        sections.push(packet.text.slice(packet.text.indexOf("[Dreamy"), packet.text.indexOf("[Dreamy") + dreamSection(DREAM_QUESTION).length));
        expect((db.prepare("SELECT status FROM dream_questions WHERE id = 'q-offer'").get() as { status: string }).status).toBe("asked");
      }
      expect(new Set(sections).size).toBe(1);

      // The already-asked row is not offered again.
      const repeated = await offerVia("recall", env, client);
      expect(repeated.text).not.toContain("[Dreamy — memory maintenance]");
      expect(repeated.dreamQuestionId).toBeUndefined();

      // Non-owner packets fail closed rather than receiving the question.
      await expect(env.memory.recall({
        contract: OWNED_RECALL_CONTRACT,
        profile: "recall_fast",
        intent: "automatic",
        identity: { principal: "intruder" },
        rawTurn: "hello",
      })).rejects.toThrow(/unauthorized/);

      // Explicit recall and other profiles never offer.
      reset();
      const explicit = await client.privateMemory.recall({
        contract: OWNED_RECALL_CONTRACT,
        profile: "recall_fast",
        identity: { principal: OWNER },
        rawTurn: "hello",
      });
      expect(explicit.text).not.toContain("[Dreamy — memory maintenance]");
      expect((db.prepare("SELECT status FROM dream_questions WHERE id = 'q-offer'").get() as { status: string }).status).toBe("pending");

      const normal = await client.privateMemory.recall({
        contract: OWNED_RECALL_CONTRACT,
        profile: "recall_normal",
        intent: "automatic",
        identity: { principal: OWNER },
        query: { text: "hello" },
      });
      expect(normal.text).not.toContain("[Dreamy — memory maintenance]");
      await client.close();
    } finally {
      env.cleanup();
    }
  });
});

describe("#1965 full loop through both owner paths", () => {
  it("resolves an owner answer through private.recall", async () => {
    await runLoop("recall");
  });

  it("resolves an owner answer through the lifecycle path", async () => {
    await runLoop("lifecycle");
  });
});
