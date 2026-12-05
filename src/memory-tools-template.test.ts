/**
 * #1977 — the injected memory-tools guide must match the store CLI and route
 * native-tool hosts. The escaped bug: the shipped store example still required
 * --emotion-tags while the CLI required --emotion-score, so every dsh session
 * was told to run a command that fails validation.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { STORE_FLAGS } from "../cli/abmind-store.js";

const TEMPLATE_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "templates",
  "memory",
  "core",
  "memory-tools.md",
);
const template = readFileSync(TEMPLATE_PATH, "utf-8");

describe("shipped memory-tools guidance (#1977)", () => {
  it("documents the current CLI store contract", () => {
    const lines = template.split("\n");
    const start = lines.findIndex((line) => line.startsWith("abmind store "));
    if (start === -1) throw new Error("memory-tools.md has no CLI store example");
    let storeLine = lines[start] ?? "";
    for (let i = start; storeLine.trimEnd().endsWith("\\") && i + 1 < lines.length; i++) {
      storeLine = `${storeLine.trimEnd().slice(0, -1)} ${lines[i + 1] ?? ""}`;
    }
    for (const flag of ["--translated", "--original", "--memory-type", "--emotion-score", "--user-id"]) {
      expect(storeLine).toContain(flag);
    }
    // Every flag in the shipped example must still be part of the store CLI.
    const knownFlags = new Set(STORE_FLAGS.flatMap((flag) => [`--${flag.name}`, ...(flag.aliases ?? [])]));
    for (const match of storeLine.matchAll(/--[a-z-]+/g)) {
      const flag = match[0];
      if (flag === undefined) throw new Error("empty store flag match");
      expect(knownFlags.has(flag), flag).toBe(true);
    }
    expect(template).not.toMatch(/`--emotion-tags` \(REQUIRED/);
    expect(template).not.toContain("abmind edit");
  });

  it("routes native-tool hosts before the CLI", () => {
    expect(template).toContain("`memory_recall`");
    expect(template).toContain("`memory_store`");
    expect(template).toMatch(/native memory tools/i);
  });

  it("routes topic wikis through tools and the owner approval path", () => {
    expect(template).toContain("`wiki_search`");
    expect(template).toContain("`wiki_read`");
    expect(template).toContain("`wiki_write`");
    expect(template).toContain("abmind wiki approve");
    expect(template).toContain("schema.md");
    expect(template.replace(/\s+/gu, " ")).toContain("Never claim staged bytes were saved");
  });
});
