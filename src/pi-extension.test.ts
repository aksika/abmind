/**
 * Pi extension host-seam wiring. The Pi API and abmind client are fakes: the
 * test proves each Pi hook maps to the intended lifecycle call, that the raw
 * user text (not host-added context) is captured, and that class-3 literals
 * are scrubbed from later provider context.
 */

import { describe, it, expect, vi } from "vitest";
import type { AbmindClient } from "./abmind-client.js";
import { createAbmindPiExtension } from "../pi-extension/index.js";
import type { AbmindPiOptions } from "../pi-extension/types.js";

type Handler = (event: any, ctx: any) => any;

class FakePi {
  readonly handlers = new Map<string, Handler[]>();
  readonly tools: Array<{ name: string; execute: (...args: any[]) => Promise<any> }> = [];
  on(event: string, handler: Handler): () => void {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
    return () => {};
  }
  registerTool(tool: { name: string; execute: (...args: any[]) => Promise<any> }): void {
    this.tools.push(tool);
  }
  async emit(event: string, payload: any, ctx: any): Promise<any> {
    let last: any;
    for (const handler of this.handlers.get(event) ?? []) last = await handler(payload, ctx);
    return last;
  }
}

function client(): AbmindClient {
  return {
    hasLocalTrust: false,
    privateMemory: {
      getRuntimeStatus: vi.fn(async () => ({ memoryTest: false })),
    },
    lifecycle: {
      startSession: vi.fn(async () => ({
        ok: true,
        context: "",
        diagnostics: [],
        blocks: {
          persona: "PERSONA",
          profile: "PROFILE",
          notes: "",
          coreFacts: "",
          recall: "HISTORY",
          wakeUp: "WAKE",
          version: "7",
        },
      })),
      prepareTurn: vi.fn(async () => ({
        packet: { text: "RECALL", items: [], status: "ok" },
        diagnostics: [],
      })),
      completeTurn: vi.fn(async () => ({ status: "recorded", messageIds: [1], reconciled: 0, executionId: "exec" })),
      observeTool: vi.fn(async () => ({ status: "held", executionId: "exec", held: 1 })),
      checkpoint: vi.fn(async () => ({ status: "checkpointed", messageIds: [1], rejected: 0, executionId: "exec" })),
      endSession: vi.fn(async () => ({ status: "ended", discarded: 0 })),
      store: vi.fn(),
      observe: vi.fn(),
    },
  } as unknown as AbmindClient;
}

function ctx(): any {
  return {
    sessionManager: { getSessionId: () => "sess-1", getHeader: () => ({}) },
  };
}

function extension(options: AbmindPiOptions): { pi: FakePi; client: AbmindClient } {
  const pi = new FakePi();
  const fake = client();
  createAbmindPiExtension({ ...options, client: fake })(pi as never);
  return { pi, client: fake };
}

const HOST = {
  session: () => ({
    principalId: "owner",
    conversationId: "conv-1",
    purpose: "conversation" as const,
    origin: "main",
    serveSleep: false,
    personaTransform: (text: string) => text.replace("PERSONA", "PERSONA-TRANSFORMED"),
  }),
  turn: () => ({ kind: "user" as const, prompt: "raw user text" }),
};

