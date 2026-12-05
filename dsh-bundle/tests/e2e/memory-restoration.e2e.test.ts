/**
 * Epic 37 / Lane C — abmind personal memory model through the real dsh host.
 *
 * This lane proves the #1980/#1820 owner lifecycle at the dsh boundary:
 * canonical tools, metadata capture, automatic and explicit recall, usage,
 * owner correction versus a scheduled turn, and the emotional session-start
 * readers. It complements #1952's headless E2E, which owns the sleep provider,
 * compaction, subagent and daemon-outage journeys.
 *
 * Only the model and clock are fixtures. The daemon, SQLite, lifecycle,
 * projection, shared tools and dsh itself are production composition. The
 * scratch home is inside the bundle test tree and no host service is touched.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  OWNED_RECALL_CONTRACT,
} from "abmind";
import type {
  AbmindClient,
  OwnedRecallPacket,
} from "abmind";
import { E2EEnvironment, ownerRequests, PRINCIPAL } from "./harness.js";
import type { DshRun, ModelRequest } from "./harness.js";

const SOUL = "E2E-C-SOUL: you are the owner's steady helper.";
const PROFILE = "E2E-C-PROFILE: the owner lives by the sea.";
const FACTS = "E2E-C-FACT: the owner's dog is called Pixel.";
const NOTES = "E2E-C-NOTES: answer briefly.";

const GOAL = "The owner's harbor goal is to open the north harbor ferry terminal by spring.";
const CORRECTED = "The owner's harbor goal is to open the north pier ferry terminal by spring.";

const START = "[ABMIND MEMORY - context";
const RECALL = "[MEMORY CONTEXT]";

let env: E2EEnvironment;
let client: AbmindClient;
let goalId: number;

function startBlocks(request: ModelRequest): string[] {
  return request.messages.map(message => message.text).filter(text => text.startsWith(START));
}

function expectSucceeded(run: DshRun): void {
  expect(run.code, run.stderr.slice(-2000)).toBe(0);
}

async function inspectResult(id: number): Promise<{ record: Record<string, unknown>; evidence: unknown }> {
  const stdout = await env.cli(["personal", "--action", "inspect", "--layer", "durable", "--id", String(id)]);
  const parsed = JSON.parse(stdout) as {
    ok?: boolean;
    result?: { found?: boolean; record?: Record<string, unknown>; evidence?: unknown };
  };
  expect(parsed.ok, stdout).toBe(true);
  expect(parsed.result?.found, stdout).toBe(true);
  return { record: parsed.result!.record!, evidence: parsed.result!.evidence };
}

async function inspectDurable(id: number): Promise<Record<string, unknown>> {
  return (await inspectResult(id)).record;
}

async function recall(query: string): Promise<OwnedRecallPacket> {
  return client.privateMemory.recall({
    contract: OWNED_RECALL_CONTRACT,
    profile: "recall_normal",
    identity: { principal: PRINCIPAL },
    query: { keywords: query.split(/\s+/u).filter(Boolean), text: query },
    capacity: { maxItems: 10 },
  });
}

async function durableIdFor(fragment: string, packet?: OwnedRecallPacket): Promise<number> {
  const found = packet ?? await recall(fragment);
  const item = found.items.find(candidate =>
    candidate.ref.kind === "db"
    && candidate.ref.layer === "durable"
    && candidate.excerpt.toLowerCase().includes(fragment.toLowerCase()));
  if (item?.ref.kind !== "db") throw new Error(`no durable recall hit for: ${fragment}\n${found.text}`);
  return item.ref.recordId;
}

async function excerptFor(memoryId: number, query: string): Promise<string> {
  const packet = await recall(query);
  const item = packet.items.find(candidate =>
    candidate.ref.kind === "db"
    && candidate.ref.layer === "durable"
    && candidate.ref.recordId === memoryId);
  if (item === undefined) throw new Error(`durable ${memoryId} was not recalled for: ${query}\n${packet.text}`);
  return item.excerpt;
}

/** A tool result event, whichever shape dsh emits it in. */
function toolResults(run: DshRun): string[] {
  return run.events
    .filter(event => event["type"] === "tool_result")
    .map(event => JSON.stringify(event));
}

beforeAll(async () => {
  env = new E2EEnvironment();
  await env.initHome({
    "SOUL.md": SOUL,
    "user_profile.md": PROFILE,
    "core_facts.md": FACTS,
    "agent_notes.md": NOTES,
  });
  await env.startDaemon();
  await env.activateRecallProjection();
  client = await env.client();
}, 300_000);

afterAll(async () => {
  await client?.close();
  await env?.dispose(process.env["ABMIND_E2E_KEEP"] === "1");
}, 60_000);

