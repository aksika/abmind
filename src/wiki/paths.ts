/**
 * wiki/paths.ts — owner-only vault paths, page validation and atomic writes.
 *
 * Topic ids and page paths are the daemon's security boundary: every caller
 * argument and every Markdown link target is resolved under one topic subtree,
 * with symlink components refused rather than followed.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { abmindHome } from "../mem-paths.js";
import {
  WIKI_MAX_FILES,
  WIKI_MAX_PAGE_PATH_CHARS,
  WIKI_MAX_READ_BYTES,
  WIKI_TOPIC_ID_RE,
  WikiStoreError,
} from "./types.js";

export interface WikiRoots {
  readonly topicsDir: string;
  readonly stateDir: string;
}

export function resolveWikiRoots(home = abmindHome()): WikiRoots {
  return {
    topicsDir: resolve(home, "topics"),
    stateDir: resolve(home, "wiki-state"),
  };
}

export function wikiTopicDir(topicsDir: string, topic: string): string {
  if (!WIKI_TOPIC_ID_RE.test(topic)) {
    throw new WikiStoreError("invalid", `invalid topic id "${topic}"`);
  }
  assertNotSymlink(topicsDir);
  const path = join(topicsDir, topic);
  assertNotSymlink(path);
  return path;
}

export function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  try {
    chmodSync(path, 0o700);
  } catch {
    // Best effort on filesystems without POSIX modes; directory creation
    // already used 0700 and the caller still owns the path.
  }
}

function assertNotSymlink(path: string): boolean {
  try {
    if (lstatSync(path).isSymbolicLink()) {
      throw new WikiStoreError("invalid", "symlink path component refused");
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

function assertNoSymlinkComponent(root: string, rel: string): void {
  let current = resolve(root);
  for (const part of rel.split("/")) {
    if (part === "") continue;
    current = join(current, part);
    if (!assertNotSymlink(current)) return;
  }
}

/**
 * Validate a topic-relative file path. Markdown pages live anywhere except
 * `raw/`; raw sources admit `.md`/`.txt`; `log.md` is daemon-owned but readable.
 */
export function validateTopicPath(page: string, opts?: { allowRaw?: boolean; allowLog?: boolean }): string {
  const raw = page.trim();
  if (raw.length === 0 || raw.length > WIKI_MAX_PAGE_PATH_CHARS) {
    throw new WikiStoreError("invalid", "page path is empty or too long");
  }
  if (raw.startsWith("/") || raw.startsWith("~") || raw.includes("\\") || raw.includes("\0")) {
    throw new WikiStoreError("invalid", `invalid page path "${page}"`);
  }
  const normalized = raw.replace(/^\.\//u, "");
  if (normalized === "" || normalized.endsWith("/")) {
    throw new WikiStoreError("invalid", `invalid page path "${page}"`);
  }
  const parts = normalized.split("/");
  for (const part of parts) {
    if (part === "" || part === "." || part === ".." || /[\x00-\x1f\x7f]/u.test(part)) {
      throw new WikiStoreError("invalid", `invalid page path "${page}"`);
    }
  }
  const rootName = parts[0]?.toLowerCase();
  if (rootName === "log.md" && opts?.allowLog !== true) {
    throw new WikiStoreError("invalid", "log.md is daemon-owned");
  }
  if (rootName === "raw") {
    if (opts?.allowRaw !== true || parts[0] !== "raw") throw new WikiStoreError("invalid", "raw/ is admitted through source ingestion");
    if (parts.length !== 2 || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:md|txt)$/u.test(parts[1] ?? "")) {
      throw new WikiStoreError("invalid", "raw source must be one .md or .txt file");
    }
  } else if (!normalized.endsWith(".md")) {
    throw new WikiStoreError("invalid", "wiki pages must be Markdown files");
  }
  return normalized;
}

export function resolveTopicFile(topicsDir: string, topic: string, page: string, opts?: {
  allowRaw?: boolean;
  allowLog?: boolean;
}): { topicDir: string; page: string; path: string } {
  const topicDir = wikiTopicDir(topicsDir, topic);
  const normalized = validateTopicPath(page, opts);
  assertNoSymlinkComponent(topicDir, normalized);
  const path = resolve(topicDir, normalized);
  const rel = relative(topicDir, path);
  if (rel.startsWith("..") || rel === "" || rel.includes(`..${sep}`)) {
    throw new WikiStoreError("invalid", `page path escapes its topic: ${page}`);
  }
  return { topicDir, page: normalized, path };
}

export function readTopicFile(path: string, maxBytes = WIKI_MAX_READ_BYTES): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new WikiStoreError("invalid", "wiki path is not a file");
    if (stat.size > maxBytes) throw new WikiStoreError("too_large", `wiki file exceeds ${maxBytes} bytes`);
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) return bytes.toString("utf8", 0, offset);
      offset += count;
    }
    throw new WikiStoreError("conflict", "wiki file changed during read");
  } finally {
    closeSync(fd);
  }
}

export function hashWikiContent(content: string): string {
  return createHash("sha256").update(content, "utf-8").digest("hex");
}

export function atomicWriteWikiFile(path: string, content: string): string {
  ensurePrivateDir(dirname(path));
  const temp = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, content, { encoding: "utf-8", mode: 0o600, flag: "wx" });
    try {
      chmodSync(temp, 0o600);
    } catch {
      // Best effort on filesystems without POSIX modes; creation mode was 0600.
    }
    renameSync(temp, path);
    return hashWikiContent(content);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw err;
    try {
      unlinkSync(temp);
    } catch {
      // The temp file may not exist; the target was never replaced.
    }
    throw err;
  }
}

export function removeWikiFile(path: string): void {
  try {
    unlinkSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
}

export function listWikiFiles(root: string, max = WIKI_MAX_FILES): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    if (out.length >= max) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= max) return;
      if (entry.name.startsWith(".")) continue;
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(join(dir, entry.name), rel);
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }
  };
  walk(root, "");
  return out;
}
