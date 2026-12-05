import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeDatabase } from "../memory-db.js";
import { ensureInitialized } from "../ensure-initialized.js";
import { episodeSourceVersion } from "../recall-projection-build.js";
import { WikiStore } from "./store.js";
import { parseWikiEpisodeRef } from "./types.js";

const OWNER = "wiki-owner";
const OTHER = "wiki-other";

let root: string;
let topicsDir: string;
let stateDir: string;
let store: WikiStore;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "abmind-wiki-"));
  topicsDir = join(root, "topics");
  stateDir = join(root, "state");
  store = new WikiStore({ owner: OWNER, topicsDir, stateDir });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function identity(origin = "main", principal = OWNER) {
  return { principal, origin, conversation: "conv-1", execution: "exec-1", generation: 0 };
}

function previewVersion(operationId: string): string {
  const operation = store.pending({ identity: identity(), operationId }).operations[0];
  if (!operation) throw new Error("pending operation missing");
  return operation.previewVersion;
}

function newDb(): { db: ReturnType<typeof initializeDatabase>; memoryDir: string } {
  const memoryDir = join(root, "memory");
  mkdirSync(memoryDir, { recursive: true });
  const db = initializeDatabase(join(memoryDir, "memory.db"));
  ensureInitialized(db, memoryDir);
  return { db, memoryDir };
}

function insertEpisode(
  db: ReturnType<typeof initializeDatabase>,
  topic: string,
  sourceMessageIds: number[],
  startTs: number,
  endTs: number,
): number {
  const evidence = JSON.stringify(sourceMessageIds.map((id) => ({ messageId: id, excerpt: `turn ${id}`, classification: 1 })));
  const result = db.prepare(
    `INSERT INTO short_term_memories
      (user_id, topic, start_ts, end_ts, session_ids, source_message_ids, grouping_hash,
       outcomes, unresolved, evidence_excerpts, classification, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, 1, ?, ?)`,
  ).run(
    OWNER,
    topic,
    startTs,
    endTs,
    JSON.stringify(["conv-1"]),
    JSON.stringify(sourceMessageIds),
    `hash-${topic}-${sourceMessageIds.join("-")}`,
    evidence,
    startTs,
    endTs,
  );
  return Number(result.lastInsertRowid);
}

