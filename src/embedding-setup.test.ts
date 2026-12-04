import { describe, it, expect, vi } from "vitest";
import {
  applyEmbeddingDisabledIfUnconfigured,
  applyEmbeddingEnabledSetting,
  hasExplicitEmbeddingConfiguration,
  pullDefaultEmbeddingModel,
} from "./embedding-setup.js";

const TEMPLATE = [
  "# EMBEDDING (optional)",
  "#EMBEDDING_ENABLED=true",
  "#EMBEDDING_PROVIDER=ollama",
  "#EMBEDDING_MODEL=nomic-embed-text",
  "#EMBEDDING_URL=http://localhost:11434",
  "",
].join("\n");

describe("embedding setup flag", () => {
  it("records disabled on a fresh template with no prior configuration", () => {
    expect(hasExplicitEmbeddingConfiguration(TEMPLATE)).toBe(false);
    const next = applyEmbeddingDisabledIfUnconfigured(TEMPLATE);
    expect(next).toContain("\nEMBEDDING_ENABLED=false\n");
    expect(next).not.toContain("#EMBEDDING_ENABLED=true");
    expect(hasExplicitEmbeddingConfiguration(next)).toBe(true);
  });

  it("never overwrites an existing explicit setting or provider configuration", () => {
    const disabled = "EMBEDDING_ENABLED=false\n";
    expect(applyEmbeddingDisabledIfUnconfigured(disabled)).toBe(disabled);
    const configured = "EMBEDDING_PROVIDER=openai\nEMBEDDING_API_KEY=placeholder\n";
    expect(hasExplicitEmbeddingConfiguration(configured)).toBe(true);
    expect(applyEmbeddingDisabledIfUnconfigured(configured)).toBe(configured);
  });

  it("forces enabled when the local embedding model is available", () => {
    expect(applyEmbeddingEnabledSetting(TEMPLATE, true)).toContain("\nEMBEDDING_ENABLED=true\n");
    const explicit = "EMBEDDING_ENABLED=false\n";
    expect(applyEmbeddingEnabledSetting(explicit, true)).toBe("EMBEDDING_ENABLED=true\n");
  });
});

it("waits for Ollama to confirm the model pull and rejects failed responses", async () => {
  const fetch = vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ status: "success" }))
    .mockResolvedValueOnce(Response.json({ error: "registry unavailable" }, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ status: "pulling manifest" }));
  try {
    await expect(pullDefaultEmbeddingModel()).resolves.toBeUndefined();
    expect(fetch).toHaveBeenNthCalledWith(1, "http://localhost:11434/api/pull", expect.objectContaining({
      body: JSON.stringify({ model: "nomic-embed-text", stream: false }),
    }));
    await expect(pullDefaultEmbeddingModel()).rejects.toThrow("HTTP 500");
    await expect(pullDefaultEmbeddingModel()).rejects.toThrow("did not report success");
  } finally {
    fetch.mockRestore();
  }
});
