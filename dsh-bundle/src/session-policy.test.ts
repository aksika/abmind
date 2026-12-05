import { describe, expect, it } from "vitest";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import type { Session } from "@deepseek-ai/dsh-session";
import { buildIdentity, classifySession, memoryToolDenies, originForTurn, stepInput } from "./session-policy.js";
import type { ImLookupLike } from "./session-policy.js";
import type { Config } from "./config.js";
import { recallMessage } from "./placement.js";

const config: Config = { principalId: "owner" };

function session(header: Record<string, unknown>, id = "s1"): Session {
  return { id, header } as unknown as Session;
}

/** The two IM reads classification makes: the session record and each bound chat. */
function im(record: { key: string; bindings?: { chat: string }[] } | undefined, chats: Record<string, string> = {}): ImLookupLike {
  return {
    sessions: { get: (id: string) => (id === "s1" ? record : undefined) },
    chat: (key: string) => (chats[key] === undefined ? undefined : { ref: { type: chats[key] } }),
  };
}

function message(kind: string, text: string, extra: Record<string, unknown> = {}): UserMessage {
  return createUserMessage({ content: [{ type: "text", text }], source: { kind, ...extra } as never });
}

describe("session classification", () => {
  it("gives memory only to direct conversations among IM sessions", () => {
    const cases: [string, { key: string; bindings?: { chat: string }[] }, Record<string, string>, string][] = [
      ["direct chat", { key: "conversation:bot|u1", bindings: [{ chat: "bot|u1" }] }, { "bot|u1": "direct" }, "im-direct"],
      ["group chat", { key: "conversation:bot|g1", bindings: [{ chat: "bot|g1" }] }, { "bot|g1": "group" }, "im-shared"],
      ["topic chat", { key: "conversation:bot|t1", bindings: [{ chat: "bot|t1" }] }, { "bot|t1": "topic" }, "im-shared"],
      ["direct plus group", { key: "conversation:bot|u1", bindings: [{ chat: "bot|u1" }, { chat: "bot|g1" }] }, { "bot|u1": "direct", "bot|g1": "group" }, "im-shared"],
      ["unknown chat", { key: "conversation:bot|u1", bindings: [{ chat: "bot|u1" }] }, {}, "im-shared"],
      ["no binding", { key: "conversation:bot|u1", bindings: [] }, {}, "im-shared"],
      ["dispatcher", { key: "im:dispatcher", bindings: [{ chat: "bot|u1" }] }, { "bot|u1": "direct" }, "im-shared"],
      ["task", { key: "task:42" }, {}, "subagent"],
      ["one-shot", { key: "oneshot:msg-1" }, {}, "subagent"],
    ];
    for (const [label, record, chats, expected] of cases) {
      expect(classifySession(session({}), config, im(record, chats), new Set()).class, label).toBe(expected);
    }
    const direct = classifySession(session({}), config, im(cases[0]![1], cases[0]![2]), new Set());
    expect(direct).toMatchObject({ purpose: "conversation", capture: true, automaticRecall: true, injectSessionStart: true });
    const shared = classifySession(session({}), config, im(cases[1]![1], cases[1]![2]), new Set());
    expect(shared).toMatchObject({ capture: false, automaticRecall: false, injectSessionStart: false });
  });

  it("treats non-IM sessions as owner work, subagents and maintenance as memoryless", () => {
    expect(classifySession(session({}), config, im(undefined), new Set())).toMatchObject({ class: "owner", purpose: "work" });
    expect(classifySession(session({}), config, undefined, new Set()).class).toBe("owner");
    const direct = im({ key: "conversation:bot|u1", bindings: [{ chat: "bot|u1" }] }, { "bot|u1": "direct" });
    expect(classifySession(session({ origin: "subagent" }), config, direct, new Set()).class).toBe("subagent");
    expect(classifySession(session({}), config, direct, new Set(["s1"])).class).toBe("maintenance");
  });

  it("applies preset, workspace and global purpose overrides in that order", () => {
    const override: Config = {
      ...config,
      purpose: "work",
      purposeByWorkspace: { "/w": "conversation" },
      purposeByPreset: { chat: "conversation" },
    };
    expect(classifySession(session({ agentPreset: "chat", cwd: "/other" }), override, undefined, new Set()).purpose).toBe("conversation");
    expect(classifySession(session({ cwd: "/w" }), override, undefined, new Set()).purpose).toBe("conversation");
    expect(classifySession(session({ cwd: "/other" }), override, undefined, new Set()).purpose).toBe("work");
  });

  it("hides memory tools by session class and the executor over a remote transport", () => {
    const policy = (record: { key: string }) => classifySession(session({}), config, im(record), new Set());
    expect(memoryToolDenies(policy({ key: "im:dispatcher" }), false)).toEqual(["memory_recall", "memory_store", "memory_correct", "secret_find", "secret_exec", "wiki_declare", "wiki_read", "wiki_search", "wiki_write"]);
    expect(memoryToolDenies(policy({ key: "task:1" }), false)).toEqual(["memory_store", "memory_correct", "secret_find", "secret_exec", "wiki_declare", "wiki_write"]);
    const owner = classifySession(session({}), config, undefined, new Set());
    expect(memoryToolDenies(owner, false)).toEqual([]);
    expect(memoryToolDenies(owner, true)).toEqual(["secret_exec"]);
  });

  it("marks schedule-sourced turns as cron", () => {
    const owner = classifySession(session({}), config, undefined, new Set());
    expect(originForTurn(owner, true)).toBe("cron");
    expect(originForTurn(owner, false)).toBe("main");
  });
});

describe("step input", () => {
  const runtimeContext = message("runtime-context", "<system-reminder>cwd: /w</system-reminder>", { form: "snapshot", sections: [] });

  it("is the owner text verbatim, without runtime context or bundle placements", () => {
    const input = stepInput([recallMessage("old recall")!, message("user", "what is my favorite color?"), runtimeContext], true);
    expect(input).toEqual({ kind: "user", prompt: "what is my favorite color?", index: 1 });
    expect(stepInput([message("im", "<message>hi</message>")], false)?.kind).toBe("user");
  });

  it("is nothing for a step of only harness context", () => {
    expect(stepInput([runtimeContext], true)).toBeNull();
    expect(stepInput([message("todo-reminder", "remember the todo list")], true)).toBeNull();
    expect(stepInput([], false)).toBeNull();
  });

  it("is a schedule or relay only when it opens the turn", () => {
    expect(stepInput([message("schedule", "daily digest"), runtimeContext], true)).toMatchObject({ kind: "scheduled", prompt: "daily digest" });
    expect(stepInput([message("schedule", "[SCHEDULE CHANGE] notice")], false)).toBeNull();
    const relay = message("agent-message", "please summarize", { form: "relay", senderSessionId: "other" });
    expect(stepInput([relay], true)).toMatchObject({ kind: "synthetic", prompt: "please summarize" });
    expect(stepInput([relay], false)).toBeNull();
    expect(stepInput([message("schedule", "change notice"), message("user", "hello")], true)).toMatchObject({ kind: "user", prompt: "hello" });
  });
});

describe("identity", () => {
  it("derives the execution id from the dsh session and turn, with no generation", () => {
    expect(buildIdentity({ principalId: "owner", sessionId: "dsh-session", turn: 3, origin: "main", purpose: "work" })).toEqual({
      principalId: "owner",
      conversationId: "dsh-session",
      executionId: "dsh:dsh-session:turn:3",
      purpose: "work",
      host: "dsh",
      origin: "main",
      automaticWriteOwner: "owner",
    });
  });
});