describe("topic vault", () => {
  it("declares a topic with claim and log conventions", () => {
    const declared = store.declareTopic({ identity: identity(), title: "AI alignment problem" });
    expect(declared.status).toBe("created");
    expect(declared.topic).toBe("ai-alignment-problem");
    const schema = store.read({ identity: identity(), topic: declared.topic, page: "schema.md" });
    expect(schema.content).toContain("Owner: wiki-owner");
    expect(statSync(join(topicsDir, declared.topic)).mode & 0o777).toBe(0o700);
    expect(statSync(join(topicsDir, declared.topic, "schema.md")).mode & 0o777).toBe(0o600);
    expect(schema.content).toContain("Support:");
    expect(schema.content).toContain("Counter:");
    expect(schema.content).toContain("Superseded");
  });

  it("applies versioned page changes and rejects a stale owner edit", () => {
    const { topic } = store.declareTopic({ identity: identity(), title: "Attention" });
    const index = store.read({ identity: identity(), topic });
    const page = store.write({
      identity: identity(),
      topic,
      changes: [
        { page: "pages/attention.md", content: "# Attention\n\nClaim. Sources: x.\n" },
        { page: "index.md", content: `${index.content}\n- [Attention](pages/attention.md)\n`, expectedVersion: index.version },
      ],
    });
    expect(page.status).toBe("applied");
    expect(store.read({ identity: identity(), topic, page: "pages/attention.md" }).content).toContain("Claim");

    const current = store.read({ identity: identity(), topic, page: "pages/attention.md" });
    writeFileSync(join(topicsDir, topic, "pages/attention.md"), "# Owner edit\n", "utf8");
    const stale = store.write({
      identity: identity(),
      topic,
      changes: [{ page: "pages/attention.md", content: "# Agent edit\n", expectedVersion: current.version }],
    });
    expect(stale.status).toBe("conflict");
    expect(readFileSync(join(topicsDir, topic, "pages/attention.md"), "utf8")).toBe("# Owner edit\n");
  });

  it("removes a page with the same version check", () => {
    const { topic } = store.declareTopic({ identity: identity(), title: "Removable" });
    store.write({ identity: identity(), topic, changes: [{ page: "pages/old.md", content: "# Old\n" }] });
    const page = store.read({ identity: identity(), topic, page: "pages/old.md" });
    const removed = store.write({
      identity: identity(),
      topic,
      removals: [{ page: "pages/old.md", expectedVersion: page.version }],
    });
    expect(removed.status).toBe("applied");
    expect(() => store.read({ identity: identity(), topic, page: "pages/old.md" })).toThrow(/not found/);
    expect(store.read({ identity: identity(), topic, page: "log.md" }).content).toContain("pages/old.md");
  });

  it("marks a deleted conversation citation unavailable without changing the page", () => {
    const { db } = newDb();
    const { topic } = store.declareTopic({ identity: identity(), title: "Cited" });
    const episodeId = insertEpisode(db, topic, [301, 302], 1000, 2000);
    const row = db.prepare(
      "SELECT topic, outcomes, unresolved, evidence_excerpts FROM short_term_memories WHERE id = ?",
    ).get(episodeId) as { topic: string; outcomes: string | null; unresolved: string | null; evidence_excerpts: string };
    const version = episodeSourceVersion(row.topic, row.outcomes, row.unresolved, row.evidence_excerpts);
    const body = `# Cited claim\n\nThe ferry runs at nine. Source: db:episode:${episodeId}:${OWNER}:${version}\n`;
    const staged = store.write({ identity: identity(), topic, changes: [{ page: "pages/cited.md", content: body }] });
    expect(staged.status).toBe("pending_approval");
    store.approve({
      identity: identity("owner_cli"),
      operationId: staged.operationId,
      approve: true,
      previewVersion: previewVersion(staged.operationId),
    });
    const before = store.read({ identity: identity(), topic, page: "pages/cited.md" }, db);
    expect(before.citations).toEqual([{ ref: `db:episode:${episodeId}:${OWNER}:${version}`, status: "available" }]);
    db.prepare("DELETE FROM short_term_memories WHERE id = ?").run(episodeId);
    const after = store.read({ identity: identity(), topic, page: "pages/cited.md" }, db);
    expect(after.content).toBe(before.content);
    expect(after.citations[0]?.status).toBe("unavailable");
    db.close();
  });

  it("searches the topic index and pages without a persistent index", () => {
    const { topic } = store.declareTopic({ identity: identity(), title: "Searchable" });
    store.write({
      identity: identity(),
      topic,
      changes: [{ page: "pages/harbor.md", content: "# Harbor\n\nThe harbor ferry departs at nine.\n" }],
    });
    const result = store.search({ identity: identity(), query: "harbor ferry" });
    expect(result.matches.some((match) => match.page === "pages/harbor.md")).toBe(true);
    expect(result.matches[0]?.excerpt).toContain("harbor");
  });

  it("resumes an interrupted operation and appends one completed record", () => {
    const { topic } = store.declareTopic({ identity: identity(), title: "Recovery" });
    const logPath = join(topicsDir, topic, "log.md");
    rmSync(logPath);
    mkdirSync(logPath);
    const input = {
      identity: identity(),
      topic,
      operationId: "op-recovery-1",
      changes: [{ page: "pages/one.md", content: "# One\n" }],
    };
    const first = store.write(input);
    expect(first.status).toBe("incomplete");
    expect(store.read({ identity: identity(), topic }).incomplete).toBe(true);
    rmSync(logPath, { recursive: true });
    const second = store.write(input);
    expect(second.status).toBe("applied");
    expect(store.read({ identity: identity(), topic }).incomplete).toBe(false);
    const log = store.read({ identity: identity(), topic, page: "log.md" }).content;
    expect(log.split('"operationId":"op-recovery-1"').length - 1).toBe(1);
  });

  it("rejects traversal and symlink escapes", () => {
    const { topic } = store.declareTopic({ identity: identity(), title: "Safe" });
    expect(() => store.read({ identity: identity(), topic, page: "../outside.md" })).toThrow(/invalid page path/);
    const outside = join(root, "outside.md");
    writeFileSync(outside, "outside", "utf8");
    symlinkSync(outside, join(topicsDir, topic, "pages", "escape.md"));
    expect(() => store.read({ identity: identity(), topic, page: "pages/escape.md" })).toThrow(/symlink/);
  });
});

