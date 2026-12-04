/**
 * mcp-model-context.test.ts — safe owner context projection (#1384).
 *
 * Proves the primary-owner boundary and MEMORY_TEST behavior of the new
 * private.modelContext dispatch: composition, authorization mapping,
 * history-free assembly, and strict input validation.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryManager, getMemoryDb } from "./memory-manager.js";
import { setPersonalState } from "./personal-schema.js";
import { storeDurable } from "./personal-durable.js";
import { dispatchModelContext } from "./abmind-memory-dispatch.js";
import { PrivateMutationError } from "./abmind-memory-dispatch.js";
import { validatePayload } from "./abmind-request-validation.js";
import { makeMemoryTestConfig } from "./test-helpers.js";
import { _resetAbmindEnv } from "./env-schema.js";

const USER = "mcp-owner";
const FOREIGN = "mcp-foreign";

const MARK = {
  soul: "MODELCTX-SOUL-1",
  profile: "MODELCTX-PROFILE-1",
  notes: "MODELCTX-NOTES-1",
  tools: "MODELCTX-TOOLS-1",
  facts: "MODELCTX-FACTS-1",
  recent: "MODELCTX-RECENT-PAIR-1",
  flashback: "MODELCTX-FLASHBACK-1",
};

function writeCoreFiles(dir: string): void {
  const core = join(dir, "core");
  mkdirSync(core, { recursive: true });
  writeFileSync(join(core, "SOUL.md"), `# Soul\n\n${MARK.soul}`, "utf-8");
  writeFileSync(join(core, "user_profile.md"), `# Profile\n\n${MARK.profile}`, "utf-8");
  writeFileSync(join(core, "agent_notes.md"), `# Notes\n\n${MARK.notes}`, "utf-8");
  writeFileSync(join(core, "memory-tools.md"), `# Tools\n\n${MARK.tools}`, "utf-8");
  writeFileSync(join(core, "core_facts.md"), `# Facts\n\n${MARK.facts}`, "utf-8");
}

function insertPair(manager: MemoryManager, userContent: string): void {
  const db = getMemoryDb(manager)!;
  const now = Date.now();
  db.prepare(
    "INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES (?, 's1', 'user', ?, ?)",
  ).run(USER, userContent, now);
  db.prepare(
    "INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES (?, 's1', 'assistant', ?, ?)",
  ).run(USER, `reply to ${userContent}`, now + 500);
}

function insertFlashbackFact(manager: MemoryManager): void {
  const db = getMemoryDb(manager)!;
  storeDurable(db, {
    userId: USER,
    memoryType: "event",
    content: MARK.flashback,
    authority: "inference",
    authorityBasis: "mcp-model-context flashback fixture",
    evidence: [{ kind: "direct", ref: "direct", excerpt: MARK.flashback.slice(0, 500), classification: 1 }],
    actorId: "test",
  });
}

function setMemoryTest(on: boolean): void {
  if (on) process.env["MEMORY_TEST"] = "ON";
  else delete process.env["MEMORY_TEST"];
  _resetAbmindEnv();
}

describe("private.modelContext owner projection", () => {
  let tmpDir: string;
  let manager: MemoryManager;
  let savedUser: string | undefined;
  let savedHome: string | undefined;

  beforeEach(async () => {
    savedUser = process.env["ABMIND_USER_ID"];
    savedHome = process.env["ABMIND_HOME"];
    delete process.env["ABMIND_USER_ID"];
    // Isolate the manifest identity: the snapshot override below is the
    // authority, never ambient files.
    process.env["ABMIND_HOME"] = mkdtempSync(join(tmpdir(), "mcp-home-"));
    setMemoryTest(false);
    tmpDir = mkdtempSync(join(tmpdir(), "mcp-ctx-"));
    writeCoreFiles(tmpDir);
    manager = new MemoryManager(makeMemoryTestConfig(tmpDir), { ownerSnapshot: USER });
    await manager.initialize({ skipEmbeddingCheck: true });
    setPersonalState(getMemoryDb(manager)!, "ready", { reason: "mcp-model-context test ready" });
  });

  afterEach(() => {
    manager.close();
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(process.env["ABMIND_HOME"]!, { recursive: true, force: true });
    if (savedUser === undefined) delete process.env["ABMIND_USER_ID"];
    else process.env["ABMIND_USER_ID"] = savedUser;
    if (savedHome === undefined) delete process.env["ABMIND_HOME"];
    else process.env["ABMIND_HOME"] = savedHome;
    setMemoryTest(false);
  });

  it("composes wakeup plus each core part once, including core facts", () => {
    const out = dispatchModelContext(manager, { userId: USER });
    expect(out.memoryTest).toBe(false);
    for (const marker of [MARK.soul, MARK.profile, MARK.notes, MARK.tools, MARK.facts]) {
      expect(out.text).toContain(marker);
    }
    expect(out.text).toContain("Current time");
  });

  it("projects only the core parts in the CLI order with the existing separators", () => {
    const out = dispatchModelContext(manager, { userId: USER, projection: "core" });
    const expected = [
      `# Soul\n\n${MARK.soul}`,
      `# Tools\n\n${MARK.tools}`,
      `# Profile\n\n${MARK.profile}`,
      `# Notes\n\n${MARK.notes}`,
      `# Facts\n\n${MARK.facts}`,
    ].join("\n\n---\n\n");
    expect(out.memoryTest).toBe(false);
    expect(out.text).toBe(expected);
  });

  it("projects only wake-up text and enforces the body budget there", () => {
    insertFlashbackFact(manager);
    const full = dispatchModelContext(manager, { userId: USER, projection: "wake_up", maxChars: 5000 });
    expect(full.text).toContain("[Current time:");
    expect(full.text).toContain("[Flashback]");
    for (const marker of [MARK.soul, MARK.profile, MARK.notes, MARK.tools, MARK.facts]) {
      expect(full.text).not.toContain(marker);
    }

    const budgeted = dispatchModelContext(manager, { userId: USER, projection: "wake_up", maxChars: 60 });
    expect(budgeted.text.length).toBeLessThanOrEqual(60);
    expect(budgeted.text).toContain("[Current time:");
    expect(budgeted.text).not.toContain("[Flashback]");
  });

  it("checks the size limit against the selected projection only", () => {
    writeFileSync(join(tmpDir, "core", "core_facts.md"), "X".repeat(140 * 1024), "utf-8");
    const wakeUp = dispatchModelContext(manager, { userId: USER, projection: "wake_up" });
    expect(wakeUp.text).toContain("[Current time:");
    expect(() => dispatchModelContext(manager, { userId: USER, projection: "core" }))
      .toThrow(/exceeds maximum size/);
  });

  it("never hydrates conversation history", () => {
    insertPair(manager, MARK.recent);
    const out = dispatchModelContext(manager, { userId: USER });
    expect(out.text).not.toContain(MARK.recent);
    expect(out.text).not.toContain("reply to");
  });

  it("refuses a non-primary requester with permanent unauthorized", () => {
    for (const projection of [undefined, "core", "wake_up"] as const) {
      const input = projection === undefined
        ? { userId: FOREIGN }
        : { userId: FOREIGN, projection };
      try {
        dispatchModelContext(manager, input);
        expect.unreachable("non-primary context must throw");
      } catch (err) {
        expect(err).toBeInstanceOf(PrivateMutationError);
        const body = (err as PrivateMutationError).errorBody;
        expect(body.code).toBe("unauthorized");
        expect(body.retryable).toBe(false);
        expect(body.message).toContain("non_primary_memory_owner");
      }
    }
  });

  it("applies the personal hydration gate before either projection's builders", () => {
    setPersonalState(getMemoryDb(manager)!, "legacy", { reason: "model-context selector test" });
    for (const projection of ["core", "wake_up"] as const) {
      expect(() => dispatchModelContext(manager, { userId: USER, projection }))
        .toThrow(/personal hydration refused/);
    }
  });

  it("MEMORY_TEST suppresses memory-derived parts and flashback, keeps tools and time", () => {
    insertFlashbackFact(manager);
    const before = dispatchModelContext(manager, { userId: USER });
    expect(before.text).toContain("[Flashback]");
    setMemoryTest(true);
    const out = dispatchModelContext(manager, { userId: USER });
    expect(out.memoryTest).toBe(true);
    const dumped = out.text;
    for (const marker of [MARK.soul, MARK.profile, MARK.notes, MARK.facts, MARK.flashback]) {
      expect(dumped).not.toContain(marker);
    }
    expect(dumped).toContain(MARK.tools);
    expect(dumped).toContain("Current time");
    expect(dumped).not.toContain("[Flashback]");

    const wakeUpOnly = dispatchModelContext(manager, { userId: USER, projection: "wake_up", maxChars: 5000 });
    expect(wakeUpOnly.memoryTest).toBe(true);
    expect(wakeUpOnly.text).toContain("Current time");
    expect(wakeUpOnly.text).not.toContain("[Flashback]");
  });

  it("maps a missing primary identity to unavailable, not unauthorized", async () => {
    const bareDir = mkdtempSync(join(tmpdir(), "mcp-ctx-bare-"));
    const bare = new MemoryManager(makeMemoryTestConfig(bareDir));
    await bare.initialize({ skipEmbeddingCheck: true });
    try {
      dispatchModelContext(bare, { userId: USER });
      expect.unreachable("missing primary identity must throw");
    } catch (err) {
      expect(err).toBeInstanceOf(PrivateMutationError);
      const body = (err as PrivateMutationError).errorBody;
      expect(body.code).toBe("unavailable");
      expect(body.retryable).toBe(true);
      expect(body.message).toContain("primary_identity_missing");
    } finally {
      bare.close();
      rmSync(bareDir, { recursive: true, force: true });
    }
  });

  it("fails visibly when the composed context exceeds the 128 KiB operation limit", () => {
    writeFileSync(join(tmpDir, "core", "core_facts.md"), "X".repeat(140 * 1024), "utf-8");
    try {
      dispatchModelContext(manager, { userId: USER });
      expect.unreachable("over-limit context must throw");
    } catch (err) {
      expect(err).toBeInstanceOf(PrivateMutationError);
      expect((err as PrivateMutationError).errorBody.code).toBe("validation_error");
      expect((err as PrivateMutationError).errorBody.message).toContain("exceeds maximum size");
    }
  });

  it("rejects unknown input fields and validates the projection selector", () => {
    expect(validatePayload("private.modelContext", { userId: USER })).toBeNull();
    expect(validatePayload("private.modelContext", { userId: USER, projection: "core" })).toBeNull();
    expect(validatePayload("private.modelContext", { userId: USER, projection: "wake_up", maxChars: 10 })).toBeNull();
    expect(validatePayload("private.modelContext", { userId: USER, includeHistory: true } as never))
      .toContain("unknown field");
    expect(validatePayload("private.modelContext", {} as never)).toContain("userId");
    expect(validatePayload("private.modelContext", { userId: USER, projection: "bogus" } as never))
      .toContain("projection");
    expect(validatePayload("private.modelContext", { userId: USER, maxChars: 10 } as never))
      .toContain("only valid for the wake_up projection");
    expect(validatePayload("private.modelContext", { userId: USER, projection: "core", maxChars: 10 } as never))
      .toContain("only valid for the wake_up projection");
    expect(validatePayload("private.modelContext", { userId: USER, projection: "wake_up", maxChars: Number.POSITIVE_INFINITY } as never))
      .toContain("finite number");
  });
});
