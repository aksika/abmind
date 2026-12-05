/**
 * wiki/recall.ts — bounded file-based topic search for explicit recall.
 *
 * Normal/full recall resolves one declared topic and reads its index plus a
 * small set of matching pages. There is no persistent wiki index. Every item
 * carries the artifact identity and content version that the publication gate
 * rechecks after external awaits.
 */

import { existsSync } from "node:fs";
import type Database from "better-sqlite3";
import type { OwnedRecallRef } from "../owned-recall-contract.js";
import { redactSecrets } from "../redact-secrets.js";
import { hashWikiContent, listWikiFiles, readTopicFile, resolveTopicFile } from "./paths.js";
import { WikiStore, citationStatuses, listTopicMetas, markUnavailableWikiCitations, readTopicMeta } from "./store.js";
import { parseWikiEpisodeRef } from "./types.js";

const MAX_PAGES = 12;
const MAX_EXCERPT_CHARS = 420;

export interface WikiRecallItem {
  readonly key: string;
  readonly ref: OwnedRecallRef;
  readonly docId: number | null;
  readonly excerpt: string;
  readonly authority: string;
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
  readonly stateDir?: string;
  readonly excludeRefKeys?: ReadonlySet<string>;
  readonly evidence?: { db: Database.Database; generation: number };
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
  principal?: string,
): { topic: string | null; status: "resolved" | "missing" | "ambiguous" } {
  const metas = listTopicMetas(topicsDir).filter((meta) => principal === undefined || meta.owner === principal);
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

function indexLinks(content: string, terms: readonly string[]): string[] {
  const links = new Map<string, number>();
  for (const match of content.matchAll(/^.*\[[^\]\n]+\]\((pages\/[^)\n]+\.md)\).*$/gmu)) {
    const page = match[1];
    if (!page) continue;
    const line = match[0].toLocaleLowerCase();
    links.set(page, terms.filter((term) => line.includes(term)).length);
  }
  return [...links.keys()].sort((a, b) => (links.get(b) ?? 0) - (links.get(a) ?? 0));
}

export function searchWikiForRecall(input: WikiRecallQuery): WikiRecallResult {
  const resolved = resolveWikiTopic(input.topicsDir, input.selector, input.query, input.keywords, input.principal);
  if (resolved.status === "ambiguous") return { status: "ambiguous", items: [], reason: "wiki-topic-ambiguous" };
  if (resolved.topic === null) return { status: "missing", items: [], reason: "wiki-topic-missing" };
  const meta = readTopicMeta(input.topicsDir, resolved.topic);
  if (meta?.owner !== input.principal) return { status: "missing", items: [], reason: "wiki-topic-missing" };
  const wiki = new WikiStore({ owner: input.principal, topicsDir: input.topicsDir, stateDir: input.stateDir });
  if (wiki.incompleteTopics().has(meta.topic)) return { status: "unreadable", items: [], reason: "wiki-topic-incomplete" };

  let index: string;
  try {
    const path = resolveTopicFile(input.topicsDir, meta.topic, "index.md").path;
    index = readTopicFile(path, 64 * 1024);
  } catch {
    return { status: "unreadable", items: [], reason: "wiki-index-unreadable" };
  }
  const terms = termsOf(input.query, input.keywords);
  // Allow the directly edited vault to contain pages awaiting their index entry.
  const pages = new Set(["index.md", ...indexLinks(index, terms), "synthesis.md", "open-questions.md"]);
  if (pages.size < MAX_PAGES) {
    for (const path of listWikiFiles(meta.path).filter((file) => file.startsWith("pages/"))) pages.add(path);
  }
  const scored: Array<{ item: WikiRecallItem; content: string }> = [];
  for (const page of [...pages].slice(0, MAX_PAGES)) {
    if (input.deadlineAt !== undefined && Date.now() >= input.deadlineAt) break;
    let content: string;
    try {
      const path = resolveTopicFile(input.topicsDir, meta.topic, page).path;
      content = page === "index.md" ? index : readTopicFile(path, 64 * 1024);
    } catch {
      continue;
    }
    const haystack = `${page}\n${meta.title}\n${content}`.toLocaleLowerCase();
    let score = page === "index.md" ? 0.5 : 0;
    for (const term of terms) score += haystack.split(term).length - 1;
    if (score <= 0 && input.selector !== undefined) score = 0.25;
    if (score <= 0) continue;
    const version = hashWikiContent(content);
    const artifact = `topics/${meta.topic}/${page}`;
    const key = `artifact:${input.principal}:${artifact}:${version}`;
    if (input.excludeRefKeys?.has(key)) continue;
    const excerpt = excerptOf(content, terms);
    scored.push({ content, item: {
      key,
      ref: { kind: "artifact", owner: input.principal, artifact, contentVersion: version },
      docId: null,
      excerpt: input.evidence === undefined ? excerpt : markUnavailableWikiCitations(excerpt, input.evidence.db, input.principal),
      authority: "wiki",
      scope: JSON.stringify({ scope: "wiki", topic: meta.topic }),
      currentness: "current",
      rationale: `topic wiki ${meta.title} page ${page}`,
      provenance: `wiki ${meta.topic}/${page} @${version.slice(0, 12)}`,
      sourceRefs: [],
      sourceMessageIds: [],
      weaker: false,
      required: false,
      score,
    } });
  }
  scored.sort((a, b) => b.item.score - a.item.score || a.item.key.localeCompare(b.item.key));
  const selected = scored.slice(0, Math.min(Math.max(input.limit ?? 3, 1), 4));
  const items = selected.map(({ item }) => item);
  if (selected.length > 0) items.push(...episodeEvidence(input, selected.map(({ content }) => content).join("\n")));
  return { status: items.length > 0 ? "completed" : "missing", items, ...(items.length === 0 ? { reason: "wiki-no-matching-pages" } : {}) };
}

function episodeEvidence(input: WikiRecallQuery, content: string): WikiRecallItem[] {
  if (input.evidence === undefined) return [];
  const { db, generation } = input.evidence;
  const find = db.prepare(`SELECT id, safe_text, scope, authority FROM recall_documents
    WHERE owner = ? AND generation = ? AND layer = 'episode' AND record_id = ? AND source_version = ?`);
  const items: WikiRecallItem[] = [];
  for (const { ref, status } of citationStatuses(content, db, input.principal)) {
    if (items.length >= 3 || (input.deadlineAt !== undefined && Date.now() >= input.deadlineAt)) break;
    if (status !== "available" || input.excludeRefKeys?.has(ref)) continue;
    const parsed = parseWikiEpisodeRef(ref, input.principal);
    if (!parsed) continue;
    const row = find.get(input.principal, generation, parsed.episodeId, parsed.version) as
      | { id: number; safe_text: string; scope: string; authority: string }
      | undefined;
    if (!row?.safe_text.trim()) continue;
    items.push({
      key: ref,
      ref: { kind: "db", layer: "episode", recordId: parsed.episodeId, owner: input.principal, version: parsed.version },
      docId: row.id,
      excerpt: excerptOf(row.safe_text, []),
      authority: row.authority,
      scope: row.scope,
      currentness: "current",
      rationale: "episode cited by a topic wiki page",
      provenance: "owned episode projection",
      sourceRefs: [],
      sourceMessageIds: [],
      weaker: false,
      required: false,
      score: 0.25,
    });
  }
  return items;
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
