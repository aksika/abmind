import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryManager, getMemoryDb } from "../memory-manager.js";
import { makeMemoryTestConfig } from "../test-helpers.js";
import { HostMemoryLifecycle } from "./lifecycle.js";
import { HostSessionStateStore } from "./session-state.js";
import type { ExecutionIdentity } from "./types.js";
import { buildRecallProjection } from "../recall-projection-build.js";
import { inspectPersonal } from "../personal-controls.js";
import { storeDurable } from "../personal-durable.js";
import { AbmindService } from "../abmind-service.js";
import { ABMIND_PROTOCOL_VERSION } from "../abmind-protocol.js";

const PRINCIPAL = "user-a";
const WRITER = "writer-a";
const CONVERSATION = "conv-a";
process.env.ABMIND_USER_ID = PRINCIPAL;

function identity(overrides: Partial<ExecutionIdentity> = {}): ExecutionIdentity {
  return {
    principalId: PRINCIPAL,
    conversationId: CONVERSATION,
    executionId: "exec-1",
    host: "test",
    origin: "interactive",
    automaticWriteOwner: WRITER,
    ...overrides,
  };
}

describe("#1980 lifecycle corrections and reactions", () => {
  let tmpDir: string;
  let mm: MemoryManager;
  let state: HostSessionStateStore;
  let lifecycle: HostMemoryLifecycle;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "lifecycle-1980-"));
    mm = new MemoryManager(makeMemoryTestConfig(join(tmpDir, "memory")));
    await mm.initialize({ skipEmbeddingCheck: true });
    state = new HostSessionStateStore();
    lifecycle = new HostMemoryLifecycle(mm, { writerId: WRITER, sessionState: state });
  });

  afterEach(() => {
    mm.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function store(text: string): Promise<{ id: number; ref: string }> {
    const result = await lifecycle.store({
      identity: identity(),
      contentEn: text,
      contentOriginal: text,
      memoryType: "fact",
      emotionScore: 2,
      emotionTags: "joy",
      confidence: 4,
      topic: "coding",
      keywords: ["typescript", "strict"],
      importanceFlags: ["technical"],
    });
    if (!result.stored) throw new Error(result.message);
    return { id: result.memoryId, ref: `db:durable:${result.memoryId}:${PRINCIPAL}:${result.semanticRevision}` };
  }

  it("applies a correction at the owner's completed turn with user evidence", async () => {
    const { id, ref } = await store("User prefers tabs");
    const held = lifecycle.correct({ identity: identity(), ref, action: "correct", text: "User prefers spaces" });
    expect(held).toMatchObject({ status: "pending" });

    const completed = lifecycle.completeTurn({
      identity: identity(),
      turn: { kind: "user" },
      user: { content: "No, I use spaces" },
      assistant: { content: "Noted" },
    });
    expect(completed.status).toBe("recorded");

    const db = getMemoryDb(mm)!;
    const row = db.prepare(
      `SELECT content, authority, evidence, edited_by, created_by, topic, keywords, confidence
       FROM long_term_memories WHERE id = ?`,
    ).get(id) as {
      content: string; authority: string; evidence: string; edited_by: string | null;
      created_by: string; topic: string; keywords: string; confidence: number;
    };
    expect(row.content).toBe("User prefers spaces");
    expect(row.authority).toBe("user_statement");
    expect(row.edited_by).toBe("tool:memory_correct");
    expect(row.created_by).toBe(`${identity().host}:${WRITER}:store`);
    expect(row.topic).toBe("coding");
    expect(row.confidence).toBe(4);
    expect(JSON.parse(row.keywords)).toEqual(["typescript", "strict"]);
    expect(JSON.parse(row.evidence)[0]).toMatchObject({ kind: "user_message", ref: expect.stringMatching(/^messages:/) });
  });

  it("uses the current execution's checkpoint when another turn repeats the same words", async () => {
    const { id, ref } = await store("User prefers tabs");
    const user = { content: "No, I use spaces" };
    const checkpoint = lifecycle.checkpoint({
      identity: identity(),
      messages: [{ role: "user", ...user }],
    });
    expect(checkpoint.status).toBe("checkpointed");
    lifecycle.completeTurn({
      identity: identity({ executionId: "another-turn" }),
      turn: { kind: "user" },
      user,
    });
    lifecycle.correct({ identity: identity(), ref, action: "correct", text: "User prefers spaces" });
    lifecycle.completeTurn({
      identity: identity(),
      turn: { kind: "user" },
      user,
      assistant: { content: "Noted" },
    });
    const row = getMemoryDb(mm)!.prepare("SELECT evidence FROM long_term_memories WHERE id = ?").get(id) as { evidence: string };
    if (checkpoint.status !== "checkpointed") throw new Error("owner checkpoint failed");
    expect(JSON.parse(row.evidence)[0]).toMatchObject({ ref: `messages:${checkpoint.messageIds[0]}` });
  });

  it("applies a scope correction as an exception and carries the metadata forward", async () => {
    const { id, ref } = await store("User prefers tea");
    lifecycle.correct({ identity: identity(), ref, action: "scope", scope: { scope: "work" } });
    const completed = lifecycle.completeTurn({
      identity: identity(),
      turn: { kind: "user" },
      user: { content: "At work I only drink tea" },
      assistant: { content: "Noted" },
    });
    expect(completed.status).toBe("recorded");

    const db = getMemoryDb(mm)!;
    const rows = db.prepare(
      `SELECT id, content, applicability_scope, created_by, topic, keywords, confidence
       FROM long_term_memories ORDER BY id`,
    ).all() as Array<{
      id: number; content: string; applicability_scope: string; created_by: string;
      topic: string; keywords: string; confidence: number;
    }>;
    expect(rows).toHaveLength(2);
    const original = rows.find((row) => row.id === id)!;
    const exception = rows.find((row) => row.id !== id)!;
    expect(original.applicability_scope).toBe('{"scope":"general"}');
    expect(exception).toMatchObject({
      content: "User prefers tea",
      applicability_scope: '{"scope":"work"}',
      created_by: "tool:memory_correct",
      topic: "coding",
      confidence: 4,
    });
    expect(JSON.parse(exception.keywords)).toEqual(["typescript", "strict"]);
  });

  it("discards a correction on a scheduled turn with a diagnostic", async () => {
    const { id, ref } = await store("User prefers tabs");
    lifecycle.correct({ identity: identity(), ref, action: "correct", text: "User prefers spaces" });
    const completed = lifecycle.completeTurn({
      identity: identity(),
      turn: { kind: "scheduled" },
      user: { content: "scheduled work" },
      assistant: { content: "done" },
    });
    expect(completed.status).toBe("recorded");
    expect(completed.status === "recorded" ? completed.diagnostics?.[0]?.code : undefined).toBe("CORRECTION_DISCARDED");
    const row = getMemoryDb(mm)!.prepare("SELECT content FROM long_term_memories WHERE id = ?").get(id) as { content: string };
    expect(row.content).toBe("User prefers tabs");
  });

  it("drops a held correction across a daemon-state restart", async () => {
    const { id, ref } = await store("User prefers tabs");
    lifecycle.correct({ identity: identity(), ref, action: "correct", text: "User prefers spaces" });
    const restarted = new HostMemoryLifecycle(mm, {
      writerId: WRITER,
      sessionState: new HostSessionStateStore(),
    });
    const completed = restarted.completeTurn({
      identity: identity(),
      turn: { kind: "user" },
      user: { content: "No, I use spaces" },
      assistant: { content: "Noted" },
    });
    expect(completed.status).toBe("recorded");
    const row = getMemoryDb(mm)!.prepare("SELECT content FROM long_term_memories WHERE id = ?").get(id) as { content: string };
    expect(row.content).toBe("User prefers tabs");
  });

  it("closes a memory, removes it from the active projection, and stores the outcome event", async () => {
    const { id, ref } = await store("User plans to move to Berlin");
    const db = getMemoryDb(mm)!;
    expect(buildRecallProjection(db, PRINCIPAL, { verifiedBackup: true }).ok).toBe(true);
    expect((db.prepare("SELECT COUNT(*) AS c FROM recall_documents WHERE layer = 'durable'").get() as { c: number }).c).toBe(1);

    lifecycle.correct({ identity: identity(), ref, action: "close", outcome: "The move was cancelled" });
    const completed = lifecycle.completeTurn({
      identity: identity(),
      turn: { kind: "user" },
      user: { content: "We cancelled the Berlin move" },
      assistant: { content: "Understood" },
    });
    expect(completed.status).toBe("recorded");

    const row = db.prepare("SELECT valid_to, revision FROM long_term_memories WHERE id = ?").get(id) as
      | { valid_to: string | null; revision: number } | undefined;
    expect(row?.valid_to).not.toBeNull();
    expect(row?.revision).toBe(1);
    expect((db.prepare("SELECT COUNT(*) AS c FROM recall_documents WHERE layer = 'durable' AND record_id = ?").get(id) as { c: number }).c).toBe(0);
    expect(inspectPersonal(db, PRINCIPAL, { layer: "durable", id }).found).toBe(true);
    const event = db.prepare("SELECT memory_type, content, authority FROM long_term_memories WHERE memory_type = 'event'").get() as
      | { memory_type: string; content: string; authority: string } | undefined;
    expect(event).toMatchObject({ content: "The move was cancelled", authority: "user_statement" });
  });

  it("stores a close outcome event in the closed memory's scope", async () => {
    const db = getMemoryDb(mm)!;
    const messageId = Number(db.prepare(
      "INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES (?, 'scope-close', 'user', 'At work I only drink tea', ?)",
    ).run(PRINCIPAL, Date.now()).lastInsertRowid);
    const stored = storeDurable(db, {
      userId: PRINCIPAL,
      memoryType: "preference",
      content: "User drinks tea at work",
      authority: "user_statement",
      authorityBasis: "owner statement",
      applicabilityScope: { scope: "work" },
      evidence: [{ kind: "user_message", ref: `messages:${messageId}`, excerpt: "At work I only drink tea", classification: 1 }],
      topic: "drinks",
      actorId: "test",
    });
    const ref = `db:durable:${stored.id}:${PRINCIPAL}:1`;

    lifecycle.correct({ identity: identity(), ref, action: "close", outcome: "The work tea habit ended" });
    const completed = lifecycle.completeTurn({
      identity: identity(),
      turn: { kind: "user" },
      user: { content: "I stopped drinking tea at work" },
      assistant: { content: "Noted" },
    });
    expect(completed.status).toBe("recorded");

    const event = db.prepare(
      "SELECT applicability_scope, topic FROM long_term_memories WHERE memory_type = 'event'",
    ).get() as { applicability_scope: string; topic: string | null };
    expect(event.applicability_scope).toBe('{"scope":"work"}');
    expect(event.topic).toBe("drinks");
  });

  it("replays a redelivered reaction through the request ledger without a second delta", async () => {
    const { id, ref } = await store("User enjoys pairing sessions");
    const db = getMemoryDb(mm)!;
    const service = new AbmindService({
      serverInstanceId: "reaction-ledger",
      mode: "embedded",
      manager: mm,
      operational: null,
      requestLedgerDb: db,
      lifecycleWriteOwners: [WRITER],
    });
    const context = {
      principalId: PRINCIPAL,
      role: "local_user" as const,
      grantedDomains: new Set(["private", "system"] as const),
      authenticatedBy: "local_peer" as const,
    };
    const request = {
      version: ABMIND_PROTOCOL_VERSION,
      requestId: "react-1",
      method: "private.lifecycleReact" as const,
      idempotencyKey: "react-emojis-once",
      payload: { identity: identity({ automaticWriteOwner: PRINCIPAL }), emojis: ["❤️"], supportRefs: [ref] },
    };
    const first = await service.handle(request, context);
    const second = await service.handle({ ...request, requestId: "react-2" }, context);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    const row = db.prepare("SELECT emotion_score, emotion_tags FROM long_term_memories WHERE id = ?").get(id) as
      { emotion_score: number; emotion_tags: string };
    expect(row.emotion_score).toBe(5);
    expect(JSON.parse(row.emotion_tags)).toEqual(["joy", "love"]);
  });

  it("keeps a correction and a later reaction without a second revision", async () => {
    const { id, ref } = await store("User prefers tabs");
    lifecycle.correct({ identity: identity(), ref, action: "correct", text: "User prefers spaces" });
    lifecycle.completeTurn({
      identity: identity(),
      turn: { kind: "user" },
      user: { content: "No, I use spaces" },
      assistant: { content: "Noted" },
    });
    const correctedRef = `db:durable:${id}:${PRINCIPAL}:2`;
    const reacted = lifecycle.react({ identity: identity(), emojis: ["❤️"], supportRefs: [correctedRef] });
    expect(reacted).toMatchObject({ status: "applied", applied: 1 });
    const row = getMemoryDb(mm)!.prepare(
      "SELECT content, revision, emotion_score, topic FROM long_term_memories WHERE id = ?",
    ).get(id) as { content: string; revision: number; emotion_score: number; topic: string };
    expect(row).toMatchObject({ content: "User prefers spaces", revision: 2, emotion_score: 5, topic: "coding" });
  });

  it("clamps reaction deltas and adds each tag once", async () => {
    const { id, ref } = await store("User enjoys pairing sessions");
    const first = lifecycle.react({ identity: identity(), emojis: ["❤️"], supportRefs: [ref] });
    const second = lifecycle.react({ identity: identity(), emojis: ["❤️"], supportRefs: [ref] });
    expect(first).toMatchObject({ status: "applied", applied: 1 });
    expect(second).toMatchObject({ status: "applied", applied: 1 });
    const db = getMemoryDb(mm)!;
    const row = db.prepare("SELECT emotion_score, emotion_tags FROM long_term_memories WHERE id = ?").get(id) as
      { emotion_score: number; emotion_tags: string };
    expect(row.emotion_score).toBe(5);
    expect(JSON.parse(row.emotion_tags)).toEqual(["joy", "love"]);
  });
});
