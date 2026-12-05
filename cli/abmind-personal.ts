#!/usr/bin/env node
/**
 * abmind-personal — Owner controls for the three-layer personal lifecycle (#1930).
 *
 * Supported owner API/CLI surface: inspect origin/evidence/recall reason,
 * explain, correct/scope via durable supersession, forget with derived
 * coverage, readiness status, and profiled recall (fast/normal/full with
 * the frozen S6 boundary). Conversion and re-own are retired (#1939 stage
 * 3: every host is converted; unconverted datasets are unconvertible).
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runCliRaw } from "../src/cli-runner-raw.js";
import type { FlagSpec } from "../src/cli-flags.js";
import { abmindHome } from "../src/mem-paths.js";
import { loadMemoryConfig } from "../src/memory-config.js";
import { initializeDatabase, registerFunctions } from "../src/memory-db.js";
import { ensureInitialized } from "../src/ensure-initialized.js";
import { requireNativeDep } from "./lib/native-dep.js";
import { notifyRecallVectorDaemon } from "./lib/recall-vector-notify.js";

const FLAGS: readonly FlagSpec[] = [
  { name: "action", type: "string" },
  { name: "user-id", type: "string" },
  { name: "layer", type: "string" },
  { name: "id", type: "number" },
  { name: "profile", type: "string" },
  { name: "query", type: "string" },
  { name: "topic", type: "string" },
  { name: "scope", type: "string" },
  { name: "as-of", type: "string" },
  { name: "durable-id", type: "number" },
  { name: "episode-id", type: "number" },
  { name: "message-ids", type: "string" },
  { name: "decisions", type: "string" },
  { name: "backup", type: "string" },
  { name: "source", type: "string" },
  { name: "outcome", type: "string" },
  { name: "limit", type: "number" },
  { name: "expected-revision", type: "number" },
  { name: "content", type: "string" },
  { name: "authority", type: "string" },
  { name: "authority-basis", type: "string" },
  { name: "evidence-message-ids", type: "string" },
];

function openDb(): { db: import("better-sqlite3").Database; memoryDir: string } {
  const Database = requireNativeDep("better-sqlite3") as typeof import("better-sqlite3");
  const config = loadMemoryConfig();
  const dbPath = join(config.memoryDir, "memory.db");
  if (!existsSync(dbPath)) {
    console.log(JSON.stringify({ ok: false, error: `memory database not found: ${dbPath}` }));
    process.exit(1);
    throw new Error("no db");
  }
  const db = initializeDatabase(dbPath);
  ensureInitialized(db, config.memoryDir);
  void Database;
  void registerFunctions;
  return { db, memoryDir: config.memoryDir };
}

function ownerOf(args: Record<string, unknown>): string {
  const owner = (args["user-id"] as string | undefined) ?? process.env["ABMIND_USER_ID"];
  if (!owner) {
    console.log(JSON.stringify({ ok: false, error: "owner required: pass --user-id or set ABMIND_USER_ID" }));
    process.exit(1);
    throw new Error("no owner");
  }
  return owner;
}

await runCliRaw(import.meta.url, {
  name: "abmind-personal",
  help: `Usage:
  abmind personal --action status [--user-id <owner>]
  abmind personal --action inspect --layer durable|episode|raw --id <id> [--user-id <owner>]
  abmind personal --action explain --profile recall_fast|recall_normal|recall_full --query "<q>" --layer durable|episode --id <id>
  abmind personal --action recall --profile recall_fast|recall_normal|recall_full --query "<q>" [--limit N] [--topic <topic>]
  abmind personal --action forget-candidates [--limit N] [--user-id <owner>]
  abmind personal --action belief --scope '{"scope":"general"}' [--as-of YYYY-MM-DD]
  abmind personal --action correct --durable-id <id> --expected-revision <n> [--content "<text>"] [--authority <class>] [--authority-basis "<why>"] [--scope '{...}'] --evidence-message-ids <a,b>
  abmind personal --action scope --durable-id <id> --expected-revision <n> --scope '{"scope":"work"}' --evidence-message-ids <a,b> [--content "<text>"]
  abmind personal --action forget --durable-id <id> | --episode-id <id> | --message-ids <a,b> [--user-id <owner>]
  abmind personal --action projection-inspect [--user-id <owner>]
  abmind personal --action projection-build --backup <verified-backup> [--user-id <owner>]
  abmind personal --action projection-vectors [--user-id <owner>]
  abmind personal --action backfill-inspect --source <legacy-sqlite>
  abmind personal --action backfill-apply --source <legacy-sqlite> --backup <verified-backup>
  abmind personal --action close --durable-id <id> --expected-revision <n> [--outcome "<text>"] [--evidence-message-ids <a,b>]`,
  flags: FLAGS,
  handler: async ({ args }) => {
    const action = String(args["action"] ?? "");
    const [{ db, memoryDir }] = [openDb()];
    try {
      const { personalStatus } = await import("../src/personal-readiness.js");
      const { inspectPersonal, explainPersonal } = await import("../src/personal-controls.js");
      const { resolveCurrentBelief, resolveBeliefAsOf } = await import("../src/personal-beliefs.js");
      const { verifyBackupFile } = await import("../src/backup.js");

      if (action === "status") {
        console.log(JSON.stringify({ ok: true, status: personalStatus(db) }));
        return;
      }
      if (action === "backfill-inspect" || action === "backfill-apply") {
        const sourcePath = String(args["source"] ?? "");
        if (!sourcePath) {
          console.log(JSON.stringify({ ok: false, error: "--source <legacy-sqlite> required" }));
          process.exitCode = 1;
          return;
        }
        if (action === "backfill-apply") {
          const backupPath = String(args["backup"] ?? "");
          if (!backupPath || !verifyBackupFile(backupPath)) {
            console.log(JSON.stringify({ ok: false, error: "apply requires --backup <verified-backup>" }));
            process.exitCode = 1;
            return;
          }
        }
        const Database = requireNativeDep("better-sqlite3") as typeof import("better-sqlite3");
        let source: import("better-sqlite3").Database;
        try {
          source = new Database(sourcePath, { readonly: true, fileMustExist: true });
          source.pragma("query_only = ON");
        } catch (err) {
          console.log(JSON.stringify({ ok: false, error: `legacy source unavailable: ${err instanceof Error ? err.message : String(err)}` }));
          process.exitCode = 1;
          return;
        }
        try {
          const { inspectLegacyBackfill, applyLegacyBackfill } = await import("../src/personal-backfill.js");
          if (action === "backfill-inspect") {
            console.log(JSON.stringify({ ok: true, result: inspectLegacyBackfill(db, source) }));
          } else {
            console.log(JSON.stringify({ ok: true, result: applyLegacyBackfill(db, source) }));
          }
        } finally {
          source.close();
        }
        return;
      }
      const owner = ownerOf(args as Record<string, unknown>);
      if (action === "forget-candidates") {
        const { listForgetCandidates } = await import("../src/personal-strength.js");
        const limit = args["limit"] !== undefined ? Number(args["limit"]) : 50;
        const candidates = listForgetCandidates(db, owner, Number.isFinite(limit) ? limit : 50);
        console.log(JSON.stringify({ ok: true, result: { count: candidates.length, candidates } }));
        return;
      }
      if (action === "inspect") {
        const layer = String(args["layer"] ?? "") as "durable" | "episode" | "raw";
        const id = Number(args["id"]);
        if (!["durable", "episode", "raw"].includes(layer) || !Number.isSafeInteger(id)) {
          console.log(JSON.stringify({ ok: false, error: "--layer durable|episode|raw and --id required" }));
          process.exitCode = 1;
          return;
        }
        console.log(JSON.stringify({ ok: true, result: inspectPersonal(db, owner, { layer, id }) }));
        return;
      }
      if (action === "explain") {
        const profile = String(args["profile"] ?? "") as "recall_fast" | "recall_normal" | "recall_full";
        const query = String(args["query"] ?? "");
        const layer = String(args["layer"] ?? "") as "durable" | "episode";
        const id = Number(args["id"]);
        if (!query || !["recall_fast", "recall_normal", "recall_full"].includes(profile)) {
          console.log(JSON.stringify({ ok: false, error: "--profile and --query required" }));
          process.exitCode = 1;
          return;
        }
        // #1928 M4 — operator recall/explain targets the manifest primary.
        const { resolveOwnerSnapshot } = await import("../src/user-utils.js");
        const primaryOwner = resolveOwnerSnapshot(abmindHome());
        if (args["user-id"] !== undefined && String(args["user-id"]) !== primaryOwner) {
          console.log(JSON.stringify({ ok: false, error: `--user-id must be the installation primary (${primaryOwner})` }));
          process.exitCode = 1;
          return;
        }
        console.log(JSON.stringify({ ok: true, result: await explainPersonal(db, memoryDir, primaryOwner, { profile, query, memoryLayer: layer, memoryId: id }) }));
        return;
      }
      if (action === "recall") {
        const profile = String(args["profile"] ?? "") as "recall_fast" | "recall_normal" | "recall_full";
        const query = String(args["query"] ?? "");
        if (!query || !["recall_fast", "recall_normal", "recall_full"].includes(profile)) {
          console.log(JSON.stringify({ ok: false, error: "--profile and --query required" }));
          process.exitCode = 1;
          return;
        }
        const { resolveOwnerSnapshot } = await import("../src/user-utils.js");
        const primaryOwner = resolveOwnerSnapshot(abmindHome());
        if (args["user-id"] !== undefined && String(args["user-id"]) !== primaryOwner) {
          console.log(JSON.stringify({ ok: false, error: `--user-id must be the installation primary (${primaryOwner})` }));
          process.exitCode = 1;
          return;
        }
        // #1928 M4 — the operator recall action serves the owned packet
        // through the same core as every maintained route; no legacy
        // newest-row fallback remains.
        const { ownedRecall } = await import("../src/owned-recall.js");
        const { OWNED_RECALL_CONTRACT, OWNED_PROFILE_BOUNDS } = await import("../src/owned-recall-contract.js");
        const limit = args["limit"] !== undefined ? Number(args["limit"]) : 10;
        const stubManager = {
          db,
          config: { memoryDir },
          getOwnerSnapshot: () => primaryOwner,
          getEmbeddingProvider: () => null,
        } as unknown as import("../src/memory-manager.js").MemoryManager;
        const packet = await ownedRecall(stubManager, {
          contract: OWNED_RECALL_CONTRACT,
          profile,
          identity: { principal: primaryOwner },
          ...(profile === "recall_fast" ? { rawTurn: query } : { query: { text: query } }),
          ...(args["topic"] !== undefined ? { filters: { topic: String(args["topic"]) } } : {}),
          capacity: { maxItems: Math.min(OWNED_PROFILE_BOUNDS[profile].maxItems, Math.max(1, Math.floor(limit))) },
        });
        console.log(JSON.stringify({ ok: true, result: packet }));
        return;
      }
      if (action === "belief") {
        const scopeRaw = String(args["scope"] ?? '{"scope":"general"}');
        let scope: Record<string, unknown>;
        try {
          scope = JSON.parse(scopeRaw) as Record<string, unknown>;
        } catch {
          console.log(JSON.stringify({ ok: false, error: "--scope must be JSON" }));
          process.exitCode = 1;
          return;
        }
        const asOf = args["as-of"] !== undefined ? String(args["as-of"]) : undefined;
        const result = asOf
          ? resolveBeliefAsOf(db, owner, scope, asOf)
          : resolveCurrentBelief(db, owner, scope);
        console.log(JSON.stringify({ ok: true, result }));
        return;
      }
      if (action === "correct" || action === "scope") {
        // Owner correction / applicability restriction through the same
        // revision-safe mutation boundary. Evidence is built from real owner
        // source quotes (never model text); the writer refuses user authority
        // without user evidence and agent proposals as confirmed decisions.
        const { PrivateMemoryMutationStore } = await import("../src/private-memory-mutation-store.js");
        const { getDurable } = await import("../src/personal-durable.js");
        const store = new PrivateMemoryMutationStore(db);
        const memoryId = args["durable-id"] !== undefined ? Number(args["durable-id"]) : NaN;
        const expectedRevision = args["expected-revision"] !== undefined ? Number(args["expected-revision"]) : NaN;
        if (!Number.isSafeInteger(memoryId) || !Number.isSafeInteger(expectedRevision)) {
          console.log(JSON.stringify({ ok: false, error: "--durable-id and --expected-revision required" }));
          process.exitCode = 1;
          return;
        }
        const current = getDurable(db, owner, memoryId);
        if (!current) {
          console.log(JSON.stringify({ ok: false, error: "durable memory not found or not owned by caller" }));
          process.exitCode = 1;
          return;
        }
        const content = args["content"] !== undefined ? String(args["content"]) : current.content;
        if (!content.trim()) {
          console.log(JSON.stringify({ ok: false, error: "--content required (or already stored)" }));
          process.exitCode = 1;
          return;
        }
        const authority = (args["authority"] !== undefined ? String(args["authority"]) : current.authority) as
          "user_statement" | "confirmed_decision" | "agent_proposal" | "inference";
        if (!["user_statement", "confirmed_decision", "agent_proposal", "inference"].includes(authority)) {
          console.log(JSON.stringify({ ok: false, error: "--authority must be user_statement|confirmed_decision|agent_proposal|inference" }));
          process.exitCode = 1;
          return;
        }
        const authorityBasis = args["authority-basis"] !== undefined ? String(args["authority-basis"]) : "owner correction via CLI";
        let applicabilityScope: Record<string, unknown> | undefined;
        if (action === "scope") {
          if (args["scope"] === undefined) {
            console.log(JSON.stringify({ ok: false, error: "--scope JSON required for scope restriction" }));
            process.exitCode = 1;
            return;
          }
          try {
            applicabilityScope = JSON.parse(String(args["scope"])) as Record<string, unknown>;
          } catch {
            console.log(JSON.stringify({ ok: false, error: "--scope must be JSON" }));
            process.exitCode = 1;
            return;
          }
        } else if (args["scope"] !== undefined) {
          try {
            applicabilityScope = JSON.parse(String(args["scope"])) as Record<string, unknown>;
          } catch {
            console.log(JSON.stringify({ ok: false, error: "--scope must be JSON" }));
            process.exitCode = 1;
            return;
          }
        }
        const evidenceIds = args["evidence-message-ids"] !== undefined
          ? String(args["evidence-message-ids"]).split(",").map((s) => Number(s.trim())).filter((n) => Number.isSafeInteger(n) && n > 0)
          : [];
        if (evidenceIds.length === 0) {
          console.log(JSON.stringify({ ok: false, error: "--evidence-message-ids (owner source messages) required" }));
          process.exitCode = 1;
          return;
        }
        const evidence: Array<{ kind: string; ref: string; excerpt: string; classification: number }> = [];
        for (const mid of evidenceIds) {
          const msg = db.prepare("SELECT role, content FROM messages WHERE id = ? AND user_id = ?").get(mid, owner) as
            | { role: string; content: string } | undefined;
          if (!msg) {
            console.log(JSON.stringify({ ok: false, error: `evidence message ${mid} not found or not owned by caller` }));
            process.exitCode = 1;
            return;
          }
          evidence.push({
            kind: msg.role === "user" ? "user_message" : "agent_message",
            ref: `messages:${mid}`,
            excerpt: msg.content.slice(0, 500),
            classification: 1,
          });
        }
        try {
          const result = store.supersedePersonalDurable({
            userId: owner, memoryId, expectedRevision, content, authority, authorityBasis,
            ...(applicabilityScope !== undefined ? { applicabilityScope } : {}),
            evidence, actorId: `cli:personal:${owner}`,
          });
          await notifyRecallVectorDaemon(memoryDir);
          console.log(JSON.stringify({ ok: true, result }));
        } catch (err) {
          console.log(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
          process.exitCode = 1;
        }
        return;
      }
      if (action === "close") {
        const { PrivateMemoryMutationStore } = await import("../src/private-memory-mutation-store.js");
        const { getDurable } = await import("../src/personal-durable.js");
        const store = new PrivateMemoryMutationStore(db);
        const memoryId = args["durable-id"] !== undefined ? Number(args["durable-id"]) : NaN;
        const expectedRevision = args["expected-revision"] !== undefined ? Number(args["expected-revision"]) : undefined;
        if (!Number.isSafeInteger(memoryId)) {
          console.log(JSON.stringify({ ok: false, error: "--durable-id required" }));
          process.exitCode = 1;
          return;
        }
        const current = getDurable(db, owner, memoryId);
        if (!current) {
          console.log(JSON.stringify({ ok: false, error: "durable memory not found or not owned by caller" }));
          process.exitCode = 1;
          return;
        }
        const evidenceIds = args["evidence-message-ids"] !== undefined
          ? String(args["evidence-message-ids"]).split(",").map((s) => Number(s.trim())).filter((n) => Number.isSafeInteger(n) && n > 0)
          : [];
        const evidence: Array<{ kind: string; ref: string; excerpt: string; classification: number }> = [];
        for (const mid of evidenceIds) {
          const msg = db.prepare("SELECT role, content FROM messages WHERE id = ? AND user_id = ?").get(mid, owner) as
            | { role: string; content: string } | undefined;
          if (!msg) {
            console.log(JSON.stringify({ ok: false, error: `evidence message ${mid} not found or not owned by caller` }));
            process.exitCode = 1;
            return;
          }
          evidence.push({
            kind: msg.role === "user" ? "user_message" : "agent_message",
            ref: `messages:${mid}`,
            excerpt: msg.content.slice(0, 500),
            classification: 1,
          });
        }
        const outcome = args["outcome"] !== undefined ? String(args["outcome"]).trim() : "";
        if (outcome && !evidence.some((entry) => entry.kind === "user_message")) {
          console.log(JSON.stringify({ ok: false, error: "--outcome requires a user evidence message" }));
          process.exitCode = 1;
          return;
        }
        try {
          const result = store.closePersonalDurable({
            userId: owner,
            memoryId,
            ...(expectedRevision !== undefined ? { expectedRevision } : {}),
            actorId: `cli:personal:${owner}`,
          });
          if (outcome) {
            store.storePersonalDurable({
              userId: owner,
              memoryType: "event",
              content: outcome,
              authority: "user_statement",
              authorityBasis: `owner CLI close of durable ${memoryId}`,
              applicabilityScope: JSON.parse(current.applicability_scope) as Record<string, unknown>,
              evidence,
              classification: current.classification,
              ...(current.topic ? { topic: current.topic } : {}),
              actorId: `cli:personal:${owner}`,
            });
          }
          console.log(JSON.stringify({ ok: true, result }));
        } catch (err) {
          console.log(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
          process.exitCode = 1;
        }
        return;
      }
      if (action === "forget") {        const { PrivateMemoryMutationStore } = await import("../src/private-memory-mutation-store.js");
        const store = new PrivateMemoryMutationStore(db);
        const targets: Array<{ kind: "durable"; id: number } | { kind: "episode"; id: number } | { kind: "raw"; messageIds: number[] }> = [];
        if (args["durable-id"] !== undefined) targets.push({ kind: "durable", id: Number(args["durable-id"]) });
        if (args["episode-id"] !== undefined) targets.push({ kind: "episode", id: Number(args["episode-id"]) });
        if (args["message-ids"] !== undefined) {
          const ids = String(args["message-ids"]).split(",").map((s) => Number(s.trim())).filter((n) => Number.isSafeInteger(n) && n > 0);
          if (ids.length > 0) targets.push({ kind: "raw", messageIds: ids });
        }
        if (targets.length === 0) {
          console.log(JSON.stringify({ ok: false, error: "--durable-id, --episode-id or --message-ids required" }));
          process.exitCode = 1;
          return;
        }
        const result = store.forgetPersonal({ owner, targets: targets as never, memoryDir, actorId: `cli:personal:${owner}` });
        console.log(JSON.stringify({ ok: true, result }));
        return;
      }
      if (action === "projection-inspect" || action === "projection-build" || action === "projection-vectors") {
        // Projection maintenance targets the canonical manifest primary only.
        // A conflicting --user-id/env never redefines it; an absent manifest
        // fails closed rather than guessing an owner.
        const { resolveOwnerSnapshot } = await import("../src/user-utils.js");
        let primaryOwner: string;
        try {
          primaryOwner = resolveOwnerSnapshot(abmindHome());
        } catch (err) {
          console.log(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
          process.exitCode = 1;
          return;
        }
        if (args["user-id"] !== undefined && String(args["user-id"]) !== primaryOwner) {
          console.log(JSON.stringify({ ok: false, error: `--user-id must be the installation primary (${primaryOwner})` }));
          process.exitCode = 1;
          return;
        }
        if (action === "projection-inspect") {
          const { inspectRecallProjection } = await import("../src/recall-projection-build.js");
          console.log(JSON.stringify({ ok: true, plan: inspectRecallProjection(db, primaryOwner) }));
          return;
        }
        if (action === "projection-build") {
          const { buildRecallProjection } = await import("../src/recall-projection-build.js");
          const backupPath = args["backup"] !== undefined ? String(args["backup"]) : undefined;
          if (!backupPath) {
            console.log(JSON.stringify({ ok: false, error: "--backup <verified-backup> required" }));
            process.exitCode = 1;
            return;
          }
          if (!verifyBackupFile(backupPath)) {
            console.log(JSON.stringify({ ok: false, error: "backup verification failed — create and verify one first" }));
            process.exitCode = 1;
            return;
          }
          const result = buildRecallProjection(db, primaryOwner, { verifiedBackup: true });
          if (result.ok) await notifyRecallVectorDaemon(memoryDir);
          console.log(JSON.stringify({ ok: true, result }));
          return;
        }
        // Derived-only backfill: computes missing serving-generation doc
        // vectors and CAS-publishes them. No backup gate (rebuildable), but
        // the personal route must be ready.
        const { backfillRecallVectors } = await import("../src/recall-projection-build.js");
        const { loadEmbedConfig, embedText } = await import("../src/ollama-embed.js");
        const config = loadEmbedConfig();
        console.log(JSON.stringify({
          ok: true,
          result: await backfillRecallVectors(db, primaryOwner, (text) => embedText(config, text)),
        }));
        return;
      }
      console.log(JSON.stringify({ ok: false, error: `unknown --action: ${action}` }));
      process.exitCode = 1;
    } finally {
      try {
        db.close();
      } catch { /* ignore */ }
      void memoryDir;
      void abmindHome;
    }
  },
});
