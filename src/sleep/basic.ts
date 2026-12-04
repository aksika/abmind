/**
 * Basic sleep level — single-shot combined prompt.
 *
 * One LLM call. The model emits a daily summary + memory list in one turn,
 * abmind parses the output and persists both. Frontier-model-only — no retry,
 * no budget, no multi-step orchestration. Plan: docs/plans/163-sleep-to-abmind.md.
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { logInfo, logWarn, logError } from "../mem-logger.js";
import { MemoryManager, getMemoryDb } from "../memory-manager.js";
import { writeDailyFile } from "./sleep-daily-summary.js";
import { sleepStepDeadlineMs } from "./step-deadlines.js";
import type { SleepRuntime } from "./contracts.js";
import type { MemoryConfig } from "../memory-config.js";

const TAG = "sleep-basic";

import { SLEEP_EXTRACTION_MEMORY_TYPES, type SleepExtractionMemoryType } from "../mem-types.js";
import { acceptedEmotionTags, acceptedImportanceFlags, isValidConfidence, isValidEmotionScore } from "../personal-metadata.js";

const VALID_TYPES: ReadonlySet<string> = new Set(SLEEP_EXTRACTION_MEMORY_TYPES);

/** Memory types accepted by the Basic prompt's `[type]` prefix. */
type MemoryType = SleepExtractionMemoryType;

interface BasicMemory {
  type: MemoryType;
  content: string;
  emotionScore?: number;
  emotionTags?: string[];
  emotionContext?: string;
  confidence?: number;
  topic?: string;
  keywords?: string[];
  importanceFlags?: string[];
}

export interface BasicOpts {
  runtime: SleepRuntime;
  memoryConfig: MemoryConfig;
  userId: string;
  /** ISO date YYYY-MM-DD — start of the range (oldest). */
  dateStart: string;
  /** ISO date YYYY-MM-DD — end of the range (newest). Same as dateStart for single-day runs. */
  dateEnd: string;
  /** Pre-formatted messages block substituted into {MESSAGES}. */
  messages: string;
  /** Override prompt path for tests. */
  promptPath?: string;
}

export interface BasicResult {
  ok: boolean;
  dailyPath: string | null;
  memoriesStored: number;
  /** Non-fatal parse warnings (unknown types, malformed lines). */
  warnings: string[];
  /** Fatal error if the run failed. */
  error?: string;
}

