/**
 * #173 — Embedding provider slot.
 *
 * Pluggable embedding backend. Pick once at install via EMBEDDING_PROVIDER env var.
 * Stored embeddings are frozen legacy data (batch embedding retired #1939);
 * a provider switch on a live DB is a hard boot error, never silent corruption.
 *
 * Two built-in providers:
 * - OllamaProvider: default. POST {url}/api/embed, body { model, input }
 * - OpenAIProvider: covers OpenAI + any OpenAI-compatible API (Voyage, Together,
 *   local vLLM). POST {url}/embeddings, body { model, input: string[] }.
 *   Real batch support: 100 texts per HTTP request.
 */

import { getAbmindEnv } from "./env-schema.js";
import { logWarn } from "./mem-logger.js";

const TAG = "embed-provider";

/**
 * Hard per-request bound for an embedding HTTP call. The recall path has its
 * own much smaller Se budget; this bounds resource use when a provider hangs
 * or a batch job is abandoned, so no fetch is left without a timeout.
 */
const EMBED_REQUEST_TIMEOUT_MS = 30_000;

export interface EmbeddingRequestOptions {
  /** Caller cancellation, combined with the request timeout/deadline. */
  signal?: AbortSignal;
  /** Absolute deadline for the whole call, applied to each HTTP request. */
  deadlineAt?: number;
}

export interface IEmbeddingProvider {
  /** Embed a single text. Returns null on failure (network, disabled, etc). */
  embedText(text: string, options?: EmbeddingRequestOptions): Promise<Float32Array | null>;
  /** Batch embed. Provider may chunk internally for efficiency. */
  batchEmbed(texts: string[], options?: EmbeddingRequestOptions): Promise<Array<Float32Array | null>>;
  /** Expected embedding dimensions. Comes from EMBEDDING_DIMENSIONS env. */
  readonly dimensions: number;
  /** Human-readable provider name for logs/status. */
  readonly name: string;
}

/** Combine the fixed request timeout, the caller deadline and cancellation. */
function requestSignal(options?: EmbeddingRequestOptions): AbortSignal {
  const signals: AbortSignal[] = [AbortSignal.timeout(EMBED_REQUEST_TIMEOUT_MS)];
  if (options?.deadlineAt !== undefined) {
    const remaining = options.deadlineAt - Date.now();
    if (remaining <= 0) throw new Error("embedding deadline exceeded");
    signals.push(AbortSignal.timeout(remaining));
  }
  if (options?.signal) signals.push(options.signal);
  return signals.length === 1 ? signals[0]! : AbortSignal.any(signals);
}

function isAborted(options?: EmbeddingRequestOptions): boolean {
  return options?.signal?.aborted === true
    || (options?.deadlineAt !== undefined && Date.now() >= options.deadlineAt);
}

// ── Ollama ──────────────────────────────────────────────────────────────────

/** Ollama /api/embed accepts an input array. Keep each request bounded so one
 *  labeling pass cannot send an unbounded body. */
export const OLLAMA_BATCH_CEILING = 16;

export class OllamaProvider implements IEmbeddingProvider {
  readonly name = "ollama";
  readonly dimensions: number;
  private warnedOnce = false;

  constructor(
    private url: string,
    private model: string,
    dimensions: number,
  ) {
    this.dimensions = dimensions;
  }

  async embedText(text: string, options?: EmbeddingRequestOptions): Promise<Float32Array | null> {
    const result = await this.batchEmbed([text], options);
    return result[0] ?? null;
  }

  async batchEmbed(texts: string[], options?: EmbeddingRequestOptions): Promise<Array<Float32Array | null>> {
    if (texts.length === 0) return [];
    const out: Array<Float32Array | null> = [];
    for (let i = 0; i < texts.length; i += OLLAMA_BATCH_CEILING) {
      const chunk = texts.slice(i, i + OLLAMA_BATCH_CEILING);
      if (isAborted(options)) {
        out.push(...new Array<null>(texts.length - out.length).fill(null));
        break;
      }
      let vectors: Float32Array[];
      try {
        vectors = await this.callBatch(chunk, options);
      } catch (err) {
        if (!isAborted(options) && !this.warnedOnce) {
          logWarn(TAG, `ollama unavailable — Se disabled: ${err instanceof Error ? err.message : String(err)}`);
          this.warnedOnce = true;
        }
        out.push(...new Array<null>(texts.length - out.length).fill(null));
        break;
      }
      out.push(...vectors);
    }
    return out;
  }

