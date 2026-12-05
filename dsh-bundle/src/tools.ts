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
import type {
  ParameterPropertySpec,
  ParameterSchemaSpec,
  PostToolDecision,
  ToolDefinition,
  ToolExecution,
  ToolExecutionResult,
  ValueSchemaSpec,
} from "@deepseek-ai/dsh-tools";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ContentBlock, UserMessage } from "@deepseek-ai/dsh-llm";
import type {} from "@deepseek-ai/dsh-shell";
import type {} from "@deepseek-ai/dsh-shell-env";
import type {} from "@deepseek-ai/dsh-sandbox-policy";
import type {} from "@deepseek-ai/dsh-working-directory";
import {
  SHARED_TOOL_DEFINITIONS,
  handleMemoryRecallTool,
  handleMemoryStoreTool,
  handleMemoryCorrectTool,
  handleSecretFindTool,
  handleWikiDeclareTool,
  handleWikiReadTool,
  handleWikiSearchTool,
  handleWikiWriteTool,
  resolveSealedSecretHandle,
} from "abmind";
import type { AbmindClient, SecretHandleStore, SharedToolDefinition, SharedToolResult } from "abmind";
import type { AbmindConnection, ConnectionLogger } from "abmind";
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringEnum(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : undefined;
}

function numberEnum(value: unknown): readonly number[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === "number" && Number.isFinite(entry))
    ? value
    : undefined;
}

/** Map one shared JSON-schema node to dsh's closed value-schema grammar. */
function valueSchemaFromJson(property: Record<string, unknown>): ValueSchemaSpec {
  const description = typeof property["description"] === "string"
    ? { description: property["description"] }
    : {};
  switch (property["type"]) {
    case "string": {
      const values = stringEnum(property["enum"]);
      return { type: "string", ...description, ...(values !== undefined ? { enum: values } : {}) };
    }
    case "integer": {
      const values = numberEnum(property["enum"]);
      return { type: "integer", ...description, ...(values !== undefined ? { enum: values } : {}) };
    }
    case "number": {
      const values = numberEnum(property["enum"]);
      return { type: "number", ...description, ...(values !== undefined ? { enum: values } : {}) };
    }
    case "boolean":
      return { type: "boolean", ...description };
    case "array": {
      const items = property["items"];
      return {
        type: "array",
        ...description,
        ...(isRecord(items) ? { items: valueSchemaFromJson(items) } : {}),
      };
    }
    case "object":
      return {
        type: "object",
        ...description,
        additionalProperties: property["additionalProperties"] !== false,
      };
    default:
      throw new Error(`unsupported shared tool parameter type: ${String(property["type"])}`);
  }
}

/**
 * Map a shared JSON-schema definition to dsh's parameter descriptor grammar.
 * The definitions stay the one source; this module owns no copy.
 */
function parametersFromDefinition(definition: SharedToolDefinition): ParameterSchemaSpec {
  const schema = definition.inputSchema as {
    properties?: Record<string, Record<string, unknown>>;
    required?: readonly string[];
  };
  const required = new Set(schema.required ?? []);
  const parameters: Record<string, ParameterPropertySpec> = {};
  for (const [name, property] of Object.entries(schema.properties ?? {})) {
    parameters[name] = {
      ...valueSchemaFromJson(property),
      ...(required.has(name) ? { required: true } : {}),
    };
  }
  return parameters;
}

export function createMemoryTools(deps: ToolDeps): ToolDefinition[] {
  const sharedTools = SHARED_TOOL_DEFINITIONS.map((definition) => defineTool({
    name: definition.name,
    description: definition.description,
    parameters: parametersFromDefinition(definition),
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const { identity, turnKind } = deps.runtime.identityFor(requireAgent(exec));
      const client = await requireClient(deps);
      switch (definition.name) {
        case "memory_recall":
          return unwrap(await handleMemoryRecallTool(args, { client, identity })).text;
        case "memory_store":
          return JSON.stringify(unwrap(await handleMemoryStoreTool(args, { client, identity })), null, 2);
        case "memory_correct":
          return JSON.stringify(unwrap(await handleMemoryCorrectTool(args, { client, identity })), null, 2);
        case "secret_find":
          return JSON.stringify(unwrap(await handleSecretFindTool(args, { client, identity }, deps.secretStore)), null, 2);
        case "wiki_declare":
          return JSON.stringify(unwrap(await handleWikiDeclareTool(args, { client, identity, turnKind })), null, 2);
        case "wiki_read": {
          const read = unwrap(await handleWikiReadTool(args, { client, identity }));
          return `[wiki ${read.topic}/${read.page} version ${read.version}]\n${read.incomplete ? "[wiki operation incomplete]\n" : ""}\n${read.content}${read.citations.length > 0 ? `\n\n[citations: ${read.citations.map((citation) => `${citation.ref}=${citation.status}`).join("; ")}]` : ""}`;
        }
        case "wiki_search":
          return JSON.stringify(unwrap(await handleWikiSearchTool(args, { client, identity })), null, 2);
        case "wiki_write":
          return JSON.stringify(unwrap(await handleWikiWriteTool(args, { client, identity, turnKind })), null, 2);
      }
    },
  }));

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

  return [...sharedTools, secretExec];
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
