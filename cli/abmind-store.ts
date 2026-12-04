#!/usr/bin/env node
/**
 * abmind-store — standalone CLI for agent-initiated memory storage.
 *
 * Persists a memory via MemoryBackend.instantStore(), or dispatches to
 * the --delete-ids cascade path. Legacy boost/demote/merge/reclassify
 * mutation paths were retired with the legacy edit surface (#1939 2c).
 *
 * Output (success): { "stored": true, "memoriesCount": 1 }
 * Output (error):   { "stored": false, "error": "<reason>" }
 */

import { join } from "node:path";
import { appendFileSync } from "node:fs";
import { runCli } from "../src/cli-runner.js";
import type { FlagSpec } from "../src/cli-flags.js";
import { parseFlags } from "../src/cli-flags.js";
import { DIRECT_STORE_MEMORY_TYPES, isDirectStoreMemoryType, type InstantStoreParams } from "../src/mem-types.js";
import {
  acceptedEmotionTags,
  acceptedImportanceFlags,
  isValidConfidence,
  isValidEmotionScore,
  normalizeKeywords,
  normalizeTopic,
} from "../src/personal-metadata.js";
import { abmindHome } from "../src/mem-paths.js";

// --- Flag spec (shared via cli-flags) ---

export const STORE_FLAGS: readonly FlagSpec[] = [
  { name: "translated", type: "string", aliases: ["--content-en"] },
  { name: "original", type: "string", aliases: ["--content-original"] },
  { name: "memory-type", type: "string" },
  { name: "emotion-score", type: "number" },
  { name: "emotion-tags", type: "string" },
  { name: "emotion-context", type: "string" },
  { name: "user-id", type: "string", aliases: ["--chat-id"] },
  { name: "keyword", type: "string", aliases: ["--tags"] },
  { name: "keywords", type: "string" },
  { name: "importance", type: "string" },
  { name: "confidence", type: "number" },
  { name: "topic", type: "string" },
  { name: "source-ids", type: "string" },
  { name: "source", type: "string" },
  { name: "classification", type: "number" },
  { name: "sealed-label", type: "string" },
  { name: "sealed-keyword", type: "string" },
  { name: "delete-ids", type: "string" },
];

// --- Legacy RawArgs shape kept for cli/abmind-store.test.ts compatibility ---

export type RawArgs = {
  contentEn?: string;
  contentOriginal?: string;
  memoryType?: string;
  emotionScore?: string;
  emotionTags?: string;
  emotionContext?: string;
  userId?: string;
  keyword?: string;
  keywords?: string;
  importance?: string;
  confidence?: string;
  sourceMessageIds?: string;
  source?: string;
  topic?: string;
  classification?: string;
  sealedLabel?: string;
  sealedKeyword?: string;
  deleteIds?: string;
};

/** Convert the new FlagValues shape to the legacy RawArgs shape. */
function toRaw(f: Record<string, string | number | boolean | undefined>): RawArgs {
  const s = (k: string): string | undefined => f[k] === undefined ? undefined : String(f[k]);
  return {
    contentEn: s("translated"),
    contentOriginal: s("original"),
    memoryType: s("memory-type"),
    emotionScore: s("emotion-score"),
    emotionTags: s("emotion-tags"),
    emotionContext: s("emotion-context"),
    userId: s("user-id"),
    keyword: s("keyword"),
    keywords: s("keywords"),
    importance: s("importance"),
    confidence: s("confidence"),
    sourceMessageIds: s("source-ids"),
    source: s("source"),
    topic: s("topic"),
    classification: s("classification"),
    sealedLabel: s("sealed-label"),
    sealedKeyword: s("sealed-keyword"),
    deleteIds: s("delete-ids"),
  };
}

/**
 * Legacy exported parser. Takes raw argv (as from process.argv). Kept as a
 * thin wrapper over parseFlags for cli/abmind-store.test.ts compatibility.
 */
export function parseArgs(argv: string[]): RawArgs {
  return toRaw(parseFlags(argv.slice(2), STORE_FLAGS));
}

