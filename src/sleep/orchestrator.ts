#!/usr/bin/env node
/**
 * abmind sleep orchestrator — host-neutral memory-maintenance engine (#1353).
 *
 * Called via runSleepCycle(options). Gathers system state, runs through a
 * pipeline of prompt-driven steps (gc-noise, daily-summary, extract-memories,
 * retrospective, retro-derive, etc.), persists audit log, returns a structured
 * SleepRunResult.
 *
 * abmind owns: step ordering, shared variables/outputs, wired memory
 * maintenance, essential-step/continuation rules, LLM-call budget, durable
 * checkpoints/resume/watermark, and the final domain result.
 *
 * The embedding host owns: scheduling, admission, model/provider transport,
 * agent/session lifecycle, cancellation on shutdown, and delivery. The host
 * never reads sleep_*.lock — SleepRunResult is the only supported way to
 * learn what happened.
 *
 * Library-only — no CLI entry point here. Standalone entry lives in
 * cli/abmind-sleep.ts.
 */

import { randomUUID } from "node:crypto";
import { getAbmindEnv } from "../env-schema.js";
import { join, basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { MemoryManager } from "../memory-manager.js";
import { loadMemoryConfig } from "../memory-config.js";
import { SleepStateGatherer } from "../sleep-state-gatherer.js";
import { SleepDataAccess } from "../sleep-data-access.js";
import { loadSleepSteps, buildSleepVars } from "../sleep-pipeline.js";
import { readGcMarks } from "./gc-codec.js";
import { readDailyArtifact } from "./sleep-extract-daily.js";
import { logInfo, logWarn, logError } from "../mem-logger.js";
import { localDate } from "../local-time.js";
import type { SleepStep } from "../sleep-pipeline.js";
import { type Level, parseLevel, DEFAULT_LEVEL } from "./levels.js";
import { readStateFile, writeStateFile, runWiredPreTasks, formatWiredResults, isResumableSleepState } from "./state.js";
import type { SleepState } from "./state.js";
import { toDateStr } from "./locks.js";
import { TransportUnavailableError, LlmBudget, MAX_DOMAIN_RETRIES, DEFAULT_RETRY_DELAYS } from "./llm-budget.js";
import type { SleepModelFailureReason } from "./llm-budget.js";
import { sleepStepDeadlineMs } from "./step-deadlines.js";
import { emitSleepEvent } from "./contracts.js";
import { isSleepStepEligible, sleepStepConfig, type SleepEligibilityContext } from "./sleep-manifest.js";
import type {
  SleepRunOptions,
  SleepRunResult,
  SleepFailure,
} from "./contracts.js";
import { toBoundedFailure } from "./failure-report.js";
import { settleSleepRun } from "./settlement.js";
import { runStepUnit } from "./step-units.js";
import type { StepRunScratch } from "./step-units.js";
import { toSummary, projectResult, alreadyRunningResult, noWorkResult } from "./result.js";
import { REVIEW_STEP_NAME, STEP13_RESERVE_CALLS, Step13Halt, reviewStepDeadlineMs } from "./step13.js";

const TAG = "abmind-sleep";

/** Steps whose failure blocks watermark advance. Public so tests can derive reject targets. */
export { essentialSleepSteps } from "./sleep-manifest.js";

/** Thrown by runSleepCycle when memory layer fails to initialize. */
export class SleepInitError extends Error {
  constructor(message: string) { super(message); this.name = "SleepInitError"; }
}

// ── In-process concurrency guard (#1353) ────────────────────────────────────
// The durable lock file protects against another OS process using the same
// abmind home. This guards a second invocation within THIS process (e.g. two
// overlapping calls from a host that forgot to serialize). A key is the
// resolved memory directory — one run per home, per process.
const activeRunsByMemoryDir = new Set<string>();

/**
 * Run the full sleep cycle against a host-injected runtime. Returns a
 * structured SleepRunResult projected from the authoritative on-disk state —
 * hosts never need to read the lock file themselves.
 */
export async function runSleepCycle(options: SleepRunOptions): Promise<SleepRunResult> {
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? getAbmindEnv().sleepTimeoutMin * 60 * 1000;
  const retryDelays = options.retryDelays ?? DEFAULT_RETRY_DELAYS;
  const betweenStepBackoffMs = options.betweenStepBackoffMs ?? ((n: number) => [10, 30, 60][Math.min(n, 2)]! * 1000);
  const runtime = options.runtime;
  const startedAt = now();
  // #1912: absolute cycle deadline. Each attempt window is capped by the
  // remaining cycle deadline and cleanup headroom — the cycle timer never
  // restarts. Threaded to every step unit for supervised attempt windows.
  const cycleDeadlineAt = startedAt + timeoutMs;

  // ── Cancellation: combine caller signal + wall-clock timeout ──
  const internalController = new AbortController();
  const timeoutHandle = setTimeout(() => internalController.abort(new SleepTimeoutReason()), timeoutMs);
  const onCallerAbort = (): void => internalController.abort(options.signal?.reason);
  if (options.signal) {
    if (options.signal.aborted) internalController.abort(options.signal.reason);
    else options.signal.addEventListener("abort", onCallerAbort);
  }
  const signal = internalController.signal;
  const cleanupCancellation = (): void => {
    clearTimeout(timeoutHandle);
    options.signal?.removeEventListener("abort", onCallerAbort);
  };

  const memoryConfig = options.memoryManager?.getConfig()
    ?? { ...loadMemoryConfig(), ...options.memoryConfigOverride };

  // #1353: in-process concurrency guard — claimed synchronously, before any
  // await, so two overlapping calls in the same process cannot both pass the
  // check. This protects a single process invoking runSleepCycle twice; the
  // durable PID-based lock (below) protects against a second OS process.
  const memoryDirKey = memoryConfig.memoryDir;
  if (activeRunsByMemoryDir.has(memoryDirKey)) {
    cleanupCancellation();
    return alreadyRunningResult(startedAt, now());
  }
  activeRunsByMemoryDir.add(memoryDirKey);

  const ownsMemory = options.memoryManager === undefined;
  const memory = options.memoryManager ?? new MemoryManager(memoryConfig);

  if (ownsMemory) {
    try {
      await memory.initialize();
    } catch (err) {
      activeRunsByMemoryDir.delete(memoryDirKey);
      cleanupCancellation();
      throw new SleepInitError(`Failed to initialize MemoryManager: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // #1353: async, library-native preflight — no execSync, no CLI subprocess.
  // #1937 A10: deferred until after the readiness gate so a refused dataset is
  // never mutated by pre-cycle housekeeping.

  try {
    const sleepData = memory.getSleepData();
    const db = (memory as any).db; // access DB for meta writes

    // #1863 Step 0: the cycle runs as the owner's snapshot, held by the
    // memory manager (daemon/embedded owner or standalone sleep startup) —
    // never re-read from the manifest or the ambient environment here.
    // Missing identity fails before any ownership-sensitive work.
    const primaryUserId = sleepData.getPrimaryUserId();

    // #1937 A10: sleep is new-model-only. Refuse an unconverted dataset
    // before any message cleanup, metadata write, pre-sleep task, or step runs.
    try {
      const { isPersonalReady, getPersonalState } = await import("../personal-schema.js");
      if (!isPersonalReady(db)) {
        const state = getPersonalState(db);
        throw new SleepInitError(
          `Sleep refused: dataset is ${state?.state ?? "unknown"} (${state?.reason ?? "unconverted dataset (conversion retired)"})`,
        );
      }
    } catch (err) {
      if (err instanceof SleepInitError) throw err;
      throw new SleepInitError(
        `Sleep refused: personal readiness is unavailable (${err instanceof Error ? err.message : String(err)})`,
      );
    }


    // TTL: clean ephemeral system/agent messages older than 24h
    try { db.prepare("DELETE FROM messages WHERE user_id IN ('system', 'agent') AND timestamp < ?").run(Date.now() - 86_400_000); } catch { /* */ }

    const { metaSet, metaIncrement, metaGetInt } = await import("../meta-store.js");

    metaSet(db, "sleep_last_attempt_ts", Date.now());
    metaIncrement(db, "sleep_total_runs");

    const dateStr = toDateStr(now());
    const statePath = join(memoryConfig.memoryDir, "sleep", `sleep_${dateStr}.lock`);
    const existingState = readStateFile(statePath);

    // #518 + #1353: durable PID guard — protects against another OS process
    // using the same abmind home.
    if (existingState?.status === "ongoing") {
      let alive = false;
      try { process.kill(existingState.pid, 0); alive = true; } catch {}
      if (alive) {
        logInfo(TAG, `[SLEEP] Already running (pid ${existingState.pid}) — skipping`);
        return alreadyRunningResult(startedAt, now());
      }
      logWarn(TAG, `[SLEEP] Stale lock (pid ${existingState.pid} dead) — claiming`);
    }

    // Fresh cycle discards prior state (budget + steps) — #1752 uses shared resumability predicate
    const isPidAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const isResume = !options.fresh && existingState !== null && isResumableSleepState(existingState, isPidAlive);
    const priorRunId = existingState?.runId;
    const runId = options.runId ?? randomUUID();

    const totalStepsForEvent = loadSleepSteps().length;
    emitSleepEvent(options.onEvent, { type: "cycle_started", runId, totalSteps: totalStepsForEvent, resumed: isResume });

    // Gather state
    const gatherer = new SleepStateGatherer(memory, memoryConfig, undefined);
    const snapshot = await gatherer.gather(primaryUserId);

    // Guardrail: skip if no messages since last sleep (unless resuming)
    const msgCount = snapshot.dbStats.messagesSinceLastSleep;
    // #1353: manual runs (e.g. "/sleep now") still run housekeeping even with
    // zero new messages — matches the previous flags.force escape hatch.
    const forceHousekeeping = options.mode === "manual";
    // An audit is written even when extraction failed. Only the owner's
    // settlement watermark proves retained messages were consumed; otherwise
    // a new date would skip recovery until another chat message arrived.
    const hasUnsettledMessages = msgCount === 0 && !isResume && !forceHousekeeping
      && sleepData.getMessagesAfter(sleepData.getExtractionWatermark(primaryUserId), primaryUserId)
        .some((message) => !message.content.startsWith("[SYSTEM") && message.timestamp <= now());
    if (msgCount === 0 && !isResume && !forceHousekeeping && !hasUnsettledMessages) {
      logInfo(TAG, `[SLEEP] No messages since last sleep — nothing to process.`);
      const sleepDir = join(memoryConfig.memoryDir, "sleep");
      mkdirSync(sleepDir, { recursive: true });
      const noWorkDateStr = localDate().replace(/-/g, "");
      const timeStr = new Date().toTimeString().slice(0, 5).replace(/:/g, "");
      writeFileSync(join(sleepDir, `sleep_${noWorkDateStr}_${timeStr}.md`), `# Sleep Audit Log\n\n## No work — 0 messages since last sleep\n`, "utf-8");
      const result = noWorkResult(runId, startedAt, now());
      emitSleepEvent(options.onEvent, { type: "cycle_finished", runId, result });
      return result;
    }

    // Wired pre-tasks (always run — fast, idempotent, abmind-owned only)
    logInfo(TAG, `[SLEEP] Running wired pre-tasks${isResume ? " (resume)" : ""}...`);
    const wiredResults = await runWiredPreTasks(sleepData, memoryConfig.memoryDir, memory, primaryUserId, { runId });
    logInfo(TAG, `[SLEEP] Wired: ${formatWiredResults(wiredResults)}`);

    // #1820 B3: episodes not delivered since the preceding run lose
    // prominence once per interval. The persisted marker keys the cutoff, so
    // a resumed run never applies the factor twice.
    try {
      const { decayUndeliveredEpisodeProminence } = await import("../personal-episodes.js");
      // A resumed cycle reuses its original start so the interval cutoff and
      // the persisted decay marker stay identical across retries.
      const cutoff = snapshot.lastSleepTimestamp
        ?? (isResume && existingState !== null ? existingState.startedAt : startedAt);
      const decayed = decayUndeliveredEpisodeProminence(sleepData.getDb(), primaryUserId, cutoff);
      if (decayed > 0) logInfo(TAG, `[SLEEP] Decayed prominence for ${decayed} undelivered episode(s)`);
    } catch (err) {
      logWarn(TAG, `[SLEEP] episode prominence decay skipped: ${err instanceof Error ? err.message : String(err)}`);
    }

    const vars = buildSleepVars(snapshot);
    vars.WIRED_RESULTS = formatWiredResults(wiredResults);

    {
      const { detectSkillDuplicates, formatDedupCandidates, resolveSkillCatalog, SKILL_CATALOG_UNAVAILABLE } = await import("./skill-dedup.js");
      const catalog = resolveSkillCatalog(options.skillCatalogDirs);
      if (catalog.state === "ready") {
        const dedupCandidates = detectSkillDuplicates(catalog.coreSkillsDir, catalog.selfSkillsDir);
        vars.DEDUP_CANDIDATES = formatDedupCandidates(dedupCandidates) || "No skill duplicates or overlaps detected.";
      } else {
        vars.DEDUP_CANDIDATES = SKILL_CATALOG_UNAVAILABLE;
      }
    }
    vars.RESUME_CONTEXT = isResume
      ? `This is a RESUMED sleep cycle. Steps already completed: ${Object.entries(existingState!.steps).filter(([, s]) => s.status === "ok" || s.status === "skipped").map(([k]) => k).join(", ")}. Only pending/failed steps will run.`
      : "Fresh sleep cycle — all steps will run.";

    const lastSleepTs = snapshot.lastSleepTimestamp ?? 0;
    // #1807: run-local GC compatibility diagnostic. Set once when the
    // artifact is incompatibly shaped; attached to the domain report even
    // when GC model dispatch is ineligible. Never carries file contents.
    let gcDiagnostic: string | null = null;
    const noteGcIncompatible = (detail: string): void => {
      if (!gcDiagnostic) {
        gcDiagnostic = `GC artifact ${join(memoryConfig.memoryDir, "garbage.json")} is incompatibly shaped (${detail}) — left unchanged, no GC deletion authorized; operator reconciliation required.`;
        logWarn(TAG, `[SLEEP] ${gcDiagnostic}`);
      }
    };
    try {
      const gcStatus = readGcMarks(memoryConfig.memoryDir);
      const garbageIds = new Set<number>();
      if (gcStatus.kind === "ok") {
        for (const id of gcStatus.marks.keys()) garbageIds.add(id);
      } else if (gcStatus.kind === "incompatible") {
        noteGcIncompatible(gcStatus.detail);
      }

      const msgs = sleepData.getMessagesAfter(lastSleepTs, sleepData.getPrimaryUserId());
      const lines = msgs
        .filter(m => !garbageIds.has(m.id) && !m.content.startsWith("[SYSTEM"))
        .map(m => `[${m.role}]${m.emotion_score ? ` (emotion:${m.emotion_score})` : ""} ${m.content.slice(0, 500)}`);

      vars.CLEAN_MESSAGES = lines.length > 0
        ? `${lines.length} messages since last sleep:\n\n${lines.join("\n")}`
        : "No messages since last sleep.";
      logInfo(TAG, `[SLEEP] Pre-queried ${lines.length} messages for retro (${msgs.length} total, ${garbageIds.size} garbage filtered)`);
    } catch { vars.CLEAN_MESSAGES = "Error loading messages — use abmind recall to search."; }

    vars.MESSAGES_SINCE_WATERMARK = vars.CLEAN_MESSAGES;
    // DAILY_PATH/RETRO_PATH are intentionally unbound until daily-summary
    // writes an artifact or a valid resume checkpoint supplies its exact path.
    // #1807: previous-consolidation discovery is resolved just before the
    // consolidation dispatch (see step-units.ts), never as start-of-run prose
    // in a path variable.

    // #1864: the consolidation output path is no longer bound here. The step's
    // due decision derives the period, artifact identity, and source snapshot
    // at preparation time from the published-artifact checkpoints.
    const weeklyDir = join(memoryConfig.memoryDir, "weekly");
    mkdirSync(weeklyDir, { recursive: true });

    const steps = loadSleepSteps();
    const snapshotVars = buildSleepVars(snapshot);
    for (const [k, v] of Object.entries(snapshotVars)) vars[k] = vars[k] ?? v;

    const totalSteps = steps.length;
    let stepIndex = 0;

    // Eligibility — one manifest-backed predicate over a gathered context.
    const quality: Level = options.level ?? (getAbmindEnv().sleepQuality ? parseLevel(getAbmindEnv().sleepQuality!) : DEFAULT_LEVEL);
    const curationDay = getAbmindEnv().sleepCurationDay;
    const today = new Date(now()).toLocaleDateString("en", { weekday: "long" }).toLowerCase();
    const isCurationDay = today === curationDay;

    const eligibility: SleepEligibilityContext = {
      level: quality,
      isCurationDay,
      hasShortMessages: (() => { try { return sleepData.getShortMessageCount() > 0; } catch { return true; } })(),
      durableMemoryCount: (() => { try { return sleepData.getDurableCount(primaryUserId); } catch { return 0; } })(),
    };
    const eligibleStepNames = steps.filter(s => isSleepStepEligible(s, eligibility)).map(s => s.name);
    logInfo(TAG, `[SLEEP] Quality=${quality}${isCurationDay ? " (curation day)" : ""} — ${eligibleStepNames.length}/${steps.length} steps eligible (${eligibleStepNames.join(", ")})`);

    // #1912: the final review runs on stepped levels when the loaded
    // manifest carries it. Basic/native single-shot modes keep their
    // existing contracts; operator manifests without the step keep their
    // entries — those runs record unreviewed, never accepted.
    const steppedLevel = quality === "budget" || quality === "normal" || quality === "ultimate";
    const manifestHasReview = steps.some(s => s.name === REVIEW_STEP_NAME);
    const reviewReserveSlots = steppedLevel && manifestHasReview ? STEP13_RESERVE_CALLS : 0;
    if (reviewReserveSlots > 0 && getAbmindEnv().sleepMaxLlmCalls < reviewReserveSlots) {
      logWarn(TAG, `[BUDGET] configured budget (${getAbmindEnv().sleepMaxLlmCalls}) cannot reserve ${reviewReserveSlots} final-review calls — the run will record unreviewed`);
    }

    // Initialize state file with the new run identity.
    const state: SleepState = existingState ?? {
      status: "ongoing",
      pid: process.pid,
      runId,
      startedAt: now(),
      llmCalls: 0,
      wiredResults,
      steps: {},
    };
    state.status = "ongoing";
    state.pid = process.pid;
    state.runId = runId;
    if (priorRunId) state.priorRunId = priorRunId;
    state.wiredResults = wiredResults;

    const modelUsed = getAbmindEnv().sleepModelName;
    // #1838: mutable run scratch shared with the step units (see step-units.ts).
    // The maps stay reference-stable so settlement reads the same objects.
    const scratch: StepRunScratch = {
      vars,
      // #1653: run-local accepted output length per step — the review's
      // budget_without_output fact. Records domain output only (summary text,
      // extraction response, accepted step response); no StepResult field.
      acceptedOutputChars: new Map<string, number>(),
      dailySummaryPath: null,
      retrospectiveBeforeContent: null,
      skillReviewBeforeContent: null,
      // #1807: run-local GC selection state. Valid IDs shown to the gc-noise
      // model this cycle; the validated current-cycle selection reserved for
      // the post-success flush (never reconstructed from all marks on resume).
      gcValidIds: null,
      gcCycleSelection: null,
      // #1515: step-05 evidence snapshots for clarification-candidate
      // authorization — role-specific id -> semantic_revision maps for exactly
      // the rows rendered into NEW_EXTRACTIONS / CONTRADICTION_CANDIDATES, plus
      // a separately queried primary-user current-run ID set. Local to this
      // attempt; never persisted.
      newEvidenceRevisions: new Map<number, number>(),
      existingEvidenceRevisions: new Map<number, number>(),
      currentRunNewIds: new Set<number>(),
      proposal: null,
      proposalReceipts: [],
      // #1912: per-step fenced snapshots retained for step-13 repair
      // validation — repairs may only target evidenced shown work.
      proposalByStep: new Map(),
      consolidation: null,
      soulPrefix: "",
    };
    // #1752 R7: recover daily path from checkpoint for resume before any prompt-driven step
    if (isResume && existingState?.steps["daily-summary"]?.status === "ok") {
      const prior = existingState.steps["daily-summary"]?.path;
      if (prior && readDailyArtifact(prior).usable) {
        scratch.dailySummaryPath = prior;
        vars.DAILY_PATH = vars.RETRO_PATH = prior;
        logInfo(TAG, `[SLEEP] recovered daily path from lock (${prior})`);
      } else if (prior) {
        logWarn(TAG, `[SLEEP] daily artifact missing or unusable (${prior}) — retrospective will be skipped, review will downgrade daily-summary`);
      }
    }
    let cancelled = false;

    // #1611/#1752: one terminal model failure stops the sleep. Recorded
    // exactly once (the recorder exits the step loop), it forces terminal
    // status "failed", keeps the run resumable, advances no watermark, and is
    // the only source of the actionable report line.
    let terminalModelFailure: { stepId: string; reason: SleepModelFailureReason; failure: SleepFailure } | null = null;
    // #1912: holder mirror for the terminal reason. A closure-assigned `let`
    // narrows to its initializer at later property reads; a holder property
    // resets on intervening calls, so the post-loop review gate can read it.
    const terminalSignal: { reason: SleepModelFailureReason | null } = { reason: null };

    const statusForModelFailure = (reason: SleepModelFailureReason): "timeout" | "failed" =>
      reason === "step_deadline" || reason === "provider_timeout" ? "timeout" : "failed";

    /** Mark the current step with its stable terminal reason, emit exactly one
     *  step_failed event, and stop the sleep. The caller breaks the step loop. */
    const recordTerminalFailure = (stepName: string, reason: SleepModelFailureReason, durationMs: number, failure?: SleepFailure): void => {
      const essential = sleepStepConfig(stepName)?.essential ?? false;
      const causeFailure = failure ?? toBoundedFailure(reason, undefined);
      terminalModelFailure = { stepId: stepName, reason, failure: causeFailure };
      terminalSignal.reason = reason;
      // #1912: persist the supervised attempt count with the disposition —
      // the per-step budget attribution is this cycle's attempt ledger.
      const attempts = budget?.callsFor(stepName) ?? 1;
      state.steps[stepName] = { status: statusForModelFailure(reason), essential, duration: Math.round(durationMs / 100) / 10, ...(attempts > 0 ? { attempts } : {}), failure: causeFailure };
      writeStateFile(statePath, state);
      emitSleepEvent(options.onEvent, { type: "step_failed", runId, step: toSummary(stepName, statusForModelFailure(reason), essential, state.steps[stepName]) });
    };

    // Captured before the daily-summary step reads messages, so a message
    // arriving mid-cycle is preserved for the next run. Re-summarizing one
    // message is acceptable; skipping one is not (#1603).
    const watermarkTargetTs = now();

    /** Persist a checkpoint-safe cancellation marker and record the reason. */
    const persistCancelled = (): void => {
      state.status = "suspended";
      writeStateFile(statePath, state);
      cancelled = true;
    };

    // #1653: the pre-settlement review needs the run-local per-step budget
    // attribution — declared here so it survives the step-loop scope.
    let budget: LlmBudget | undefined;

    {
      if (isResume) {
        const completedCount = Object.values(state.steps).filter(s => s.status === "ok").length;
        state.llmCalls = completedCount;
      }
      budget = new LlmBudget(state, statePath);

      // Checkpoint boundary: before preflight/wired maintenance already ran above.
      if (signal.aborted) { persistCancelled(); }

      // #1905: old sleep locks are run receipts only — never a recovery
      // trigger. No stale-lock pickup, no age-based replay, no historical
      // date-range dispatch. The normal daily path below covers from the
      // current owner's watermark; a failed cycle leaves no recoverable debt.

      // Housekeeping: move misplaced daily/consolidation_* to weekly/ (#640)
      try {
        const dailyDir = join(memoryConfig.memoryDir, "daily");
        if (existsSync(dailyDir)) {
          for (const f of readdirSync(dailyDir).filter(fn => fn.startsWith("consolidation_"))) {
            const m = f.match(/consolidation_(\d{4})-(\d{2})-week(\d)/);
            if (m) {
              const [, year, month2, week] = m;
              const day = (parseInt(week!) - 1) * 7 + 1;
              const approxDate = `${year}-${month2}-${String(Math.min(day, 28)).padStart(2, "0")}`;
              const dest = join(weeklyDir, `weekly_${approxDate}.md`);
              if (!existsSync(dest)) {
                const { renameSync } = await import("node:fs");
                renameSync(join(dailyDir, f), dest);
                logInfo(TAG, `[HOUSEKEEPING] Moved ${f} → weekly_${approxDate}.md`);
              }
            }
          }
        }
      } catch (err) { logWarn(TAG, `[HOUSEKEEPING] consolidation migration failed: ${err}`); }

      let consecutiveFailures = 0;
      const stepLogDir = join(sleepDir(memoryConfig.memoryDir), dateStr);
      mkdirSync(stepLogDir, { recursive: true });

      const userSoul = join(memoryConfig.memoryDir, "..", "prompts", "sleep", "SOUL-Dreamy.md");
      const pkgSoul = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "prompts", "sleep", "SOUL-Dreamy.md");
      const soulPath = existsSync(userSoul) ? userSoul : pkgSoul;
      scratch.soulPrefix = existsSync(soulPath) ? readFileSync(soulPath, "utf-8") + "\n\n---\n\n" : "";

      for (const step of steps) {
        if (cancelled || terminalModelFailure) break;

        // Checkpoint boundary: before each step's model/mutation work.
        if (signal.aborted) { persistCancelled(); break; }

        // #1912: the final review is the last dispatched work, not a loop
        // step — it runs after supervised work, before settlement.
        if (step.name === REVIEW_STEP_NAME) continue;

        if (budget.exhausted || !budget.canSpendOrdinary(reviewReserveSlots)) {
          if (!budget.exhausted) {
            logWarn(TAG, `[BUDGET] Suspending ordinary work — reserving ${reviewReserveSlots} call(s) for the final review (${budget.calls}/${getAbmindEnv().sleepMaxLlmCalls} used)`);
          } else {
            logWarn(TAG, `[BUDGET] Suspending sleep — ${budget.calls}/${getAbmindEnv().sleepMaxLlmCalls} LLM calls used`);
          }
          state.status = "suspended";
          writeStateFile(statePath, state);
          break;
        }

        stepIndex++;
        const essential = step.essential;
        emitSleepEvent(options.onEvent, { type: "step_started", runId, stepId: step.name, index: stepIndex, total: totalSteps });

        // #1611: one absolute deadline per logical step, established before
        // any subcall. Same-model retries reuse it — the clock never restarts.
        const stepDeadlineAt = now() + sleepStepDeadlineMs(step.name);

        if (isResume && existingState?.steps[step.name]?.status === "ok") {
          logInfo(TAG, `[SLEEP] ⏭ ${step.name} — already done (resume)`);
          emitSleepEvent(options.onEvent, { type: "step_skipped", runId, step: toSummary(step.name, "skipped", essential, existingState.steps[step.name]) });
          continue;
        }
        if (isResume && existingState?.steps[step.name]?.status === "skipped") {
          logInfo(TAG, `[SLEEP] ⏭ ${step.name} — skipped (resume)`);
          emitSleepEvent(options.onEvent, { type: "step_skipped", runId, step: toSummary(step.name, "skipped", essential, existingState.steps[step.name]) });
          continue;
        }

        if (!isSleepStepEligible(step, eligibility)) {
          logInfo(TAG, `[SLEEP] ⏭ ${step.name} — skipped`);
          state.steps[step.name] = { status: "skipped", essential };
          writeStateFile(statePath, state);
          emitSleepEvent(options.onEvent, { type: "step_skipped", runId, step: toSummary(step.name, "skipped", essential, state.steps[step.name]) });
          continue;
        }

        const start = Date.now();
        logInfo(TAG, `[SLEEP] → ${step.name}`);
        state.steps[step.name] = { status: "pending", essential };
        writeStateFile(statePath, state);

        // #1838 Part 2b: per-step domain lives in step-units.ts. The loop
        // keeps deadline establishment, outcome application (state, events,
        // terminal recording), and flow control.
        const outcome = await runStepUnit(step.name, {
          stepName: step.name,
          rawPrompt: step.rawPrompt,
          essential,
          stepIndex,
          stepLogDir,
          startMs: start,
          stepDeadlineAt,
          cycleDeadlineAt,
          runtime,
          runId,
          priorRunId: priorRunId ?? null,
          signal,
          retryDelays,
          now,
          budget,
          sleepData,
          memory,
          memoryDir: memoryConfig.memoryDir,
          primaryUserId,
          lastSleepTs,
          runStartedAt: state.startedAt,
          dailySummaryStatus: state.steps["daily-summary"]?.status ?? "missing",
          watermarkTargetTs,
          noteGcIncompatible,
          scratch,
        });

        if (outcome.kind === "aborted") { persistCancelled(); break; }
        if (outcome.kind === "terminal") {
          recordTerminalFailure(step.name, outcome.reason, outcome.elapsedMs, outcome.failure);
          break;
        }
        if (outcome.kind === "ok") {
          // #1912: the per-step budget attribution is the attempt ledger —
          // persisted with the final disposition after reconciliation.
          const stepAttempts = budget.callsFor(step.name);
          state.steps[step.name] = { status: "ok", essential, duration: outcome.durationS, ...(stepAttempts > 0 ? { attempts: stepAttempts } : {}), ...(outcome.path ? { path: outcome.path } : {}), ...(outcome.claims ? { claims: outcome.claims } : {}) };
          writeStateFile(statePath, state);
          emitSleepEvent(options.onEvent, { type: "step_completed", runId, step: toSummary(step.name, "completed", essential, state.steps[step.name]!) });
          if (outcome.resetFailures) consecutiveFailures = 0;
        } else if (outcome.kind === "skipped") {
          state.steps[step.name] = { status: "skipped", essential };
          writeStateFile(statePath, state);
          emitSleepEvent(options.onEvent, { type: "step_skipped", runId, step: toSummary(step.name, "skipped", essential, state.steps[step.name]) });
        } else {
          const stepAttempts = budget.callsFor(step.name);
          state.steps[step.name] = { status: "failed", essential, duration: outcome.durationS, ...(stepAttempts > 0 ? { attempts: stepAttempts } : {}), failure: outcome.failure };
          writeStateFile(statePath, state);
          emitSleepEvent(options.onEvent, { type: "step_failed", runId, step: toSummary(step.name, "failed", essential, state.steps[step.name]) });
          if (outcome.stopWhenEssential && essential) break;
        }

        // Generic prompt tail: completion line, failure streak, backoff.
        if ((outcome.kind === "ok" || outcome.kind === "failed") && outcome.promptTail) {
          const stepOk = outcome.kind === "ok";
          logInfo(TAG, `[SLEEP] ${stepOk ? "✓" : "✗"} ${step.name} (${outcome.durationS.toFixed(1)}s, ${outcome.promptTail.responseChars} chars)`);
          if (stepOk) { consecutiveFailures = 0; } else { consecutiveFailures++; }
          if (!essential) {
            const delayMs = betweenStepBackoffMs(consecutiveFailures);
            if (delayMs > 0 && consecutiveFailures > 0) {
              logInfo(TAG, `[SLEEP] Waiting ${Math.round(delayMs / 1000)}s before next step`);
              await new Promise(r => setTimeout(r, delayMs));
            }
          }
        }

        // Checkpoint boundary: between step mutations.
        if (signal.aborted) { persistCancelled(); break; }
      }
    }

    if (cancelled) {
      const result = projectResult(runId, "cancelled", startedAt, now(), state, /* watermarkAdvanced */ false, /* resumable */ true);
      emitSleepEvent(options.onEvent, { type: "cycle_finished", runId, result });
      return result;
    }

    // ── #1912: final review/repair/verification as the last dispatched
    // work, before settlement. It uses the ordinary runtime with
    // proposal-only enforcement. Cancellation or total provider loss ends
    // truthfully without it; any other terminal still allows repair of
    // unfinished recoverable work on a serviceable host.
    if (!signal.aborted && steppedLevel) {
      try {
        // The step log dir lives in the loop scope — recompute the same path.
        // (The mkdir call also resets holder narrowing for the read below.)
        const reviewLogDir = join(sleepDir(memoryConfig.memoryDir), dateStr);
        mkdirSync(reviewLogDir, { recursive: true });
        const termReason: SleepModelFailureReason | null = terminalSignal.reason;
        if (!manifestHasReview) {
          state.acceptance = {
            verdict: "unreviewed", at: now(),
            remainingIssues: ["review step not in manifest — run unreviewed; legacy settlement gates applied"],
          };
          writeStateFile(statePath, state);
        } else if (termReason !== null
          && (termReason === "provider_failed" || termReason === "provider_timeout")) {
          state.acceptance = {
            verdict: "unreviewed", at: now(),
            remainingIssues: [`no executable provider for final review (${termReason}) — run preserved for resume`],
          };
          writeStateFile(statePath, state);
        } else {
          const reviewCfg = steps.find(s => s.name === REVIEW_STEP_NAME)!;
          const reviewIndex = totalSteps;
          const reviewStart = Date.now();
          emitSleepEvent(options.onEvent, { type: "step_started", runId, stepId: REVIEW_STEP_NAME, index: reviewIndex, total: totalSteps });
          const reviewOutcome = await runStepUnit(REVIEW_STEP_NAME, {
            stepName: REVIEW_STEP_NAME,
            rawPrompt: reviewCfg.rawPrompt,
            essential: false,
            stepIndex: reviewIndex,
            stepLogDir: reviewLogDir,
            startMs: reviewStart,
            stepDeadlineAt: now() + reviewStepDeadlineMs(),
            cycleDeadlineAt,
            runtime,
            runId,
            priorRunId: priorRunId ?? null,
            signal,
            retryDelays,
            now,
            budget: budget!,
            sleepData,
            memory,
            memoryDir: memoryConfig.memoryDir,
            primaryUserId,
            lastSleepTs,
            runStartedAt: state.startedAt,
            dailySummaryStatus: state.steps["daily-summary"]?.status ?? "missing",
            watermarkTargetTs,
            noteGcIncompatible,
            scratch,
            step13: {
              state,
              statePath,
              stepOrder: steps.map(s => s.name),
              level: quality,
              terminal: terminalModelFailure,
              redispatch: async (target: string) => {
                const cfg = steps.find(s => s.name === target);
                if (!cfg || cfg.name === REVIEW_STEP_NAME) throw new Step13Halt("aborted");
                const targetOutcome = await runStepUnit(target, {
                  stepName: target,
                  rawPrompt: cfg.rawPrompt,
                  essential: cfg.essential,
                  stepIndex: reviewIndex + 1,
                  stepLogDir: reviewLogDir,
                  startMs: Date.now(),
                  stepDeadlineAt: now() + sleepStepDeadlineMs(target),
                  cycleDeadlineAt,
                  runtime,
                  runId,
                  priorRunId: priorRunId ?? null,
                  signal,
                  retryDelays,
                  now,
                  budget: budget!,
                  sleepData,
                  memory,
                  memoryDir: memoryConfig.memoryDir,
                  primaryUserId,
                  lastSleepTs,
                  runStartedAt: state.startedAt,
                  dailySummaryStatus: state.steps["daily-summary"]?.status ?? "missing",
                  watermarkTargetTs,
                  noteGcIncompatible,
                  scratch,
                });
                if (targetOutcome.kind === "aborted") throw new Step13Halt("aborted");
                if (targetOutcome.kind === "terminal") {
                  recordTerminalFailure(target, targetOutcome.reason, targetOutcome.elapsedMs, targetOutcome.failure);
                  throw new Step13Halt("terminal");
                }
                const targetEssential = cfg.essential;
                const targetAttempts = budget!.callsFor(target);
                if (targetOutcome.kind === "ok") {
                  state.steps[target] = { status: "ok", essential: targetEssential, duration: targetOutcome.durationS, ...(targetAttempts > 0 ? { attempts: targetAttempts } : {}), ...(targetOutcome.path ? { path: targetOutcome.path } : {}), ...(targetOutcome.claims ? { claims: targetOutcome.claims } : {}) };
                  emitSleepEvent(options.onEvent, { type: "step_completed", runId, step: toSummary(target, "completed", targetEssential, state.steps[target]) });
                } else if (targetOutcome.kind === "skipped") {
                  state.steps[target] = { status: "skipped", essential: targetEssential };
                  emitSleepEvent(options.onEvent, { type: "step_skipped", runId, step: toSummary(target, "skipped", targetEssential, state.steps[target]) });
                } else {
                  state.steps[target] = { status: "failed", essential: targetEssential, duration: targetOutcome.durationS, ...(targetAttempts > 0 ? { attempts: targetAttempts } : {}), failure: targetOutcome.failure };
                  emitSleepEvent(options.onEvent, { type: "step_failed", runId, step: toSummary(target, "failed", targetEssential, state.steps[target]) });
                }
                writeStateFile(statePath, state);
                return targetOutcome;
              },
            },
          });
          if (reviewOutcome.kind === "aborted") { persistCancelled(); }
          else if (reviewOutcome.kind === "terminal") {
            recordTerminalFailure(REVIEW_STEP_NAME, reviewOutcome.reason, reviewOutcome.elapsedMs, reviewOutcome.failure);
          } else if (reviewOutcome.kind === "ok") {
            const reviewAttempts = budget!.callsFor(REVIEW_STEP_NAME);
            state.steps[REVIEW_STEP_NAME] = { status: "ok", essential: false, duration: reviewOutcome.durationS, ...(reviewAttempts > 0 ? { attempts: reviewAttempts } : {}) };
            writeStateFile(statePath, state);
            emitSleepEvent(options.onEvent, { type: "step_completed", runId, step: toSummary(REVIEW_STEP_NAME, "completed", false, state.steps[REVIEW_STEP_NAME]) });
          } else if (reviewOutcome.kind === "failed") {
            const reviewAttempts = budget!.callsFor(REVIEW_STEP_NAME);
            state.steps[REVIEW_STEP_NAME] = { status: "failed", essential: false, duration: reviewOutcome.durationS, ...(reviewAttempts > 0 ? { attempts: reviewAttempts } : {}), failure: reviewOutcome.failure };
            writeStateFile(statePath, state);
            emitSleepEvent(options.onEvent, { type: "step_failed", runId, step: toSummary(REVIEW_STEP_NAME, "failed", false, state.steps[REVIEW_STEP_NAME]) });
          } else {
            state.steps[REVIEW_STEP_NAME] = { status: "skipped", essential: false };
            writeStateFile(statePath, state);
            emitSleepEvent(options.onEvent, { type: "step_skipped", runId, step: toSummary(REVIEW_STEP_NAME, "skipped", false, state.steps[REVIEW_STEP_NAME]) });
          }
          // An abort during the review suspends the run; budget suspension
          // from the main loop is already represented and settles normally.
          if (signal.aborted) { persistCancelled(); }
        }
      } catch (err) {
        // #1912: an unexpected review fault must never skip settlement —
        // record unreviewed and let the acceptance gate hold progress.
        const detail = err instanceof Error ? err.message : String(err);
        logWarn(TAG, `[SLEEP] final review faulted: ${detail} — recording unreviewed`);
        state.steps[REVIEW_STEP_NAME] = { status: "failed", essential: false, failure: toBoundedFailure("unknown", `final review error: ${detail}`.slice(0, 240)) };
        state.acceptance = { verdict: "unreviewed", at: now(), remainingIssues: [`final review error: ${detail}`.slice(0, 200)] };
        writeStateFile(statePath, state);
        emitSleepEvent(options.onEvent, { type: "step_failed", runId, step: toSummary(REVIEW_STEP_NAME, "failed", false, state.steps[REVIEW_STEP_NAME]) });
      }
    }

    if (cancelled) {
      const result = projectResult(runId, "cancelled", startedAt, now(), state, /* watermarkAdvanced */ false, /* resumable */ true);
      emitSleepEvent(options.onEvent, { type: "cycle_finished", runId, result });
      return result;
    }

    // ── #1838 Part 2a: post-loop settlement (review → questions →
    // watermark/lock gate → audit → GC/wired flush → result). Single call
    // with an explicit input; order preserved in settlement.ts.
    try {
      return await settleSleepRun({
        runId,
        state,
        statePath,
        budget,
        watermarkTargetTs,
        memory,
        sleepData,
        db,
        gcCycleSelection: scratch.gcCycleSelection,
        gcDiagnostic,
        onEvent: options.onEvent,
        snapshot,
        vars,
        primaryUserId,
        modelUsed,
        memoryDir: memoryConfig.memoryDir,
        wiredResults,
        terminalModelFailure,
        newEvidenceRevisions: scratch.newEvidenceRevisions,
        existingEvidenceRevisions: scratch.existingEvidenceRevisions,
        loopSnapshot: scratch.proposalByStep.get("open-loops")?.loops ?? null,
        currentRunNewIds: scratch.currentRunNewIds,
        acceptedOutputChars: scratch.acceptedOutputChars,
        stepOrder: steps.map(s => s.name),
        now,
        signal,
        startedAt,
        cycleDeadlineAt,
        acceptance: state.acceptance,
        manifestHasReview,
        steppedLevel,
      });
    } catch (err) {
      // Settlement owns the terminal lock write (#1974 moved it after
      // labeling). A fault must still release the home for a later resume.
      if (state.status === "ongoing") {
        state.status = "failed";
        writeStateFile(statePath, state);
      }
      throw err;
    }
  } finally {
    // #1840/#1974: cancellation cleanup stays on the outer exit path so the
    // timer and caller listener remain armed through settlement's awaited
    // labeling, and every early return still releases them.
    cleanupCancellation();
    activeRunsByMemoryDir.delete(memoryDirKey);
    if (ownsMemory) memory.close();
  }
}

function sleepDir(memoryDir: string): string {
  return join(memoryDir, "sleep");
}

/** Internal marker for a timeout-triggered abort (never surfaced as a public error type). */
class SleepTimeoutReason extends Error {
  constructor() { super("sleep cycle timeout"); this.name = "SleepTimeoutReason"; }
}

// CLI entry + isDirectRun removed — the standalone entry point lives in
// cli/abmind-sleep.ts. Library consumers call runSleepCycle(options) directly
// with their own SleepRuntime.
