/**
 * #1974 acceptance — English topic profiles through production settlement.
 *
 * Every scenario runs the real sleep composition and abmind DB through the
 * shared sleep harness. The only external boundary is a deterministic local
 * HTTP endpoint for the Ollama /api/embed shape.
 */

import { afterAll, describe, it, expect } from "vitest";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { getMemoryDb } from "../memory-manager.js";
import { runSleepCycle } from "./orchestrator.js";
import { runNativeApply } from "./native.js";
import { cannedQuietFencedResponses, setupTestEnv, type TestEnv } from "./test-harness.js";
import { readReceipts } from "./receipts.js";
import type { SleepRunOptions } from "./contracts.js";

const TOPIC_DIMENSIONS = 8;
const [CODING, FINANCE, HEALTH, SECURITY, PERSONAL, MEMORY, WORK, NONE] = [0, 1, 2, 3, 4, 5, 6, 7];
const PROFILE_AXIS: Record<string, number> = {
  Programming: CODING,
  Money: FINANCE,
  "Physical and mental health": HEALTH,
  "Computer and personal security": SECURITY,
  "Personal life and relationships": PERSONAL,
  "Memory and knowledge management": MEMORY,
  "Work and career": WORK,
};

function axis(index: number): number[] {
  const vector = new Array<number>(TOPIC_DIMENSIONS).fill(0);
  vector[index] = 1;
  return vector;
}

/** Deterministic embeddings: paraphrase and ambiguity are explicit fixtures. */
function vectorFor(text: string): number[] {
  for (const [prefix, index] of Object.entries(PROFILE_AXIS)) {
    if (text.startsWith(prefix)) return axis(index);
  }
  if (/loop returns|stale data|fix the bug/i.test(text)) return axis(CODING);
  if (/salary|budget for the trip/i.test(text)) return axis(FINANCE);
  if (/doctor|medication/i.test(text)) return axis(HEALTH);
  if (/password|API token/i.test(text)) return axis(SECURITY);
  if (/sister is visiting/i.test(text)) return axis(PERSONAL);
  if (/forgetting where i saved/i.test(text)) return axis(MEMORY);
  if (/project deadline|new colleagues/i.test(text)) return axis(WORK);
  // Close competing coding/work profiles: a challenger below the switch margin.
  if (/project budget for the code review/i.test(text)) {
    const vector = new Array<number>(TOPIC_DIMENSIONS).fill(0);
    vector[CODING] = 0.5;
    vector[WORK] = 0.55;
    return vector;
  }
  return axis(NONE);
}

interface EmbeddingFixture {
  url: string;
  texts: string[][];
  mode: "ok" | "fail" | "fail-late" | "bad-exchange-dimensions" | "hang";
  close: () => Promise<void>;
  waitForRequest: () => Promise<void>;
  reset: () => void;
}

const fixtures: EmbeddingFixture[] = [];

async function createEmbeddingFixture(): Promise<EmbeddingFixture> {
  const texts: string[][] = [];
  let mode: EmbeddingFixture["mode"] = "ok";
  const requestWaiters: Array<() => void> = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let raw = "";
    request.setEncoding("utf-8");
    request.on("data", (chunk: string) => { raw += chunk; });
    request.on("end", () => {
      if (!request.url?.startsWith("/api/embed")) {
        // Provider health checks probe /api/tags; they are not embedding work.
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ models: [{ name: "nomic-embed-text" }] }));
        return;
      }
      let input: string[] = [];
      try {
        const body = JSON.parse(raw) as { input?: unknown };
        input = Array.isArray(body.input) ? body.input.filter((value): value is string => typeof value === "string") : [];
      } catch { /* malformed fixture input fails the request below */ }
      texts.push(input);
      while (requestWaiters.length > 0) requestWaiters.shift()!();
      if (mode === "hang") return;
      if (mode === "fail" || (mode === "fail-late" && texts.length === 3)) {
        response.writeHead(500).end("fixture failure");
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      const embeddings = input.map(text => {
        const vector = vectorFor(text);
        return mode === "bad-exchange-dimensions" && texts.length > 1 ? vector.slice(0, -1) : vector;
      });
      response.end(JSON.stringify({ embeddings }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const fixture: EmbeddingFixture = {
    url: `http://127.0.0.1:${address.port}`,
    texts,
    get mode() { return mode; },
    set mode(value) { mode = value; },
    close: () => new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve())),
    waitForRequest: () => new Promise<void>((resolve) => {
      if (texts.length > 0) { resolve(); return; }
      requestWaiters.push(resolve);
    }),
    reset: () => { texts.length = 0; },
  };
  fixtures.push(fixture);
  return fixture;
}