/** Run the Basic one-shot cycle. Returns structured result instead of throwing. */
export async function runBasicCycle(opts: BasicOpts): Promise<BasicResult> {
  const warnings: string[] = [];

  // Load prompt template
  const promptPath = opts.promptPath ?? defaultPromptPath();
  let template: string;
  try {
    template = readFileSync(promptPath, "utf-8");
  } catch (err) {
    const msg = `Failed to read Basic prompt at ${promptPath}: ${err instanceof Error ? err.message : String(err)}`;
    logError(TAG, msg);
    return { ok: false, dailyPath: null, memoriesStored: 0, warnings, error: msg };
  }

  const prompt = template
    .replace(/\{DATE_START\}/g, opts.dateStart)
    .replace(/\{DATE_END\}/g, opts.dateEnd)
    .replace(/\{MESSAGES\}/g, opts.messages);

  // Call LLM. #1353: Basic is a single-shot cycle outside runSleepCycle's run
  // identity — synthesize a local runId/stepId/signal to satisfy the shared
  // SleepRuntime contract without inventing a second public API shape.
  // #1611: the basic level establishes its logical deadline before its single
  // runtime request.
  logInfo(TAG, `Basic cycle: ${opts.dateStart}..${opts.dateEnd}`);
  let rawResponse: string;
  try {
    const res = await opts.runtime.complete({ prompt, stepId: "basic", runId: randomUUID(), signal: new AbortController().signal, deadlineAt: Date.now() + sleepStepDeadlineMs("basic") });
    rawResponse = typeof res === "string" ? res : res.text;
  } catch (err) {
    const msg = `LLM call failed: ${err instanceof Error ? err.message : String(err)}`;
    logError(TAG, msg);
    return { ok: false, dailyPath: null, memoriesStored: 0, warnings, error: msg };
  }

  if (!rawResponse || !rawResponse.trim()) {
    const msg = "LLM returned empty response";
    logError(TAG, msg);
    return { ok: false, dailyPath: null, memoriesStored: 0, warnings, error: msg };
  }

  // Parse
  const parsed = parseBasicResponse(rawResponse, warnings);
  if (!parsed.ok) {
    logRawResponse(opts.memoryConfig.memoryDir, rawResponse);
    return { ok: false, dailyPath: null, memoriesStored: 0, warnings, error: parsed.error };
  }

  // Write daily. The covered window is the CLI date range; the filename is
  // the write instant (#1821).
  const startMs = Date.parse(`${opts.dateStart}T00:00:00Z`);
  const endMs = Date.parse(`${opts.dateEnd}T00:00:00Z`) + 86_400_000 - 1;
  // Insert memories
  const memory = new MemoryManager(opts.memoryConfig);
  await memory.initialize({ skipEmbeddingCheck: true });
  // #1863: assert the run principal before any write and bind owner
  // provenance to the daily. The manager holds the owner snapshot.
  const sleepData = memory.getSleepData();
  try {
    sleepData.assertWritePrincipal(opts.userId);
  } catch (err) {
    const msg = `Basic refused: run principal is not the primary owner (${err instanceof Error ? err.message : String(err)})`;
    logError(TAG, msg);
    return { ok: false, dailyPath: null, memoriesStored: 0, warnings, error: msg };
  }
  const dailyPath = writeDailyFile(opts.memoryConfig.memoryDir, startMs, endMs, parsed.daily, Date.now(), opts.userId);
  logInfo(TAG, `Daily written: ${dailyPath}`);

  let memoriesStored = 0;
  try {
    // #1930 M2: Dreamy proposals settle through the single new-model writer:
    // settled exchanges group into episodes, proposals promote only with
    // verbatim source support (else explicit decline, never fabricated).
    const { settleSleepProposals } = await import("../personal-sleep.js");
    const settled = await settleSleepProposals(getMemoryDb(memory)!, memory.editor.getMutationStore(), {
      owner: opts.userId,
      actorId: "sleep:basic",
      memoryDir: opts.memoryConfig.memoryDir,
      runId: randomUUID(),
      step: "basic",
      watermarkTs: startMs - 1,
      coveredThroughTs: endMs,
      proposals: parsed.memories.map((m) => ({
        memoryType: m.type,
        content: m.content,
        ...(m.emotionScore !== undefined ? { emotionScore: m.emotionScore } : {}),
        ...(m.emotionTags !== undefined ? { emotionTags: m.emotionTags } : {}),
        ...(m.emotionContext !== undefined ? { emotionContext: m.emotionContext } : {}),
        ...(m.confidence !== undefined ? { confidence: m.confidence } : {}),
        ...(m.topic !== undefined ? { topic: m.topic } : {}),
        ...(m.keywords !== undefined ? { keywords: m.keywords } : {}),
        ...(m.importanceFlags !== undefined ? { importanceFlags: m.importanceFlags } : {}),
      })),
      embeddingProvider: memory.getEmbeddingProvider(),
    });
    memoriesStored = settled.promoted;
    if (settled.declined > 0) {
      const w = `${settled.declined} proposal(s) declined (no verbatim source support or not allowed for a work-purpose source; see sleep receipts)`;
      warnings.push(w);
      logWarn(TAG, w);
    }
  } catch (err) {
    const msg = `Basic settlement failed: ${err instanceof Error ? err.message : String(err)}`;
    logError(TAG, msg);
    return { ok: false, dailyPath, memoriesStored: 0, warnings, error: msg };
  } finally {
    memory.close();
  }

  logInfo(TAG, `🏁 Basic: ${memoriesStored} memories stored, ${warnings.length} warnings`);
  return { ok: true, dailyPath, memoriesStored, warnings };
}

interface ParsedResponse {
  ok: boolean;
  daily: string;
  memories: BasicMemory[];
  error?: string;
}

