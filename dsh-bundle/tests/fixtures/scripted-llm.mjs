/**
 * Deterministic model for the headless E2E: the model (and nothing else in
 * the composition) is a fixture. Every request is logged as one JSON line so
 * the test can assert exactly what reached the model.
 *
 * Owner tasks start with "E2E" and carry markers (STORE_THIS, RECALL_THIS,
 * SECRET_THIS, SUBAGENT_THIS, BIG_USAGE, WAIT:<name>). Every other request is
 * a sleep step or a compaction summary and gets a step-shaped answer.
 */

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { LlmAdapter } from "@deepseek-ai/dsh-llm";

const MODEL = "scripted";
/** Ordinary steps stay far below the compaction threshold (80% of this). */
const CONTEXT_WINDOW = 100_000;
/** Reported for a BIG_USAGE reply: above that threshold, so the next step compacts. */
const BIG_USAGE_TOKENS = 90_000;
const WAIT_LIMIT_MS = 120_000;

function textOf(content) {
  if (typeof content === "string") return content;
  return (content ?? []).filter(block => block.type === "text").map(block => block.text).join("");
}

/** The newest user message that is not a bundle placement or harness context. */
function taskOf(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== "user") continue;
    const text = textOf(message.content);
    if (text.startsWith("[ABMIND") || text.startsWith("[MEMORY CONTEXT]") || text.startsWith("<system-reminder>")) continue;
    return text;
  }
  return "";
}

function log(options, task) {
  const file = process.env.ABMIND_E2E_REQUESTS;
  if (!file) return;
  const system = options.messages.filter(message => message.role === "system").map(message => textOf(message.content));
  appendFileSync(file, `${JSON.stringify({
    task: task.slice(0, 200),
    system: system.join("\n"),
    messages: options.messages
      .filter(message => message.role !== "system")
      .map(message => ({ role: message.role, text: textOf(message.content).slice(0, 4000) })),
    tools: (options.tools ?? []).map(tool => tool.name),
  })}\n`);
}

/** Block this reply until the test signals `<name>.go`. */
async function waitFor(name, signal) {
  const dir = process.env.ABMIND_E2E_SYNC;
  writeFileSync(join(dir, `${name}.called`), "1");
  const deadline = Date.now() + WAIT_LIMIT_MS;
  while (!existsSync(join(dir, `${name}.go`))) {
    signal?.throwIfAborted();
    if (Date.now() > deadline) throw new Error(`scripted model: no ${name}.go within ${WAIT_LIMIT_MS}ms`);
    await sleep(50);
  }
}

function toolNameOf(messages, callId) {
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const block of message.content ?? []) {
      if (block.type === "tool-call" && block.id === callId) return block.name;
    }
  }
  return undefined;
}

/** A durable support ref as it appears in a recall packet line. */
function supportRefIn(text) {
  const match = /\(db:durable:([1-9]\d*):([^:()]+):([1-9]\d*)\)/u.exec(text ?? "");
  return match === null ? undefined : `db:durable:${match[1]}:${match[2]}:${match[3]}`;
}

/** The newest placed recall block, if the turn got one. */
function placedRecallRef(messages) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "user") continue;
    const text = textOf(message.content);
    if (!text.startsWith("[MEMORY CONTEXT]")) continue;
    const ref = supportRefIn(text);
    if (ref !== undefined) return ref;
  }
  return undefined;
}

function replyWithSupport(text, ref) {
  return textChunks(ref === undefined ? text : `${text} [SUPPORT: ${ref}]`);
}

class ScriptedAdapter extends LlmAdapter {
  providerInfo(provider) {
    return { id: provider, name: "Scripted" };
  }

  listModels(provider) {
    return Promise.resolve([{ provider, id: MODEL, name: "Scripted model", inputModalities: ["text"] }]);
  }

  resolveModel(provider, model) {
    return Promise.resolve({
      provider,
      id: model,
      name: "Scripted model",
      inputModalities: ["text"],
      context: { contextWindow: CONTEXT_WINDOW },
      defaultMaxTokens: 256,
    });
  }

