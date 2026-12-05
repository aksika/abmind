/**
 * Shared memory tools for Pi. Definitions and handlers come from abmind; the
 * extension only maps their JSON schemas to Pi tool definitions and supplies
 * the current execution identity. Tool authorization stays host-side.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import type { AbmindClient } from "../src/abmind-client.js";
import type { ExecutionIdentity, TurnKind } from "../src/host-integration/types.js";
import type { SecretHandleStore } from "../src/host-integration/shared-tools.js";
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
} from "../src/host-integration/shared-tools.js";

export interface SharedToolAccess {
  client(): AbmindClient | null;
  identity(): ExecutionIdentity | null;
  turnKind?(): TurnKind | undefined;
  secretStore: SecretHandleStore;
  onRecallDelivered?(packet: import("../src/owned-recall-contract.js").OwnedRecallPacket): void;
}

function citationNote(citations: readonly import("../src/wiki/types.js").WikiCitation[]): string {
  if (citations.length === 0) return "";
  return `\n\n[citations: ${citations.map((citation) => `${citation.ref}=${citation.status}`).join("; ")}]`;
}

function requireAccess(access: SharedToolAccess): { client: AbmindClient; identity: ExecutionIdentity } {
  const client = access.client();
  const identity = access.identity();
  if (client === null || identity === null) throw new Error("abmind memory is unavailable");
  return { client, identity };
}

export function registerSharedTools(pi: ExtensionAPI, access: SharedToolAccess): void {
  for (const definition of SHARED_TOOL_DEFINITIONS) {
    pi.registerTool({
      name: definition.name,
      label: definition.name,
      description: definition.description,
      // Pi tool schemas are TypeBox schemas; the shared definitions are the
      // same JSON-schema values, owned by abmind's host contract.
      parameters: definition.inputSchema as unknown as TSchema,
      async execute(_toolCallId: string, params: Record<string, unknown>) {
        const { client, identity } = requireAccess(access);
        let text: string;
        switch (definition.name) {
          case "memory_recall": {
            const result = await handleMemoryRecallTool(params, { client, identity });
            if (result.ok) {
              try {
                access.onRecallDelivered?.(result.result);
              } catch {
                // Host evidence tracking is best effort; never fail the recall.
              }
            }
            text = result.ok ? result.result.text : `${result.code}: ${result.message}`;
            break;
          }
          case "memory_store": {
            const result = await handleMemoryStoreTool(params, { client, identity });
            text = result.ok ? JSON.stringify(result.result, null, 2) : `${result.code}: ${result.message}`;
            break;
          }
          case "memory_correct": {
            const result = await handleMemoryCorrectTool(params, { client, identity });
            text = result.ok ? JSON.stringify(result.result, null, 2) : `${result.code}: ${result.message}`;
            break;
          }
          case "secret_find": {
            const result = await handleSecretFindTool(params, { client, identity }, access.secretStore);
            text = result.ok ? JSON.stringify(result.result, null, 2) : `${result.code}: ${result.message}`;
            break;
          }
          case "wiki_declare": {
            const result = await handleWikiDeclareTool(params, { client, identity, turnKind: access.turnKind?.() });
            text = result.ok ? JSON.stringify(result.result, null, 2) : `${result.code}: ${result.message}`;
            break;
          }
          case "wiki_read": {
            const result = await handleWikiReadTool(params, { client, identity });
            text = result.ok
              ? `[wiki ${result.result.topic}/${result.result.page} version ${result.result.version}]\n${result.result.incomplete ? "[wiki operation incomplete]\n" : ""}\n${result.result.content}${citationNote(result.result.citations)}`
              : `${result.code}: ${result.message}`;
            break;
          }
          case "wiki_search": {
            const result = await handleWikiSearchTool(params, { client, identity });
            text = result.ok ? JSON.stringify(result.result, null, 2) : `${result.code}: ${result.message}`;
            break;
          }
          case "wiki_write": {
            const result = await handleWikiWriteTool(params, { client, identity, turnKind: access.turnKind?.() });
            text = result.ok ? JSON.stringify(result.result, null, 2) : `${result.code}: ${result.message}`;
            break;
          }
        }
        return { content: [{ type: "text" as const, text }], details: {} };
      },
    });
  }
}