describe("staged approval and filing", () => {
  it("stages a conversation-derived write and only the owner CLI can approve it", () => {
    const { topic } = store.declareTopic({ identity: identity(), title: "Alignment" });
    const staged = store.write({
      identity: identity(),
      topic,
      changes: [{ page: "pages/digest.md", content: "# Digest\n\nClaim.\n" }],
      episodeRefs: [`db:episode:1:${OWNER}:v1`],
    });
    expect(staged.status).toBe("pending_approval");
    expect(staged.operationId).toBeTruthy();
    expect(() => store.approve({
      identity: identity("main"),
      operationId: staged.operationId!,
      approve: true,
    })).toThrow(/owner CLI/);
    const approved = store.approve({
      identity: identity("owner_cli"),
      operationId: staged.operationId!,
      approve: true,
      previewVersion: previewVersion(staged.operationId!),
    });
    expect(approved.status).toBe("applied");
    expect(store.read({ identity: identity(), topic, page: "pages/digest.md" }).content).toContain("Claim");
    expect(store.read({ identity: identity(), topic, page: "log.md" }).content).toContain('"episodes":[1]');
  });

  it("rejects a staged operation without publishing its bytes", () => {
    const { topic } = store.declareTopic({ identity: identity(), title: "Rejected" });
    const staged = store.write({
      identity: identity(),
      topic,
      changes: [{ page: "pages/no.md", content: "no\n" }],
      episodeRefs: [`db:episode:1:${OWNER}:v1`],
    });
    const rejected = store.approve({
      identity: identity("owner_cli"),
      operationId: staged.operationId!,
      approve: false,
    });
    expect(rejected.status).toBe("rejected");
    expect(() => store.read({ identity: identity(), topic, page: "pages/no.md" })).toThrow(/not found/);
  });

  it("admits source bytes only after approval", () => {
    const { topic } = store.declareTopic({ identity: identity(), title: "Papers" });
    const staged = store.write({
      identity: identity(),
      topic,
      source: { filename: "paper.md", content: "A supplied paper.\n" },
    });
    expect(staged.status).toBe("pending_approval");
    expect(store.pending({ identity: identity() }).operations).toHaveLength(1);
    store.approve({ identity: identity("owner_cli"), operationId: staged.operationId!, approve: true, previewVersion: previewVersion(staged.operationId!) });
    expect(readFileSync(join(topicsDir, topic, "raw/paper.md"), "utf8")).toContain("supplied paper");
  });

  it("completes a live filing against the episode created by sleep", () => {
    const { db } = newDb();
    const { topic } = store.declareTopic({ identity: identity(), title: "Live research" });
    const now = Date.now();
    const staged = store.write({
      identity: identity(),
      topic,
      changes: [{ page: "pages/thread.md", content: "# Thread\n\nDomain summary.\n" }],
      liveExchange: { conversation: "conv-1", generation: 0, execution: "exec-1" },
    });
    expect(staged.status).toBe("pending_approval");
    const approved = store.approve({ identity: identity("owner_cli"), operationId: staged.operationId!, approve: true, previewVersion: previewVersion(staged.operationId!) });
    expect(approved.status).toBe("pending_episode");
    expect(store.attachLiveFiling(identity(), [101, 102])).toBe(1);
    const episodeId = insertEpisode(db, topic, [101, 102], now - 1000, now + 1000);
    expect(store.promoteLiveFilings(db)).toBe(1);
    expect(store.read({ identity: identity(), topic, page: "log.md" }).content).toContain(`"episodes":[${episodeId}]`);
    expect(store.buildSessionOffer(db).topics).toHaveLength(0);
    db.close();
  });

  it("carries message ids attached before approval into the live filing", () => {
    const { db } = newDb();
    const { topic } = store.declareTopic({ identity: identity(), title: "Pre-approval live" });
    const now = Date.now();
    const staged = store.write({
      identity: identity(),
      topic,
      changes: [{ page: "pages/thread.md", content: "# Thread\n\nDomain summary.\n" }],
      liveExchange: { conversation: "conv-1", generation: 0, execution: "exec-1" },
    });
    expect(staged.status).toBe("pending_approval");
    expect(store.attachLiveFiling(identity(), [401, 402])).toBe(1);
    expect(store.approve({ identity: identity("owner_cli"), operationId: staged.operationId!, approve: true, previewVersion: previewVersion(staged.operationId!) }).status).toBe("pending_episode");
    insertEpisode(db, topic, [403, 404], now - 100, now + 100);
    expect(store.promoteLiveFilings(db)).toBe(0);
    const episodeId = insertEpisode(db, topic, [401, 402], now - 1000, now + 1000);
    expect(store.promoteLiveFilings(db)).toBe(1);
    expect(store.read({ identity: identity(), topic, page: "log.md" }).content).toContain(`"episodes":[${episodeId}]`);
    db.close();
  });

  it("suppresses offers for a persisted episode filed under another topic", () => {
    const { db } = newDb();
    const { topic } = store.declareTopic({ identity: identity(), title: "Filed topic" });
    const other = store.declareTopic({ identity: identity(), title: "Other topic" });
    const episodeId = insertEpisode(db, topic, [201, 202], 1000, 2000);
    const row = db.prepare(
      "SELECT topic, outcomes, unresolved, evidence_excerpts FROM short_term_memories WHERE id = ?",
    ).get(episodeId) as { topic: string; outcomes: string | null; unresolved: string | null; evidence_excerpts: string };
    const version = episodeSourceVersion(row.topic, row.outcomes, row.unresolved, row.evidence_excerpts);
    const ref = `db:episode:${episodeId}:${OWNER}:${version}`;
    expect(parseWikiEpisodeRef(ref, OWNER)?.episodeId).toBe(episodeId);
    expect(store.buildSessionOffer(db).topics[0]?.topic).toBe(topic);
    const staged = store.write({
      identity: identity(),
      topic: other.topic,
      changes: [{ page: "pages/other.md", content: "# Other\n" }],
      episodeRefs: [ref],
    });
    store.approve({ identity: identity("owner_cli"), operationId: staged.operationId!, approve: true, previewVersion: previewVersion(staged.operationId!) });
    expect(store.buildSessionOffer(db).topics).toHaveLength(0);
    db.close();
  });
});
