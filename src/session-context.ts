import type { MemoryManager } from "./memory-manager.js";
import { localTime, localDateTime } from "./local-time.js";
import { logWarn } from "./mem-logger.js";
import { parseArtifactOwner, parseDailyWrittenAt, parseLegacyDailyWriteTs } from "./sleep/sleep-daily-summary.js";
import { getAbmindEnv } from "./env-schema.js";
import { join } from "node:path";
import { readdirSync, readFileSync } from "node:fs";
import { getMemoryDb } from "./memory-manager.js";
import { requirePersonalRoute } from "./personal-readiness.js";
import { isMemoryTestMode } from "./core-composition.js";
import { loadActiveTrends, loadSessionTone, renderToneLine } from "./personal-emotion.js";
import { PERSONAL_EXTRACTION_SQL } from "./sleep/session-classification.js";
import type { CoreParts } from "./core-composition.js";

export const SESSION_HISTORY_MIN_PAIRS = 8;

export interface SessionContextComposition {
  readonly memoryTest: boolean;
  readonly wakeUp: string;
  /** Session-start history; empty under MEMORY_TEST. */
  readonly recall: string;
  /** Model-bound core parts (MEMORY_TEST suppression already applied). */
  readonly parts: CoreParts;
  readonly stats: { messages: number; dailies: number; weeklies: number; quarterlies: number; usedBytes: number; budget: number };
}

/**
 * #1968 — the one session-context composition behind
 * `private.assembleSessionContext` and the lifecycle full-context response.
 * It reuses the existing history builder and core-part reader; callers only
 * choose budgets and how to project/owner-gate the result.
 */
export function composeSessionContext(
  memory: MemoryManager,
  userId: string,
  opts: { modelContextTokens?: number; wakeUpMaxChars?: number; includeHistory?: boolean } = {},
): SessionContextComposition {
  const memoryTest = isMemoryTestMode();
  const includeHistory = opts.includeHistory ?? true;
  const session = includeHistory && !memoryTest
    ? buildSessionStartContext(memory, userId, opts.modelContextTokens)
    : includeHistory
      ? buildSessionStartContext(memory, userId, opts.modelContextTokens, { skipDailies: true, skipMessages: true })
      : { text: null as string | null, stats: { messages: 0, dailies: 0, weeklies: 0, quarterlies: 0, usedBytes: 0, budget: 0 } };
  return {
    memoryTest,
    wakeUp: memory.buildWakeUp(userId, opts.wakeUpMaxChars, memoryTest ? { suppressFlashback: true } : undefined),
    recall: session.text ?? "",
    parts: memory.getSessionParts(),
    stats: session.stats,
  };
}

type MsgRow = { role: string; content: string; timestamp: number };
type Pair = { user: MsgRow; assistant?: MsgRow };

/**
 * Build session-start context for injection after /new, /reset, or restart.
 * Budget-based interleaved fill: dailies + recent message pairs (#615, #867).
 */