afterAll(async () => {
  await Promise.all(fixtures.map((fixture) => fixture.close()));
});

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

function canned(env: TestEnv): void {
  env.runtime.setDefault("ok");
  env.runtime.setResponse("Update the summary incorporating", "- user asked about X\n- decision Y made\n- a second durable fact worth remembering across sessions");
  env.runtime.setResponse("store a memory using abmind store", "2 memories stored");
  env.runtime.setBuilder("PROPOSAL-EXTRACTION-V1", (prompt) => {
    const ids = [...prompt.matchAll(/\[src=(\d+)\]/g)]
      .map((match) => parseInt(match[1]!, 10))
      .filter((id) => Number.isSafeInteger(id));
    return ids.map((id) => `PROPOSE_STORE emotion=0 srcmsg=${id} type=fact text="seeded fact from src ${id}"`).join("\n");
  });
  cannedQuietFencedResponses(env.runtime);
  env.runtime.setResponse("Mark small talk", "[]");
}

function seedExchange(
  db: Database.Database,
  sessionId: string,
  userTs: number,
  userText: string,
  assistantText: string,
): { userId: number; assistantId: number } {
  const insert = db.prepare(
    "INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)",
  );
  const userId = Number(insert.run("master", sessionId, "user", userText, userTs).lastInsertRowid);
  const assistantId = Number(insert.run("master", sessionId, "assistant", assistantText, userTs + 500).lastInsertRowid);
  return { userId, assistantId };
}

function episodes(db: Database.Database): Array<{ id: number; topic: string; source_message_ids: string }> {
  return db.prepare("SELECT id, topic, source_message_ids FROM short_term_memories ORDER BY id").all() as Array<{
    id: number;
    topic: string;
    source_message_ids: string;
  }>;
}

function setWatermark(db: Database.Database, ts: number): void {
  db.prepare(
    "INSERT INTO extraction_watermarks (user_id, last_processed_timestamp) VALUES ('master', ?) ON CONFLICT(user_id) DO UPDATE SET last_processed_timestamp = excluded.last_processed_timestamp",
  ).run(ts);
}

function watermark(db: Database.Database): number {
  const row = db.prepare("SELECT last_processed_timestamp AS ts FROM extraction_watermarks WHERE user_id = 'master'").get() as { ts: number } | undefined;
  return row?.ts ?? 0;
}

/** The sleep snapshot derives "since last sleep" from the newest audit file
 *  name. Replace it so a frozen-clock second run covers the intended range. */
function setLastSleepAudit(env: TestEnv, ts: number): void {
  for (const file of readdirSync(env.sleepDir)) {
    if (/^sleep_\d{8}_\d{4,6}\.md$/.test(file)) unlinkSync(join(env.sleepDir, file));
  }
  const date = new Date(ts);
  const pad = (value: number): string => String(value).padStart(2, "0");
  const name = `sleep_${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.md`;
  writeFileSync(join(env.sleepDir, name), "# Sleep Audit Log\n\n## Fixture boundary\n");
}

