/**
 * lifecycle-1820.test.ts — usage feedback through the real lifecycle (#1820
 * B4/B5). Real SQLite, real projection, execution-scoped dedupe.
 */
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
import { dispatchPrivateRecall } from "../abmind-memory-dispatch.js";
import { OWNED_RECALL_CONTRACT } from "../owned-recall-contract.js";

const PRINCIPAL = "user-1820";
const WRITER = "writer-1820";
const CONVERSATION = "conv-1820";
process.env.ABMIND_USER_ID = PRINCIPAL;

function identity(executionId: string): ExecutionIdentity {
  return {
    principalId: PRINCIPAL,
    conversationId: CONVERSATION,
    executionId,
    host: "test",
    origin: "interactive",
    automaticWriteOwner: WRITER,
  };
}

describe("#1820 delivery and citation lifecycle", () => {
  let tmpDir: string;
  let mm: MemoryManager;
  let state: HostSessionStateStore;
  let lifecycle: HostMemoryLifecycle;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "lifecycle-1820-"));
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
      identity: identity("store"),
      contentEn: text,
      contentOriginal: text,
      memoryType: "fact",
      emotionScore: 2,
      emotionTags: "joy",
      confidence: 4,
      topic: "travel",
      keywords: ["harbor", "ferry"],
      importanceFlags: [],
    });
    if (!result.stored) throw new Error(result.message);
    return { id: result.memoryId, ref: `db:durable:${result.memoryId}:${PRINCIPAL}:${result.semanticRevision}` };
  }

  it("counts one delivery per execution and cites only delivered refs", async () => {
    const { id, ref } = await store("User prefers the harbor ferry");
    const db = getMemoryDb(mm)!;
    expect(buildRecallProjection(db, PRINCIPAL, { verifiedBackup: true }).ok).toBe(true);

    const first = await lifecycle.prepareTurn({
      identity: identity("exec-1"),
      prompt: "harbor ferry",
    });
    expect(first.packet.items.some((item) => item.ref.kind === "db" && item.ref.recordId === id)).toBe(true);
    let row = db.prepare("SELECT recall_count, last_recalled_at, recall_timestamps, cited_count FROM long_term_memories WHERE id = ?")
      .get(id) as { recall_count: number; last_recalled_at: number; recall_timestamps: string; cited_count: number | null };
    expect(row.recall_count).toBe(1);
    expect(row.cited_count).toBeNull();
    expect(JSON.parse(row.recall_timestamps)).toHaveLength(1);

    await lifecycle.prepareTurn({ identity: identity("exec-1"), prompt: "harbor ferry" });
    row = db.prepare("SELECT recall_count, recall_timestamps FROM long_term_memories WHERE id = ?").get(id) as typeof row;
    expect(row.recall_count).toBe(1);
    expect(JSON.parse(row.recall_timestamps)).toHaveLength(1);

    await lifecycle.prepareTurn({ identity: identity("exec-2"), prompt: "harbor ferry" });
    row = db.prepare("SELECT recall_count, recall_timestamps FROM long_term_memories WHERE id = ?").get(id) as typeof row;
    expect(row.recall_count).toBe(2);
    expect(JSON.parse(row.recall_timestamps)).toHaveLength(2);

    const completed = lifecycle.completeTurn({
      identity: identity("exec-2"),
      user: { content: "We should take the ferry" },
      assistant: { content: `Take the harbor ferry. [SUPPORT: ${ref}]` },
    });
    expect(completed.status).toBe("recorded");
    row = db.prepare("SELECT cited_count FROM long_term_memories WHERE id = ?").get(id) as typeof row;
    expect(row.cited_count).toBe(1);

    // Replaying the completion adds nothing.
    lifecycle.completeTurn({
      identity: identity("exec-2"),
      user: { content: "We should take the ferry" },
      assistant: { content: `Take the harbor ferry. [SUPPORT: ${ref}]` },
    });
    row = db.prepare("SELECT cited_count FROM long_term_memories WHERE id = ?").get(id) as typeof row;
    expect(row.cited_count).toBe(1);

    // A foreign/undelivered ref on another execution changes nothing.
    lifecycle.completeTurn({
      identity: identity("exec-3"),
      user: { content: "Different execution" },
      assistant: { content: `Unsupported. [SUPPORT: ${ref}]` },
    });
    row = db.prepare("SELECT cited_count FROM long_term_memories WHERE id = ?").get(id) as typeof row;
    expect(row.cited_count).toBe(1);
  });

  it("counts an explicit recall once per execution through the shared dispatch", async () => {
    const { id } = await store("User prefers the harbor ferry");
    const db = getMemoryDb(mm)!;
    expect(buildRecallProjection(db, PRINCIPAL, { verifiedBackup: true }).ok).toBe(true);
    const request = {
      contract: OWNED_RECALL_CONTRACT,
      profile: "recall_fast" as const,
      intent: "explicit" as const,
      identity: {
        principal: PRINCIPAL,
        host: "test",
        conversation: CONVERSATION,
        execution: "explicit-exec",
      },
      rawTurn: "harbor ferry",
      capacity: { maxItems: 5 },
    };
    await dispatchPrivateRecall(mm, request, { principalId: PRINCIPAL }, state);
    let row = db.prepare("SELECT recall_count, recall_timestamps FROM long_term_memories WHERE id = ?")
      .get(id) as { recall_count: number; recall_timestamps: string };
    expect(row.recall_count).toBe(1);
    expect(JSON.parse(row.recall_timestamps)).toHaveLength(1);

    // Repeating the same execution does not count the same durable again.
    await dispatchPrivateRecall(mm, request, { principalId: PRINCIPAL }, state);
    row = db.prepare("SELECT recall_count, recall_timestamps FROM long_term_memories WHERE id = ?")
      .get(id) as typeof row;
    expect(row.recall_count).toBe(1);
    expect(JSON.parse(row.recall_timestamps)).toHaveLength(1);

    await dispatchPrivateRecall(mm, {
      ...request,
      identity: { ...request.identity, execution: "explicit-exec-2" },
    }, { principalId: PRINCIPAL }, state);
    row = db.prepare("SELECT recall_count, recall_timestamps FROM long_term_memories WHERE id = ?")
      .get(id) as typeof row;
    expect(row.recall_count).toBe(2);
  });

  it("counts reactions once per execution and moves citation/rejection counters", async () => {
    const { id, ref } = await store("User enjoys pairing sessions");
    const db = getMemoryDb(mm)!;
    expect(buildRecallProjection(db, PRINCIPAL, { verifiedBackup: true }).ok).toBe(true);
    await lifecycle.prepareTurn({ identity: identity("react-exec"), prompt: "pairing sessions" });

    const positive = lifecycle.react({ identity: identity("react-exec"), emojis: ["❤️"], supportRefs: [ref, ref] });
    expect(positive).toMatchObject({ status: "applied", applied: 1 });
    let row = db.prepare("SELECT emotion_score, cited_count, rejected_count FROM long_term_memories WHERE id = ?")
      .get(id) as { emotion_score: number; cited_count: number | null; rejected_count: number | null };
    expect(row.cited_count).toBe(1);
    expect(row.rejected_count).toBeNull();

    // Same emoji/ref in the same execution: emotion still applies (clamped),
    // but the usage counter does not count twice.
    lifecycle.react({ identity: identity("react-exec"), emojis: ["❤️"], supportRefs: [ref] });
    row = db.prepare("SELECT emotion_score, cited_count FROM long_term_memories WHERE id = ?")
      .get(id) as typeof row;
    expect(row.cited_count).toBe(1);

    const negative = lifecycle.react({ identity: identity("react-exec"), emojis: ["👎"], supportRefs: [ref] });
    expect(negative).toMatchObject({ status: "applied", applied: 1 });
    row = db.prepare("SELECT cited_count, rejected_count FROM long_term_memories WHERE id = ?")
      .get(id) as typeof row;
    expect(row.cited_count).toBe(1);
    expect(row.rejected_count).toBe(1);
  });
});
