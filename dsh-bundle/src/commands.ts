/**
 * Operator commands. `/memory` is the status/owner surface and `/sleep` is
 * the provider surface; both execute without a model turn, and only in owner
 * sessions: an IM passthrough could otherwise run them from a group chat.
 */

import type { Context } from "@deepseek-ai/cordis";
import type { CommandInvocation, CommandResult } from "@deepseek-ai/dsh-commands";
import { handleMemoryRecallTool, handleMemoryStoreTool } from "abmind";
import type { AbmindClient } from "abmind";
import type { AbmindConnection, ConnectionLogger } from "./connection.js";
import type { ResolvedConfig } from "./config.js";
import type { BundleRuntime } from "./runtime.js";
import { isOwnerSession } from "./session-policy.js";
import type { SleepProvider } from "./sleep.js";

const MEMORY_USAGE = "usage: /memory [status|facts|questions [dismiss <id>]|recall <query>|store <text>]";
const SLEEP_USAGE = "usage: /sleep [status|now|resume]";

export interface CommandDeps {
  readonly config: ResolvedConfig;
  readonly connection: AbmindConnection;
  readonly logger: ConnectionLogger;
  readonly runtime: BundleRuntime;
  readonly sleep: SleepProvider;
}

function failure(what: string, error: unknown): CommandResult {
  return { kind: "error", text: `${what} failed: ${error instanceof Error ? error.message : String(error)}` };
}

export function registerCommands(ctx: Context, deps: CommandDeps): void {
  ctx.commands.register({
    name: "memory",
    description: "Inspect or use abmind memory",
    input: { hint: "[status|facts|questions [dismiss <id>]|recall <query>|store <text>]" },
    handler: invocation => ownerOnly(invocation, deps, () => memoryCommand(invocation, deps)),
  });
  ctx.commands.register({
    name: "sleep",
    description: "Inspect or start abmind sleep maintenance",
    input: { hint: "[status|now|resume]" },
    handler: invocation => ownerOnly(invocation, deps, () => sleepCommand(invocation, deps)),
  });
}

async function ownerOnly(invocation: CommandInvocation, deps: CommandDeps, run: () => Promise<CommandResult>): Promise<CommandResult> {
  if (!isOwnerSession(deps.runtime.policyFor(invocation.agent))) {
    return { kind: "error", text: "abmind memory is not available in this session" };
  }
  return run();
}

function words(invocation: CommandInvocation): { verb: string | undefined; argument: string } {
  const [verb, ...rest] = invocation.rawInput.trim().split(/\s+/u).filter(word => word !== "");
  return { verb, argument: rest.join(" ") };
}

async function memoryCommand(invocation: CommandInvocation, deps: CommandDeps): Promise<CommandResult> {
  const { verb = "status", argument } = words(invocation);
  const connected = await deps.connection.get(deps.logger);
  if (connected === null) return { kind: "error", text: `memory unavailable: ${deps.connection.unavailableReason()}` };
  const { client } = connected;
  switch (verb) {
    case "status":
      return statusResult(client, deps);
    case "facts":
      return factsResult(client, deps);
    case "questions":
      return questionsResult(client, deps, argument);
    case "recall": {
      if (argument === "") return { kind: "error", text: "usage: /memory recall <query>" };
      const result = await handleMemoryRecallTool({ query: argument }, { client, identity: deps.runtime.commandIdentity(invocation.agent) });
      if (!result.ok) return { kind: "error", text: `${result.code}: ${result.message}` };
      return { kind: "success", text: result.result.text === "" ? "(no memories matched)" : result.result.text };
    }
    case "store": {
      if (argument === "") return { kind: "error", text: "usage: /memory store <text>" };
      const result = await handleMemoryStoreTool({ text: argument }, { client, identity: deps.runtime.commandIdentity(invocation.agent) });
      if (!result.ok) return { kind: "error", text: `${result.code}: ${result.message}` };
      return { kind: "success", text: JSON.stringify(result.result, null, 2) };
    }
    default:
      return { kind: "error", text: MEMORY_USAGE };
  }
}