/** Parse the Basic output. Exported for tests. */
export function parseBasicResponse(raw: string, warnings: string[]): ParsedResponse {
  // Strip leading/trailing markdown code fences — frontier models often wrap.
  const stripped = raw
    .replace(/^\s*```[a-zA-Z0-9_-]*\n?/, "")
    .replace(/\n?```\s*$/, "")
    .trim();

  const dailyStart = stripped.indexOf("===DAILY===");
  const memoriesStart = stripped.indexOf("===MEMORIES===");
  const endMarker = stripped.indexOf("===END===");

  if (dailyStart === -1) return { ok: false, daily: "", memories: [], error: "Missing ===DAILY=== marker" };
  if (memoriesStart === -1) return { ok: false, daily: "", memories: [], error: "Missing ===MEMORIES=== marker" };
  if (endMarker === -1) return { ok: false, daily: "", memories: [], error: "Missing ===END=== marker" };
  if (memoriesStart < dailyStart) return { ok: false, daily: "", memories: [], error: "===MEMORIES=== appears before ===DAILY===" };
  if (endMarker < memoriesStart) return { ok: false, daily: "", memories: [], error: "===END=== appears before ===MEMORIES===" };

  const daily = stripped.slice(dailyStart + "===DAILY===".length, memoriesStart).trim();
  if (!daily) return { ok: false, daily: "", memories: [], error: "Empty ===DAILY=== section" };

  const memoriesRaw = stripped.slice(memoriesStart + "===MEMORIES===".length, endMarker).trim();
  const memories: BasicMemory[] = [];
  if (memoriesRaw) {
    for (const line of memoriesRaw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const match = trimmed.match(/^\[([a-z_]+)\]\s+(.+)$/);
      if (!match) {
        warnings.push(`Malformed memory line (no [type] prefix): ${trimmed.slice(0, 80)}`);
        continue;
      }
      const [, type, body] = match;
      if (!VALID_TYPES.has(type!)) {
        warnings.push(`Unknown memory type '[${type}]' — skipping line`);
        continue;
      }
      const [contentPart, metadataPart] = body!.split("||", 2);
      const content = (contentPart ?? "").trim();
      if (!content) {
        warnings.push(`Empty memory content for type [${type}] — skipping line`);
        continue;
      }
      const memory: BasicMemory = { type: type as MemoryType, content };
      if (metadataPart !== undefined) {
        const args = new Map<string, string>();
        const re = /([a-z_]+)=("(?:[^"\\]|\\.)*"|\S+)/gi;
        let arg: RegExpExecArray | null;
        while ((arg = re.exec(metadataPart)) !== null) {
          let value = arg[2] ?? "";
          if (value.startsWith('"')) {
            try { value = JSON.parse(value) as string; } catch { continue; }
          }
          args.set((arg[1] ?? "").toLowerCase(), value);
        }
        const emotion = args.get("emotion");
        if (emotion !== undefined) {
          const score = /^-?\d+$/.test(emotion) ? Number(emotion) : Number.NaN;
          if (isValidEmotionScore(score)) memory.emotionScore = score;
          else warnings.push(`Invalid emotion '${emotion}' — dropped`);
        }
        const tags = args.get("tags");
        if (tags !== undefined) memory.emotionTags = acceptedEmotionTags(tags.split(",")).accepted;
        const context = args.get("context");
        if (context !== undefined) memory.emotionContext = context.slice(0, 300);
        const confidence = args.get("confidence");
        if (confidence !== undefined) {
          const value = /^\d+$/.test(confidence) ? Number(confidence) : Number.NaN;
          if (isValidConfidence(value)) memory.confidence = value;
          else warnings.push(`Invalid confidence '${confidence}' — dropped`);
        }
        const topic = args.get("topic");
        if (topic !== undefined) memory.topic = topic.trim().toLowerCase().slice(0, 64);
        const keywords = args.get("keywords");
        if (keywords !== undefined) memory.keywords = keywords.split(",").map((k) => k.trim()).filter(Boolean).slice(0, 12);
        const importance = args.get("importance");
        if (importance !== undefined) memory.importanceFlags = acceptedImportanceFlags(importance.split(","));
      }
      memories.push(memory);
    }
  }

  return { ok: true, daily, memories };
}

/** Default prompt location — ships inside the abmind package. */
function defaultPromptPath(): string {
  const hereDir = dirname(fileURLToPath(import.meta.url));
  // src/sleep/ → package root → prompts/sleep/basic.md
  return join(hereDir, "..", "..", "prompts", "sleep", "basic.md");
}

/** Log raw LLM output to $ABMIND_HOME/logs/sleep-basic-<ts>.log for forensics when parse fails. */
function logRawResponse(memoryDir: string, raw: string): void {
  try {
    const logsDir = join(memoryDir, "..", "logs");
    mkdirSync(logsDir, { recursive: true });
    const path = join(logsDir, `sleep-basic-${Date.now()}.log`);
    writeFileSync(path, raw);
    logWarn(TAG, `Raw LLM output written to ${path} for forensics`);
  } catch { /* best-effort */ }
}
