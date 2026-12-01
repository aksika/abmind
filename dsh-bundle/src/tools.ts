/**
 * Native memory tools, sealed secret execution, and the tool-result scrub.
 *
 * The three shared definitions and handlers come from abmind; this module
 * maps their JSON schemas to dsh definitions and supplies the current
 * execution identity. `secret_exec` is bundle-owned because dsh's bash tool
 * takes no caller environment.
 */

import type { Context } from "@deepseek-ai/cordis";
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { PostToolDecision, ToolDefinition, ToolExecution, ToolExecutionResult } from "@deepseek-ai/dsh-tools";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ContentBlock, UserMessage } from "@deepseek-ai/dsh-llm";
import type {} from "@deepseek-ai/dsh-shell";
import type {} from "@deepseek-ai/dsh-shell-env";
import type {} from "@deepseek-ai/dsh-sandbox-policy";
import type {} from "@deepseek-ai/dsh-working-directory";
import {
  handleMemoryRecallTool,
  handleMemoryStoreTool,
  handleSecretFindTool,
  resolveSealedSecretHandle,
} from "abmind";
import type { AbmindClient, SecretHandleStore, SharedToolResult } from "abmind";
import type { AbmindConnection, ConnectionLogger } from "./connection.js";
import type { BundleRuntime } from "./runtime.js";

const SECRET_ENV_NAME = /^ABMIND_SECRET_[A-Z0-9_]+$/;
const SECRET_ENV_MAX = 16;
const SECRET_RESULT_PLACEHOLDER = "[abmind sealed secret]";
/** Values shorter than this are not scrubbed: they would rewrite ordinary text. */
const SECRET_SCRUB_MIN_LENGTH = 4;
const SECRET_SCRUB_MAX_VALUES = 64;

export interface ToolDeps {
  readonly ctx: Context;
  readonly connection: AbmindConnection;
  readonly logger: ConnectionLogger;
  readonly runtime: BundleRuntime;
  readonly secretStore: SecretHandleStore;
  readonly scrubber: SecretScrubber;
}

/** Every value `secret_exec` resolved in this process, replaced in tool results. */
export class SecretScrubber {
  private readonly values = new Set<string>();

  add(value: string): void {
    if (value.length < SECRET_SCRUB_MIN_LENGTH) return;
    this.values.add(value);
    while (this.values.size > SECRET_SCRUB_MAX_VALUES) {
      const oldest = this.values.values().next();
      if (oldest.done) break;
      this.values.delete(oldest.value);
    }
  }

  get empty(): boolean {
    return this.values.size === 0;
  }

  scrub(text: string): string {
    let result = text;
    for (const value of this.values) result = result.split(value).join(SECRET_RESULT_PLACEHOLDER);
    return result;
  }

  scrubContent(content: readonly ContentBlock[]): ContentBlock[] {
    return content.map(block => block.type === "text" ? { ...block, text: this.scrub(block.text) } : block);
  }

  scrubMessage(message: UserMessage): UserMessage {
    return { ...message, content: this.scrubContent(message.content) };
  }
}

function requireAgent(exec: ToolExecution): Agent {
  if (exec.agent === undefined) throw new Error("memory tools require an owning agent session");
  return exec.agent;
}

async function requireClient(deps: ToolDeps): Promise<AbmindClient> {
  const connected = await deps.connection.get(deps.logger);
  if (connected === null) throw new Error(`abmind memory is unavailable: ${deps.connection.unavailableReason()}`);
  return connected.client;
}

function unwrap<T>(result: SharedToolResult<T>): T {
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
  return result.result;
}

const TEXT_OUTPUT = {
  schema: { type: "string" },
  render: (_args: unknown, value: string): ContentBlock[] => [{ type: "text", text: value }],
} as const;