  private async callBatch(chunk: string[], options?: EmbeddingRequestOptions): Promise<Float32Array[]> {
    const res = await fetch(`${this.url}/api/embed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: this.model, input: chunk }),
      signal: requestSignal(options),
    });
    if (!res.ok) throw new Error(`ollama ${res.status}`);
    const data = await res.json() as { embeddings?: unknown };
    if (!Array.isArray(data.embeddings) || data.embeddings.length !== chunk.length) {
      throw new Error(`ollama returned ${Array.isArray(data.embeddings) ? data.embeddings.length : "no"} embeddings for ${chunk.length} input(s)`);
    }
    return data.embeddings.map((embedding, index) => {
      if (!Array.isArray(embedding) || embedding.length === 0 || embedding.some((value) => typeof value !== "number")) {
        throw new Error(`ollama embedding ${index} is malformed`);
      }
      return new Float32Array(embedding);
    });
  }
}

// ── OpenAI / OpenAI-compatible ──────────────────────────────────────────────

const OPENAI_BATCH_CEILING = 100;

export class OpenAIProvider implements IEmbeddingProvider {
  readonly name = "openai";
  readonly dimensions: number;
  private warnedOnce = false;

  constructor(
    private url: string,
    private model: string,
    private apiKey: string,
    dimensions: number,
  ) {
    this.dimensions = dimensions;
  }

  async embedText(text: string, options?: EmbeddingRequestOptions): Promise<Float32Array | null> {
    const result = await this.batchEmbed([text], options);
    return result[0] ?? null;
  }

  async batchEmbed(texts: string[], options?: EmbeddingRequestOptions): Promise<Array<Float32Array | null>> {
    if (texts.length === 0) return [];
    const out: Array<Float32Array | null> = [];
    for (let i = 0; i < texts.length; i += OPENAI_BATCH_CEILING) {
      if (isAborted(options)) {
        out.push(...new Array<null>(texts.length - out.length).fill(null));
        break;
      }
      const chunk = texts.slice(i, i + OPENAI_BATCH_CEILING);
      try {
        out.push(...await this.callBatch(chunk, options));
      } catch (err) {
        if (!isAborted(options) && !this.warnedOnce) {
          logWarn(TAG, `openai-compatible endpoint unavailable — Se disabled: ${maskErrorApiKey(err, this.apiKey)}`);
          this.warnedOnce = true;
        }
        out.push(...new Array<null>(texts.length - out.length).fill(null));
        break;
      }
    }
    return out;
  }

  private async callBatch(chunk: string[], options?: EmbeddingRequestOptions): Promise<Float32Array[]> {
    const body: Record<string, unknown> = { model: this.model, input: chunk };
    // OpenAI text-embedding-3-* supports dimension shortening; pass through.
    if (this.dimensions > 0) body.dimensions = this.dimensions;
    const res = await fetch(`${this.url}/embeddings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: requestSignal(options),
    });
    if (!res.ok) throw new Error(`openai ${res.status}: ${await res.text().catch(() => "?")}`);
    const data = await res.json() as { data?: unknown };
    if (!Array.isArray(data.data) || data.data.length !== chunk.length) {
      throw new Error(`openai returned ${Array.isArray(data.data) ? data.data.length : "no"} embeddings for ${chunk.length} input(s)`);
    }
    // Ensure order matches input (OpenAI returns `index` field)
    const ordered: Array<Float32Array | null> = new Array(chunk.length).fill(null);
    for (const item of data.data) {
      if (typeof item !== "object" || item === null) continue;
      const entry = item as { embedding?: unknown; index?: unknown };
      if (typeof entry.index !== "number" || entry.index < 0 || entry.index >= chunk.length) continue;
      if (!Array.isArray(entry.embedding) || entry.embedding.length === 0) continue;
      ordered[entry.index] = new Float32Array(entry.embedding);
    }
    return ordered.map((vector, index) => {
      if (!vector) throw new Error(`openai embedding ${index} is missing`);
      return vector;
    });
  }
}

/**
 * Strip an API key from an error message if it accidentally got embedded
 * (some HTTP clients stringify headers on error).
 */
function maskErrorApiKey(err: unknown, apiKey: string): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (!apiKey || apiKey.length < 8) return msg;
  return msg.split(apiKey).join("***");
}

// ── Factory ─────────────────────────────────────────────────────────────────

/** Create the configured embedding provider from env. */
export function createEmbeddingProvider(): IEmbeddingProvider {
  const env = getAbmindEnv();
  const dims = env.embeddingDimensions;
  if (env.embeddingProvider === "openai") {
    if (!env.embeddingApiKey) {
      logWarn(TAG, "EMBEDDING_PROVIDER=openai but EMBEDDING_API_KEY is empty — calls will fail");
    }
    return new OpenAIProvider(env.embeddingUrl, env.embeddingModel, env.embeddingApiKey, dims);
  }
  return new OllamaProvider(env.embeddingUrl, env.embeddingModel, dims);
}
