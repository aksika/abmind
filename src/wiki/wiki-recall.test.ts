import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryManager, getMemoryDb } from "../memory-manager.js";
import { makeMemoryTestConfig } from "../test-helpers.js";
import { ensureInitialized } from "../ensure-initialized.js";
import { setPersonalState } from "../personal-schema.js";
import { buildRecallProjection, episodeSourceVersion, indexEpisodeDocument } from "../recall-projection-build.js";
import { ownedRecall } from "../owned-recall.js";
import { OWNED_RECALL_CONTRACT } from "../owned-recall-contract.js";
import { WikiStore } from "./store.js";

const OWNER = "wiki-recall-owner";

let root: string;
let mm: MemoryManager;
let topicsDir: string;
let stateDir: string;
let store: WikiStore;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "abmind-wiki-recall-"));
  topicsDir = join(root, "topics");
  stateDir = join(root, "state");
  store = new WikiStore({ owner: OWNER, topicsDir, stateDir });
  mm = new MemoryManager(makeMemoryTestConfig(join(root, "memory")), { ownerSnapshot: OWNER });
  await mm.initialize({ skipEmbeddingCheck: true });
  const db = getMemoryDb(mm);
  if (!db) throw new Error("test database missing");
  ensureInitialized(db, join(root, "memory"));
  setPersonalState(db, "ready", { reason: "wiki recall test ready" });
  expect(buildRecallProjection(db, OWNER, { verifiedBackup: true }).ok).toBe(true);
});

afterEach(() => {
  mm.close();
  rmSync(root, { recursive: true, force: true });
});

function identity() {
  return { principal: OWNER, host: "test", conversation: "conv", execution: "exec", generation: 0 };
}