  async *stream(options) {
    options.signal?.throwIfAborted();
    const messages = options.messages;
    const task = taskOf(messages);
    log(options, task);
    const last = messages[messages.length - 1];
    const tool = last?.role === "tool" ? { name: toolNameOf(messages, last.toolCallId), text: textOf(last.content) } : null;
    if (task.startsWith("E2E")) {
      yield* await ownerTurn(task, tool, options.signal, messages);
      return;
    }
    if (task.includes("SUBAGENT_REPLY")) {
      yield* textChunks("SUBAGENT_REPLY");
      return;
    }
    yield* sleepStep(task, tool);
  }
}

async function ownerTurn(task, tool, signal, messages) {
  if (tool !== null) {
    if (tool.name === "secret_find") {
      const handle = JSON.parse(tool.text).secrets?.[0]?.handle;
      return toolChunks("secret_exec", {
        command: "printf 'secret=%s' \"$ABMIND_SECRET_TOKEN\"",
        secret_env: { ABMIND_SECRET_TOKEN: handle },
      });
    }
    if (tool.name === "memory_recall" && task.includes("C2_RECALL_AFTER")) {
      return replyWithSupport("The corrected harbor goal is to open the north pier ferry terminal by spring.", supportRefIn(tool.text));
    }
    if (tool.name === "memory_recall" && (task.includes("C2_CORRECT") || task.includes("C2_SCHEDULED"))) {
      const ref = supportRefIn(tool.text);
      if (ref === undefined) return textChunks("NO_REF");
      const text = task.includes("C2_SCHEDULED")
        ? "The owner's harbor goal is to open the east pier ferry terminal by spring."
        : "The owner's harbor goal is to open the north pier ferry terminal by spring.";
      return toolChunks("memory_correct", { ref, action: "correct", text });
    }
    if (tool.name === "memory_recall" && task.includes("C1_TOOL")) {
      return replyWithSupport("The harbor goal is to open the north harbor ferry terminal by spring.", supportRefIn(tool.text));
    }
    if (tool.name === "memory_correct") return textChunks(`CORRECTION ${tool.text}`);
    return textChunks(`TOOL_DONE ${tool.name}`);
  }
  const wait = task.match(/WAIT:([a-z0-9-]+)/u);
  if (wait) await waitFor(wait[1], signal);
  if (task.includes("STORE_SEALED")) {
    return toolChunks("memory_store", { text: "e2e-sealed-value", memoryType: "secret", classification: 3, sealedLabel: "scheduled e2e" });
  }
  if (task.includes("C1_STORE_GOAL")) {
    const goal = "The owner's harbor goal is to open the north harbor ferry terminal by spring.";
    return toolChunks("memory_store", {
      text: goal,
      original: goal,
      memoryType: "goal",
      emotionScore: 3,
      emotionTags: ["hope", "pride"],
      emotionContext: "The owner sounded determined about the harbor project.",
      confidence: 4,
      topic: "harbor-project",
      keywords: ["harbor", "ferry", "terminal", "spring", "north pier"],
      importance: ["milestone"],
    });
  }
  if (task.includes("C1_TOOL")) {
    return toolChunks("memory_recall", {
      keywords: ["harbor", "ferry", "terminal"],
      text: "harbor project goal",
      profile: "recall_normal",
    });
  }
  if (task.includes("C2_CORRECT") || task.includes("C2_SCHEDULED") || task.includes("C2_RECALL_AFTER")) {
    return toolChunks("memory_recall", {
      keywords: ["harbor", "ferry", "goal"],
      text: "harbor project goal",
      profile: "recall_normal",
    });
  }
  if (task.includes("C1_AUTO")) {
    return replyWithSupport(
      "The harbor goal is to open the north harbor ferry terminal by spring.",
      placedRecallRef(messages),
    );
  }
  if (task.includes("STORE_THIS")) {
    return toolChunks("memory_store", { text: "The owner keeps bees on the roof.", memoryType: "fact" });
  }
  if (task.includes("RECALL_THIS")) {
    return toolChunks("memory_recall", { query: "what color does the owner like?", profile: "recall_normal" });
  }
  if (task.includes("SECRET_THIS")) return toolChunks("secret_find", { query: "e2e token" });
  if (task.includes("SUBAGENT_THIS")) {
    return toolChunks("subagent", { description: "memory probe", prompt: "Say SUBAGENT_REPLY and nothing else." });
  }
  return textChunks("OWNER_REPLY", task.includes("BIG_USAGE") ? BIG_USAGE_TOKENS : 40);
}

