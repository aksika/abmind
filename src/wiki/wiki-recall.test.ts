import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryManager, getMemoryDb } from "../memory-manager.js";
import { makeMemoryTestConfig } from "../test-helpers.js";
import { ensureInitialized } from "../ensure-initialized.js";
import { setPersonalState } from "../personal-schema.js";
import { buildRecallProjection } from "../recall-projection-build.js";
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
    store.write({
      identity: { principal: OWNER },
      topic,
      changes: [
        { page: "pages/harbor.md", content: "# Harbor ferry\n\nThe harbor ferry departs at nine.\n" },
        { page: "index.md", content: "# AI alignment index\n\n- [Harbor](pages/harbor.md)\n" },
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
});
