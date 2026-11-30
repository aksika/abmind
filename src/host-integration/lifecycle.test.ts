import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryManager, getMemoryDb } from "../memory-manager.js";
import { makeMemoryTestConfig } from "../test-helpers.js";
import { HostMemoryLifecycle } from "./lifecycle.js";
import { HostSessionStateStore } from "./session-state.js";
import type { ExecutionIdentity, SleepMarkerRun } from "./types.js";
import { TOOL_EVIDENCE_MARKER } from "../sleep/session-classification.js";
import { buildRecallProjection } from "../recall-projection-build.js";

async function buildFor(manager: MemoryManager, owner: string): Promise<void> {
  // #1928 M3: maintained routes serve the owned indexed pipeline, so recall
  // fixtures must be built into the serving generation.
  const db = getMemoryDb(manager);
  if (!db) throw new Error("expected memory db");
  expect(buildRecallProjection(db, owner, { verifiedBackup: true }).ok).toBe(true);
}

const ownerId = "test-adapter";
const principalA = "user-a";
const principalB = "user-b";
const convA = "conv-a";
const convB = "conv-b";

// #1658: extracted_memories is a Master-only creation domain. principalA is
// the pinned canonical primary identity; foreign rows must be seeded directly
// (as legacy data would exist) because appendInstant rejects non-Master owners.
process.env.ABMIND_USER_ID = principalA;

function makeIdentity(overrides: Partial<ExecutionIdentity> = {}): ExecutionIdentity {
  return {
    principalId: principalA,
    conversationId: convA,
    executionId: "exec-1",
    host: "test",
    origin: "interactive",
    automaticWriteOwner: ownerId,
    ...overrides,
  };
}

