import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinTopicProfileSource } from "../sleep/topic-profiles.js";
import { readDeclaredTopicProfiles } from "./profiles.js";
import { WikiStore } from "./store.js";

let root: string;
let topicsDir: string;
let store: WikiStore;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "abmind-wiki-profiles-"));
  topicsDir = join(root, "topics");
  store = new WikiStore({ owner: "owner", topicsDir, stateDir: join(root, "state") });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("declared topic profiles", () => {
  it("reads valid profiles and keeps built-ins available", () => {
    store.declareTopic({
      identity: { principal: "owner" },
      title: "AI alignment",
      profile: "Alignment, interpretability and AI safety research.",
    });
    const declared = readDeclaredTopicProfiles(topicsDir);
    expect(declared).toEqual([
      { label: "ai-alignment", description: "AI alignment. Alignment, interpretability and AI safety research." },
    ]);
    const labels = builtinTopicProfileSource(declared).snapshot().map((profile) => profile.label);
    expect(labels).toContain("coding");
    expect(labels).toContain("ai-alignment");
    expect(labels).not.toContain("general");
  });

  it("drops malformed or reserved declarations instead of failing the pass", () => {
    mkdirSync(join(topicsDir, "general"), { recursive: true });
    writeFileSync(join(topicsDir, "general", "schema.md"), "# General\n\nOwner: owner\nProfile: Reserved\n", "utf8");
    const declared = readDeclaredTopicProfiles(topicsDir);
    expect(declared).toEqual([]);
    expect(builtinTopicProfileSource(declared).snapshot().length).toBeGreaterThan(0);
  });
});
