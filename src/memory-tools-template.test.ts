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
    const storeLine = template.split("\n").find((line) => line.startsWith("abmind store "));
    if (storeLine === undefined) throw new Error("memory-tools.md has no CLI store example");
    for (const flag of ["--translated", "--original", "--memory-type", "--emotion-score", "--user-id"]) {
      expect(storeLine).toContain(flag);
    }
    expect(template).not.toMatch(/`--emotion-tags` \(REQUIRED/);
    expect(template).not.toContain("abmind edit");
  });

  it("routes native-tool hosts before the CLI", () => {
    expect(template).toContain("`memory_recall`");
    expect(template).toContain("`memory_store`");
    expect(template).toMatch(/native memory tools/i);
  });
});