async function statusResult(client: AbmindClient, deps: CommandDeps): Promise<CommandResult> {
  const snapshot = deps.connection.snapshot();
  let runtime: Awaited<ReturnType<typeof client.privateMemory.getRuntimeStatus>>;
  try {
    runtime = await deps.connection.call(client.privateMemory.getRuntimeStatus({ userId: deps.config.principalId }), "memory status");
  } catch (error: unknown) {
    return failure("memory status", error);
  }
  const lines = [
    "abmind memory",
    `  connection: connected (${deps.connection.remote ? "remote" : "local"})`,
    ...(snapshot.status === "connected" ? [`  daemon: ${snapshot.version}`] : []),
  ];
  if (runtime !== null) {
    lines.push(`  messages: ${runtime.totalMessages}`, `  memories: ${runtime.extractedMemories}`);
    if (runtime.memoryTest) lines.push("  ! MEMORY_TEST=ON - memory-derived context is suppressed; probes remain valid");
  }
  return { kind: "success", text: lines.join("\n") };
}

async function factsResult(client: AbmindClient, deps: CommandDeps): Promise<CommandResult> {
  try {
    const facts = await deps.connection.call(client.privateMemory.getCoreKnowledge({ userId: deps.config.principalId }), "core facts");
    return { kind: "success", text: facts.trim() === "" ? "(no core facts)" : facts };
  } catch (error: unknown) {
    return failure("core facts", error);
  }
}

async function questionsResult(client: AbmindClient, deps: CommandDeps, argument: string): Promise<CommandResult> {
  const [action, id] = argument.split(/\s+/u);
  const userId = deps.config.principalId;
  if (action === "dismiss") {
    if (id === undefined || id === "") return { kind: "error", text: "usage: /memory questions dismiss <id>" };
    try {
      const result = await deps.connection.call(client.privateMemory.dreamQuestions.dismiss({ userId, questionId: id }), "dismiss");
      return { kind: "success", text: `question ${id}: ${result.status}` };
    } catch (error: unknown) {
      return failure("dismiss", error);
    }
  }
  try {
    const result = await deps.connection.call(client.privateMemory.dreamQuestions.list(userId, undefined, 20), "questions");
    const open = result.questions.filter(question => question.status === "pending" || question.status === "asked");
    if (open.length === 0) return { kind: "success", text: "(no open questions)" };
    return { kind: "success", text: open.map(question => `${question.id}  ${question.question}`).join("\n") };
  } catch (error: unknown) {
    return failure("questions", error);
  }
}

async function sleepCommand(invocation: CommandInvocation, deps: CommandDeps): Promise<CommandResult> {
  const { verb = "status" } = words(invocation);
  if (verb !== "status" && verb !== "now" && verb !== "resume") return { kind: "error", text: SLEEP_USAGE };
  const connected = await deps.connection.get(deps.logger);
  if (connected === null) {
    if (verb === "status") return { kind: "success", text: `${deps.sleep.statusText()}\nmemory unavailable: ${deps.connection.unavailableReason()}` };
    return { kind: "error", text: `memory unavailable: ${deps.connection.unavailableReason()}` };
  }
  const { client } = connected;
  try {
    if (verb === "status") {
      const status = await deps.connection.call(client.sleep.status(), "sleep status");
      const { active, last } = status;
      return {
        kind: "success",
        text: [
          deps.sleep.statusText(),
          `state: ${status.state}`,
          ...(active !== undefined ? [`active: ${active.runId} (${active.mode}, ${active.percent}%)`] : []),
          ...(last !== undefined ? [
            `last: ${last.status}${last.finishedAt !== undefined ? ` at ${new Date(last.finishedAt).toISOString()}` : ""}${last.resumable ? " (resumable)" : ""}`,
            ...(last.report !== undefined && last.report.trim() !== "" ? [last.report.trim()] : []),
          ] : []),
        ].join("\n"),
      };
    }
    const result = verb === "now"
      ? await deps.connection.call(client.sleep.start("manual"), "sleep now")
      : await deps.connection.call(client.sleep.resume(), "sleep resume");
    return {
      kind: result.status === "accepted" || result.status === "already_running" ? "success" : "error",
      text: `sleep ${verb}: ${result.status}${result.reason !== undefined ? ` (${result.reason})` : ""}`,
    };
  } catch (error: unknown) {
    return failure(`sleep ${verb}`, error);
  }
}
