/**
 * Message placement. abmind returns text; this module wraps it with the
 * bundle's own wording and creates durable dsh user messages.
 */

import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import type { SessionContextBlocks, SessionRefresh } from "abmind";
import type { MemoryPlacement } from "./projection.js";

export const START_OPEN = "[ABMIND MEMORY - context, do not reply to this section]";
export const START_CLOSE = "[/ABMIND MEMORY]";
export const RECALL_OPEN = "[MEMORY CONTEXT]";
export const RECALL_CLOSE = "[/MEMORY CONTEXT]";
export const REFRESH_OPEN = "[ABMIND MEMORY REFRESH]";
export const REFRESH_CLOSE = "[/ABMIND MEMORY REFRESH]";
export const REPORT_OPEN = "[ABMIND SLEEP REPORT]";
export const REPORT_CLOSE = "[/ABMIND SLEEP REPORT]";

/** The owned-recall `recall_fast` output bound; capacity may only shrink it. */
const RECALL_FAST_MAX_OUTPUT_BYTES = 2_000;
const RECALL_OVERHEAD_BYTES = Buffer.byteLength(`${RECALL_OPEN}\n\n${RECALL_CLOSE}`, "utf-8");

/** Per-turn recall capacity: the fast bound minus this bundle's wrapper. */
export function recallCapacity(): { maxOutputBytes: number } {
  return { maxOutputBytes: RECALL_FAST_MAX_OUTPUT_BYTES - RECALL_OVERHEAD_BYTES };
}

function joinBlocks(parts: readonly string[]): string {
  return parts.map(part => part.trim()).filter(part => part.length > 0).join("\n\n");
}

function source(phase: MemoryPlacement, version: string | undefined): UserMessage["source"] {
  const versioned = version !== undefined ? { version } : {};
  switch (phase) {
    case "report":
      return { kind: "abmind-memory", phase, form: "notice", summary: "abmind sleep report" };
    case "recall":
      return { kind: "abmind-memory", phase, form: "recall" };
    case "start":
    case "refresh":
      // A refresh supersedes the owner files an earlier start or refresh placed.
      return { kind: "abmind-memory", phase, form: "snapshot", sections: [], ...versioned };
  }
}

function message(phase: MemoryPlacement, open: string, body: string, close: string, version?: string): UserMessage | null {
  if (body.trim() === "") return null;
  return createUserMessage({
    content: [{ type: "text", text: `${open}\n${body}\n${close}` }],
    source: source(phase, version),
  });
}

/** Session-start blocks in reading order; the persona goes to the system prompt instead. */
export function startMessage(blocks: SessionContextBlocks): UserMessage | null {
  const body = joinBlocks([blocks.profile, blocks.notes, blocks.coreFacts, blocks.recall, blocks.wakeUp]);
  return message("start", START_OPEN, body, START_CLOSE, blocks.version);
}

export function refreshMessage(refresh: SessionRefresh): UserMessage | null {
  const body = joinBlocks([refresh.profile, refresh.notes, refresh.coreFacts]);
  return message("refresh", REFRESH_OPEN, body, REFRESH_CLOSE, refresh.version);
}

/** Owner recall text, verbatim inside the wrapper. */
export function recallMessage(text: string): UserMessage | null {
  return message("recall", RECALL_OPEN, text, RECALL_CLOSE);
}

export function reportMessage(text: string): UserMessage | null {
  return message("report", REPORT_OPEN, text.trim(), REPORT_CLOSE);
}

/** True for every message this bundle placed. */
export function isBundleMessage(message: UserMessage): boolean {
  return message.source.kind === "abmind-memory";
}

/** The owner-file version a placed start or refresh message carries. */
export function placedVersion(message: UserMessage): string | undefined {
  const placed = message.source;
  if (placed.kind !== "abmind-memory" || (placed.phase !== "start" && placed.phase !== "refresh")) return undefined;
  return placed.version;
}