describe("wiki recall", () => {
  it("returns a versioned artifact citation for an explicit topic", async () => {
    const { topic } = store.declareTopic({ identity: { principal: OWNER }, title: "AI alignment" });
    const index = store.read({ identity: { principal: OWNER }, topic });
    store.write({
      identity: { principal: OWNER },
      topic,
      changes: [
        { page: "pages/harbor.md", content: "# Harbor ferry\n\nThe harbor ferry departs at nine.\n" },
        { page: "index.md", content: "# AI alignment index\n\n- [Harbor](pages/harbor.md)\n", expectedVersion: index.version },
      ],
    });
    const packet = await ownedRecall(mm, {
      contract: OWNED_RECALL_CONTRACT,
      profile: "recall_normal",
      identity: identity(),
      query: { keywords: ["harbor"] },
      wikiTopic: topic,
    }, { wikiTopicsDir: topicsDir });
    expect(packet.status).not.toBe("unavailable");
    const item = packet.items.find((entry) => entry.ref.kind === "artifact" && entry.ref.artifact.includes("pages/harbor.md"));
    expect(item).toBeDefined();
    if (item?.ref.kind === "artifact") {
      expect(item.ref.artifact).toBe(`topics/${topic}/pages/harbor.md`);
      expect(item.ref.contentVersion).toMatch(/^[a-f0-9]{64}$/);
    }
    expect(packet.stageOutcomes.wiki?.status).toBe("completed");
  });

  it("resolves an unambiguous topic title without a selector", async () => {
    const { topic } = store.declareTopic({ identity: { principal: OWNER }, title: "Alignment research" });
    store.write({
      identity: { principal: OWNER },
      topic,
      changes: [{ page: "pages/overview.md", content: "# Overview\n\nAlignment research notes.\n" }],
    });
    const packet = await ownedRecall(mm, {
      contract: OWNED_RECALL_CONTRACT,
      profile: "recall_normal",
      identity: identity(),
      query: { text: "Alignment research" },
    }, { wikiTopicsDir: topicsDir });
    expect(packet.items.some((entry) => entry.ref.kind === "artifact" && entry.ref.artifact.startsWith("topics/"))).toBe(true);
  });

  it("does no wiki work on fast recall", async () => {
    const { topic } = store.declareTopic({ identity: { principal: OWNER }, title: "Fast topic" });
    store.write({
      identity: { principal: OWNER },
      topic,
      changes: [{ page: "pages/harbor.md", content: "# Harbor\n\nharbor ferry\n" }],
    });
    const packet = await ownedRecall(mm, {
      contract: OWNED_RECALL_CONTRACT,
      profile: "recall_fast",
      identity: identity(),
      rawTurn: "harbor ferry",
    }, { wikiTopicsDir: topicsDir, skipAllowed: false });
    expect(packet.stageOutcomes.wiki?.status).toBe("disabled");
    expect(packet.items.some((entry) => entry.ref.kind === "artifact" && entry.ref.artifact.startsWith("topics/"))).toBe(false);
  });

  it("omits an unmatched explicit wiki without failing personal recall", async () => {
    const packet = await ownedRecall(mm, {
      contract: OWNED_RECALL_CONTRACT,
      profile: "recall_normal",
      identity: identity(),
      query: { keywords: ["harbor"] },
      wikiTopic: "missing-topic",
    }, { wikiTopicsDir: topicsDir });
    expect(packet.items.some((entry) => entry.ref.kind === "artifact" && entry.ref.artifact.startsWith("topics/"))).toBe(false);
    expect(packet.omissionReasons).toContain("wiki-topic-missing");
  });

  it("reports an incomplete topic rather than serving its partially written pages", async () => {
    const { topic } = store.declareTopic({ identity: { principal: OWNER }, title: "Incomplete topic" });
    const log = join(topicsDir, topic, "log.md");
    rmSync(log);
    mkdirSync(log);
    const write = store.write({ identity: { principal: OWNER }, topic, changes: [{ page: "pages/result.md", content: "partial discovery" }] });
    expect(write.status).toBe("incomplete");
    const packet = await ownedRecall(mm, {
      contract: OWNED_RECALL_CONTRACT, profile: "recall_normal", identity: identity(),
      wikiTopic: topic, query: { keywords: ["discovery"] },
    }, { wikiTopicsDir: topicsDir, wikiStateDir: stateDir });
    expect(packet.text).not.toContain("partial discovery");
    expect(packet.omissionReasons).toContain("wiki-unreadable: wiki-topic-incomplete");
  });

  it("retrieves eligible cited evidence and keeps the wiki claim when the episode is deleted", async () => {
    const { topic } = store.declareTopic({ identity: { principal: OWNER }, title: "Voyage research" });
    const db = getMemoryDb(mm);
    if (!db) throw new Error("missing db");
    const outcome = "The vessel hid beneath the cliff.";
    const episodeId = Number(db.prepare(
      `INSERT INTO short_term_memories
        (user_id, topic, start_ts, end_ts, session_ids, source_message_ids, grouping_hash,
         outcomes, unresolved, evidence_excerpts, classification, created_at, updated_at)
       VALUES (?, 'general', 1000, 2000, '["conv"]', '[1,2]', 'wiki-cited', ?, NULL, '[]', 1, 1000, 2000)`,
    ).run(OWNER, outcome).lastInsertRowid);
    indexEpisodeDocument(db, OWNER, episodeId);
    const citation = `db:episode:${episodeId}:${OWNER}:${episodeSourceVersion("general", outcome, null, "[]")}`;
    const page = "pages/route.md";
    const content = `# Coastal routes\n\nCoastal navigation uses natural landmarks. Source: ${citation}\n`;
    const staged = store.write({ identity: { principal: OWNER }, topic, changes: [{ page, content }] });
    const owner = { principal: OWNER, origin: "owner_cli" };
    const approval = store.pending({ identity: owner, operationId: staged.operationId }).operations[0];
    expect(store.approve({ identity: owner, operationId: staged.operationId, approve: true, previewVersion: approval?.previewVersion }).status).toBe("applied");
    const recall = () => ownedRecall(mm, {
      contract: OWNED_RECALL_CONTRACT, profile: "recall_normal", identity: identity(),
      wikiTopic: topic, query: { keywords: ["coastal"] },
    }, { wikiTopicsDir: topicsDir, wikiStateDir: stateDir });
    expect((await recall()).text).toContain(outcome);

    db.prepare("DELETE FROM short_term_memories WHERE id = ?").run(episodeId);
    const after = await recall();
    expect(after.text).not.toContain(outcome);
    expect(after.text).toContain("Coastal navigation uses natural landmarks");
    expect(after.text).toContain("[citation unavailable]");
    expect(store.read({ identity: owner, topic, page }).content).toBe(content);
  });
});