describe("createAbmindPiExtension", () => {
  it("maps session_start and the first run to startSession, persona, and prepareTurn", async () => {
    const { pi, client: fake } = extension({ host: HOST, sessionContextMaxChars: 1000 });
    const context = ctx();
    await pi.emit("session_start", { type: "session_start", reason: "startup" }, context);
    expect(fake.lifecycle.startSession).toHaveBeenCalledWith(expect.objectContaining({
      maxChars: 1000,
      fullContext: true,
      reason: "startup",
      identity: expect.objectContaining({ host: "pi", principalId: "owner", conversationId: "conv-1", purpose: "conversation" }),
    }));

    const result = await pi.emit("before_agent_start", {
      type: "before_agent_start",
      messageType: "user",
      prompt: "host prompt",
      systemPrompt: "BASE",
    }, context);
    expect(result.systemPrompt).toBe("BASE\n\nPERSONA-TRANSFORMED");
    expect(result.message.content).toContain("PROFILE");
    expect(result.message.content).toContain("RECALL");
    expect(fake.lifecycle.prepareTurn).toHaveBeenCalledWith(expect.objectContaining({
      prompt: "raw user text",
      turn: { kind: "user" },
      contextVersion: "7",
    }));
  });

  it("captures only the raw owner text and the visible assistant answer on settle", async () => {
    const { pi, client: fake } = extension({ host: HOST });
    const context = ctx();
    await pi.emit("session_start", { type: "session_start", reason: "startup" }, context);
    await pi.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "host prompt", systemPrompt: "" }, context);
    await pi.emit("turn_end", {
      type: "turn_end",
      message: { role: "assistant", content: [{ type: "text", text: "the answer" }] },
      toolResults: [{ toolName: "read", isError: false, content: [{ type: "text", text: "file body" }] }],
    }, context);
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, context);

    expect(fake.lifecycle.observeTool).toHaveBeenCalledWith(expect.objectContaining({
      tool: "read",
      status: "ok",
      outcome: "file body",
    }));
    expect(fake.lifecycle.completeTurn).toHaveBeenCalledWith(expect.objectContaining({
      user: { content: "raw user text" },
      assistant: { content: "the answer" },
      purpose: "conversation",
      tools: [expect.objectContaining({ tool: "read" })],
    }), expect.stringContaining(":complete"));
  });

  it("keeps a delegated author while capturing under the configured owner", async () => {
    const host = {
      session: () => ({
        principalId: "member",
        conversationId: "conv-1",
        purpose: "conversation" as const,
        origin: "main",
        memory: true,
        serveSleep: false,
      }),
      turn: () => ({ kind: "user" as const, prompt: "raw user text", owner: "owner" }),
    };
    const { pi, client: fake } = extension({ host });
    const context = ctx();
    await pi.emit("session_start", { type: "session_start", reason: "startup" }, context);
    await pi.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "host prompt", systemPrompt: "" }, context);
    await pi.emit("turn_end", {
      type: "turn_end",
      message: { role: "assistant", content: [{ type: "text", text: "the answer" }] },
      toolResults: [],
    }, context);
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, context);

    expect(fake.lifecycle.completeTurn).toHaveBeenCalledWith(expect.objectContaining({
      identity: expect.objectContaining({ principalId: "member", automaticWriteOwner: "owner" }),
      user: { content: "raw user text" },
      assistant: { content: "the answer" },
    }), expect.stringContaining(":complete"));
  });

  it("keeps a memory-off turn out of recall/capture while later owner turns still work", async () => {
    let turnMemory = false;
    const host = {
      session: () => ({
        principalId: "owner",
        conversationId: "conv-1",
        purpose: "conversation" as const,
        origin: "main",
        memory: true,
        serveSleep: false,
      }),
      turn: () => ({ kind: "user" as const, prompt: "raw user text", memory: turnMemory }),
    };
    const { pi, client: fake } = extension({ host });
    const context = ctx();
    await pi.emit("session_start", { type: "session_start", reason: "startup" }, context);

    await pi.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "group text", systemPrompt: "" }, context);
    const recall = pi.tools.find(tool => tool.name === "memory_recall")!;
    await expect(recall.execute("id", { query: "x" })).rejects.toThrow("unavailable");
    await pi.emit("turn_end", {
      type: "turn_end",
      message: { role: "assistant", content: [{ type: "text", text: "group answer" }] },
      toolResults: [{ toolName: "read", isError: false, content: [{ type: "text", text: "file body" }] }],
    }, context);
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, context);
    expect(fake.lifecycle.prepareTurn).not.toHaveBeenCalled();
    expect(fake.lifecycle.observeTool).not.toHaveBeenCalled();
    expect(fake.lifecycle.completeTurn).not.toHaveBeenCalled();

    turnMemory = true;
    await pi.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "owner text", systemPrompt: "" }, context);
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, context);
    expect(fake.lifecycle.prepareTurn).toHaveBeenCalledTimes(1);
    expect(fake.lifecycle.completeTurn).toHaveBeenCalledWith(expect.objectContaining({
      user: { content: "raw user text" },
    }), expect.stringContaining(":complete"));
  });

  it("captures a scheduled announcement's historical text, not the live instruction", async () => {
    const host = {
      session: () => ({
        principalId: "owner",
        conversationId: "conv-1",
        purpose: "conversation" as const,
        origin: "main",
        memory: true,
        serveSleep: false,
      }),
      turn: () => ({
        kind: "scheduled" as const,
        prompt: "Announce this result now",
        captureText: "Historical scheduled-task handoff record.",
        memory: true,
      }),
    };
    const { pi, client: fake } = extension({ host });
    const context = ctx();
    await pi.emit("session_start", { type: "session_start", reason: "startup" }, context);
    await pi.emit("before_agent_start", { type: "before_agent_start", messageType: "custom", systemPrompt: "" }, context);
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, context);

    expect(fake.lifecycle.prepareTurn).toHaveBeenCalledWith(expect.objectContaining({
      prompt: "Announce this result now",
      turn: { kind: "scheduled" },
    }));
    expect(fake.lifecycle.completeTurn).toHaveBeenCalledWith(expect.objectContaining({
      user: { content: "Historical scheduled-task handoff record." },
    }), expect.stringContaining(":complete"));
  });

  it("does not archive the synthetic session-start greeting", async () => {
    const host = {
      session: () => ({
        principalId: "owner",
        conversationId: "conv-1",
        purpose: "conversation" as const,
        origin: "main",
        memory: true,
        serveSleep: false,
      }),
      turn: () => ({ kind: "synthetic" as const, prompt: "[SESSION START] You just came online.", memory: true }),
    };
    const { pi, client: fake } = extension({ host });
    const context = ctx();
    await pi.emit("session_start", { type: "session_start", reason: "startup" }, context);
    await pi.emit("before_agent_start", { type: "before_agent_start", messageType: "custom", systemPrompt: "" }, context);
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, context);
    expect(fake.lifecycle.completeTurn).not.toHaveBeenCalled();
  });

  it("scrubs a class-3 memory_store literal from every later provider context", async () => {
    const { pi } = extension({ host: HOST });
    const context = ctx();
    await pi.emit("session_start", { type: "session_start", reason: "startup" }, context);
    await pi.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "p", systemPrompt: "" }, context);
    await pi.emit("tool_result", {
      type: "tool_result",
      toolName: "memory_store",
      input: { text: "secret value", classification: 3 },
      content: [],
      isError: false,
    }, context);
    const scrubbed = await pi.emit("context", {
      type: "context",
      messages: [{ role: "user", content: [{ type: "text", text: "remember secret value" }] }],
    }, context);
    expect(JSON.stringify(scrubbed.messages)).not.toContain("secret value");
    expect(JSON.stringify(scrubbed.messages)).toContain("[abmind confidential literal]");
  });

  it("checkpoints before compaction, restarts context after compaction, and ends the session", async () => {
    const { pi, client: fake } = extension({ host: HOST });
    const context = ctx();
    await pi.emit("session_start", { type: "session_start", reason: "startup" }, context);
    await pi.emit("session_before_compact", {
      type: "session_before_compact",
      branchEntries: [{ type: "message", message: { role: "user", content: [{ type: "text", text: "old question" }] } }],
    }, context);
    expect(fake.lifecycle.checkpoint).toHaveBeenCalledWith(expect.objectContaining({
      messages: [{ role: "user", content: "old question" }],
    }));

    await pi.emit("session_compact", { type: "session_compact" }, context);
    expect(fake.lifecycle.startSession).toHaveBeenCalledWith(expect.objectContaining({ reason: "compact" }));

    await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, context);
    expect(fake.lifecycle.endSession).toHaveBeenCalledTimes(1);
  });

  it("reports successful explicit recall packets to the host observer", async () => {
    const delivered: unknown[] = [];
    const pi = new FakePi();
    const fake = client();
    (fake.privateMemory as unknown as { recall: ReturnType<typeof vi.fn> }).recall = vi.fn(async () => ({
      contract: "owned-recall-v1",
      profile: "recall_normal",
      packetId: "p1",
      principal: "owner",
      status: "ok",
      items: [],
      text: "RECALLED",
      effective: { maxItems: 10, maxOutputBytes: 1000, deadlineMs: 1000, policyVersion: 1 },
      stageOutcomes: {},
      omissionReasons: [],
    }));
    createAbmindPiExtension({
      host: HOST,
      client: fake,
      onRecallDelivered: (packet) => delivered.push(packet),
    })(pi as never);
    const context = ctx();
    await pi.emit("session_start", { type: "session_start", reason: "startup" }, context);
    await pi.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "p", systemPrompt: "" }, context);
    const recall = pi.tools.find(tool => tool.name === "memory_recall")!;
    await recall.execute("id", { keywords: ["x"] });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ text: "RECALLED" });
  });

  it("registers the shared tools and refuses when memory is off", async () => {
    const { pi } = extension({ host: { session: () => ({ principalId: "owner", memory: false }) } });
    expect(pi.tools.map(tool => tool.name).sort()).toEqual(["memory_correct", "memory_recall", "memory_store", "secret_find", "wiki_declare", "wiki_read", "wiki_search", "wiki_write"]);
    const recall = pi.tools.find(tool => tool.name === "memory_recall")!;
    await expect(recall.execute("id", { keywords: ["x"] })).rejects.toThrow("unavailable");
  });
});