export function createMemoryTools(deps: ToolDeps): ToolDefinition[] {
  const recall = defineTool({
    name: "memory_recall",
    description: "Search the owner's long-term memory deliberately. Returns the owner-rendered recall packet.",
    parameters: {
      query: { type: "string", required: true, description: "What to recall, in the owner's words." },
      profile: {
        type: "string",
        enum: ["recall_fast", "recall_normal", "recall_full"],
        description: "Recall depth; defaults to recall_normal.",
      },
      limit: { type: "integer", description: "Maximum items, 1-50." },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const { identity } = deps.runtime.identityFor(requireAgent(exec));
      const client = await requireClient(deps);
      return unwrap(await handleMemoryRecallTool(args, { client, identity })).text;
    },
  });

  const store = defineTool({
    name: "memory_store",
    description: "Store one durable memory. There is no store quota; class-3 sealed stores are main-origin only.",
    parameters: {
      text: { type: "string", required: true, description: "The memory to store." },
      original: { type: "string", description: "The owner's original wording; defaults to text." },
      memoryType: {
        type: "string",
        enum: ["fact", "decision", "preference", "event", "lesson", "feedback", "story", "secret"],
      },
      classification: { type: "integer", description: "0-3; 3 is a sealed secret and needs sealedLabel." },
      sealedLabel: { type: "string", description: "Required for class 3: the label shown to the model." },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const { identity } = deps.runtime.identityFor(requireAgent(exec));
      const client = await requireClient(deps);
      return JSON.stringify(unwrap(await handleMemoryStoreTool(args, { client, identity })), null, 2);
    },
  });

  const find = defineTool({
    name: "secret_find",
    description: "Find sealed secret labels. Returns opaque handles only; plaintext never reaches the model. Local transport and main origin only.",
    parameters: {
      query: { type: "string", required: true, description: "Label text to search for." },
      limit: { type: "integer", description: "Maximum handles, 1-25." },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const { identity } = deps.runtime.identityFor(requireAgent(exec));
      const client = await requireClient(deps);
      return JSON.stringify(unwrap(await handleSecretFindTool(args, { client, identity }, deps.secretStore)), null, 2);
    },
  });

  const secretExec = defineTool({
    name: "secret_exec",
    description: "Run a bash command with sealed secrets in its environment. Pass handles from secret_find in secret_env under ABMIND_SECRET_* names; the value never enters the command text.",
    parameters: {
      command: { type: "string", required: true, description: "The bash command to execute." },
      secret_env: {
        type: "object",
        additionalProperties: true,
        description: "Environment entries whose values are secret_find handles, for example {\"ABMIND_SECRET_TOKEN\": \"sealed-...\"}.",
      },
      timeoutMs: { type: "number", description: "Timeout in milliseconds." },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const agent = requireAgent(exec);
      const { identity } = deps.runtime.identityFor(agent);
      const client = await requireClient(deps);
      if (!client.hasLocalTrust) throw new Error("secret_exec requires a local abmind transport");
      const env = await resolveSecretEnvironment(args.secret_env, deps.secretStore, identity.executionId, client);
      for (const value of Object.values(env)) deps.scrubber.add(value);
      const { ctx } = deps;
      // The same standing sandbox policy as dsh's bash tool; without an
      // escalation request nothing asks for approval, and the values exist
      // only in the child environment.
      const sandboxPolicy = ctx.shell.sandboxMode === undefined
        ? undefined
        : ctx.sandboxPolicy.resolve({ session: agent.session });
      const dshEnv = ctx.get("shellEnv")?.collect(exec);
      const spec = ctx.shell.resolve({
        command: args.command,
        workdir: await ctx.workingDirectory.ensure(agent, exec.signal),
        env,
        signal: exec.signal,
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        ...(dshEnv !== undefined ? { dshEnv } : {}),
        ...(sandboxPolicy !== undefined ? { sandboxPolicy } : {}),
      });
      const result = await (await ctx.shell.execute(spec)).result();
      if (result.aborted) throw new Error("secret_exec was cancelled");
      const body = [
        `exitCode: ${result.exitCode ?? "null"}`,
        ...(result.timedOut ? ["timedOut: true"] : []),
        ...(result.signal !== null ? [`signal: ${result.signal}`] : []),
        ...(result.stdout.text !== "" ? [`stdout:\n${result.stdout.text}`] : []),
        ...(result.stderr.text !== "" ? [`stderr:\n${result.stderr.text}`] : []),
      ].join("\n");
      return deps.scrubber.scrub(body);
    },
  });

  return [recall, store, find, secretExec];
}

async function resolveSecretEnvironment(
  raw: unknown,
  store: SecretHandleStore,
  executionId: string,
  client: AbmindClient,
): Promise<Record<string, string>> {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("secret_env must be an object of ABMIND_SECRET_* names to secret_find handles");
  }
  const entries = Object.entries(raw);
  if (entries.length > SECRET_ENV_MAX) throw new Error(`secret_env accepts at most ${SECRET_ENV_MAX} entries`);
  const resolved: Record<string, string> = {};
  for (const [name, handle] of entries) {
    if (!SECRET_ENV_NAME.test(name)) {
      throw new Error(`secret_env name "${name}" must match ABMIND_SECRET_[A-Z0-9_]+`);
    }
    if (typeof handle !== "string") {
      throw new Error(`secret_env value for "${name}" must be a handle returned by secret_find`);
    }
    // Handles are bound to the turn that issued them (#1968).
    const value = await resolveSealedSecretHandle(client, store, handle, executionId);
    if (!value.ok) throw new Error(`secret handle for "${name}" could not be resolved (${value.code})`);
    resolved[name] = value.value;
  }
  return resolved;
}

/**
 * Defense in depth: every resolved value is replaced in every tool result,
 * whichever tool printed it. Registered first, so it scrubs the outcome of
 * every later post-execute listener.
 */
export function scrubListener(scrubber: SecretScrubber) {
  return async (
    _exec: ToolExecution,
    result: Readonly<ToolExecutionResult>,
    next: () => Promise<PostToolDecision>,
  ): Promise<PostToolDecision> => {
    const decision = await next();
    if (scrubber.empty) return decision;
    const additionalContexts = decision.additionalContexts?.map(message => scrubber.scrubMessage(message));
    const contexts = additionalContexts !== undefined ? { additionalContexts } : {};
    if (decision.kind === "block") return { ...decision, feedback: scrubber.scrubContent(decision.feedback), ...contexts };
    // A value replacement is re-rendered by the registry after this waterfall.
    if (decision.value !== undefined) return { ...decision, ...contexts };
    return { kind: "accept", content: scrubber.scrubContent(decision.content ?? result.content), ...contexts };
  };
}
