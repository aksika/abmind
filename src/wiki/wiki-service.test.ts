import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { AbmindService } from "../abmind-service.js";
import { ABMIND_PROTOCOL_VERSION } from "../abmind-protocol.js";
import type { AbmindMethod, AbmindRequestV1, ServiceCallContext } from "../abmind-protocol.js";
import { MemoryManager, getMemoryDb } from "../memory-manager.js";
import { makeMemoryTestConfig } from "../test-helpers.js";
import { ensureInitialized } from "../ensure-initialized.js";
import { setPersonalState } from "../personal-schema.js";
import { episodeSourceVersion } from "../recall-projection-build.js";

const OWNER = "wiki-service-owner";

function context(): ServiceCallContext {
  return {
    principalId: OWNER,
    role: "local_user",
    grantedDomains: new Set(["system", "private", "operational"]),
    authenticatedBy: "local_peer",
  };
}

function request<K extends AbmindMethod>(method: K, payload: unknown, key?: string): AbmindRequestV1<K> {
  return {
    version: ABMIND_PROTOCOL_VERSION,
    requestId: `test-${method}`,
    method,
    payload: payload as never,
    ...(key !== undefined ? { idempotencyKey: key } : {}),
  };
}

let root: string;
let ledger: Database.Database;
let mm: MemoryManager;
let service: AbmindService;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "abmind-wiki-service-"));
  ledger = new Database(join(root, "ledger.db"));
  ledger.exec(`
    CREATE TABLE abmind_service_requests (
      principal_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      method TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      state TEXT NOT NULL,
      response_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (principal_id, idempotency_key)
    );
  `);
  mm = new MemoryManager(makeMemoryTestConfig(join(root, "memory")), { ownerSnapshot: OWNER });
  await mm.initialize({ skipEmbeddingCheck: true });
  const db = getMemoryDb(mm);
  if (!db) throw new Error("missing db");
  ensureInitialized(db, join(root, "memory"));
  setPersonalState(db, "ready", { reason: "wiki service test ready" });
  service = new AbmindService({
    serverInstanceId: "test",
    mode: "embedded",
    manager: mm,
    operational: null,
    requestLedgerDb: ledger,
    lifecycleWriteOwners: [OWNER],
  });
});

afterEach(() => {
  service.close();
  mm.close();
  ledger.close();
  rmSync(root, { recursive: true, force: true });
});

