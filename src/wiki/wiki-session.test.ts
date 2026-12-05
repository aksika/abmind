import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryManager, getMemoryDb } from "../memory-manager.js";
import { makeMemoryTestConfig } from "../test-helpers.js";
import { ensureInitialized } from "../ensure-initialized.js";
import { setPersonalState } from "../personal-schema.js";
import { episodeSourceVersion } from "../recall-projection-build.js";
import { HostMemoryLifecycle } from "../host-integration/lifecycle.js";
import type { ExecutionIdentity } from "../host-integration/types.js";
import { WikiStore } from "./store.js";

const OWNER = "wiki-session-owner";

let root: string;
let mm: MemoryManager;
let store: WikiStore;
let lifecycle: HostMemoryLifecycle;

function identity(): ExecutionIdentity {
  return {
    principalId: OWNER,
    conversationId: "conv-1",
    executionId: "exec-1",
    host: "test",
    origin: "main",
    automaticWriteOwner: OWNER,
  };
}

function insertEpisode(db: ReturnType<typeof getMemoryDb>, topic: string): number {
  if (!db) throw new Error("missing db");
  const evidence = JSON.stringify([{ messageId: 1, excerpt: "turn", classification: 1 }]);
  const result = db.prepare(
    `INSERT INTO short_term_memories
      (user_id, topic, start_ts, end_ts, session_ids, source_message_ids, grouping_hash,
       outcomes, unresolved, evidence_excerpts, classification, created_at, updated_at)
     VALUES (?, ?, 1000, 2000, ?, ?, ?, NULL, NULL, ?, 1, 1000, 2000)`,
  ).run(OWNER, topic, JSON.stringify(["conv-1"]), JSON.stringify([1]), `hash-${topic}`, evidence);
  return Number(result.lastInsertRowid);
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "abmind-wiki-session-"));
  store = new WikiStore({ owner: OWNER, topicsDir: join(root, "topics"), stateDir: join(root, "state") });
  mm = new MemoryManager(makeMemoryTestConfig(join(root, "memory")), { ownerSnapshot: OWNER });
  await mm.initialize({ skipEmbeddingCheck: true });
  const db = getMemoryDb(mm);
  if (!db) throw new Error("missing db");
  ensureInitialized(db, join(root, "memory"));
  setPersonalState(db, "ready", { reason: "wiki session test ready" });
  lifecycle = new HostMemoryLifecycle(mm, {
    writerId: OWNER,
    failOpen: false,
    wikiAllowed: true,
    wikiTopicsDir: join(root, "topics"),
    wikiStateDir: join(root, "state"),
  });
});

afterEach(() => {
  mm.close();
  rmSync(root, { recursive: true, force: true });
});

describe("wiki session offers", () => {
  it("offers an unfiled declared topic and drops it after filing", async () => {
    const { topic } = store.declareTopic({ identity: { principal: OWNER }, title: "AI alignment" });
    const db = getMemoryDb(mm);
    if (!db) throw new Error("missing db");
    const episodeId = insertEpisode(db, topic);
    const row = db.prepare(
      "SELECT topic, outcomes, unresolved, evidence_excerpts FROM short_term_memories WHERE id = ?",
    ).get(episodeId) as { topic: string; outcomes: string | null; unresolved: string | null; evidence_excerpts: string };
    const version = episodeSourceVersion(row.topic, row.outcomes, row.unresolved, row.evidence_excerpts);
    const first = await lifecycle.startSession({ identity: identity(), maxChars: 4000 });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("start failed");
    expect(first.context).toContain("[Research wiki]");
    expect(first.context).toContain("AI alignment (1 unfiled)");

    const staged = store.write({
      identity: { principal: OWNER, origin: "main" },
      topic,
      changes: [{ page: "pages/digest.md", content: "# Digest\n" }],
      episodeRefs: [`db:episode:${episodeId}:${OWNER}:${version}`],
    });
    const pending = store.pending({ identity: { principal: OWNER, origin: "owner_cli" }, operationId: staged.operationId }).operations[0];
    if (!pending) throw new Error("pending operation missing");
    store.approve({
      identity: { principal: OWNER, origin: "owner_cli" },
      operationId: staged.operationId,
      approve: true,
      previewVersion: pending.previewVersion,
    });
    const second = await lifecycle.startSession({ identity: identity(), maxChars: 4000 });
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error("start failed");
    expect(second.context).not.toContain("[Research wiki]");
  });
});