describe("#1974 A1/A7: stepped paraphrases, filler, close competitor and switch", () => {
  it("labels both paths and replay creates no duplicate episodes", async () => {
    const fixture = await createEmbeddingFixture();
    const env = await setupTestEnv({ seedMessages: 0, embeddingEnabled: true, embeddingUrl: fixture.url });
    canned(env);
    try {
      const db = getMemoryDb(env.memory)!;
      const t0 = env.now - 10 * 60_000;
      seedExchange(db, "master:telegram", t0, "the loop returns the same item on every pass", "that is a caching bug");
      seedExchange(db, "master:telegram", t0 + 60_000, "hmm okay then", "noted");
      seedExchange(db, "master:telegram", t0 + 120_000, "the project budget for the code review", "both matter");
      seedExchange(db, "master:telegram", t0 + 180_000, "the function keeps returning stale data", "same root cause");
      seedExchange(db, "master:telegram", t0 + 240_000, "my salary came in higher this month", "good news");

      const result = await runSleepCycle(baseOpts(env));
      expect(result.status).toBe("completed");
      const created = episodes(db);
      expect(created.map((episode) => episode.topic)).toEqual(["coding", "finance"]);
      expect(JSON.parse(created[0]!.source_message_ids)).toHaveLength(8);
      expect(JSON.parse(created[1]!.source_message_ids)).toHaveLength(2);

      // A7: replay over the same window groups nothing new.
      setWatermark(db, 0);
      const replay = await runSleepCycle(baseOpts(env, { fresh: true }));
      expect(replay.status).toBe("completed");
      expect(episodes(db)).toEqual(created);
    } finally {
      env.cleanup();
    }
  }, 60_000);

  it("native settlement promotes a proposal backed by a healthy episode and receipts a poison group", async () => {
    const fixture = await createEmbeddingFixture();
    const env = await setupTestEnv({ seedMessages: 0, embeddingEnabled: true, embeddingUrl: fixture.url });
    try {
      const db = getMemoryDb(env.memory)!;
      const now = Date.now();
      const healthy = seedExchange(db, "master:telegram", now - 120_000, "the loop returns the same item on every pass", "that is a caching bug");
      const poisonUser = Number(db.prepare(
        "INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)",
      ).run("master", "master:telegram", "user", "[image]", now - 60_000).lastInsertRowid);
      db.prepare(
        "INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)",
      ).run("master", "master:telegram", "assistant", "", now - 59_500);

      const file = join(mkdtempSync(join(tmpdir(), "native-1974-")), "native.json");
      writeFileSync(file, JSON.stringify({
        daily: "A coding discussion and one unreadable reply.",
        memories: [{ content_en: "the loop returns the same item on every pass", memory_type: "fact" }],
        coverage: { throughTs: now - 59_500, messageCount: 4, scopes: ["A"] },
      }));
      const result = await runNativeApply({ filePath: file, memoryConfig: env.memoryConfig, dryRun: false });
      expect(result.ok).toBe(true);
      expect(result.memoriesStored).toBe(1);
      const receiptDir = join(env.memoryDir, "sleep", "receipts");
      const allReceipts = readdirSync(receiptDir)
        .flatMap((name) => readReceipts(env.memoryDir, name.replace(/^receipts-|\.jsonl$/g, "")));
      expect(allReceipts.some((receipt) => receipt.op === "group" && receipt.disposition === "rejected" && (receipt.evidence ?? "").includes(String(poisonUser)))).toBe(true);
      // The raw poison source and its empty assistant row stay retained.
      expect(db.prepare("SELECT COUNT(*) AS c FROM messages WHERE id IN (?, ?)").get(poisonUser, poisonUser + 1)).toEqual({ c: 2 });
      expect(healthy.userId).toBeGreaterThan(0);
    } finally {
      env.cleanup();
    }
  }, 60_000);
});

describe("#1974 A2: seeding across the stepped cutoff", () => {
  it("a filler after the 200-exchange cutoff inherits the previous episode topic", async () => {
    const fixture = await createEmbeddingFixture();
    const env = await setupTestEnv({ seedMessages: 0, embeddingEnabled: true, embeddingUrl: fixture.url });
    canned(env);
    try {
      const db = getMemoryDb(env.memory)!;
      const total = 201;
      const baseTs = env.now - (total + 10) * 60_000;
      const userIds: number[] = [];
      for (let i = 0; i < total; i++) {
        const exchange = seedExchange(
          db, "master:telegram", baseTs + i * 60_000,
          i === total - 1 ? "hmm okay then" : `the loop returns the same item on every pass number ${i}`,
          `reply ${i}`,
        );
        userIds.push(exchange.userId);
        // Keep the backlog below the watermark: the cutoff filler is the only
        // new exchange extraction must process; grouping still catches up.
        if (i === total - 2) setWatermark(db, baseTs + i * 60_000 + 500);
      }

      const first = await runSleepCycle(baseOpts(env));
      expect(first.status).toBe("completed");
      expect(first.report).toMatch(/1 ungrouped exchange\(s\) waiting/);
      const afterFirst = episodes(db);
      expect(afterFirst).toHaveLength(1);
      expect(afterFirst[0]!.topic).toBe("coding");

      // The harness clock is historical; set the audit boundary so the second
      // run's daily summary covers only the fresh authorizing turn. The filler
      // sits below the watermark and is grouped as catch-up history.
      setLastSleepAudit(env, baseTs + (total - 2) * 60_000 + 500);
      const later = env.now + 2 * 60 * 60_000;
      seedExchange(db, "master:telegram", later - 60_000, "the loop returns stale data again", "noted");
      const second = await runSleepCycle(baseOpts(env, { fresh: true, mode: "manual", now: () => later }));
      expect(second.status).toBe("completed");
      const afterSecond = episodes(db);
      expect(afterSecond.length).toBeGreaterThanOrEqual(2);
      const fillerEpisode = afterSecond.find((episode) => JSON.parse(episode.source_message_ids).includes(userIds[total - 1]));
      expect(fillerEpisode?.topic).toBe("coding");
    } finally {
      env.cleanup();
    }
  }, 180_000);
});