export function buildSessionStartContext(memory: MemoryManager, userId: string, modelContextTokens?: number, opts?: { skipDailies?: boolean; skipMessages?: boolean; maxAgeMs?: number; now?: number }): { text: string | null; stats: { messages: number; dailies: number; weeklies: number; quarterlies: number; usedBytes: number; budget: number } } {
  const db = getMemoryDb(memory);
  if (db) {
    requirePersonalRoute(db, "hydration");
    if (db.prepare("SELECT 1 FROM forget_operations WHERE owner = ? AND state = 'pending' LIMIT 1").get(userId)) throw new Error("personal context refused: forgetting cleanup pending");
  }
  const env = getAbmindEnv();
  // #1863: the primary gate and the artifact filter both come from the
  // owner's startup snapshot, never a later ambient env read. Only the
  // snapshot-less legacy path (isolated tests) falls back to the environment.
  const ownerSnapshot = memory.getOwnerSnapshot();
  const primaryUserId = ownerSnapshot ?? process.env["ABMIND_USER_ID"] ?? userId;
  const skipDailies = opts?.skipDailies || userId !== primaryUserId;
  const ctxWindow = modelContextTokens ?? 128000;
  const pct = parseFloat(process.env["SESSION_HISTORY_PCT"] ?? "5");
  const minPairs = parseInt(process.env["SESSION_HISTORY_MIN_PAIRS"] ?? "8", 10);
  const cap = parseInt(process.env["SESSION_HISTORY_CAP"] ?? "50000", 10);
  const budget = Math.min(Math.floor(ctxWindow * pct / 100), cap);

  // --- Load sources ---
  let pairs = opts?.skipMessages ? [] : loadRecentPairs(memory, userId, minPairs + 50);

  // Age filter
  if (opts?.maxAgeMs) {
    const cutoff = Date.now() - opts.maxAgeMs;
    pairs = pairs.filter(p => p.user.timestamp >= cutoff);
  }

  const memDir = memory.getConfig().memoryDir;
  // #1863: check artifact provenance rather than trusting directory
  // membership. When the owner holds a snapshot, only verified artifacts of
  // that principal are injectable; unattributed legacy is excluded. Without
  // a snapshot the legacy unfiltered behavior applies (isolated tests).
  const ownerFilter = ownerSnapshot ?? undefined;
  const dailies = skipDailies ? [] : loadDailySummaries(memDir, 14, opts?.now, ownerFilter);
  const weeklies = skipDailies ? [] : loadConsolidationFiles(join(memDir, "weekly"), ownerFilter);
  const quarterlies = skipDailies ? [] : loadConsolidationFiles(join(memDir, "quarterly"), ownerFilter);

  // The history block can span conversations. Emotional context uses the
  // most recent personal conversation's own time window.
  let toneLine: string | null = null;
  let trendLine: string | null = null;
  if (db && pairs.length > 0) {
    try {
      const window = db.prepare(
        `SELECT MIN(timestamp) AS start, MAX(timestamp) AS end FROM messages
         WHERE user_id = ? AND role IN ('user', 'assistant') AND ${PERSONAL_EXTRACTION_SQL}
           AND session_id = (
             SELECT session_id FROM messages WHERE user_id = ? AND role = 'user'
               AND ${PERSONAL_EXTRACTION_SQL} AND instr(session_id, ':precompress:') = 0
             ORDER BY timestamp DESC, id DESC LIMIT 1
           )`,
      ).get(userId, userId) as { start: number | null; end: number | null };
      if (window.start !== null && window.end !== null) {
        toneLine = renderToneLine(loadSessionTone(db, userId, window.start, window.end));
        const trends = loadActiveTrends(db, userId, window.start, window.end, 3);
        if (trends.length > 0) {
          trendLine = `[Emotional trends: ${trends.map((trend) => `${trend.topic} ${trend.direction}`).join("; ")}]`;
        }
      }
    } catch (err) {
      logWarn("session-context", `emotional context unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // #1321 freshness changes presentation, not availability (#1776): the
  // newest daily is always part of the floor when one exists in the 14-day
  // window. When it is older than the freshness horizon it is kept only under
  // the historical [PAST DAYS] header and never described as current.
  // Weekly/quarterly consolidations are unaffected — always historical,
  // regardless of age.
  const DAILY_FRESHNESS_MS = 24 * 60 * 60 * 1000;
  const nowMs = opts?.now ?? Date.now();
  const newestDailyIsFresh = dailies.length > 0 && dailies[0]!.timestamp >= nowMs - DAILY_FRESHNESS_MS;
  if (dailies.length > 0 && !newestDailyIsFresh) {
    const ageHours = ((nowMs - dailies[0]!.timestamp) / 3_600_000).toFixed(1);
    logWarn("session-context", `Newest daily summary is ${ageHours}h old (>24h) — kept as historical [PAST DAYS] context, not current`);
  }

  // --- Floor: minPairs newest pairs + newest daily (mandatory when available) ---
  const pairBucket: string[] = [];
  const consolidationBucket: string[] = [];

  const floorStart = Math.max(0, pairs.length - minPairs);
  for (let i = floorStart; i < pairs.length; i++) {
    pairBucket.push(formatPair(pairs[i]!));
  }

  if (dailies.length > 0) {
    consolidationBucket.push(dailies[0]!.content);
  }

  let used = pairBucket.join("\n").length + consolidationBucket.join("\n").length;

  // --- Enrichment (#1107): 1 pair + 1 consolidation per round ---
  // Pattern: daily, daily, weekly, daily, daily, weekly...
  // Every 6th weekly slot → quarterly instead.
  // Fallback cascade: daily→weekly→quarterly when source exhausts.
  // #1776: the floor always consumes dailies[0], so enrichment starts at 1.
  let pairCursor = floorStart - 1;
  let dailyCursor = dailies.length > 0 ? 1 : 0;
  let weeklyCursor = 0;
  let quarterlyCursor = 0;
  let round = 0;
  let weeklySlotCount = 0;

  while (used < budget) {
    // 1 pair
    if (pairCursor < 0) break;
    const line = formatPair(pairs[pairCursor]!);
    if (used + line.length > budget) break;
    pairBucket.unshift(line);
    used += line.length;
    pairCursor--;

    // 1 consolidation: 2 daily rounds then 1 weekly round
    const isWeeklySlot = round % 3 === 2;
    const entry = pickConsolidation(isWeeklySlot);
    if (entry === null) break; // all sources exhausted
    if (used + entry.length > budget) break;
    consolidationBucket.push(entry);
    used += entry.length;

    round++;
  }

  /** Pick a consolidation entry with fallback cascade. Returns null if all exhausted. */
  function pickConsolidation(weeklySlot: boolean): string | null {
    if (weeklySlot) {
      weeklySlotCount++;
      // Every 6th weekly slot → quarterly
      if (weeklySlotCount % 6 === 0 && quarterlyCursor < quarterlies.length) {
        return quarterlies[quarterlyCursor++]!.content;
      }
      if (weeklyCursor < weeklies.length) return weeklies[weeklyCursor++]!.content;
      // Weekly exhausted → fall through to daily
    }
    // Daily slot (or weekly-slot fallback)
    if (dailyCursor < dailies.length) return dailies[dailyCursor++]!.content;
    // Daily exhausted → try weekly
    if (weeklyCursor < weeklies.length) return weeklies[weeklyCursor++]!.content;
    // Weekly exhausted → try quarterly
    if (quarterlyCursor < quarterlies.length) return quarterlies[quarterlyCursor++]!.content;
    return null;
  }

  // --- Assemble ---
  if (pairBucket.length === 0 && consolidationBucket.length === 0) return { text: null, stats: { messages: 0, dailies: 0, weeklies: 0, quarterlies: 0, usedBytes: 0, budget } };

  const now = localDateTime(new Date());
  const lastTs = pairs.length > 0 ? (pairs[pairs.length - 1]!.assistant?.timestamp ?? pairs[pairs.length - 1]!.user.timestamp) : Date.now();
  const endedAt = localDateTime(new Date(lastTs));

  const parts: string[] = [];

  if (consolidationBucket.length > 0) {
    parts.push("[PAST DAYS]\n" + consolidationBucket.join("\n\n"));
  }

  if (pairBucket.length > 0) {
    parts.push(`[RECENT — last session, ended ${endedAt}]\n` + pairBucket.join("\n"));
  }

  parts.push(`[SESSION START — ${now}]`);

  // Tone/trends are added only while the existing budget still has room;
  // they never displace the floor pairs or the newest daily.
  const emotionalLines = [toneLine, trendLine].filter((line): line is string => line !== null);
  if (emotionalLines.length > 0 && used + emotionalLines.join("\n").length <= budget) {
    parts.splice(parts.length - 1, 0, emotionalLines.join("\n"));
  }

  const result = parts.join("\n\n");
  return { text: result, stats: { messages: pairBucket.length, dailies: dailyCursor, weeklies: weeklyCursor, quarterlies: quarterlyCursor, usedBytes: used, budget } };
}

function truncateAssistant(content: string): string {
  if (content.length <= 250) return content;
  return content.slice(0, 200) + " ~[cut]~ " + content.slice(-50);
}

function formatPair(pair: Pair): string {
  const time = localTime(new Date(pair.user.timestamp));
  const userLine = `[${time} user] ${pair.user.content}`;
  if (!pair.assistant) return userLine;
  const aTime = localTime(new Date(pair.assistant.timestamp));
  const aContent = truncateAssistant(pair.assistant.content);
  return `${userLine}\n[${aTime} assistant] ${aContent}`;
}

function loadRecentPairs(memory: MemoryManager, userId: string, limit: number): Pair[] {
  if (!memory.store) return [];
  let rows: MsgRow[];
  try {
    rows = memory.store.getRecentConversation(userId, 0, limit * 2);
  } catch (err) {
    logWarn("session-context", `loadRecentPairs query failed: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
  // getRecentConversation returns the newest bounded window in chronological order
  const chronological = rows.filter(r => r.content.trim());
  // Walk oldest→newest: user followed by assistant = pair
  const pairs: Pair[] = [];
  for (let i = 0; i < chronological.length; i++) {
    const row = chronological[i]!;
    if (row.role === "user") {
      const next = chronological[i + 1];
      if (next && next.role === "assistant") {
        pairs.push({ user: row, assistant: next });
        i++;
      } else {
        pairs.push({ user: row });
      }
    }
    // Skip orphan assistant messages
  }
  return pairs; // oldest-first
}

function loadDailySummaries(memoryDir: string, days: number, nowOverride?: number, owner?: string): Array<{ timestamp: number; content: string }> {
  const dir = join(memoryDir, "daily");
  const nowMs = nowOverride ?? Date.now();
  try {
    const files = readdirSync(dir).filter(f => f.endsWith(".md"));
    const cutoff = nowMs - days * 86_400_000;
    const results: Array<{ timestamp: number; content: string }> = [];
    let excludedCount = 0;
    for (const file of files) {
      // #1821: the filename is the UTC write instant; the covered period
      // lives in the heading. Legacy covered-day names keep working.
      const ts = parseDailyWrittenAt(file) ?? parseLegacyDailyWriteTs(file);
      if (ts === null || ts < cutoff) continue;
      const content = readFileSync(join(dir, file), "utf-8").trim();
      if (!content) continue;
      // #1863: exclude unattributed/mismatched provenance when filtering.
      if (owner !== undefined && parseArtifactOwner(content) !== owner) { excludedCount++; continue; }
      results.push({ timestamp: ts, content });
    }
    if (excludedCount > 0) {
      logWarn("session-context", `excluded ${excludedCount} daily artifact(s) with unattributed or mismatched owner provenance`);
    }
    // Parsed-time order — filenames of different eras do not sort together.
    results.sort((a, b) => b.timestamp - a.timestamp);
    return results;
  } catch { return []; }
}

function loadConsolidationFiles(dir: string, owner?: string): Array<{ content: string }> {
  try {
    const files = readdirSync(dir).filter(f => f.endsWith(".md")).sort().reverse(); // newest first
    const results: Array<{ content: string }> = [];
    let excludedCount = 0;
    for (const file of files) {
      const content = readFileSync(join(dir, file), "utf-8").trim();
      if (!content) continue;
      // #1863: exclude unattributed/mismatched provenance when filtering.
      if (owner !== undefined && parseArtifactOwner(content) !== owner) { excludedCount++; continue; }
      results.push({ content });
    }
    if (excludedCount > 0) {
      logWarn("session-context", `excluded ${excludedCount} consolidation artifact(s) with unattributed or mismatched owner provenance`);
    }
    return results;
  } catch { return []; }
}
