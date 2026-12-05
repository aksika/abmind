/**
 * wiki/profiles.ts — declared topic profiles for #1974 sleep labeling.
 *
 * One bounded snapshot per pass. A malformed or unreadable topic contributes
 * no profile, so built-in grouping always remains available.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  WIKI_BUILTIN_LABELS,
  WIKI_MAX_DECLARED_PROFILES,
  WIKI_MAX_PROFILE_CHARS,
} from "./types.js";
import { listTopicMetas } from "./store.js";

export interface DeclaredTopicProfile {
  readonly label: string;
  readonly description: string;
}

function firstParagraph(markdown: string): string {
  const lines = markdown.split("\n");
  const body: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("#")) continue;
    if (trimmed === "") {
      if (body.length > 0) break;
      continue;
    }
    body.push(trimmed.replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1"));
  }
  return body.join(" ");
}

export function readDeclaredTopicProfiles(topicsDir: string, owner?: string): DeclaredTopicProfile[] {
  const profiles: DeclaredTopicProfile[] = [];
  const labels = new Set<string>();
  for (const meta of listTopicMetas(topicsDir)) {
    if (profiles.length >= WIKI_MAX_DECLARED_PROFILES) break;
    if (owner !== undefined && meta.owner !== null && meta.owner !== owner) continue;
    if (WIKI_BUILTIN_LABELS.has(meta.topic) || labels.has(meta.topic)) continue;
    let description = meta.profile ?? "";
    if (description.trim() === "") {
      try {
        description = firstParagraph(readFileSync(join(meta.path, "index.md"), "utf-8").slice(0, 8192));
      } catch {
        // A topic without an index still contributes its title; an unreadable
        // one contributes no profile rather than failing the sleep pass.
      }
    }
    const prefix = description.toLocaleLowerCase().startsWith(meta.title.toLocaleLowerCase()) ? "" : `${meta.title}. `;
    const normalized = `${prefix}${description}`.replace(/\s+/gu, " ").trim().slice(0, WIKI_MAX_PROFILE_CHARS);
    if (normalized.length === 0) continue;
    labels.add(meta.topic);
    profiles.push({ label: meta.topic, description: normalized });
  }
  return profiles;
}
