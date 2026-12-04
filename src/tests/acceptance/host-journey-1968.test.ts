/**
 * #1968 — reference harness journey over the public client and a local daemon
 * endpoint on a scratch home. Only the model and clock are absent/fixtures;
 * the lifecycle, storage, recall and read rule are production code.
 *
 * Proves: full session context, automatic recall, manual recall through the
 * shared tool, one marked tool row per turn, capture-once reconciliation
 * against a checkpoint, and compaction restart.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AbmindService } from "../../abmind-service.js";
import { LocalEndpointServer } from "../../local-endpoint-server.js";
import { LocalTransport } from "../../local-transport.js";
import { AbmindClient } from "../../abmind-client.js";
import { MemoryManager, getMemoryDb } from "../../memory-manager.js";
import { makeMemoryTestConfig, setPrimaryTestUser } from "../../test-helpers.js";
import { buildRecallProjection } from "../../recall-projection-build.js";
import { handleMemoryRecallTool, handleMemoryStoreTool } from "../../host-integration/shared-tools.js";
import type { ExecutionIdentity } from "../../host-integration/types.js";
import { TOOL_EVIDENCE_MARKER } from "../../sleep/session-classification.js";

// LocalEndpointServer maps a self connection to this principal.
const USER = "local-user";

function identity(overrides: Partial<ExecutionIdentity> = {}): ExecutionIdentity {
  return {
    principalId: USER,
    conversationId: "journey-conv",
    executionId: "turn-1",
    host: "reference-harness",
    origin: "interactive",
    automaticWriteOwner: USER,
    ...overrides,
  };
}

describe("#1968 reference harness journey", () => {
  let dir: string;
  let manager: MemoryManager;
  let service: AbmindService;
  let endpoint: LocalEndpointServer;
  let client: AbmindClient;
  let restorePrimary: () => void;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "host-journey-1968-"));
    restorePrimary = setPrimaryTestUser(USER);
    manager = new MemoryManager(makeMemoryTestConfig(join(dir, "memory")));
    await manager.initialize({ skipEmbeddingCheck: true });
    const db = getMemoryDb(manager)!;
    service = new AbmindService({
      serverInstanceId: "journey",
      mode: "daemon",
      manager,
      operational: null,
      requestLedgerDb: db,
      lifecycleWriteOwners: [USER],
    });
    endpoint = new LocalEndpointServer({
      socketPath: join(dir, "daemon.sock"),
      service,
      principalMapping: "self",
    });
    await endpoint.start();
    client = new AbmindClient(new LocalTransport(join(dir, "daemon.sock")));
    await client.negotiate();

    const core = join(dir, "memory", "core");
    mkdirSync(core, { recursive: true });
    writeFileSync(join(core, "SOUL.md"), "journey soul", "utf-8");
    writeFileSync(join(core, "memory-tools.md"), "journey tools", "utf-8");
    writeFileSync(join(core, "user_profile.md"), "journey profile", "utf-8");
    writeFileSync(join(core, "agent_notes.md"), "journey notes", "utf-8");
    writeFileSync(join(core, "core_facts.md"), "journey facts", "utf-8");
  });

  afterAll(async () => {
    await client?.close();
    await endpoint?.stop();
    manager?.close();
    restorePrimary?.();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("runs the session journey through only public entry points and shared tools", async () => {
    // 1. Session start with the full context.
    const started = await client.lifecycle.startSession({
      identity: identity(),
      maxChars: 500,
      reason: "startup",
      fullContext: true,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error("startSession failed");
    expect(started.blocks?.persona).toContain("journey soul");
    expect(started.blocks?.persona).toContain("journey tools");
    expect(started.blocks?.profile).toBe("journey profile");
    expect(started.blocks?.notes).toBe("journey notes");
    expect(started.blocks?.coreFacts).toBe("journey facts");
    expect(started.blocks?.wakeUp).toContain("[Current time:");
    expect(started.blocks?.recall).toBeDefined();

    // 2. A durable memory through the shared store tool.
    const stored = await handleMemoryStoreTool(
      { text: "The harbor ferry leaves at noon", memoryType: "fact", emotionScore: 0 },
      { client, identity: identity() },
    );
    expect(stored.ok).toBe(true);
    const db = getMemoryDb(manager)!;
    expect(buildRecallProjection(db, USER, { verifiedBackup: true }).ok).toBe(true);

    // 3. Auto recall on a genuine user turn, passing back the placed version.
    const automatic = await client.lifecycle.prepareTurn({
      identity: identity({ executionId: "turn-auto" }),
      prompt: "when does the harbor ferry leave?",
      contextVersion: started.blocks?.version,
    });
    expect(automatic.packet.status).not.toBe("unavailable");
    expect(automatic.packet.text).toContain("harbor ferry");
    expect(automatic.refresh).toBeUndefined();

    // 4. Manual recall through the shared tool is explicit.
    const manual = await handleMemoryRecallTool(
      { keywords: ["harbor", "ferry"] },
      { client, identity: identity({ executionId: "turn-manual" }) },
    );
    expect(manual.ok).toBe(true);
    if (!manual.ok) throw new Error("manual recall failed");
    expect(manual.result.text).toContain("harbor ferry");

    // 5. Per-turn tool evidence is held by the daemon and written once.
    const turn = identity({ executionId: "turn-tools" });
    const observed = await client.lifecycle.observeTool({
      identity: turn,
      tool: "shell",
      outcome: "checked the timetable",
      status: "ok",
    });
    expect(observed).toMatchObject({ status: "held", held: 1 });
    const completed = await client.lifecycle.completeTurn({
      identity: turn,
      user: { content: "check the timetable" },
      assistant: { content: "It leaves at noon." },
      tools: [{ tool: "read", outcome: "read the timetable", status: "ok" }],
    }, "journey-turn-tools");
    expect(completed).toMatchObject({ status: "recorded" });
    const rows = db.prepare(
      "SELECT role, content FROM messages WHERE user_id = ? AND session_id = ? ORDER BY timestamp ASC, id ASC",
    ).all(USER, "journey-conv") as Array<{ role: string; content: string }>;
    expect(rows.filter((r) => r.content === "It leaves at noon.")).toHaveLength(1);
    const toolRows = rows.filter((r) => r.content.startsWith(TOOL_EVIDENCE_MARKER));
    expect(toolRows).toHaveLength(1);
    expect(toolRows[0]!.content).toContain("shell");
    expect(toolRows[0]!.content).toContain("read");

    // 6. A reply already checkpointed is not stored again.
    const compacting = identity({ executionId: "turn-compact" });
    const checkpoint = await client.lifecycle.checkpoint({
      identity: compacting,
      messages: [
        { role: "user", content: "compact me" },
        { role: "assistant", content: "compact reply" },
      ],
    }, "journey-checkpoint");
    expect(checkpoint).toMatchObject({ status: "checkpointed" });
    const reconciled = await client.lifecycle.completeTurn({
      identity: compacting,
      user: { content: "compact me" },
      assistant: { content: "compact reply" },
    }, "journey-complete-after-checkpoint");
    expect(reconciled).toMatchObject({ status: "skipped", reason: "rejected" });
    const compactRows = db.prepare(
      "SELECT content FROM messages WHERE user_id = ? AND content = ?",
    ).all(USER, "compact reply") as Array<{ content: string }>;
    expect(compactRows).toHaveLength(1);

    // 7. Compaction restart returns the full context again.
    const restarted = await client.lifecycle.startSession({
      identity: identity({ executionId: "turn-after-compact" }),
      maxChars: 500,
      reason: "compact",
      fullContext: true,
    });
    expect(restarted.ok).toBe(true);
    if (restarted.ok) {
      expect(restarted.blocks?.profile).toBe("journey profile");
      expect(restarted.blocks?.persona).toContain("journey soul");
    }
  });
});
