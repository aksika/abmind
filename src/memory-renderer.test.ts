import { describe, it, expect } from "vitest";
import { renderMemory } from "./memory-renderer.js";
import { renderDurableMetadataPrefix } from "./personal-metadata.js";

describe("#1980 durable metadata display", () => {
  it("renders importance with the other known metadata", () => {
    const line = renderMemory({
      content_en: "prefers window seats",
      memory_type: "preference",
      date: "2026-11",
      emotion_score: 3,
      emotion_tags: '["peace"]',
      confidence: 4,
      importance_flags: '["preference","core"]',
      topic: "travel",
    });
    expect(line).toBe(
      "preference · 2026-11 · emotion +3 (peace) · confidence 4 · importance preference, core · topic travel — prefers window seats",
    );
    expect(renderDurableMetadataPrefix({
      memory_type: "preference",
      created_at: Date.UTC(2026, 10, 15),
      importance_flags: '["preference"]',
      topic: "travel",
    })).toContain("importance preference");
  });

  it("omits unknown metadata instead of inventing defaults", () => {
    const line = renderMemory({ content_en: "a plain fact", memory_type: "fact", date: "2026-11" });
    expect(line).toBe("fact · 2026-11 — a plain fact");
  });
});
