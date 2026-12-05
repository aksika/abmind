/**
 * wiki/recall.ts — bounded file-based topic search for explicit recall.
 *
 * Normal/full recall resolves one declared topic and reads its index plus a
 * small set of matching pages. There is no persistent wiki index. Every item
 * carries the artifact identity and content version that the publication gate
 * rechecks after external awaits.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { OwnedRecallRef } from "../owned-recall-contract.js";
import { redactSecrets } from "../redact-secrets.js";
import { hashWikiContent, listWikiFiles, readTopicFile, resolveTopicFile } from "./paths.js";
import { readTopicMeta, listTopicMetas } from "./store.js";

const MAX_PAGES = 12;
const MAX_EXCERPT_CHARS = 420;

export interface WikiRecallItem {
  readonly key: string;
  readonly ref: Extract<OwnedRecallRef, { kind: "artifact" }>;
  readonly docId: null;
  readonly excerpt: string;
  readonly authority: "wiki";
  readonly scope: string;
  readonly currentness: "current";
  readonly rationale: string;
  readonly provenance: string;
  readonly sourceRefs: readonly string[];
  readonly sourceMessageIds: readonly number[];
  readonly weaker: false;
  readonly required: false;
  readonly score: number;
}

export interface WikiRecallResult {
  readonly status: "completed" | "ambiguous" | "missing" | "unreadable" | "disabled";
  readonly items: readonly WikiRecallItem[];
  readonly reason?: string;
}

export interface WikiRecallQuery {
  readonly topicsDir: string;
  readonly principal: string;
  readonly selector?: string;
  readonly query: string;
  readonly keywords?: readonly string[];
  readonly limit?: number;
  readonly deadlineAt?: number;
}

function normalizeMatch(value: string): string {
  return value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function termsOf(query: string, keywords: readonly string[] = []): string[] {
  const raw = [query, ...keywords].join(" ").toLocaleLowerCase();
  return [...new Set(raw.split(/[^\p{L}\p{N}]+/u).filter((term) => term.length >= 2))].slice(0, 10);
}

/**
 * Resolve one declared topic from an explicit selector or an unambiguous
 * title/label mention. Ambiguous titles never silently choose a topic.
 */
export function resolveWikiTopic(
  topicsDir: string,
  selector: string | undefined,
  query: string,
  keywords: readonly string[] = [],
): { topic: string | null; status: "resolved" | "missing" | "ambiguous" } {
  const metas = listTopicMetas(topicsDir);
  if (metas.length === 0) return { topic: null, status: "missing" };
  if (selector !== undefined && selector.trim() !== "") {
    const wanted = selector.trim();
    const exact = metas.find((meta) => meta.topic === wanted);
    if (exact !== undefined) return { topic: exact.topic, status: "resolved" };
    const normalized = normalizeMatch(wanted);
    const titleMatches = metas.filter((meta) => normalizeMatch(meta.title) === normalized);
    if (titleMatches.length === 1) return { topic: titleMatches[0]!.topic, status: "resolved" };
    if (titleMatches.length > 1) return { topic: null, status: "ambiguous" };
    return { topic: null, status: "missing" };
  }
  const haystack = normalizeMatch([query, ...keywords].join(" "));
  if (haystack === "") return { topic: null, status: "missing" };
  const matches = metas.filter((meta) => {
    const id = normalizeMatch(meta.topic);
    const title = normalizeMatch(meta.title);
    return haystack === id
      || haystack === title
      || ` ${haystack} `.includes(` ${id} `)
      || ` ${haystack} `.includes(` ${title} `);
  });
  if (matches.length === 1) return { topic: matches[0]!.topic, status: "resolved" };
  if (matches.length > 1) return { topic: null, status: "ambiguous" };
  return { topic: null, status: "missing" };
}