/** Validate store-specific business rules. */
export function validateArgs(raw: RawArgs): { ok: true; params: InstantStoreParams } | { ok: false; error: string } {
  if (!raw.contentOriginal) return { ok: false, error: "content-original is required" };
  if (!raw.memoryType) return { ok: false, error: "memory-type is required" };
  if (raw.emotionScore === undefined) return { ok: false, error: "emotion-score is required" };
  if (!raw.userId) return { ok: false, error: "user-id is required" };

  if (!isDirectStoreMemoryType(raw.memoryType)) return { ok: false, error: "invalid memory_type" };

  // --source remains a classification preset only (#1980).
  let presetClassification: number | undefined;
  if (raw.source === "internet") presetClassification = 0;
  else if (raw.source === "private") presetClassification = 2;

  const emotionScore = Number(raw.emotionScore);
  if (!isValidEmotionScore(emotionScore)) return { ok: false, error: "emotion-score must be an integer from -5 to 5" };
  const confidence = raw.confidence === undefined ? 3 : Number(raw.confidence);
  if (!isValidConfidence(confidence)) return { ok: false, error: "confidence must be an integer from 1 to 5" };
  const tagResult = acceptedEmotionTags((raw.emotionTags ?? "").split(","));
  const keywords = normalizeKeywords([
    ...(raw.keywords ?? "").split(","),
    ...(raw.keyword ?? "").split(","),
  ].filter(Boolean));
  const importanceFlags = acceptedImportanceFlags((raw.importance ?? "").split(","));

  const classification = raw.classification ? parseInt(raw.classification, 10) : presetClassification;
  // Sealed stores (#1930 class-3 decision): the exact value travels in
  // --original and is encrypted into a sealed durable; --translated is
  // ignored and the descriptive label must come from --sealed-label so a
  // value can never slip into the label slot by accident.
  if (classification !== undefined && classification >= 3) {
    if (!raw.sealedLabel?.trim()) return { ok: false, error: "sealed stores require --sealed-label" };
  } else if (!raw.contentEn) {
    return { ok: false, error: "content-en is required" };
  }

  return {
    ok: true,
    params: {
      userId: raw.userId,
      contentEn: raw.contentEn ?? "",
      contentOriginal: raw.contentOriginal,
      memoryType: raw.memoryType,
      emotionScore,
      confidence,
      ...(tagResult.accepted.length > 0 ? { emotionTags: tagResult.accepted.join(",") } : {}),
      emotionContext: raw.emotionContext || undefined,
      ...(keywords.length > 0 ? { keywords } : {}),
      importanceFlags,
      keyword: raw.keyword,
      classification,
      sealedLabel: raw.sealedLabel || undefined,
      sealedKeyword: raw.sealedKeyword || undefined,
      topic: normalizeTopic(raw.topic) ?? undefined,
    },
  };
}

// --- CLI entry ---

await runCli(import.meta.url, {
  name: "abmind-store",
  help: `Usage:
  abmind store --translated <text> --original <text> --memory-type <type> --emotion-score <n> --user-id <id>

Options:
  --translated <text>     English content (alias: --content-en)
  --original <text>       Original content (alias: --content-original)
  --memory-type <type>    fact | decision | preference | event | lesson | feedback | story | goal | secret
  --emotion-score <n>     Emotion score, -5..5 (required)
  --emotion-tags <tags>   Comma-separated emotion tags
  --emotion-context <t>   Why it was emotional (max 300 chars)
  --confidence <n>        Certainty 1-5 (default 3)
  --topic <topic>         Lower-case claim topic
  --keywords <list>       Comma-separated retrieval keywords
  --importance <list>     Comma-separated salience flags
  --user-id <id>          User ID (alias: --chat-id)
  --keyword <kw>          Single keyword (alias: --tags)
  --source-ids <ids>      Source message IDs
  --classification <n>    Classification level
  --delete-ids <ids>      Cascade delete by message IDs (requires --user-id)`,
  flags: STORE_FLAGS,
  handler: async ({ args, backend }) => {
    const raw = toRaw(args);

    // --delete-ids path
    if (raw.deleteIds) {
      if (!raw.userId) {
        console.log(JSON.stringify({ deleted: false, error: "--user-id is required with --delete-ids" }));
        process.exitCode = 1; return;
      }
      const ids = raw.deleteIds.split(",").map(s => parseInt(s.trim(), 10)).filter(n => Number.isFinite(n) && n >= 1);
      if (ids.length === 0) {
        console.log(JSON.stringify({ deleted: false, error: "no valid IDs in --delete-ids" }));
        process.exitCode = 1; return;
      }
      const result = await backend.cascadeDelete({ userId: raw.userId, messageIds: ids });
      console.log(JSON.stringify({ deleted: true, ...result }));
      return;
    }

    // Normal store path
    const validation = validateArgs(raw);
    if (!validation.ok) {
      console.log(JSON.stringify({ stored: false, error: validation.error }));
      process.exitCode = 1; return;
    }

    // Prompt injection scan for model-originated CLI stores. Sealed stores
    // skip it: the exact value is encrypted at rest and never enters a prompt.
    const trust = 0;
    if (trust < 5 && (validation.params.classification ?? 1) < 3) {
      const { scanForInjection } = await import("../src/injection-scanner.js");
      const scan = scanForInjection(validation.params.contentEn);
      if (scan.safe && validation.params.contentOriginal) {
        const scan2 = scanForInjection(validation.params.contentOriginal);
        if (!scan2.safe) Object.assign(scan, scan2);
      }
      if (!scan.safe) {
        const top = scan.flags[0]!;
        const logLine = `${new Date().toLocaleString("sv-SE")} BLOCKED category=${top.category} matched="${top.pattern}" score=${scan.score} trust=${trust} content="${validation.params.contentEn.slice(0, 120)}"\n`;
        const logPath = join(abmindHome(), "logs", "prompt_injection.log");
        try { appendFileSync(logPath, logLine); } catch { /* best-effort */ }
        console.log(JSON.stringify({ stored: false, error: `Prompt injection detected (${top.category}): "${top.pattern}"`, blocked: true }));
        process.exitCode = 1; return;
      }
    }

    const result = await backend.instantStore({ ...validation.params, createdBy: "cli:store" });
    console.log(JSON.stringify(result));
  },
});