/** Answers shaped to each sleep step's completion contract. Steps are told
 * apart by their own level-1 heading: later prompts quote earlier output. */
function* sleepStep(task, tool) {
  const step = heading => new RegExp(`^# ${heading}`, "mu").test(task);
  if (step("Final Review and Repair")) {
    yield* textChunks("No faults found.\nVERDICT: accepted reason=\"the e2e run needs no repair\"");
    return;
  }
  if (task.includes("PROPOSAL-EXTRACTION-V1")) {
    const ids = [...task.matchAll(/\[src=(\d+)\]/gu)].map(match => match[1]);
    yield* textChunks(ids.map(id => `DECLINE srcmsg=${id} reason="e2e fixture"`).join("\n"));
    return;
  }
  if (task.includes("Update the summary incorporating these new messages")) {
    yield* textChunks("- The owner asked about their favorite color and got an answer.");
    return;
  }
  if (step("GC Noise Messages")) {
    yield* textChunks("[]");
    return;
  }
  if (step("Retrospective$")) {
    const daily = task.match(/\/[^\s"'`]*\/daily\/[^\s"'`]*\.md/u)?.[0];
    if (tool === null && daily !== undefined) {
      // First try a write outside the daily folder: the sandbox must refuse it.
      yield* toolChunks("write", { file_path: join(daily, "..", "..", "core", "outside-e2e.md"), content: "outside" });
      return;
    }
    if (tool?.name === "write" && daily !== undefined && !readFileSync(daily, "utf8").includes("## Retrospective")) {
      const before = readFileSync(daily, "utf8");
      yield* toolChunks("write", { file_path: daily, content: `${before}\n## Retrospective\n\nA quiet day; one question, answered.\n` });
      return;
    }
    yield* textChunks("Appended the retrospective to the daily file.");
    return;
  }
  if (step("Clarification Questions")) {
    yield* textChunks("NO_QUESTIONS");
    return;
  }
  if (step("Open Loops$")) {
    yield* textChunks("NO_LOOP_CHANGES");
    return;
  }
  if (step("Post-Retro Derivation")) {
    yield* textChunks("No knowledge changes.");
    return;
  }
  if (step("Skill Review$")) {
    yield* textChunks("no recommendations");
    return;
  }
  yield* textChunks("No changes.");
}

function* textChunks(text, inputTokens = 40) {
  yield { type: "block-start", index: 0, blockType: "text" };
  yield { type: "text-delta", index: 0, text };
  yield { type: "block-end", index: 0, block: { type: "text", text } };
  yield { type: "usage", usage: { inputTokens, outputTokens: 10 } };
  yield { type: "finish", reason: { kind: "stop" } };
}

function* toolChunks(name, args) {
  const argumentsText = JSON.stringify(args);
  const id = `scripted-${name}-${Math.random().toString(36).slice(2, 8)}`;
  yield { type: "block-start", index: 0, blockType: "tool-call" };
  yield { type: "tool-call-delta", index: 0, id, name, argumentsDelta: argumentsText };
  yield { type: "block-end", index: 0, block: { type: "tool-call", id, name, arguments: argumentsText } };
  yield { type: "usage", usage: { inputTokens: 40, outputTokens: 10 } };
  yield { type: "finish", reason: { kind: "tool-calls" } };
}

export const name = "scripted-llm";
export const inject = ["llm"];

export function apply(ctx) {
  ctx.llm.registerAdapter(["scripted"], new ScriptedAdapter());
}