describe("#1974 A3/A4: disabled and text-less passes stay provider-free", () => {
  it("a disabled install groups under general with zero requests even when a provider exists", async () => {
    const fixture = await createEmbeddingFixture();
    const env = await setupTestEnv({ seedMessages: 0, embeddingEnabled: false, embeddingUrl: fixture.url });
    canned(env);
    try {
      expect(env.memory.getEmbeddingProvider()).not.toBeNull();
      const db = getMemoryDb(env.memory)!;
      const t0 = env.now - 5 * 60_000;
      seedExchange(db, "master:telegram", t0, "the loop returns the same item on every pass", "noted");
      seedExchange(db, "master:telegram", t0 + 60_000, "my salary came in higher this month", "noted");
      const result = await runSleepCycle(baseOpts(env));
      expect(result.status).toBe("completed");
      expect(episodes(db).map((episode) => episode.topic)).toEqual(["general"]);
      expect(fixture.texts).toHaveLength(0);
    } finally {
      env.cleanup();
    }
  }, 60_000);

  it("skips attachment-only text, rejects a sourceless group, and requests nothing when no turn is embeddable", async () => {
    const fixture = await createEmbeddingFixture();
    const env = await setupTestEnv({ seedMessages: 0, embeddingEnabled: true, embeddingUrl: fixture.url });
    canned(env);
    try {
      const db = getMemoryDb(env.memory)!;
      const t0 = env.now - 10 * 60_000;
      const healthy = seedExchange(db, "master:telegram", t0, "the loop returns the same item on every pass", "noted");
      const poison = seedExchange(db, "master:telegram", t0 + 30_000, "", "unreadable source");
      seedExchange(db, "master:telegram", t0 + 60_000, "[image]", "noted");
      // The poison turn is between healthy turns sharing one topic. Keep it
      // below the watermark so the test exercises the grouping path.
      setWatermark(db, t0 + 30_500);
      seedExchange(db, "master:telegram", t0 + 120_000, "fix the bug in the parser", "will do");
      const result = await runSleepCycle(baseOpts(env));
      expect(result.status).toBe("completed");
      const requested = fixture.texts.flat();
      expect(requested.every((text) => text.trim().length > 0)).toBe(true);
      expect(requested).not.toContain("[image]");
      const created = episodes(db);
      const coding = created.find(episode => episode.topic === "coding");
      expect(JSON.parse(coding?.source_message_ids ?? "[]")).toContain(healthy.userId);
      expect(JSON.parse(coding?.source_message_ids ?? "[]")).not.toContain(poison.userId);
      expect(readReceipts(env.memoryDir, result.runId).some((receipt) => receipt.op === "group" && receipt.disposition === "rejected")).toBe(true);
      expect(watermark(db)).toBeGreaterThan(0);

      // A fresh pass whose only turn is attachment-only makes no request.
      const second = await setupTestEnv({ seedMessages: 0, embeddingEnabled: true, embeddingUrl: fixture.url });
      canned(second);
      try {
        fixture.reset();
        const secondDb = getMemoryDb(second.memory)!;
        seedExchange(secondDb, "master:telegram", second.now - 60_000, "[image]", "noted");
        const empty = await runSleepCycle(baseOpts(second));
        expect(empty.status).toBe("completed");
        expect(episodes(secondDb).map((episode) => episode.topic)).toEqual(["general"]);
        expect(fixture.texts).toHaveLength(0);
      } finally {
        second.cleanup();
      }
    } finally {
      env.cleanup();
    }
  }, 90_000);
});

