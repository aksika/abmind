/**
 * recall-vector-maintenance — daemon-owned single-flight vector upkeep (#1983).
 *
 * Serving-generation documents are embedded lazily by the long-running daemon
 * owner, never by short-lived embedded owners (CLI, hooks). Each run embeds
 * only documents that lack a compatible vector, so a missed trigger delays
 * work but never loses it. Provider failure is best-effort: it is logged once
 * per failure streak and retried on the next trigger.
 */

import type Database from "better-sqlite3";
import { loadEmbedConfig } from "./ollama-embed.js";
import { logError, logInfo, logWarn } from "./mem-logger.js";
import {
  backfillRecallVectors,
  type RecallVectorBackfillOutcome,
} from "./recall-projection-build.js";

const TAG = "recall-vectors";

/** Coalesce a burst of direct stores into one vector run after the burst. */
export const DURABLE_STORE_VECTOR_DEBOUNCE_MS = 2_000;

export type RecallVectorEmbed = (text: string) => Promise<Float32Array | null>;

export interface RecallVectorMaintainerRunOptions {
  /** Delay before starting; a newer request replaces the pending one. */
  readonly debounceMs?: number;
}

export class RecallVectorMaintainer {
  private running = false;
  private rerunRequested = false;
  private stopped = false;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private activeRun: Promise<void> | null = null;
  private failureStreak = false;

  constructor(
    private readonly db: Database.Database,
    private readonly owner: string,
    private readonly embed: RecallVectorEmbed,
  ) {}

  get isRunning(): boolean {
    return this.running;
  }

  /**
   * Request a maintenance run. A request that arrives during a run schedules
   * exactly one re-run; another request while that re-run is pending is
   * absorbed by the same flag. A debounced request replaces an earlier
   * pending debounce so a burst of stores coalesces into one run.
   */
  requestRun(reason: string, options: RecallVectorMaintainerRunOptions = {}): void {
    if (this.stopped) return;
    const debounceMs = options.debounceMs ?? 0;
    if (debounceMs > 0) {
      if (this.debounceTimer !== null) clearTimeout(this.debounceTimer);
      const timer = setTimeout(() => {
        this.debounceTimer = null;
        this.start(reason);
      }, debounceMs);
      timer.unref?.();
      this.debounceTimer = timer;
      return;
    }
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.start(reason);
  }

  /**
   * Stop future runs. An in-flight run is not awaited: the daemon's shutdown
   * deadline owns process exit, and the run's result is discarded on return.
   */
  stop(): void {
    this.stopped = true;
    this.rerunRequested = false;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private start(reason: string): void {
    if (this.stopped) return;
    if (this.running) {
      this.rerunRequested = true;
      return;
    }
    this.running = true;
    this.activeRun = this.runLoop(reason).finally(() => {
      this.running = false;
      this.activeRun = null;
    });
    // runOnce catches every run failure. This fence only protects the loop
    // itself from an unexpected rejection becoming an unhandled promise.
    void this.activeRun.catch((err: unknown) => {
      logError(TAG, "vector maintenance loop failed", err);
    });
  }

  private async runLoop(reason: string): Promise<void> {
    let nextReason = reason;
    for (;;) {
      await this.runOnce(nextReason);
      if (!this.rerunRequested || this.stopped) {
        this.rerunRequested = false;
        return;
      }
      this.rerunRequested = false;
      nextReason = "rerun";
    }
  }

  private async runOnce(reason: string): Promise<void> {
    // A disabled provider has no work to report; the next trigger re-checks
    // configuration after the operator enables embeddings.
    if (!loadEmbedConfig().enabled) return;
    try {
      const outcome = await backfillRecallVectors(this.db, this.owner, this.embed);
      if (this.stopped) return;
      this.reportOutcome(reason, outcome);
    } catch (err) {
      if (this.stopped) return;
      this.reportFailure(reason, err);
    }
  }

  private reportOutcome(reason: string, outcome: RecallVectorBackfillOutcome): void {
    if (outcome.reason === "provider-unavailable") {
      if (!this.failureStreak) {
        this.failureStreak = true;
        logWarn(TAG, `${reason}: embedding provider unavailable; vectors retry on the next trigger`);
      }
      return;
    }
    if (this.failureStreak) {
      this.failureStreak = false;
      logInfo(TAG, `${reason}: embedding provider recovered`);
    }
    logInfo(
      TAG,
      `${reason}: computed=${outcome.computed} skipped=${outcome.skipped} reason=${outcome.reason ?? "ok"}`,
    );
  }

  private reportFailure(reason: string, err: unknown): void {
    if (!this.failureStreak) {
      this.failureStreak = true;
      logError(TAG, `${reason}: vector maintenance failed; retrying on the next trigger`, err);
    }
  }
}
