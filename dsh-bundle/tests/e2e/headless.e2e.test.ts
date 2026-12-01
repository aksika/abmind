/**
 * #1952 acceptance: headless dsh with the bundle against a real abmind
 * daemon. Run with `npm run test:e2e` after building abmind and the bundle.
 */

/*
 * TEST DEFICIENCY (2026-11-30):
 * Missing: IM direct versus group classification through the real dsh IM
 * service; remote transport (secret_exec not offered, no sleep served); a
 * maintenance completion overrunning its deadline; dsh exiting mid-run.
 * Reason deferred: the IM service needs a platform adapter and a remote run
 * needs a signed WSS listener, neither available headless; deadlines are the
 * daemon's step timeouts (minutes).
 * Future verification: classification and tool visibility are unit-tested on
 * the IM service's record shape (src/session-policy.test.ts); serveSleep's
 * remote refusal and deadline handling are covered by abmind's serve-sleep
 * tests, and resuming an interrupted run on the next standing lease by its
 * sleep-scheduling tests; check an IM direct and a group chat by hand with a
 * test bot, and run the epic's final E2E over a remote profile.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleMemoryStoreTool } from "abmind";
import type { AbmindClient, ExecutionIdentity } from "abmind";
import { E2EEnvironment, ownerRequests, PRINCIPAL, seenTexts } from "./harness.js";
import type { DshRun, ModelRequest } from "./harness.js";

const SOUL = "E2E-SOUL: you are the owner's steady helper.";
const PROFILE = "E2E-PROFILE: the owner lives by the sea.";
const FACTS = "E2E-FACT: the owner's dog is called Pixel.";
const NOTES = "E2E-NOTES: answer briefly.";
const FAVORITE = "The owner's favorite color is teal.";
const SECRET = "e2e-secret-4f1c9b";

const START = "[ABMIND MEMORY - context";
const RECALL = "[MEMORY CONTEXT]";
const REFRESH = "[ABMIND MEMORY REFRESH]";
const REPORT = "[ABMIND SLEEP REPORT]";

let env: E2EEnvironment;
let client: AbmindClient;
let suiteStart = 0;

function identity(): ExecutionIdentity {
  return {
    principalId: PRINCIPAL,
    conversationId: "e2e-seed",
    executionId: `e2e-seed-${Date.now()}`,
    host: "e2e",
    origin: "main",
    automaticWriteOwner: PRINCIPAL,
  };
}

function startBlocks(request: ModelRequest): string[] {
  return request.messages.map(message => message.text).filter(text => text.startsWith(START));
}

function ownerIndex(request: ModelRequest): number {
  return request.messages.findIndex(message => message.role === "user" && message.text === request.task);
}

async function conversation(): Promise<{ role: string; content: string }[]> {
  return client.privateMemory.getRecentConversation({ userId: PRINCIPAL, since: suiteStart, limit: 200 });
}

function expectSucceeded(run: DshRun): void {
  expect(run.code, run.stderr.slice(-2000)).toBe(0);
}

beforeAll(async () => {
  suiteStart = Date.now() - 1_000;
  env = new E2EEnvironment();
  await env.initHome({ "SOUL.md": SOUL, "user_profile.md": PROFILE, "core_facts.md": FACTS, "agent_notes.md": NOTES });
  await env.startDaemon();
  await env.activateRecallProjection();
  client = await env.client();
  for (const input of [
    { text: FAVORITE, memoryType: "preference" },
    { text: SECRET, memoryType: "secret", classification: 3, sealedLabel: "e2e token" },
  ]) {
    const stored = await handleMemoryStoreTool(input, { client, identity: identity() });
    expect(stored.ok, JSON.stringify(stored)).toBe(true);
  }
}, 240_000);

afterAll(async () => {
  await client?.close();
  await env?.dispose(process.env["ABMIND_E2E_KEEP"] === "1");
}, 60_000);

describe("dsh bundle, headless, real daemon", () => {
  let first: DshRun;

  it("places the persona and session start, recalls per turn and captures each owner turn once", async () => {
    const task = "E2E first turn: which color do I like best?";
    first = await env.dsh(task, { followups: ["E2E qqzx vvkj"] });
    expectSucceeded(first);
    const [opening, second] = ownerRequests(first);
    expect(opening).toBeDefined();
    expect(opening!.system).toContain(SOUL);
    const blocks = startBlocks(opening!);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toContain(PROFILE);
    expect(blocks[0]).toContain(FACTS);
    // Recall sits right before the owner text, which reaches the model verbatim.
    const at = ownerIndex(opening!);
    expect(at).toBeGreaterThan(0);
    expect(opening!.messages[at - 1]!.text.startsWith(RECALL)).toBe(true);
    expect(opening!.messages[at - 1]!.text).toContain("teal");
    // A prompt with nothing to recall places nothing; the start blocks stay single.
    expect(second!.task).toBe("E2E qqzx vvkj");
    expect(second!.messages[ownerIndex(second!) - 1]?.text.startsWith(RECALL)).toBe(false);
    expect(startBlocks(second!)).toHaveLength(1);

    const captured = await conversation();
    expect(captured.filter(row => row.role === "user" && row.content === task)).toHaveLength(1);
    expect(captured.filter(row => row.role === "user" && row.content === "E2E qqzx vvkj")).toHaveLength(1);
    expect(captured.some(row => row.role === "assistant" && row.content === "OWNER_REPLY")).toBe(true);
    for (const row of captured) {
      expect(row.content).not.toContain("[ABMIND");
      expect(row.content).not.toContain(RECALL);
      expect(row.content).not.toContain("<system-reminder>");
    }
  }, 180_000);

  it("resume adds no second start block and re-captures nothing", async () => {
    const resumed = await env.dsh("E2E resumed turn", { sessionId: first.sessionId });
    expectSucceeded(resumed);
    const [opening] = ownerRequests(resumed);
    expect(startBlocks(opening!)).toHaveLength(1);
    expect(opening!.system).toContain(SOUL);
    const captured = await conversation();
    expect(captured.filter(row => row.role === "user" && row.content === "E2E resumed turn")).toHaveLength(1);
    expect(captured.filter(row => row.role === "user" && row.content.startsWith("E2E first turn"))).toHaveLength(1);
  }, 180_000);

  it("explicit tools: store receipt, recall packet, and a sealed secret that never surfaces", async () => {
    const run = await env.dsh("E2E STORE_THIS", { followups: ["E2E RECALL_THIS", "E2E SECRET_THIS"] });
    expectSucceeded(run);
    const results = run.events.filter(event => event["type"] === "tool_result").map(event => JSON.stringify(event));
    expect(results.some(result => result.includes("memory_store") || result.includes("stored") || result.includes("memoryId"))).toBe(true);
    expect(results.some(result => result.includes("teal"))).toBe(true);
    // The command ran with the value in its environment; every surface shows the mask.
    expect(results.some(result => result.includes("secret=[abmind sealed secret]"))).toBe(true);
    const surfaces = [run.stdout, run.stderr, JSON.stringify(run.requests), env.sessionLogs()];
    for (const surface of surfaces) expect(surface).not.toContain(SECRET);
  }, 180_000);

  it("after a compaction the start blocks are placed again and the persona stays", async () => {
    const run = await env.dsh("E2E BIG_USAGE before compaction", { followups: ["E2E after compaction"] });
    expectSucceeded(run);
    const summaries = run.requests.filter(request => !request.task.startsWith("E2E"));
    expect(summaries.length, "a compaction summary request").toBeGreaterThan(0);
    const after = ownerRequests(run).find(request => request.task === "E2E after compaction");
    expect(after).toBeDefined();
    expect(after!.system).toContain(SOUL);
    expect(startBlocks(after!)).toHaveLength(1);
    expect(after!.messages.some(message => message.text === "E2E BIG_USAGE before compaction")).toBe(false);
  }, 180_000);

  it("a subagent sees only memory_recall, gets no memory context and is not captured", async () => {
    const run = await env.dsh("E2E SUBAGENT_THIS");
    expectSucceeded(run);
    const child = run.requests.filter(request => request.task.includes("Say SUBAGENT_REPLY and nothing else"));
    expect(child.length).toBeGreaterThan(0);
    for (const request of child) {
      expect(request.tools).toContain("memory_recall");
      for (const hidden of ["memory_store", "secret_find", "secret_exec"]) expect(request.tools).not.toContain(hidden);
      expect(request.system).not.toContain(SOUL);
      expect(request.messages.some(message => message.text.startsWith("[ABMIND") || message.text.startsWith(RECALL))).toBe(false);
    }
    const captured = await conversation();
    expect(captured.some(row => row.content.includes("SUBAGENT_REPLY"))).toBe(false);
  }, 180_000);

  it("MEMORY_TEST places no memory-derived text", async () => {
    await env.stopDaemon();
    await env.startDaemon({ MEMORY_TEST: "on" });
    try {
      const run = await env.dsh("E2E memory test: which color do I like best?");
      expectSucceeded(run);
      const texts = [ownerRequests(run)[0]!.system, ...seenTexts(run)].join("\n");
      for (const derived of [SOUL, PROFILE, FACTS, NOTES, "teal"]) expect(texts).not.toContain(derived);
    } finally {
      await env.stopDaemon();
      await env.startDaemon();
    }
  }, 180_000);

  let sleepRun = "";

  it("sleep runs through the hidden maintenance session; the report and refresh reach the open session once", async () => {
    const run = await env.dsh("E2E WAIT:sleep before sleep: which color do I like best?", {
      sleep: true,
      followups: ["E2E after sleep", "E2E once more"],
      timeoutMs: 300_000,
      during: async sync => {
        // The bundle holds the lease from startup; a fresh home is due at once.
        await sync.called("sleep");
        sleepRun = await finishedRun(null);
        await sync.called("report");
        sync.go("sleep");
      },
    });
    expectSucceeded(run);
    const status = await client.sleep.status();
    expect(status.last?.runId).toBe(sleepRun);
    expect(["completed", "partial"]).toContain(status.last?.status);

    // Every completion ran on the maintenance session under its step policy.
    const maintenance = run.requests.filter(request => !request.task.startsWith("E2E") && !request.task.includes("compaction engine"));
    expect(maintenance.length).toBeGreaterThan(0);
    for (const request of maintenance) {
      expect(request.system).not.toContain(SOUL);
      const proposalOnly = request.task.includes("PROPOSAL-ONLY") || request.task.includes("PROPOSAL-EXTRACTION-V1");
      if (proposalOnly) expect(request.tools).toEqual(["memory_recall"]);
      else for (const tool of request.tools) expect(["memory_recall", "memory_store", "read", "write", "edit"]).toContain(tool);
    }
    // The retrospective appended to the daily file; the write outside it was refused.
    const dailyDir = join(env.home, "memory", "daily");
    const daily = readdirSync(dailyDir).map(file => readFileSync(join(dailyDir, file), "utf8")).join("\n");
    expect(daily).toContain("## Retrospective");
    expect(existsSync(join(env.home, "memory", "core", "outside-e2e.md"))).toBe(false);

    // One report notice and no model turn of its own; the refresh arrives once.
    const turns = run.events.filter(event => event["type"] === "status" && event["phase"] === "turn_start");
    expect(turns).toHaveLength(3);
    const afterSleep = ownerRequests(run).find(request => request.task === "E2E after sleep")!;
    expect(afterSleep.messages.filter(message => message.text.startsWith(REPORT))).toHaveLength(1);
    const refreshes = afterSleep.messages.filter(message => message.text.startsWith(REFRESH));
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]!.text).toContain(PROFILE);
    expect(afterSleep.messages[ownerIndex(afterSleep) - 1]!.text.startsWith(REFRESH) || afterSleep.messages[ownerIndex(afterSleep) - 2]!.text.startsWith(REFRESH)).toBe(true);
    const onceMore = ownerRequests(run).find(request => request.task === "E2E once more")!;
    expect(onceMore.messages.filter(message => message.text.startsWith(REFRESH))).toHaveLength(1);
    expect(onceMore.messages.filter(message => message.text.startsWith(REPORT))).toHaveLength(1);
    // Neither the notice nor any maintenance turn is captured.
    const captured = await conversation();
    expect(captured.some(row => row.content.includes(REPORT) || row.content.includes("# Retrospective") || row.content.includes("PROPOSAL-EXTRACTION"))).toBe(false);
  }, 360_000);

  it("a session resumed after the run gets the refresh once", async () => {
    const run = await env.dsh("E2E resumed after sleep", { sessionId: first.sessionId });
    expectSucceeded(run);
    const [opening] = ownerRequests(run);
    const refreshes = opening!.messages.filter(message => message.text.startsWith(REFRESH));
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]!.text).toContain(FACTS);
  }, 180_000);

  it("through a daemon outage turns go on; memory and the lease return without restarting dsh, and /sleep now runs", async () => {
    await client.close();
    await env.stopDaemon();
    let quietAfterReconnect: { state: string; last?: string } | null = null;
    const run = await env.dsh("E2E outage turn E2E_COMMAND[/memory]", {
      sleep: true,
      followups: [
        "E2E WAIT:restart second outage turn",
        "E2E after restart: which color do I like best?",
        "E2E WAIT:manual E2E_COMMAND[/sleep now]",
      ],
      timeoutMs: 300_000,
      during: async sync => {
        await sync.called("restart");
        await env.startDaemon();
        client = await env.client();
        // The provider reconnects on its own while the owner turn waits.
        await leaseHeld();
        const status = await client.sleep.status();
        quietAfterReconnect = { state: status.state, ...(status.last?.runId !== undefined ? { last: status.last.runId } : {}) };
        sync.go("restart");
        await sync.called("manual");
        await finishedRun(sleepRun);
        sync.go("manual");
      },
    });
    expectSucceeded(run);

    // While the daemon was down: status says so and every skipped write warns.
    expect(run.commands[0]).toMatchObject({ line: "/memory", result: { kind: "error" } });
    expect(run.commands[0]!.result!.text).toContain("memory unavailable");
    for (const warning of ["memory session start skipped", "memory recall skipped", "memory capture skipped"]) {
      expect(run.warnings.some(line => line.includes(warning)), warning).toBe(true);
    }
    // Within 24 h of the last run a reconnect starts no scheduled run.
    expect(quietAfterReconnect).toEqual({ state: "terminal", last: sleepRun });
    // Back without a dsh restart: the owed start blocks, recall and capture.
    const back = ownerRequests(run).find(request => request.task === "E2E after restart: which color do I like best?")!;
    expect(startBlocks(back)).toHaveLength(1);
    const recalled = back.messages[ownerIndex(back) - 1]!.text;
    expect(recalled.startsWith(RECALL)).toBe(true);
    expect(recalled).toContain("teal");
    const captured = await conversation();
    expect(captured.some(row => row.role === "user" && row.content === "E2E outage turn E2E_COMMAND[/memory]")).toBe(false);
    expect(captured.some(row => row.role === "user" && row.content === "E2E after restart: which color do I like best?")).toBe(true);
    // The operator command started a manual run, served by the same provider.
    expect(run.commands[1]).toMatchObject({ line: "/sleep now", result: { kind: "success" } });
    expect(run.commands[1]!.result!.text).toContain("accepted");
    expect((await client.sleep.status()).last?.runId).not.toBe(sleepRun);
  }, 360_000);
  // Last: the question fixture writes the store directly, outside the recall projection.
  it("a schedule-sourced turn recalls without the Dreamy question, cannot seal, and is not captured", async () => {
    const question = "Which city do you live in now: Munich or Berlin?";
    const run = await env.dsh("E2E WAIT:seed conversation opens", {
      purpose: "conversation",
      followups: [
        { text: "E2E scheduled: where does the user live? STORE_SEALED", kind: "schedule" },
        "E2E where does the user live now?",
      ],
      // The question exists from the scheduled turn on, so only intent decides who sees it.
      during: async sync => {
        await sync.called("seed");
        await env.seedDreamQuestion();
        sync.go("seed");
      },
    });
    expectSucceeded(run);
    const scheduled = run.requests.find(request => request.task.startsWith("E2E scheduled"))!;
    const recalled = scheduled.messages[ownerIndex(scheduled) - 1]!.text;
    expect(recalled.startsWith(RECALL)).toBe(true);
    expect(recalled).not.toContain(question);
    const sealed = run.events.find(event => event["type"] === "tool_result" && JSON.stringify(event).includes("unauthorized"));
    expect(sealed, "class-3 store refused outside the main origin").toBeDefined();
    const owner = ownerRequests(run).find(request => request.task === "E2E where does the user live now?")!;
    expect(owner.messages[ownerIndex(owner) - 1]!.text).toContain(question);
    const captured = await conversation();
    expect(captured.some(row => row.content.startsWith("E2E scheduled"))).toBe(false);
    expect(captured.some(row => row.role === "user" && row.content === "E2E where does the user live now?")).toBe(true);
  }, 180_000);
});

/** Wait until a run other than `previous` has finished; returns its id. */
async function finishedRun(previous: string | null): Promise<string> {
  const deadline = Date.now() + 240_000;
  for (;;) {
    const status = await client.sleep.status();
    const last = status.last?.runId;
    if (status.state !== "running" && last !== undefined && last !== previous) return last;
    if (Date.now() > deadline) throw new Error(`no finished sleep run; status ${JSON.stringify(status)}`);
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

/** The bundle holds the standing lease when a probe finds the broker taken. */
async function leaseHeld(): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const opened = await client.sleep.runtime.open("e2e-probe", undefined, { proposalOnly: true }, false);
    if (opened.status === "already_open") return;
    if (opened.leaseId !== undefined) await client.sleep.runtime.close(opened.leaseId);
    if (Date.now() > deadline) throw new Error("the bundle never held the sleep lease");
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}