describe("wiki RPC dispatch", () => {
  it("rejects a class-2 episode source before staging", async () => {
    const declare = await service.handle(request("private.wikiDeclare", {
      identity: { principal: OWNER, origin: "main" },
      title: "Restricted source",
    }, "wiki-declare-restricted"), context());
    expect(declare.ok).toBe(true);
    if (!declare.ok) throw new Error("declare failed");
    const db = getMemoryDb(mm);
    if (!db) throw new Error("missing db");
    const episode = Number(db.prepare(
      `INSERT INTO short_term_memories
        (user_id, topic, start_ts, end_ts, session_ids, source_message_ids, grouping_hash,
         outcomes, unresolved, evidence_excerpts, classification, created_at, updated_at)
       VALUES (?, ?, 1000, 2000, '["conv"]', '[3]', 'hash-restricted', NULL, NULL, '[]', 2, 1000, 2000)`,
    ).run(OWNER, declare.result.topic).lastInsertRowid);
    const stage = await service.handle(request("private.wikiWrite", {
      identity: { principal: OWNER, origin: "main" },
      topic: declare.result.topic,
      changes: [{ page: "pages/restricted.md", content: "# Restricted\n" }],
      episodeRefs: [`db:episode:${episode}:${OWNER}:v1`],
    }, "wiki-write-restricted"), context());
    expect(stage.ok).toBe(false);
    if (!stage.ok) expect(stage.error.code).toBe("unauthorized");
    const version = episodeSourceVersion(declare.result.topic, null, null, "[]");
    const cited = await service.handle(request("private.wikiWrite", {
      identity: { principal: OWNER, origin: "main" },
      topic: declare.result.topic,
      changes: [{ page: "pages/inline.md", content: `Source: db:episode:${episode}:${OWNER}:${version}` }],
    }, "wiki-write-inline-restricted"), context());
    expect(cited).toMatchObject({ ok: false, error: { code: "unauthorized" } });
  });

  it("declares, reads, writes and approves through the real service", async () => {
    const localOwner = { ...context(), principalId: "local-user", allowPrivateDelegation: true };
    const declare = await service.handle(request("private.wikiDeclare", {
      identity: { principal: OWNER, origin: "main" },
      title: "Dispatch topic",
    }, "wiki-declare-1"), localOwner);
    expect(declare.ok).toBe(true);
    if (!declare.ok) throw new Error("declare failed");
    const topic = declare.result.topic;

    const read = await service.handle(request("private.wikiRead", {
      identity: { principal: OWNER, origin: "main" },
      topic,
    }), localOwner);
    expect(read.ok).toBe(true);
    if (!read.ok) throw new Error("read failed");
    const write = await service.handle(request("private.wikiWrite", {
      identity: { principal: OWNER, origin: "main" },
      topic,
      changes: [
        { page: "pages/dispatch.md", content: "# Dispatch\n\nA claim.\n" },
        { page: "index.md", content: `${read.result.content}\n- [Dispatch](pages/dispatch.md)\n`, expectedVersion: read.result.version },
      ],
    }, "wiki-write-1"), localOwner);
    expect(write.ok).toBe(true);
    if (!write.ok) throw new Error("write failed");
    expect(write.result.status).toBe("applied");

    const db = getMemoryDb(mm);
    if (!db) throw new Error("missing db");
    const episode = Number(db.prepare(
      `INSERT INTO short_term_memories
        (user_id, topic, start_ts, end_ts, session_ids, source_message_ids, grouping_hash,
         outcomes, unresolved, evidence_excerpts, classification, created_at, updated_at)
       VALUES (?, ?, 1000, 2000, '["conv"]', '[1,2]', 'hash-service', NULL, NULL, '[]', 1, 1000, 2000)`,
    ).run(OWNER, topic).lastInsertRowid);
    const row = db.prepare(
      "SELECT topic, outcomes, unresolved, evidence_excerpts FROM short_term_memories WHERE id = ?",
    ).get(episode) as { topic: string; outcomes: string | null; unresolved: string | null; evidence_excerpts: string };
    const version = episodeSourceVersion(row.topic, row.outcomes, row.unresolved, row.evidence_excerpts);
    const staged = await service.handle(request("private.wikiWrite", {
      identity: { principal: OWNER, origin: "main" },
      topic,
      changes: [{ page: "pages/episode.md", content: "# Episode\n" }],
      episodeRefs: [`db:episode:${episode}:${OWNER}:${version}`],
    }, "wiki-write-2"), localOwner);
    expect(staged.ok).toBe(true);
    if (!staged.ok) throw new Error("stage failed");
    expect(staged.result.status).toBe("pending_approval");

    const pending = await service.handle(request("private.wikiPending", {
      identity: { principal: OWNER, origin: "owner_cli" },
      operationId: staged.result.operationId,
    }), localOwner);
    expect(pending.ok).toBe(true);
    if (!pending.ok) throw new Error("pending failed");
    const previewVersion = pending.result.operations[0]?.previewVersion;
    if (!previewVersion) throw new Error("preview version missing");

    const refused = await service.handle(request("private.wikiApprove", {
      identity: { principal: OWNER, origin: "main" },
      operationId: staged.result.operationId,
      approve: true,
      previewVersion,
    }, "wiki-approve-main"), localOwner);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe("unauthorized");

    const host = { ...localOwner, authenticatedBy: "embedded", role: "host_agent" } as const;
    const wrongContext = await service.handle(request("private.wikiApprove", {
      identity: { principal: OWNER, origin: "owner_cli" },
      operationId: staged.result.operationId,
      approve: true,
      previewVersion,
    }, "wiki-approve-host"), host);
    expect(wrongContext).toMatchObject({ ok: false, error: { code: "unauthorized" } });

    const unreviewed = await service.handle(request("private.wikiApprove", {
      identity: { principal: OWNER, origin: "owner_cli" },
      operationId: staged.result.operationId,
      approve: true,
      previewVersion: "0".repeat(64),
    }, "wiki-approve-unreviewed"), localOwner);
    expect(unreviewed).toMatchObject({ ok: false, error: { code: "conflict" } });

    const approved = await service.handle(request("private.wikiApprove", {
      identity: { principal: OWNER, origin: "owner_cli" },
      operationId: staged.result.operationId,
      approve: true,
      previewVersion,
    }, "wiki-approve-cli"), localOwner);
    expect(approved.ok).toBe(true);
    if (!approved.ok) throw new Error("approve failed");
    expect(approved.result.status).toBe("applied");
  });
});