export function searchWikiForRecall(input: WikiRecallQuery): WikiRecallResult {
  const resolved = resolveWikiTopic(input.topicsDir, input.selector, input.query, input.keywords);
  if (resolved.status === "ambiguous") {
    return { status: "ambiguous", items: [], reason: "wiki-topic-ambiguous" };
  }
  if (resolved.topic === null) return { status: "missing", items: [], reason: "wiki-topic-missing" };
  const meta = readTopicMeta(input.topicsDir, resolved.topic);
  if (meta === null) return { status: "missing", items: [], reason: "wiki-topic-missing" };
  if (meta.owner !== null && meta.owner !== input.principal) {
    return { status: "unreadable", items: [], reason: "wiki-topic-owner-mismatch" };
  }
  const files = listWikiFiles(meta.path)
    .filter((file) => file === "index.md" || file === "synthesis.md" || file === "open-questions.md" || file.startsWith("pages/"))
    .slice(0, MAX_PAGES);
  const terms = termsOf(input.query, input.keywords);
  const scored: Array<{ page: string; content: string; version: string; score: number }> = [];
  for (const page of files) {
    if (input.deadlineAt !== undefined && Date.now() > input.deadlineAt) break;
    let content: string;
    try {
      content = readTopicFile(join(meta.path, page), 16 * 1024);
    } catch {
      continue;
    }
    const haystack = `${page}\n${meta.title}\n${content}`.toLocaleLowerCase();
    let score = page === "index.md" ? 0.5 : 0;
    for (const term of terms) score += haystack.split(term).length - 1;
    if (score <= 0 && input.selector !== undefined) score = 0.25;
    if (score <= 0) continue;
    scored.push({ page, content, version: hashWikiContent(content), score });
  }
  scored.sort((a, b) => b.score - a.score || a.page.localeCompare(b.page));
  const limit = Math.min(Math.max(input.limit ?? 3, 1), 4);
  const items: WikiRecallItem[] = [];
  for (const entry of scored.slice(0, limit)) {
    const artifact = `topics/${meta.topic}/${entry.page}`;
    items.push({
      key: `artifact:${input.principal}:${artifact}:${entry.version}`,
      ref: { kind: "artifact", owner: input.principal, artifact, contentVersion: entry.version },
      docId: null,
      excerpt: excerptOf(entry.content, terms),
      authority: "wiki",
      scope: JSON.stringify({ scope: "wiki", topic: meta.topic }),
      currentness: "current",
      rationale: `topic wiki ${meta.title} page ${entry.page}`,
      provenance: `wiki ${meta.topic}/${entry.page} @${entry.version.slice(0, 12)}`,
      sourceRefs: [],
      sourceMessageIds: [],
      weaker: false,
      required: false,
      score: entry.score,
    });
  }
  if (items.length === 0) {
    // An explicit topic still returns its index as the entry page when no
    // page body matches the query; the index is the catalog.
    if (input.selector !== undefined) {
      try {
        const content = readTopicFile(join(meta.path, "index.md"), 16 * 1024);
        const version = hashWikiContent(content);
        const artifact = `topics/${meta.topic}/index.md`;
        items.push({
          key: `artifact:${input.principal}:${artifact}:${version}`,
          ref: { kind: "artifact", owner: input.principal, artifact, contentVersion: version },
          docId: null,
          excerpt: excerptOf(content, terms),
          authority: "wiki",
          scope: JSON.stringify({ scope: "wiki", topic: meta.topic }),
          currentness: "current",
          rationale: `topic wiki ${meta.title} index`,
          provenance: `wiki ${meta.topic}/index.md @${version.slice(0, 12)}`,
          sourceRefs: [],
          sourceMessageIds: [],
          weaker: false,
          required: false,
          score: 0.1,
        });
      } catch {
        return { status: "unreadable", items: [], reason: "wiki-index-unreadable" };
      }
    }
  }
  return { status: items.length > 0 ? "completed" : "missing", items, ...(items.length === 0 ? { reason: "wiki-no-matching-pages" } : {}) };
}

/** Publication gate for one wiki artifact ref. */
export function recheckWikiArtifact(
  topicsDir: string,
  principal: string,
  artifact: string,
  version: string,
): string | null {
  const prefix = "topics/";
  if (!artifact.startsWith(prefix)) return "source-withheld: non-wiki artifact";
  const rest = artifact.slice(prefix.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return "source-withheld: malformed wiki artifact";
  const topic = rest.slice(0, slash);
  const page = rest.slice(slash + 1);
  const meta = readTopicMeta(topicsDir, topic);
  if (meta === null) return `source-withheld: wiki topic ${topic} missing`;
  if (meta.owner !== null && meta.owner !== principal) {
    return `unauthorized-source: wiki topic ${topic} owner mismatch`;
  }
  let resolved;
  try {
    resolved = resolveTopicFile(topicsDir, topic, page, { allowRaw: true, allowLog: true });
  } catch {
    return `source-withheld: wiki page ${page} path refused`;
  }
  if (!existsSync(resolved.path)) return `source-withheld: wiki page ${topic}/${page} missing`;
  try {
    const content = readTopicFile(resolved.path);
    if (hashWikiContent(content) !== version) {
      return `stale-version: wiki page ${topic}/${page} changed`;
    }
  } catch {
    return `source-withheld: wiki page ${topic}/${page} unreadable`;
  }
  return null;
}

function excerptOf(content: string, terms: readonly string[]): string {
  const lower = content.toLocaleLowerCase();
  let at = -1;
  for (const term of terms) {
    const found = lower.indexOf(term);
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  const start = Math.max(0, at < 0 ? 0 : at - 120);
  const excerpt = content.slice(start, start + MAX_EXCERPT_CHARS).replace(/\s+/gu, " ").trim();
  return redactSecrets(excerpt);
}
