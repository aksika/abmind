/**
 * memory-renderer.ts — plain owner-facing memory lines (#1980).
 *
 * Every durable line is full English with a readable metadata prefix; unknown
 * fields are omitted. There is no compressed wire codec.
 */

import { localMonth } from "./local-time.js";
import { decodeStringList } from "./personal-metadata.js";

export interface RenderMemoryInput {
  content_en: string;
  topic?: string;
  emotion_score?: number | null;
  emotion_tags?: string;
  importance_flags?: string;
  memory_type?: string;
  confidence?: number;
  date?: string;
  createdAt?: number;
  /** Optional conversational-turn role. When set, the line names the author. */
  role?: "user" | "assistant" | "USER" | "ASSISTANT";
}

/** Render a memory for injection as plain text with a metadata prefix. */
export function renderMemory(input: RenderMemoryInput): string {
  const type = input.memory_type ?? "fact";
  const date = input.date ?? (input.createdAt ? localMonth(new Date(input.createdAt)) : "");
  const parts: string[] = [];
  const role = input.role ? input.role.toLowerCase() : "";
  if (role && role !== "assistant") parts.push(role.toUpperCase());
  parts.push(type);
  if (date) parts.push(date);
  if (typeof input.emotion_score === "number" && Number.isFinite(input.emotion_score)) {
    const score = input.emotion_score >= 0 ? `+${input.emotion_score}` : String(input.emotion_score);
    const tags = decodeStringList(input.emotion_tags);
    parts.push(`emotion ${score}${tags.length > 0 ? ` (${tags.join(", ")})` : ""}`);
  }
  if (typeof input.confidence === "number" && Number.isFinite(input.confidence)) {
    parts.push(`confidence ${input.confidence}`);
  }
  const importance = decodeStringList(input.importance_flags);
  if (importance.length > 0) parts.push(`importance ${importance.join(", ")}`);
  if (input.topic && input.topic !== "general") parts.push(`topic ${input.topic}`);
  return `${parts.join(" · ")} — ${input.content_en}`;
}