describe("Epic 37 Lane C — dsh host memory restoration", () => {
  it("C1 stores a goal with full metadata, recalls it by paraphrase and keyword, and counts usage", async () => {
    const run = await env.dsh("E2E C1_STORE_GOAL: remember my harbor goal", {
      purpose: "conversation",
      followups: [
        "E2E C1_AUTO: what is my harbor ferry terminal goal?",
        "E2E C1_TOOL: search my harbor project notes",
      ],
      timeoutMs: 240_000,
    });
    expectSucceeded(run);

    const opening = ownerRequests(run)[0]!;
    expect(opening.tools).toEqual(expect.arrayContaining([
      "memory_recall",
      "memory_store",
      "memory_correct",
      "secret_find",
      "secret_exec",
    ]));

    const stored = toolResults(run).find(result => result.includes("memory_store") && result.includes("memoryId"));
    expect(stored, toolResults(run).join("\n")).toBeDefined();

    const packet = await recall("harbor ferry terminal goal");
    goalId = await durableIdFor("harbor ferry terminal", packet);
    const record = await inspectDurable(goalId);
    expect(record).toMatchObject({
      memoryType: "goal",
      topic: "harbor-project",
      emotionScore: 3,
      confidence: 4,
      // A direct store is an unvalidated owner assertion until correction or
      // sleep-validated user evidence raises it (#1980 write-path contract).
      authority: "inference",
    });
    expect(record["emotionTags"]).toEqual(expect.arrayContaining(["hope", "pride"]));
    expect(record["emotionContext"]).toContain("harbor project");
    expect(record["keywords"]).toEqual(expect.arrayContaining(["harbor", "ferry", "terminal"]));
    expect(record["importanceFlags"]).toContain("milestone");
    expect(record["recallCount"]).toBeGreaterThanOrEqual(2);
    expect(record["lastRecalledAt"]).toEqual(expect.any(Number));
    expect(record["citedCount"]).toBeGreaterThanOrEqual(1);
    expect(record["revision"]).toBe(1);

    // Automatic recall placed the goal before the owner text, with the
    // rendered metadata prefix.
    const auto = ownerRequests(run).find(request => request.task.includes("C1_AUTO"))!;
    const placed = auto.messages.find(message => message.text.startsWith(RECALL));
    expect(placed, JSON.stringify(auto.messages)).toBeDefined();
    expect(placed!.text).toContain(GOAL);
    expect(placed!.text).toMatch(/\bgoal\b/u);
    expect(placed!.text).toContain("topic harbor-project");

    // The explicit shared tool served the same durable through recall_normal.
    const explicit = toolResults(run).find(result => result.includes("memory_recall") && result.includes("harbor"));
    expect(explicit, toolResults(run).join("\n")).toBeDefined();
    expect(explicit).toContain("harbor ferry terminal");
  }, 300_000);

  it("C2 applies an owner correction but leaves a scheduled correction unapplied", async () => {
    const before = await inspectDurable(goalId);
    expect(before["revision"]).toBe(1);

    const run = await env.dsh("E2E C2_CORRECT: correct my harbor goal to the north pier", {
      purpose: "conversation",
      followups: [
        { text: "E2E C2_SCHEDULED: correct my harbor goal to the east pier", kind: "schedule" },
        "E2E C2_RECALL_AFTER: remind me of my harbor goal",
      ],
      timeoutMs: 240_000,
    });
    expectSucceeded(run);

    // A same-scope correction is a new revision of the existing claim, not a
    // new row; history lives in long_term_revisions.
    const correctedInspection = await inspectResult(goalId);
    const corrected = correctedInspection.record;
    expect(corrected).toMatchObject({
      memoryType: "goal",
      topic: "harbor-project",
      emotionScore: 3,
      confidence: 4,
      authority: "user_statement",
      revision: 2,
      supersededBy: null,
      validTo: null,
    });
    expect(corrected["emotionTags"]).toEqual(expect.arrayContaining(["hope", "pride"]));
    expect(corrected["keywords"]).toEqual(expect.arrayContaining(["harbor", "ferry", "terminal"]));
    expect(corrected["importanceFlags"]).toContain("milestone");
    expect(correctedInspection.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "user_message",
        ref: expect.stringMatching(/^messages:\d+$/u),
      }),
    ]));
    expect(await excerptFor(goalId, "north pier ferry terminal goal")).toContain(CORRECTED);

    // The scheduled turn saw the same goal and tried the same correction, but
    // a schedule-sourced origin is not an owner completion: it is refused at
    // hold time and the row stays at the north pier revision.
    const rejected = toolResults(run).find(result =>
      result.includes("memory_correct") && result.includes("not_owner"));
    expect(rejected, toolResults(run).join("\n")).toBeDefined();
    const east = await recall("east pier ferry terminal");
    expect(east.items.some(item => item.excerpt.includes("east pier"))).toBe(false);
    const after = await inspectDurable(goalId);
    expect(after["revision"]).toBe(2);
    expect(after["supersededBy"]).toBeNull();
    expect(await excerptFor(goalId, "north pier ferry terminal goal")).toContain(CORRECTED);
  }, 300_000);

  it("C3 starts a new dsh session with the learned tone and a flashback", async () => {
    const run = await env.dsh("E2E C3: hello in a new session", { purpose: "conversation", timeoutMs: 180_000 });
    expectSucceeded(run);
    const opening = ownerRequests(run)[0]!;
    expect(opening.system).toContain(SOUL);
    const blocks = startBlocks(opening);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toContain("[Last session tone:");
    expect(blocks[0]).toContain("hope");
    expect(blocks[0]).toContain("[Flashback]");
    expect(blocks[0]).toContain("harbor");
    expect(blocks[0]).toContain(PROFILE);
    expect(blocks[0]).toContain(FACTS);
  }, 240_000);
});
