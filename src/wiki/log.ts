/**
 * wiki/log.ts — the daemon-owned, machine-readable change log.
 *
 * One HTML comment per operation keeps the log readable as Markdown while
 * giving offer suppression a stable record keyed by operation identity and
 * persisted episode ids. Malformed owner-edited records are ignored, never
 * treated as filing evidence.
 */

import { appendFileSync, closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ensurePrivateDir } from "./paths.js";
import type { WikiLogRecord } from "./types.js";

const LOG_FILE = "log.md";
const PREFIX = "<!-- wiki-record ";
const SUFFIX = " -->";

export function wikiLogPath(topicDir: string): string {
  return join(topicDir, LOG_FILE);
}

export function renderWikiLogLine(record: WikiLogRecord): string {
  return `${PREFIX}${JSON.stringify(record)}${SUFFIX}`;
}

function isWikiLogRecord(value: unknown): value is WikiLogRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return typeof r["operationId"] === "string"
    && (r["status"] === "completed" || r["status"] === "pending-episode")
    && (r["kind"] === "write" || r["kind"] === "ingest" || r["kind"] === "file" || r["kind"] === "lint")
    && typeof r["at"] === "number"
    && Array.isArray(r["pages"]) && (r["pages"] as unknown[]).every((p) => typeof p === "string")
    && Array.isArray(r["sources"]) && (r["sources"] as unknown[]).every((p) => typeof p === "string")
    && Array.isArray(r["episodes"]) && (r["episodes"] as unknown[]).every((p) => Number.isSafeInteger(p) && (p as number) > 0);
}

export function parseWikiLogLine(line: string): WikiLogRecord | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith(PREFIX) || !trimmed.endsWith(SUFFIX)) return null;
  const json = trimmed.slice(PREFIX.length, trimmed.length - SUFFIX.length);
  try {
    const parsed: unknown = JSON.parse(json);
    if (!isWikiLogRecord(parsed)) return null;
    return {
      ...parsed,
      ...(typeof (parsed as { summary?: unknown }).summary === "string"
        ? { summary: (parsed as { summary: string }).summary.slice(0, 300) }
        : {}),
    };
  } catch {
    return null;
  }
}

export function readWikiLogRecords(topicDir: string): WikiLogRecord[] {
  const path = wikiLogPath(topicDir);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  try {
    if (!fstatSync(fd).isFile()) return [];
    const records: WikiLogRecord[] = [];
    for (const line of readFileSync(fd, "utf-8").split("\n")) {
      const record = parseWikiLogLine(line);
      if (record !== null) records.push(record);
    }
    return records;
  } finally {
    closeSync(fd);
  }
}

export function appendWikiLogRecord(topicDir: string, record: WikiLogRecord): void {
  ensurePrivateDir(topicDir);
  const path = wikiLogPath(topicDir);
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("wiki log is not a regular file");
    const prefix = stat.size === 0 ? "# Change log\n\nAppend-only completed operation records.\n" : "";
    // A previous interrupted append may have left a partial final line.
    appendFileSync(fd, `${prefix}\n${renderWikiLogLine(record)}\n`, "utf-8");
  } finally {
    closeSync(fd);
  }
}

export function hasWikiOperationRecord(
  topicDir: string,
  operationId: string,
  status?: WikiLogRecord["status"],
): boolean {
  return readWikiLogRecords(topicDir).some((record) =>
    record.operationId === operationId && (status === undefined || record.status === status));
}

export function wikiFiledEpisodeIds(topicDir: string): Set<number> {
  const ids = new Set<number>();
  for (const record of readWikiLogRecords(topicDir)) {
    if (record.status !== "completed") continue;
    for (const id of record.episodes) ids.add(id);
  }
  return ids;
}