describe("#1974 A5/A6: failures hold, recovery groups once, cancellation aborts in flight", () => {
  it("native returns a settlement failure and holds the watermark when labeling fails", async () => {
    const fixture = await createEmbeddingFixture();
    const env = await setupTestEnv({ seedMessages: 0, embeddingEnabled: true, embeddingUrl: fixture.url });
    try {
      const db = getMemoryDb(env.memory)!;
      const now = Date.now();
      seedExchange(db, "master:telegram", now - 120_000, "the loop returns the same item on every pass", "noted");
      fixture.mode = "fail";
      const file = join(mkdtempSync(join(tmpdir(), "native-1974-fail-")), "native.json");
      writeFileSync(file, JSON.stringify({
        daily: "A failed labeling pass.",
        memories: [{ content_en: "the loop returns the same item on every pass", memory_type: "fact" }],
        coverage: { throughTs: now - 119_500, messageCount: 2, scopes: ["A"] },
      }));
      const result = await runNativeApply({ filePath: file, memoryConfig: env.memoryConfig, dryRun: false });
      expect(result.ok).toBe(false);
      expect(result.error).toContain("Native settlement failed");
      expect(episodes(db)).toHaveLength(0);
      expect(watermark(db)).toBe(0);
    } finally {
      env.cleanup();
    }
  }, 60_000);

  it.each(["fail", "fail-late", "bad-exchange-dimensions"] as const)("holds on %s and groups once on recovery", async mode => {
    const fixture = await createEmbeddingFixture();
    const env = await setupTestEnv({ seedMessages: 0, embeddingEnabled: true, embeddingUrl: fixture.url });
    canned(env);
    try {
      const db = getMemoryDb(env.memory)!;
      const t0 = env.now - 10 * 60_000;
      for (let i = 0; i < 17; i++) {
        seedExchange(db, "master:telegram", t0 + i * 1_000, `the loop returns item ${i} on every pass`, `reply ${i}`);
      }
      fixture.mode = mode;
      const failed = await runSleepCycle(baseOpts(env));
      expect(failed.status).toBe("completed");
      expect(failed.watermarkAdvanced).toBe(false);
      expect(failed.report).toContain("episode grouping held");
      expect(episodes(db)).toHaveLength(0);
      expect(watermark(db)).toBe(0);
      expect(fixture.texts).toHaveLength(mode === "fail" ? 1 : 3);

      fixture.mode = "ok";
      const recovered = await runSleepCycle(baseOpts(env, { fresh: true }));
      expect(recovered.status).toBe("completed");
      expect(episodes(db)).toHaveLength(1);
      expect(episodes(db)[0]!.topic).toBe("coding");
      expect(JSON.parse(episodes(db)[0]!.source_message_ids)).toHaveLength(34);
    } finally {
      env.cleanup();
    }
  }, 60_000);

  it("cancels a pending embedding request and excludes a second run while labels are pending", async () => {
    const fixture = await createEmbeddingFixture();
    const env = await setupTestEnv({ seedMessages: 0, embeddingEnabled: true, embeddingUrl: fixture.url });
    canned(env);
    try {
      const db = getMemoryDb(env.memory)!;
      const t0 = env.now - 10 * 60_000;
      seedExchange(db, "master:telegram", t0, "the loop returns the same item on every pass", "noted");
      fixture.mode = "hang";
      const caller = new AbortController();
      const firstPromise = runSleepCycle(baseOpts(env, { signal: caller.signal }));
      await fixture.waitForRequest();
      const second = await runSleepCycle(baseOpts(env, { memoryManager: env.memory }));
      expect(second.status).toBe("already_running");
      caller.abort();
      const first = await firstPromise;
      expect(first.status).toBe("cancelled");
      expect(first.watermarkAdvanced).toBe(false);
      expect(episodes(db)).toHaveLength(0);
      expect(watermark(db)).toBe(0);
    } finally {
      env.cleanup();
    }
  }, 60_000);
});

describe("#1974 A7: message hints", () => {
  it("writes NULL hints on new rows while preserving historical values and protocol hint input", () => {
    const envPromise = setupTestEnv({ seedMessages: 0, embeddingEnabled: false });
    return envPromise.then((env) => {
      try {
        const db = getMemoryDb(env.memory)!;
        const id = env.memory.recordMessage({
          userId: "master", sessionId: "master:telegram", role: "user", content: "hello there",
          timestamp: env.now - 1000, typeHint: "Q", topicHint: "coding", emotionHint: "joy",
        } as Parameters<typeof env.memory.recordMessage>[0]);
        expect(db.prepare("SELECT type_hint, topic_hint, emotion_hint FROM messages WHERE id = ?").get(id)).toEqual({
          type_hint: null, topic_hint: null, emotion_hint: null,
        });
        db.prepare(
          "INSERT INTO messages (user_id, session_id, role, content, timestamp, type_hint, topic_hint, emotion_hint) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        ).run("master", "master:telegram", "user", "historical row", env.now - 2000, "D", "work", "joy");
        const before = db.prepare("SELECT type_hint, topic_hint, emotion_hint FROM messages WHERE content = 'historical row'").get();
        expect(before).toEqual({ type_hint: "D", topic_hint: "work", emotion_hint: "joy" });
      } finally {
        env.cleanup();
      }
    });
  });
});