describe("HostMemoryLifecycle", () => {
  let tmpDir: string;
  let mm: MemoryManager;
  let lifecycle: HostMemoryLifecycle;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "host-lifecycle-"));
    mm = new MemoryManager(makeMemoryTestConfig(join(tmpDir, "memory")));
    await mm.initialize({ skipEmbeddingCheck: true });
    lifecycle = new HostMemoryLifecycle(mm, { writerId: ownerId });
  });

  afterEach(() => {
    mm.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("startSession", () => {
    it("returns wake-up context on success", async () => {
      const result = await lifecycle.startSession({
        identity: makeIdentity(),
        maxChars: 500,
      });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.context).toContain("[Current time:");
        expect(result.diagnostics).toHaveLength(0);
      }
    });

    it("returns ok:false for invalid identity", async () => {
      const result = await lifecycle.startSession({
        identity: makeIdentity({ principalId: "" }),
        maxChars: 500,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.context).toBe("");
        expect(result.diagnostics.length).toBeGreaterThan(0);
      }
    });
  });

  describe("prepareTurn — common fast core", () => {
    it("returns an unavailable packet when no memories exist", async () => {
      const result = await lifecycle.prepareTurn({
        identity: makeIdentity(),
        prompt: "hello",
      });
      expect(result.packet.contract).toBe("owned-v1");
      expect(result.packet.profile).toBe("recall_fast");
      expect(result.diagnostics).toHaveLength(0);
    });

    it("returns owner items and text for matching memories", async () => {
      await mm.editor.instantStore({
        userId: principalA,
        contentEn: "User likes TypeScript strict mode",
        contentOriginal: "User likes TypeScript strict mode",
        memoryType: "fact",
        emotionScore: 0,
        topic: "coding",
      });
      await buildFor(mm, principalA);

      // Provider-off composition: deterministic evidence, no Se degradation.
      const provider = vi.spyOn(mm, "getEmbeddingProvider").mockReturnValue(null);
      let result;
      try {
        result = await lifecycle.prepareTurn({
          identity: makeIdentity(),
          prompt: "Tell me about TypeScript",
        });
      } finally {
        provider.mockRestore();
      }

      expect(result.packet.items.length).toBeGreaterThanOrEqual(1);
      expect(result.packet.text).toContain("TypeScript");
      expect(result.packet.status).toBe("evidence");
    });

    it("plans the verbatim turn with no host translation", async () => {
      const spy = vi.spyOn(mm, "recall");
      await lifecycle.prepareTurn({
        identity: makeIdentity(),
        prompt: "köszi szépen",
      });
      expect(spy).toHaveBeenCalledTimes(1);
      const request = spy.mock.calls[0]![0];
      expect(request.profile).toBe("recall_fast");
      expect(request.rawTurn).toBe("köszi szépen");
      expect(request).not.toHaveProperty("translated");
      spy.mockRestore();
    });

    it("verified context snapshots ride as owned context", async () => {
      await mm.editor.instantStore({
        userId: principalA,
        contentEn: "The deployment pipeline runs nightly",
        contentOriginal: "The deployment pipeline runs nightly",
        memoryType: "fact",
        emotionScore: 0,
      });
      await buildFor(mm, principalA);

      const result = await lifecycle.prepareTurn({
        identity: makeIdentity(),
        prompt: "how do we deploy",
        context: [{
          text: "the deployment pipeline steps",
          principal: principalA,
          host: "test",
          conversation: convA,
          executionId: "exec-0",
          complete: true,
          recencyRank: 0,
        }],
      });

      expect(result.packet.items.length).toBeGreaterThanOrEqual(1);
    });

    it("honors host capacity without host floors", async () => {
      const spy = vi.spyOn(mm, "recall");
      await lifecycle.prepareTurn({
        identity: makeIdentity(),
        prompt: "test",
        capacity: { maxItems: 3, maxOutputBytes: 500 },
      });
      expect(spy).toHaveBeenCalledTimes(1);
      const request = spy.mock.calls[0]![0];
      expect(request.capacity).toEqual({ maxItems: 3, maxOutputBytes: 500 });
      expect(request).not.toHaveProperty("minScore");
      spy.mockRestore();
    });

    it("isolates two identities", async () => {
      await mm.editor.instantStore({
        userId: principalA,
        contentEn: "Alice loves hiking",
        contentOriginal: "Alice loves hiking",
        memoryType: "fact",
        emotionScore: 0,
        topic: "hiking",
      });
      // Foreign durable seeded directly — owner isolation must keep it out
      // of the principal's recall. (#1939 stage 3: legacy rows cannot exist.)
      const bDb = getMemoryDb(mm)!;
      bDb.prepare(
        `INSERT INTO long_term_memories (user_id, memory_type, content, classification, created_at, updated_at)
         VALUES (?, 'fact', 'Bob loves cooking', 1, ?, ?)`,
      ).run(principalB, Date.now(), Date.now());
      await buildFor(mm, principalA);

      const resultA = await lifecycle.prepareTurn({
        identity: makeIdentity(),
        prompt: "hiking",
      });

      const lifecycleB = new HostMemoryLifecycle(mm, { writerId: ownerId });
      const resultB = await lifecycleB.prepareTurn({
        identity: makeIdentity({ principalId: principalB, conversationId: convB }),
        prompt: "cooking",
      });

      const itemsA = resultA.packet.items.filter((i) => i.excerpt.includes("Alice"));
      expect(itemsA.length).toBeGreaterThanOrEqual(1);
      expect(resultA.packet.items.some((i) => i.excerpt.includes("Bob"))).toBe(false);
      // The foreign durable is unservable to another principal — owner
      // isolation, no retargeting, no fallback.
      const itemsB = resultB.packet.items.filter((i) => i.excerpt.includes("Bob"));
      expect(itemsB).toHaveLength(0);
    });
  });

  describe("completeTurn — turn recording", () => {
    it("owner records ordered user/assistant messages", async () => {
      const result = lifecycle.completeTurn({
        identity: makeIdentity(),
        user: { content: "Hello" },
        assistant: { content: "Hi there" },
      });

      expect(result.status).toBe("recorded");
      if (result.status === "recorded") {
        expect(result.messageIds.length).toBe(2);

        const msgs = mm.loadRecentMessages(principalA, convA, 10);
        expect(msgs.length).toBeGreaterThanOrEqual(2);
        expect(msgs[msgs.length - 2]!.role).toBe("user");
        expect(msgs[msgs.length - 2]!.content).toBe("Hello");
        expect(msgs[msgs.length - 1]!.role).toBe("assistant");
        expect(msgs[msgs.length - 1]!.content).toBe("Hi there");
      }
    });

    it("stores work-purpose turns under the owner work prefix", () => {
      const result = lifecycle.completeTurn({
        identity: makeIdentity({ purpose: "work" }),
        user: { content: "Refactor the scheduler" },
        assistant: { content: "Moved the timer behind the queue" },
      });

      expect(result.status).toBe("recorded");
      const workMsgs = mm.loadRecentMessages(principalA, "work:conv-a", 10);
      expect(workMsgs.map((m) => m.content)).toEqual([
        "Refactor the scheduler",
        "Moved the timer behind the queue",
      ]);
      expect(mm.loadRecentMessages(principalA, convA, 10)).toHaveLength(0);
    });

    it("defaults a missing purpose to conversation", () => {
      const result = lifecycle.completeTurn({
        identity: makeIdentity(),
        user: { content: "Hello" },
      });

      expect(result.status).toBe("recorded");
      expect(mm.loadRecentMessages(principalA, convA, 10)).toHaveLength(1);
      expect(mm.loadRecentMessages(principalA, "work:conv-a", 10)).toHaveLength(0);
    });

    it("rejects an invalid purpose instead of coercing it", () => {
      const result = lifecycle.completeTurn({
        identity: makeIdentity({ purpose: "code" as never }),
        user: { content: "Hello" },
      });

      expect(result.status).toBe("failed");
      if (result.status === "failed") {
        expect(result.diagnostic.code).toBe("INVALID_PURPOSE");
      }
      expect(mm.loadRecentMessages(principalA, convA, 10)).toHaveLength(0);
    });

    it("non-owner returns skipped with zero writes", () => {
      const nonOwner = new HostMemoryLifecycle(mm, { writerId: "other-adapter" });
      const result = nonOwner.completeTurn({
        identity: makeIdentity(),
        user: { content: "Hello" },
      });

      expect(result.status).toBe("skipped");
      expect(result).toMatchObject({ status: "skipped", reason: "not_owner" });

      const msgs = mm.loadRecentMessages(principalA, convA, 10);
      expect(msgs).toHaveLength(0);
    });

    it("empty messages return skipped", () => {
      const result = lifecycle.completeTurn({
        identity: makeIdentity(),
      });
      expect(result.status).toBe("skipped");
      expect(result).toMatchObject({ status: "skipped", reason: "empty" });
    });

    it("user-only turn records one message", () => {
      const result = lifecycle.completeTurn({
        identity: makeIdentity(),
        user: { content: "Just user" },
      });
      expect(result.status).toBe("recorded");
      if (result.status === "recorded") {
        expect(result.messageIds).toHaveLength(1);
      }
    });
  });

  describe("explicit store", () => {
    it("succeeds for non-owner with provenance", async () => {
      const nonOwner = new HostMemoryLifecycle(mm, { writerId: "other-adapter" });
      const result = await nonOwner.store({
        identity: makeIdentity(),
        contentEn: "Explicit memory from non-owner",
        contentOriginal: "Explicit memory from non-owner",
        memoryType: "fact",
        emotionScore: 0,
      });

      expect(result.stored).toBe(true);
    });
  });

  describe("fail-open behavior", () => {
    it("returns fail-open result on error with default options", async () => {
      const result = await lifecycle.startSession({
        identity: makeIdentity({ principalId: "" }),
        maxChars: 500,
      });
      expect(result.ok).toBe(false);
    });

    it("failOpen:false identity validation still returns diagnostics", async () => {
      const strict = new HostMemoryLifecycle(mm, { writerId: ownerId, failOpen: false });
      const result = await strict.startSession({
        identity: makeIdentity({ principalId: "" }),
        maxChars: 500,
      });
      // Identity validation happens before the memory operation — returns diagnostics, not throws
      expect(result.ok).toBe(false);
    });
  });

  describe("fail-open/closed with genuine errors", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("failOpen:true returns fallback on startSession error", async () => {
      vi.spyOn(mm, "buildWakeUp").mockImplementation(() => { throw new Error("DB exploded"); });
      const result = await lifecycle.startSession({
        identity: makeIdentity(),
        maxChars: 500,
      });
      expect(result.ok).toBe(false);
      expect(result.context).toBe("");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]!.operation).toBe("startSession");
      expect(result.diagnostics[0]!.code).toBe("Error");
    });

    it("failOpen:true returns fallback on prepareTurn error", async () => {
      mm.close();
      const result = await lifecycle.prepareTurn({
        identity: makeIdentity(),
        prompt: "test",
      });
      expect(result.packet.status).toBe("unavailable");
      expect(result.packet.items).toHaveLength(0);
      expect(result.diagnostics).toHaveLength(0);
    });

    it("failOpen:true returns fallback on store error with error message", async () => {
      vi.spyOn(mm.editor, "instantStore").mockRejectedValue(new Error("storage backend unavailable"));
      const result = await lifecycle.store({
        identity: makeIdentity(),
        contentEn: "test",
        contentOriginal: "test",
        memoryType: "fact",
        emotionScore: 0,
      });
      expect(result.stored).toBe(false);
      if (!result.stored) {
        expect(result.code).toBe("unavailable");
        expect(result.message).toContain("storage backend unavailable");
      }
    });

    it("failOpen:true returns fallback on completeTurn error", () => {
      vi.spyOn(mm, "recordMessage").mockImplementation(() => { throw new Error("DB crashed"); });
      const result = lifecycle.completeTurn({
        identity: makeIdentity(),
        user: { content: "Hello" },
      });
      expect(result.status).toBe("failed");
      if (result.status === "failed") {
        expect(result.diagnostic.operation).toBe("completeTurn");
      }
    });

    it("failOpen:false propagates prepareTurn error", async () => {
      const strict = new HostMemoryLifecycle(mm, { writerId: ownerId, failOpen: false });
      mm.close();
      await expect(strict.prepareTurn({
        identity: makeIdentity(),
        prompt: "test",
      })).rejects.toThrow("Memory not initialized");
    });

    it("failOpen:false propagates startSession error", async () => {
      vi.spyOn(mm, "buildWakeUp").mockImplementation(() => { throw new Error("startup failure"); });
      const strict = new HostMemoryLifecycle(mm, { writerId: ownerId, failOpen: false });
      await expect(strict.startSession({
        identity: makeIdentity(),
        maxChars: 500,
      })).rejects.toThrow("startup failure");
    });

    it("failOpen:false propagates store error", async () => {
      vi.spyOn(mm.editor, "instantStore").mockRejectedValue(new Error("store backend crashed"));
      const strict = new HostMemoryLifecycle(mm, { writerId: ownerId, failOpen: false });
      await expect(strict.store({
        identity: makeIdentity(),
        contentEn: "test",
        contentOriginal: "test",
        memoryType: "fact",
        emotionScore: 0,
      })).rejects.toThrow("store backend crashed");
    });

    it("failOpen:false propagates completeTurn error", () => {
      vi.spyOn(mm, "recordMessage").mockImplementation(() => { throw new Error("DB crashed"); });
      const strict = new HostMemoryLifecycle(mm, { writerId: ownerId, failOpen: false });
      expect(() => strict.completeTurn({
        identity: makeIdentity(),
        user: { content: "Hello" },
      })).toThrow("DB crashed");
    });
  });

  describe("interleaved execution IDs within the same conversation", () => {
    it("two executionIds sharing one conversation do not leak state", () => {
      const result1 = lifecycle.completeTurn({
        identity: makeIdentity({ executionId: "exec-alpha", parentExecutionId: undefined }),
        user: { content: "First user message", timestamp: 1000 },
        assistant: { content: "First assistant reply", timestamp: 1001 },
      });
      expect(result1.status).toBe("recorded");

      const result2 = lifecycle.completeTurn({
        identity: makeIdentity({ executionId: "exec-beta", parentExecutionId: "exec-alpha" }),
        user: { content: "Second user message", timestamp: 1002 },
        assistant: { content: "Second assistant reply", timestamp: 1003 },
      });
      expect(result2.status).toBe("recorded");

      const msgs = mm.loadRecentMessages(principalA, convA, 10);
      expect(msgs).toHaveLength(4);
      expect(msgs[0]!.content).toBe("First user message");
      expect(msgs[0]!.role).toBe("user");
      expect(msgs[1]!.content).toBe("First assistant reply");
      expect(msgs[1]!.role).toBe("assistant");
      expect(msgs[2]!.content).toBe("Second user message");
      expect(msgs[2]!.role).toBe("user");
      expect(msgs[3]!.content).toBe("Second assistant reply");
      expect(msgs[3]!.role).toBe("assistant");
    });
  });

  describe("#1928 C7 — generation identity", () => {
    it("keeps generation through identity validation and scopes checkpoint lineage", async () => {
      const g0 = makeIdentity({ generation: 0 });
      const messages = [{ role: "user" as const, content: `generation probe ${Date.now()}` }];

      const first = await lifecycle.checkpoint({ identity: g0, messages });
      expect(first.status).toBe("checkpointed");
      // Same generation retry converges on the captured turn.
      expect(await lifecycle.checkpoint({ identity: g0, messages })).toEqual({
        status: "skipped",
        reason: "already_captured",
      });

      // A reset/rewind (generation bump) is a distinct lineage: the same
      // execution label and text are recorded again instead of deduped.
      const g1 = await lifecycle.checkpoint({ identity: { ...g0, generation: 1 }, messages });
      expect(g1.status).toBe("checkpointed");
      if (first.status === "checkpointed" && g1.status === "checkpointed") {
        expect(g1.messageIds).not.toEqual(first.messageIds);
      }

      // Absent generation keeps the documented default-0 behavior.
      const absent = makeIdentity();
      expect(await lifecycle.checkpoint({ identity: absent, messages })).toEqual({
        status: "skipped",
        reason: "already_captured",
      });
    });

    it("keeps a work checkpoint on its base work conversation", async () => {
      const result = await lifecycle.checkpoint({
        identity: makeIdentity({ purpose: "work", generation: 1 }),
        messages: [{ role: "user", content: "pre-compress evidence" }],
      });

      expect(result.status).toBe("checkpointed");
      if (result.status === "checkpointed") {
        const db = getMemoryDb(mm)!;
        const row = db.prepare("SELECT session_id FROM messages WHERE id = ?").get(result.messageIds[0]!) as { session_id: string };
        expect(row.session_id).toBe("work:conv-a:precompress:exec-1:g1");
      }
    });

    it("rejects a malformed generation instead of coercing it", async () => {
      const invalid = makeIdentity({ generation: -1 });
      const result = await lifecycle.prepareTurn({ identity: invalid, prompt: "anything" });
      expect(result.packet.status).toBe("unavailable");
      expect(result.packet.omissionReasons.join(" ")).toContain("generation");
      expect(await lifecycle.checkpoint({ identity: invalid, messages: [{ role: "user", content: "x" }] }))
        .toMatchObject({ status: "failed" });
    });

    it("forwards generation to the owned request and accepts same-generation context", async () => {
      await mm.editor.instantStore({
        userId: principalA, contentEn: "The harbor ferry leaves at noon",
        contentOriginal: "The harbor ferry leaves at noon", memoryType: "fact", emotionScore: 0,
      });
      await buildFor(mm, principalA);
      const identity = makeIdentity({ generation: 1 });

      const stale = await lifecycle.prepareTurn({
        identity,
        prompt: "when does the harbor ferry leave",
        context: [{
          text: "harbor ferry at noon", principal: principalA, host: "test",
          conversation: convA, executionId: "exec-0", generation: 0, complete: true, recencyRank: 0,
        }],
      });
      expect(stale.packet.generation).toBe(1);
      expect(stale.packet.contextRejected?.join(" ")).toContain("stale generation");

      const current = await lifecycle.prepareTurn({
        identity,
        prompt: "when does the harbor ferry leave",
        context: [{
          text: "harbor ferry at noon", principal: principalA, host: "test",
          conversation: convA, executionId: "exec-0", generation: 1, complete: true, recencyRank: 0,
        }],
      });
      expect(current.packet.generation).toBe(1);
      expect(current.packet.contextRejected ?? []).toHaveLength(0);
    });

    it("refuses an identity with an empty host instead of coercing it", async () => {
      const packet = await lifecycle.prepareTurn({
        identity: makeIdentity({ generation: 1, host: "" }),
        prompt: "harbor ferry",
        context: [{
          text: "harbor ferry at noon", principal: principalA, host: "test",
          conversation: convA, executionId: "exec-0", generation: 1, complete: true, recencyRank: 0,
        }],
      });
      // The lifecycle requires host/conversation, so context is always
      // verifiable here; an empty host is an invalid identity.
      expect(packet.packet.status).toBe("unavailable");
    });
  });

  describe("completeTurn partial failure", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("user message succeeds but assistant message fails — only user ID in result", () => {
      const spy = vi.spyOn(mm, "recordMessage");
      spy.mockImplementationOnce((record) => mm.store!.recordMessage(record));
      spy.mockImplementationOnce(() => null);

      const result = lifecycle.completeTurn({
        identity: makeIdentity(),
        user: { content: "User says hello" },
        assistant: { content: "Assistant replies" },
      });

      expect(result.status).toBe("recorded");
      if (result.status === "recorded") {
        expect(result.messageIds).toHaveLength(1);
      }
    });
  });

  describe("#1968 universal host model", () => {
    function makeCoreFiles(): void {
      const core = join(tmpDir, "memory", "core");
      mkdirSync(core, { recursive: true });
      writeFileSync(join(core, "SOUL.md"), "soul text", "utf-8");
      writeFileSync(join(core, "memory-tools.md"), "memory tools text", "utf-8");
      writeFileSync(join(core, "user_profile.md"), "profile text", "utf-8");
      writeFileSync(join(core, "agent_notes.md"), "notes text", "utf-8");
      writeFileSync(join(core, "core_facts.md"), "facts text", "utf-8");
    }

    it("startSession full context composes owner blocks; non-owners get empty owner files", async () => {
      makeCoreFiles();
      const full = await lifecycle.startSession({
        identity: makeIdentity(),
        maxChars: 500,
        reason: "compact",
        fullContext: true,
      });
      expect(full.ok).toBe(true);
      if (full.ok) {
        expect(full.context).toContain("[Current time:");
        expect(full.blocks).toBeDefined();
        expect(full.blocks?.persona).toContain("soul text");
        expect(full.blocks?.persona).toContain("memory tools text");
        expect(full.blocks?.profile).toBe("profile text");
        expect(full.blocks?.notes).toBe("notes text");
        expect(full.blocks?.coreFacts).toBe("facts text");
      }

      const foreign = await lifecycle.startSession({
        identity: makeIdentity({ principalId: principalB }),
        maxChars: 500,
        fullContext: true,
      });
      expect(foreign.ok).toBe(true);
      if (foreign.ok) {
        expect(foreign.blocks?.profile).toBe("");
        expect(foreign.blocks?.notes).toBe("");
        expect(foreign.blocks?.coreFacts).toBe("");
      }
    });

    it("startSession without the request stays wake-up only", async () => {
      const result = await lifecycle.startSession({ identity: makeIdentity(), maxChars: 500 });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result).not.toHaveProperty("blocks");
    });

    it("scheduled and synthetic turns recall explicitly, user turns automatically", async () => {
      const spy = vi.spyOn(mm, "recall");
      await lifecycle.prepareTurn({
        identity: makeIdentity(),
        prompt: "scheduled prompt",
        turn: { kind: "scheduled" },
      });
      await lifecycle.prepareTurn({
        identity: makeIdentity(),
        prompt: "synthetic prompt",
        turn: { kind: "synthetic" },
      });
      await lifecycle.prepareTurn({ identity: makeIdentity(), prompt: "user prompt" });
      const intents = spy.mock.calls.map((call) => call[0].intent);
      expect(intents).toEqual(["explicit", "explicit", "automatic"]);
      spy.mockRestore();
    });

    it("returns the post-sleep refresh once, never on later turns", async () => {
      makeCoreFiles();
      let run: SleepMarkerRun | null = { status: "completed", finishedAt: 1000 };
      const state = new HostSessionStateStore();
      const lifecycleWithSleep = new HostMemoryLifecycle(mm, {
        writerId: ownerId,
        sessionState: state,
        lastSleepRun: () => run,
      });
      await lifecycleWithSleep.startSession({ identity: makeIdentity(), maxChars: 500 });

      run = { status: "completed", finishedAt: 2000 };
      const first = await lifecycleWithSleep.prepareTurn({ identity: makeIdentity(), prompt: "after sleep" });
      expect(first.refresh).toMatchObject({ profile: "profile text", notes: "notes text", coreFacts: "facts text" });

      const second = await lifecycleWithSleep.prepareTurn({ identity: makeIdentity(), prompt: "later" });
      expect(second.refresh).toBeUndefined();
    });

    it("an unknown session records the marker and does not refresh; a later run does", async () => {
      makeCoreFiles();
      let run: SleepMarkerRun | null = { status: "completed", finishedAt: 3000 };
      const state = new HostSessionStateStore();
      const lifecycleWithSleep = new HostMemoryLifecycle(mm, {
        writerId: ownerId,
        sessionState: state,
        lastSleepRun: () => run,
      });
      const first = await lifecycleWithSleep.prepareTurn({ identity: makeIdentity(), prompt: "first" });
      expect(first.refresh).toBeUndefined();
      run = { status: "completed", finishedAt: 4000 };
      const second = await lifecycleWithSleep.prepareTurn({ identity: makeIdentity(), prompt: "second" });
      expect(second.refresh).toMatchObject({ profile: "profile text", notes: "notes text", coreFacts: "facts text" });
    });

    it("a host-held context version refreshes after idle expiry, a daemon restart or a resume", async () => {
      makeCoreFiles();
      let run: SleepMarkerRun | null = { status: "completed", finishedAt: 5000 };
      const before = new HostMemoryLifecycle(mm, {
        writerId: ownerId,
        sessionState: new HostSessionStateStore(),
        lastSleepRun: () => run,
      });
      const started = await before.startSession({ identity: makeIdentity(), maxChars: 500, fullContext: true });
      const placed = started.ok ? started.blocks?.version : undefined;
      expect(placed).toBeDefined();

      // A sleep finishes while the daemon forgets the session: a fresh state
      // store stands in for idle expiry or a restart, and the resumed host's
      // startSession records the newer run as already seen.
      run = { status: "completed", finishedAt: 6000 };
      const after = new HostMemoryLifecycle(mm, {
        writerId: ownerId,
        sessionState: new HostSessionStateStore(),
        lastSleepRun: () => run,
      });
      await after.startSession({ identity: makeIdentity(), maxChars: 500, reason: "resume" });
      const first = await after.prepareTurn({ identity: makeIdentity(), prompt: "resumed", contextVersion: placed });
      expect(first.refresh).toMatchObject({ profile: "profile text", notes: "notes text", coreFacts: "facts text" });

      const second = await after.prepareTurn({
        identity: makeIdentity(),
        prompt: "later",
        contextVersion: first.refresh?.version,
      });
      expect(second.refresh).toBeUndefined();
    });

    it("observeTool summaries become one marked row after the unchanged reply", async () => {
      const state = new HostSessionStateStore();
      const lifecycleWithState = new HostMemoryLifecycle(mm, { writerId: ownerId, sessionState: state });
      const identity = makeIdentity();
      expect(lifecycleWithState.observeTool({
        identity,
        tool: "shell",
        outcome: "ran tests with sk-abcdefghijklmnopqrstuvwxyz012345",
        status: "ok",
      })).toMatchObject({ status: "held", held: 1 });

      const result = lifecycleWithState.completeTurn({
        identity,
        user: { content: "run the tests" },
        assistant: { content: "all green" },
        tools: [{ tool: "read", outcome: "read the file", status: "ok" }],
      });
      expect(result.status).toBe("recorded");

      const db = getMemoryDb(mm)!;
      const rows = db.prepare(
        "SELECT role, content FROM messages WHERE user_id = ? AND session_id = ? ORDER BY timestamp ASC, id ASC",
      ).all(principalA, convA) as Array<{ role: string; content: string }>;
      expect(rows.map((r) => r.role)).toEqual(["user", "assistant", "assistant"]);
      expect(rows[1]?.content).toBe("all green");
      const toolRow = rows[2]!.content;
      expect(toolRow.startsWith(TOOL_EVIDENCE_MARKER)).toBe(true);
      expect(toolRow).toContain("shell");
      expect(toolRow).toContain("read");
      expect(toolRow).not.toContain("sk-abcdefghijklmnopqrstuvwxyz012345");
    });

    it("endSession discards summaries held for an execution that never completed", () => {
      const state = new HostSessionStateStore();
      const lifecycleWithState = new HostMemoryLifecycle(mm, { writerId: ownerId, sessionState: state });
      const identity = makeIdentity();
      lifecycleWithState.observeTool({ identity, tool: "shell", outcome: "pending", status: "ok" });
      expect(lifecycleWithState.endSession({ identity })).toEqual({ status: "ended", discarded: 1 });
      const result = lifecycleWithState.completeTurn({
        identity,
        user: { content: "hello" },
        assistant: { content: "hi" },
      });
      expect(result.status).toBe("recorded");
      const db = getMemoryDb(mm)!;
      const toolRows = db.prepare(
        "SELECT content FROM messages WHERE user_id = ? AND session_id = ? AND content LIKE ?",
      ).all(principalA, convA, `${TOOL_EVIDENCE_MARKER}%`) as Array<{ content: string }>;
      expect(toolRows).toEqual([]);
    });

    it("identical tool evidence from two turns is kept for each turn", () => {
      const state = new HostSessionStateStore();
      const lifecycleWithState = new HostMemoryLifecycle(mm, { writerId: ownerId, sessionState: state });
      for (const executionId of ["exec-tools-1", "exec-tools-2"]) {
        const result = lifecycleWithState.completeTurn({
          identity: makeIdentity({ executionId }),
          user: { content: `run the tests (${executionId})` },
          assistant: { content: `all green (${executionId})` },
          tools: [{ tool: "shell", outcome: "tests passed", status: "ok" }],
        });
        expect(result.status).toBe("recorded");
      }
      const db = getMemoryDb(mm)!;
      const toolRows = db.prepare(
        "SELECT content FROM messages WHERE user_id = ? AND session_id = ? AND content LIKE ?",
      ).all(principalA, convA, `${TOOL_EVIDENCE_MARKER}%`) as Array<{ content: string }>;
      expect(toolRows).toHaveLength(2);
    });

    it("lifecycle.store refuses a class-3 store from a non-main origin owner-side", async () => {
      const result = await lifecycle.store({
        identity: makeIdentity({ origin: "subagent" }),
        contentEn: "api key",
        contentOriginal: "sk-not-a-real-value",
        memoryType: "secret",
        emotionScore: 0,
        classification: 3,
        sealedLabel: "api key",
      });
      expect(result).toMatchObject({ stored: false, code: "unauthorized" });
    });
  });
});
