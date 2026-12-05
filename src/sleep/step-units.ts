/**
 * step-units.ts — per-step sleep units (#1838 Part 2b).
 *
 * One unit per step name for the nine code-driven branches, moved out of
 * runSleepCycle's loop body. Each unit prepares its own input, dispatches to
 * the runtime, and returns an explicit outcome; units never write the state
 * file, never decide resumability, and never emit lifecycle events — the loop
 * keeps eligibility, checkpointing, deadline establishment, outcome
 * application (state, events, terminal recording), and flow control.
 *
 * Steps without a domain branch flow through the generic prompt unit.
 *
 * Invariants preserved verbatim from the loop body: per-step deadlines are
 * established by the loop and passed in (#1611); R9/R11 classification moves
 * with the units unchanged (#1752); preparation failures keep step-level
 * meaning and never charge a model call (#1807); #1840's cleanup asymmetry is
 * untouched (cancellation wiring stays in the orchestrator).
 */

import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { getAbmindEnv } from "../env-schema.js";
import { getMemoryDb } from "../memory-manager.js";
import type { MemoryManager } from "../memory-manager.js";
import type { SleepDataAccess } from "../sleep-data-access.js";
import { localDate } from "../local-time.js";
import { logInfo, logWarn, logTrace } from "../mem-logger.js";
import { redactSecrets } from "../redact-secrets.js";
import { LLMUnavailableError } from "../sleep-pipeline.js";
import {
  prepareStepDispatch,
  knowledgeFileInputs,
  knowledgeAvailabilitySection,
  consolidationInputs,
  previousConsolidationSection,
  RETRO_ABSENT_MARKER,
} from "./step-prepare.js";
import { planConsolidation } from "./consolidation-cadence.js";
import type { ConsolidationPlan, ConsolidationTarget } from "./consolidation-cadence.js";
import { hasAppendedDailyArtifact, readDailyArtifact, readDailyArtifactRaw } from "./sleep-extract-daily.js";
import { persistGcSelection } from "./gc-codec.js";
import {
  sendToRuntime,
  isSleepModelFailure,
  MAX_DOMAIN_RETRIES,
  type SleepModelFailureError,
  type LlmBudget,
} from "./llm-budget.js";
import type { SleepModelFailureReason } from "./llm-budget.js";
import { sleepStepConfig } from "./sleep-manifest.js";
import { toBoundedFailure, failureFromError } from "./failure-report.js";
import type { SleepFailure, SleepRuntime } from "./contracts.js";
import type { CoverageClaim } from "./coverage.js";
import {
  runSharedDailySummary,
  runSharedExtraction,
  runSharedRetrospective,
} from "./shared-execution.js";
import {
  applyProposals,
  emptySnapshot,
  isProposalOnlyStep,
  loadAcceptedReceipts,
  parseBracketIds,
  parseHashIds,
  persistProposalReceipts,
  readKnowledgeVersion,
  snapshotRevisions,
  KNOWLEDGE_FILES,
  boundKnowledgeSnapshot,
} from "./proposals.js";
import { loadLearningCandidates } from "./learning-candidates.js";
import type { ProposalApplyContext, ProposalOp, ProposalSnapshot } from "./proposals.js";
import { checkStepCompletion, checkPrerequisite } from "./completion-checks.js";
import { DreamQuestionStore } from "../dream-question-store.js";
import { isSuppressedByForget } from "../personal-forget.js";
import { markDurableGraphExtracted } from "../personal-durable.js";
import { MemoryActionStore } from "../memory-action-store.js";
import { loadIdentityBlock } from "./identity-block.js";
import { REVIEW_STEP_NAME, runReviewRepairStep } from "./step13.js";
import type { Step13Extras } from "./step13.js";
import {
  EXTRACTION_BATCH_MESSAGES,
  MAX_EXTRACTION_BATCHES,
} from "./extraction-proposals.js";
import { writeReceipts, readReceipts } from "./receipts.js";
import type { WriteReceipt } from "./receipts.js";
import { SLEEP_PROVIDER_CLEANUP_HEADROOM_MS } from "./step-deadlines.js";

const TAG = "abmind-sleep";

/** Prompt steps that append to the daily-summary artifact. They must never
 * receive a guessed path when daily-summary was skipped or cannot be reused. */
const DAILY_ARTIFACT_STEPS = new Set(["retrospective", "skill-review"]);

/** Mutable run scratch owned by the cycle and shared with its step units. */
export interface StepRunScratch {
  vars: Record<string, string>;
  /** #1653: run-local accepted output length per step (budget_without_output fact). */
  acceptedOutputChars: Map<string, number>;
  dailySummaryPath: string | null;
  retrospectiveBeforeContent: string | null;
  /** #1843: daily artifact content before the skill-review model call. */
  skillReviewBeforeContent: string | null;
  /** #1807: valid IDs shown to the gc-noise model; validated selection for flush. */
  gcValidIds: Set<number> | null;
  gcCycleSelection: number[] | null;
  /** #1515: step-05 evidence snapshots for clarification-candidate authorization. */
  newEvidenceRevisions: Map<number, number>;
  existingEvidenceRevisions: Map<number, number>;
  currentRunNewIds: Set<number>;
  /** #1859: per-invocation bounded candidate snapshot for proposal-only
   *  turns. Set by each fenced step's prepare hook from exactly what was
   *  rendered into its prompt; cleared on every fenced prepare. */
  proposal: import("./proposals.js").ProposalSnapshot | null;
  /** #1912: per-step snapshots retained for step-13 repair validation.
   *  Bounded: one small revision map per fenced step, this cycle only. */
  proposalByStep: Map<string, import("./proposals.js").ProposalSnapshot>;
  /** #1859: receipts written by the current step's apply (report/audit). */
  proposalReceipts: WriteReceipt[];
  /** #1864: the due consolidation target prepared for this run — the period,
   *  rendered input list, and prepared source snapshot carried to
   *  publication. Never recomputed between prepare and finish. */
  consolidation: ConsolidationTarget | null;
  /** SOUL prefix consumed once by the first dispatched step. */
  soulPrefix: string;
}

/** Named dependencies for one step invocation. */
export interface StepUnitContext {
  stepName: string;
  rawPrompt: string;
  essential: boolean;
  stepIndex: number;
  stepLogDir: string;
  /** Loop-captured branch entry (Date.now) — the unit's duration base. */
  startMs: number;
  /** #1611: absolute deadline established by the loop before any subcall. */
  stepDeadlineAt: number;
  /** #1912: absolute cycle deadline (epoch ms). Each attempt window is
   *  capped by the remaining cycle deadline and cleanup headroom — the
   *  cycle timer never restarts. */
  cycleDeadlineAt: number;
  runtime: SleepRuntime;
  runId: string;
  /** #1353 lineage: the interrupted run this attempt resumes, if any. */
  priorRunId: string | null;
  signal: AbortSignal;
  retryDelays: readonly number[];
  now: () => number;
  budget: LlmBudget;
  sleepData: SleepDataAccess;
  memory: MemoryManager;
  memoryDir: string;
  primaryUserId: string;
  lastSleepTs: number;
  runStartedAt: number;
  /** #1859: window ceiling captured before daily-summary read messages; the
   *  extraction offer never includes messages arriving mid-cycle. */
  watermarkTargetTs: number;
  dailySummaryStatus: string;
  noteGcIncompatible: (detail: string) => void;
  scratch: StepRunScratch;
  /** #1912: review-step extras — present only for the review-and-repair dispatch. */
  step13?: Step13Extras;
}

/**
 * Explicit step outcome. Preparation failures keep step-level meaning;
 * terminal outcomes carry the recorder input; aborted surfaces a mid-step
 * cancellation so the loop can persist the suspension marker and stop.
 */
export type StepUnitOutcome =
  | { kind: "ok"; durationS: number; path?: string; promptTail?: { responseChars: number }; resetFailures?: true; claims?: CoverageClaim[] }
  | { kind: "skipped" }
  | { kind: "failed"; durationS: number; failure: SleepFailure; stopWhenEssential: boolean; promptTail?: { responseChars: number } }
  | { kind: "terminal"; elapsedMs: number; reason: SleepModelFailureReason; failure: SleepFailure }
  | { kind: "aborted" };

function durationS(elapsedMs: number): number {
  return Math.round(elapsedMs / 100) / 10;
}

/** #1752 R10: persist bounded per-attempt evidence alongside step logs. No raw prompt. */
function persistEmptyEvidence(stepLogDir: string, stepIndex: number, stepName: string, evidence: unknown[]): void {
  try {
    const capped = evidence.slice(0, 8).map(e => {
      const r = e as Record<string, unknown>;
      const out: Record<string, unknown> = { attempt: r["attempt"], responseLength: r["responseLength"] };
      if (r["outcome"] !== undefined) out["outcome"] = r["outcome"];
      if (r["finishReason"] !== undefined) out["finishReason"] = String(r["finishReason"]).slice(0, 80);
      if (r["promptTokens"] !== undefined) out["promptTokens"] = r["promptTokens"];
      if (r["completionTokens"] !== undefined) out["completionTokens"] = r["completionTokens"];
      if (r["hasReasoning"] !== undefined) out["hasReasoning"] = r["hasReasoning"];
      if (r["hasToolCalls"] !== undefined) out["hasToolCalls"] = r["hasToolCalls"];
      return out;
    });
    const path = join(stepLogDir, `${String(stepIndex).padStart(2, "0")}-${stepName}.evidence.json`);
    writeFileSync(path, redactSecrets(JSON.stringify(capped, null, 2)).slice(0, 4000), "utf-8");
    // Trace level also emits text excerpts (capped) — the always-on file is the load-bearing part
    for (const ev of capped) {
      logTrace(TAG, `Evidence ${stepName} attempt ${(ev as { attempt: number }).attempt}: ${JSON.stringify(ev)}`);
    }
  } catch { /* bounded persistence must never fail cycle */ }
}

function recordModelEvidence(ctx: StepUnitContext, err: unknown): void {
  const ev = (err as unknown as { evidence?: unknown[] }).evidence;
  if (ev && Array.isArray(ev) && ev.length > 0) persistEmptyEvidence(ctx.stepLogDir, ctx.stepIndex, ctx.stepName, ev);
}


/** #1912: bounded corrective input for another attempt inside the same
 *  work-item allowance. Carries the failed check and unresolved items —
 *  never a blind replay of the phase. */
function correctionPrompt(basePrompt: string, detail: string, unresolved: readonly (string | number)[], attemptsUsed: number): string {
  const items = unresolved.length > 0
    ? `\nUnresolved items requiring dispositions: ${unresolved.join(", ")}.`
    : "";
  return `${basePrompt}\n\n## Correction required (deterministic completion check failed, attempt ${attemptsUsed + 1} of ${MAX_DOMAIN_RETRIES})\n${detail}.${items}\nAddress exactly the missing evidence above; do not repeat already-recorded work.`;
}

/** Remaining model-reaching attempts in this step's unified allowance. */
function remainingAttempts(budget: LlmBudget, stepName: string): number {
  return Math.max(0, MAX_DOMAIN_RETRIES - budget.callsFor(stepName));
}
/** Route one step name to its unit. Steps without a domain branch use the generic prompt unit. */
export async function runStepUnit(stepName: string, ctx: StepUnitContext): Promise<StepUnitOutcome> {
  if (stepName === REVIEW_STEP_NAME) {
    if (!ctx.step13) {
      const failure = toBoundedFailure("service_failed", "review step dispatched without review extras");
      return { kind: "failed", durationS: 0, failure, stopWhenEssential: false };
    }
    return runReviewRepairStep(ctx, {
      extras: ctx.step13,
      stepLogDir: ctx.stepLogDir,
      stepIndex: ctx.stepIndex,
      startMs: ctx.startMs,
      stepDeadlineAt: ctx.stepDeadlineAt,
    });
  }
  switch (stepName) {
    case "daily-summary": return runDailySummaryStep(ctx);
    case "extract-memories": return runExtractMemoriesStep(ctx);
    case "contradiction-and-graph": return runContradictionStep(ctx);
    case "open-loops": return runOpenLoopsStep(ctx);
    case "rem-synthesis": return runRemStep(ctx);
    case "score-memories": return runScoreMemoriesStep(ctx);
    case "retrospective": return runRetrospectiveStep(ctx);
    case "skill-review": return runSkillReviewStep(ctx);
    case "gc-noise": return runGcStep(ctx);
    case "retro-derive": return runRetroDeriveStep(ctx);
    case "consolidation": return runConsolidationStep(ctx);
    // #1937 D4: feedback, memory-maintenance, and translation are deleted.
    default: return dispatchPromptStep(ctx);
  }
}

async function runDailySummaryStep(ctx: StepUnitContext): Promise<StepUnitOutcome> {
  const { stepName, stepLogDir, stepIndex, startMs, stepDeadlineAt, cycleDeadlineAt, runtime, runId, signal, retryDelays, now, budget, sleepData, memoryDir, scratch } = ctx;
  try {
    const ctxWindow = getAbmindEnv().sleepCtxWindow;
    const userId = sleepData.getPrimaryUserId();
    const watermarkTs = sleepData.getExtractionWatermark(userId);
    // #1884: execution lives in shared-execution.ts; this wrapper keeps the
    // normal route's scratch, step-log, and failure-mapping policy. Shared
    // ordinary failures rethrow into the existing catch below so setup and
    // log-write throws keep their current mapping.
    const outcome = await runSharedDailySummary({
      db: sleepData.getDb(),
      ctxWindow,
      memoryDir,
      userId,
      window: { kind: "watermark", watermarkTs },
      send: (p) => sendToRuntime(runtime, p, "daily-summary", runId, signal, stepDeadlineAt, budget, retryDelays, now, { cycleDeadlineAt }).then(r => { if (r === null) throw new LLMUnavailableError(); return r; }),
      assertPrincipal: (u) => sleepData.assertWritePrincipal(u),
    });
    if (outcome.kind === "skipped") {
      logInfo(TAG, `[SLEEP] ✗ ${stepName} (${((Date.now() - startMs) / 1000).toFixed(1)}s)`);
      return { kind: "skipped" };
    }
    if (outcome.kind === "ok") {
      // #1752 R7: bind actual write path before retrospective substitution; covers non-current dated summaries
      scratch.dailySummaryPath = outcome.path;
      scratch.vars.DAILY_PATH = scratch.vars.RETRO_PATH = outcome.path;
      scratch.acceptedOutputChars.set("daily-summary", outcome.summary.length);
      writeFileSync(join(stepLogDir, `${String(stepIndex).padStart(2, "0")}-${stepName}.md`), redactSecrets(outcome.summary), "utf-8");
      logInfo(TAG, `[SLEEP] ✓ ${stepName} (${((Date.now() - startMs) / 1000).toFixed(1)}s)`);
      return { kind: "ok", durationS: durationS(Date.now() - startMs), path: outcome.path, claims: outcome.claims };
    }
    if (outcome.kind === "modelFailure") {
      recordModelEvidence(ctx, outcome.error);
      const reason = (outcome.error as SleepModelFailureError).reason;
      logWarn(TAG, `[SLEEP] ${stepName} — terminal model failure (${reason}), stopping sleep (not advancing to next phase)`);
      return { kind: "terminal", elapsedMs: Date.now() - startMs, reason, failure: failureFromError(outcome.error, "unknown") };
    }
    throw outcome.error;
  } catch (err) {
    if (isSleepModelFailure(err)) {
      recordModelEvidence(ctx, err);
      logWarn(TAG, `[SLEEP] ${stepName} — terminal model failure (${err.reason}), stopping sleep (not advancing to next phase)`);
      return { kind: "terminal", elapsedMs: Date.now() - startMs, reason: err.reason, failure: failureFromError(err, "unknown") };
    }
    logWarn(TAG, `[SLEEP] daily-summary failed: ${err instanceof Error ? err.message : String(err)}`);
    const failure = failureFromError(err, "unknown");
    logInfo(TAG, `[SLEEP] ✗ ${stepName} (${((Date.now() - startMs) / 1000).toFixed(1)}s)`);
    return { kind: "failed", durationS: durationS(Date.now() - startMs), failure, stopWhenEssential: false };
  }
}

async function runExtractMemoriesStep(ctx: StepUnitContext): Promise<StepUnitOutcome> {
  const { stepName, stepLogDir, stepIndex, startMs, stepDeadlineAt, cycleDeadlineAt, runtime, runId, signal, retryDelays, now, budget, sleepData, memoryDir, primaryUserId, watermarkTargetTs, dailySummaryStatus, scratch } = ctx;
  // #1912: a failed prerequisite blocks explicitly — never a clean skip.
  const blocked = checkPrerequisite(dailySummaryStatus, stepName);
  if (blocked) {
    logWarn(TAG, `[SLEEP] ⏭ ${stepName} — ${blocked.detail}`);
    return { kind: "failed", durationS: 0, failure: toBoundedFailure("unknown", blocked.detail), stopWhenEssential: true };
  }
  if (!scratch.dailySummaryPath) {
    logInfo(TAG, `[SLEEP] ⏭ ${stepName} — no daily summary`);
    return { kind: "skipped" };
  }
  const memDb = getMemoryDb(ctx.memory);
  if (!memDb) {
    const failure = toBoundedFailure("service_failed", "memory database unavailable for extraction");
    return { kind: "failed", durationS: 0, failure, stopWhenEssential: true };
  }
  // #1884: execution lives in shared-execution.ts; this wrapper keeps the
  // normal route's scratch, step-log, and failure-mapping policy.
  try {
    const dailyContent = (readDailyArtifactRaw(scratch.dailySummaryPath) ?? "").slice(0, 20_000);
    const watermarkTs = sleepData.getExtractionWatermark(primaryUserId);
    const outcome = await runSharedExtraction({
      db: memDb,
      sleepData,
      memoryDir,
      userId: primaryUserId,
      windowStartTs: watermarkTs,
      windowEndTs: watermarkTargetTs,
      dailyContent,
      stepId: stepName,
      runId,
      priorRunId: ctx.priorRunId,
      send: (p) => sendToRuntime(runtime, p, stepName, runId, signal, stepDeadlineAt, budget, retryDelays, now, { proposalOnly: true, cycleDeadlineAt }).then(r => { if (r === null) throw new LLMUnavailableError(); return r; }),
    });
    if (outcome.kind === "skipped") {
      logInfo(TAG, `[SLEEP] ⏭ ${stepName} — no messages above the watermark to settle`);
      return { kind: "skipped" };
    }
    if (outcome.kind === "modelFailure") {
      recordModelEvidence(ctx, outcome.error);
      const reason = (outcome.error as SleepModelFailureError).reason;
      logWarn(TAG, `[SLEEP] ${stepName} — terminal model failure (${reason}), stopping sleep (not advancing to next phase)`);
      return { kind: "terminal", elapsedMs: Date.now() - startMs, reason, failure: failureFromError(outcome.error, "unknown") };
    }
    if (outcome.kind === "failed") throw outcome.error;
    const responses = outcome.responses;
    scratch.acceptedOutputChars.set(stepName, responses.join("\n").trim().length);
    writeFileSync(join(stepLogDir, `${String(stepIndex).padStart(2, "0")}-${stepName}.md`), redactSecrets(responses.join("\n\n---\n\n")), "utf-8");
    if (outcome.kind === "incomplete") {
      const offerCap = EXTRACTION_BATCH_MESSAGES * MAX_EXTRACTION_BATCHES;
      const detail = outcome.budgetExhausted
        ? `extraction budget exhausted — more than ${offerCap} messages above the watermark; unoffered messages remain unhandled`
        : `offered messages without a disposition: ${outcome.unhandled.slice(0, 10).join(",")}`;
      const failure = toBoundedFailure("service_failed", detail);
      logWarn(TAG, `[SLEEP] ${stepName} — incomplete: ${detail}`);
      return { kind: "failed", durationS: durationS(Date.now() - startMs), failure, stopWhenEssential: true };
    }
    logInfo(TAG, `[SLEEP] ✓ ${stepName} (${((Date.now() - startMs) / 1000).toFixed(1)}s) — ${responses.join(" ").slice(0, 80)}`);
    // #1820 B9: post-extraction wired profile regeneration. A failure leaves
    // the previous section intact; it never fails the extraction step.
    try {
      const { regenerateEmotionalProfile } = await import("../personal-emotion.js");
      const profile = regenerateEmotionalProfile(memDb, primaryUserId, memoryDir);
      if (profile.updated) {
        writeReceipts(memoryDir, [{
          runId, step: "wired-post-extraction", principal: primaryUserId,
          opId: `${runId}/wired-post-extraction/profile-section`, op: "profile_section_updated",
          disposition: "accepted", knowledgeFile: "user_profile.md",
          at: Date.now(),
        }]);
        logInfo(TAG, `[SLEEP] Emotional profile regenerated (${profile.topics} topics, ${profile.tags} tags)`);
      } else if (profile.reason && profile.reason !== "unchanged" && profile.reason !== "no-emotion-data") {
        logWarn(TAG, `[SLEEP] Emotional profile not regenerated: ${profile.reason}`);
      }
    } catch (err) {
      logWarn(TAG, `[SLEEP] Emotional profile regeneration skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { kind: "ok", durationS: durationS(Date.now() - startMs) };
  } catch (err) {
    if (isSleepModelFailure(err)) {
      recordModelEvidence(ctx, err);
      logWarn(TAG, `[SLEEP] ${stepName} — terminal model failure (${err.reason}), stopping sleep (not advancing to next phase)`);
      return { kind: "terminal", elapsedMs: Date.now() - startMs, reason: err.reason, failure: failureFromError(err, "unknown") };
    }
    logWarn(TAG, `[SLEEP] extract-memories failed: ${err instanceof Error ? err.message : String(err)}`);
    const failure = failureFromError(err, "unknown");
    return { kind: "failed", durationS: durationS(Date.now() - startMs), failure, stopWhenEssential: false };
  }
}

// ── Prompt-step preparation hooks ────────────────────────────────────────────
// Each returns a skip outcome to stop before dispatch, or null to proceed.
// Preparation failures keep step-level meaning and never charge a model call.

/** #1859: owner-scoped revision snapshot over exactly the ids rendered into
 *  a fenced prompt. Ids that are foreign, sealed, or inactive never enter
 *  the snapshot — naming them later rejects as outside the shown set. */
function snapshotFor(
  ctx: StepUnitContext,
  stepName: string,
  eligible: readonly ProposalOp[],
  shownTexts: readonly string[],
  pairs?: Map<number, Set<number>>,
): ProposalSnapshot | null {
  const db = getMemoryDb(ctx.memory);
  if (!db) return null;
  const snapshot = emptySnapshot(ctx.runId, stepName, ctx.primaryUserId, eligible);
  const ids = shownTexts.flatMap((text) => [...parseHashIds(text), ...parseBracketIds(text)]);
  for (const [id, revision] of snapshotRevisions(db, ctx.primaryUserId, ids)) {
    snapshot.shown.set(id, revision);
  }
  if (pairs) {
    for (const [newId, olds] of pairs) snapshot.pairs.set(newId, olds);
  }
  return snapshot;
}

async function prepareContradiction(ctx: StepUnitContext): Promise<StepUnitOutcome | null> {
  const { stepName, now, sleepData, primaryUserId, runStartedAt, scratch } = ctx;
  // The fenced turn must never inherit a prior step's snapshot.
  scratch.proposal = null;
  try {
    const memDb = getMemoryDb(ctx.memory);
    if (!memDb) {
      logInfo(TAG, `[SLEEP] ⏭ ${stepName} — memory database unavailable`);
      return { kind: "skipped" };
    }
    const questionStore = new DreamQuestionStore(memDb, { now });
    const asked = questionStore.askedForResolution(primaryUserId);
    const snapshot = snapshotFor(ctx, stepName, ["question_correct", "question_close"], []);
    if (!snapshot) return { kind: "skipped" };

    // #1965: render each asked question with both memories and the owner's
    // messages after asked_at. Only shown evidence may be cited later.
    const answered: string[] = [];
    for (const question of asked) {
      const revisions = snapshotRevisions(memDb, primaryUserId, [question.memoryAId, question.memoryBId]);
      const revisionA = revisions.get(question.memoryAId);
      const revisionB = revisions.get(question.memoryBId);
      if (revisionA === undefined || revisionB === undefined) continue;
      const contents = sleepData.getDurableContents(primaryUserId, [question.memoryAId, question.memoryBId]);
      const byId = new Map(contents.map((row) => [row.id, row]));
      const memoryA = byId.get(question.memoryAId);
      const memoryB = byId.get(question.memoryBId);
      if (!memoryA || !memoryB) continue;
      const messages = sleepData.getQuestionMessages(primaryUserId, question.askedAt, 20);
      // No owner message since the offer means no answer yet: the question
      // stays asked (until expiry) without costing a step-05 turn.
      if (!messages.some((message) => message.role === "user")) continue;
      const lines = [
        `[question=${question.id}] ${question.question}`,
        `[id=${memoryA.id}] (${memoryA.memory_type}) ${memoryA.content.slice(0, 500)}`,
        `[id=${memoryB.id}] (${memoryB.memory_type}) ${memoryB.content.slice(0, 500)}`,
      ];
      const shownMessages = new Set<number>();
      for (const message of messages) {
        const excerpt = redactSecrets(message.content).slice(0, 300);
        lines.push(`[msg=${message.id}] [${message.role}] ${excerpt}`);
        shownMessages.add(message.id);
        snapshot.sources.set(message.id, excerpt.slice(0, 200));
      }
      snapshot.shown.set(memoryA.id, revisionA);
      snapshot.shown.set(memoryB.id, revisionB);
      snapshot.questions.set(question.id, {
        a: question.memoryAId,
        b: question.memoryBId,
        shownMessages,
      });
      answered.push(lines.join("\n"));
    }
    scratch.vars.ANSWERED_QUESTIONS = answered.length > 0
      ? answered.join("\n\n")
      : "No asked questions with owner messages this run.";
    scratch.vars.IDENTITY_BLOCK = await loadIdentityBlock(primaryUserId);

    // #1820: bounded learning candidates for relevance, outcomes, explicit
    // changes, duplicates and legacy graph re-extraction.
    const learning = loadLearningCandidates(
      memDb,
      sleepData,
      primaryUserId,
      ctx.lastSleepTs,
      runStartedAt,
      now(),
    );
    scratch.vars.LEARNING_DELIVERED = learning.deliveredSection;
    scratch.vars.OWNER_WINDOW = learning.ownerWindowSection;
    scratch.vars.LEARNING_CHANGES = learning.changeSection;
    scratch.vars.LEARNING_MERGES = learning.mergeSection;
    scratch.vars.LEARNING_GRAPH = learning.graphSection;
    scratch.vars.LEARNING_OUTCOMES = learning.outcomeSection;
    snapshot.learning = learning;
    // Learning proposals are eligible in this step even though the question
    // resolution fence created the snapshot with only its two verbs.
    for (const op of ["change", "invalidate", "merge", "relate", "relevance", "outcome"] as const) {
      snapshot.eligible.add(op);
    }
    for (const id of learning.shownIds) {
      const revisions = snapshotRevisions(memDb, primaryUserId, [id]);
      const revision = revisions.get(id);
      if (revision !== undefined) snapshot.shown.set(id, revision);
    }
    for (const row of learning.graphRows) {
      snapshot.graphCandidates.set(row.id, { revision: row.revision, content: row.content, evidence: row.evidence });
    }
    for (const message of learning.sourceMessages) {
      snapshot.sources.set(message.id, message.content.slice(0, 200));
    }
    // #1937: evidence is eligible durables created or revised by the current
    // run's settlement (run window plus receipt-returned ids below).
    const newRows = sleepData.getContradictionEvidence(primaryUserId, runStartedAt);
    const hasLearning = learning.shownIds.length > 0;
    if (newRows.length === 0 && snapshot.questions.size === 0 && !hasLearning) {
      logInfo(TAG, `[SLEEP] ⏭ ${stepName} — no new durable knowledge, asked questions or learning candidates`);
      scratch.vars.NEW_EXTRACTIONS = "No new durable knowledge this run.";
      scratch.vars.CONTRADICTION_CANDIDATES = "No existing durables with overlapping content found.";
      return { kind: "skipped" };
    }
    scratch.vars.NEW_EXTRACTIONS = newRows.length > 0
      ? newRows.map(r => `[id=${r.id}] (${r.memory_type}) ${r.content.slice(0, 500)}`).join("\n")
      : "No new durable knowledge this run.";

    if (newRows.length > 0) {
      // #1937 A4: candidates come from the serving lexical projection. Without
      // a serving generation no new ASK can be evaluated; asked questions are
      // still resolved from their shown evidence.
      let projectionServing = true;
      try {
        const { servingGeneration } = await import("../recall-projection-build.js");
        projectionServing = servingGeneration(memDb) !== null;
      } catch { /* projection check unavailable — evidence path below decides */ }
      if (!projectionServing) {
        if (snapshot.questions.size === 0) {
          logInfo(TAG, `[SLEEP] ⏭ ${stepName} — recall projection not serving`);
          scratch.vars.CONTRADICTION_CANDIDATES = "Recall projection not serving — no candidates.";
          return { kind: "skipped" };
        }
        scratch.vars.CONTRADICTION_CANDIDATES = "Recall projection not serving — no new questions.";
      } else {
        for (const r of newRows) scratch.newEvidenceRevisions.set(r.id, r.revision);
        const candidateIds = new Set<number>();
        const candidateRows: Array<{ id: number; content: string; memory_type: string; revision: number }> = [];
        for (const nr of newRows.slice(0, 5)) {
          const keywords = nr.content.split(/\s+/).filter((w: string) => w.length > 3).slice(0, 3).join(" OR ");
          if (!keywords) continue;
          try {
            // Over-fetch per row: fellow current-run evidence ranks above older
            // durables on shared tokens and is filtered below, so a tight limit
            // would truncate the existing knowledge this step asks about.
            const matches = sleepData.getContradictionCandidates(primaryUserId, keywords, nr.id, 20);
            for (const m of matches) {
              // Candidates are OTHER eligible durables — never fellow current-run
              // evidence (spec: conflicts against existing knowledge).
              if (scratch.newEvidenceRevisions.has(m.id)) continue;
              if (!candidateIds.has(m.id) && candidateIds.size < 20) {
                candidateIds.add(m.id);
                candidateRows.push(m);
              }
            }
          } catch { /* FTS query might fail on special chars — skip */ }
        }
        for (const m of candidateRows) scratch.existingEvidenceRevisions.set(m.id, m.revision);
        scratch.vars.CONTRADICTION_CANDIDATES = candidateRows.length > 0
          ? candidateRows.map(r => `[id=${r.id}] (${r.memory_type}) ${r.content.slice(0, 500)}`).join("\n")
          : "No existing durables with overlapping content found.";
        // #1515: current-run attribution over durable ids rendered into
        // NEW_EXTRACTIONS, plus receipt-returned settlement ids.
        if (scratch.newEvidenceRevisions.size > 0) {
          const step05PreparedAt = now();
          const newIds = [...scratch.newEvidenceRevisions.keys()];
          const currentRows = sleepData.getCurrentRunNewIds(primaryUserId, runStartedAt, step05PreparedAt, newIds);
          for (const cr of currentRows) scratch.currentRunNewIds.add(cr);
          try {
            for (const receipt of readReceipts(ctx.memoryDir, ctx.runId)) {
              if (receipt.op !== "store" && receipt.op !== "promote") continue;
              if (receipt.disposition !== "accepted") continue;
              if (typeof receipt.memoryId === "number" && scratch.newEvidenceRevisions.has(receipt.memoryId)) {
                scratch.currentRunNewIds.add(receipt.memoryId);
              }
            }
          } catch { /* receipt read reconciles to nothing */ }
        }
      }
    } else {
      scratch.vars.CONTRADICTION_CANDIDATES = "No new durable knowledge — no new questions.";
    }

    // A learning row shown outside the contradiction-candidate list is still
    // shown owner evidence; the ASK gate must see its displayed revision.
    for (const id of learning.shownIds) {
      if (scratch.newEvidenceRevisions.has(id)) continue;
      const revision = snapshot.shown.get(id);
      if (revision !== undefined) scratch.existingEvidenceRevisions.set(id, revision);
    }

    // #1965: QUESTION_CORRECT / QUESTION_CLOSE are the fenced ops; ASK stays
    // outside the proposal boundary (settlement processAskCandidates).
    snapshot.currentRunNew = new Set(scratch.currentRunNewIds);
    scratch.proposal = snapshot;
    return null;
  } catch (err) {
    logWarn(TAG, `[SLEEP] contradiction-and-graph var prep failed: ${err instanceof Error ? err.message : String(err)}`);
    return { kind: "skipped" };
  }
}

async function prepareOpenLoops(ctx: StepUnitContext): Promise<StepUnitOutcome | null> {
  const { stepName, now, sleepData, primaryUserId, runStartedAt, scratch } = ctx;
  scratch.proposal = null;
  try {
    const memDb = getMemoryDb(ctx.memory);
    if (!memDb) {
      logInfo(TAG, `[SLEEP] ⏭ ${stepName} — memory database unavailable`);
      return { kind: "skipped" };
    }
    const store = new MemoryActionStore(memDb, { now });
    const active = store.listActive(primaryUserId);
    const watermark = sleepData.getExtractionWatermark(primaryUserId);
    const window = sleepData.getOpenLoopWindowMessages(primaryUserId, watermark, 60);
    if (active.length === 0 && window.length === 0) {
      logInfo(TAG, `[SLEEP] ⏭ ${stepName} — no active loops and no owner messages`);
      return { kind: "skipped" };
    }

    const snapshot = emptySnapshot(ctx.runId, stepName, primaryUserId,
      ["loop_open", "loop_eligible", "loop_resolve", "loop_dismiss", "loop_supersede"]);
    const shownMessages = new Set<number>();
    for (const message of window) {
      const excerpt = redactSecrets(message.content).slice(0, 300);
      snapshot.sources.set(message.id, excerpt.slice(0, 200));
      shownMessages.add(message.id);
    }

    // Offered loops always show the owner conversation that followed the
    // offer (bounded, like #1965 answers), even when the run window is full
    // or has already advanced past it. Skipping them instead would leave a
    // loop in `offered` forever once its answer fell outside one window.
    const loopLines: string[] = [];
    for (const loop of active) {
      loopLines.push(`[loop=${loop.id}] (${loop.state}, offered ${loop.offerCount}x) ${loop.text} | when: ${loop.condition ?? ""}`);
      if (loop.state === "offered" && loop.offeredAt !== null) {
        const afterOffer = sleepData.getOpenLoopWindowMessages(primaryUserId, loop.offeredAt, 20);
        const unseen = afterOffer.filter((message) => !shownMessages.has(message.id));
        for (const message of unseen) {
          const excerpt = redactSecrets(message.content).slice(0, 300);
          snapshot.sources.set(message.id, excerpt.slice(0, 200));
          shownMessages.add(message.id);
          loopLines.push(`  after offer: [msg=${message.id}] [${message.role}] ${excerpt}`);
        }
        if (afterOffer.length > 0 && unseen.length === 0) {
          loopLines.push("  after offer: see the owner conversation below");
        }
      }
      snapshot.loops.set(loop.id, {
        state: loop.state,
        offeredAt: loop.offeredAt,
        offerCount: loop.offerCount,
      });
    }

    const closed = store.listRecentlyClosed(primaryUserId);
    scratch.vars.ACTIVE_LOOPS = loopLines.length > 0
      ? loopLines.join("\n")
      : "No active loops.";
    scratch.vars.RECENTLY_CLOSED_LOOPS = closed.length > 0
      ? closed.map((loop) => `[closed=${loop.id}] (${loop.state}) ${loop.text}`).join("\n")
      : "No recently closed loops.";
    scratch.vars.LOOP_WINDOW = window.length > 0
      ? window.map((message) => `[msg=${message.id}] [${message.role}] ${redactSecrets(message.content).slice(0, 300)}`).join("\n")
      : "No owner messages in the run window.";

    const newRows = sleepData.getContradictionEvidence(primaryUserId, runStartedAt);
    for (const row of newRows) {
      snapshot.shown.set(row.id, row.revision);
      snapshot.durableAuthorities.set(row.id, row.authority);
    }
    scratch.vars.LOOP_DURABLES = newRows.length > 0
      ? newRows.map((row) => `[id=${row.id}] (${row.memory_type}, ${row.authority}) ${row.content.slice(0, 500)}`).join("\n")
      : "No durables created or revised this run.";
    scratch.vars.IDENTITY_BLOCK = await loadIdentityBlock(primaryUserId);

    scratch.proposal = snapshot;
    return null;
  } catch (err) {
    logWarn(TAG, `[SLEEP] ${stepName} var prep failed: ${err instanceof Error ? err.message : String(err)}`);
    return { kind: "skipped" };
  }
}

async function prepareRem(ctx: StepUnitContext): Promise<StepUnitOutcome | null> {
  const { stepName, sleepData, primaryUserId, scratch } = ctx;
  try {
    const sample = sleepData.getRemSample(primaryUserId, 10);
    if (sample.length < 5) {
      logInfo(TAG, `[SLEEP] ⏭ ${stepName} — not enough durable knowledge for REM`);
      return { kind: "skipped" };
    }
    scratch.vars.REM_SAMPLE = sample.map(r => `[${r.memory_type}, ${new Date(r.created_at).toISOString().slice(0, 10)}] ${r.content.slice(0, 500)}`).join("\n");
    // #1859: REM only proposes new observation rows — no shown ids needed,
    // but the snapshot must exist for the fenced turn.
    const snapshot = snapshotFor(ctx, stepName, ["observe"], []);
    if (!snapshot) return { kind: "skipped" };
    scratch.proposal = snapshot;
    return null;
  } catch {
    return { kind: "skipped" };
  }
}

/**
 * #1980 D5 — bounded scoring pass. Shows only durables whose emotion score is
 * still unknown, oldest first, and never more than the fixed run bound.
 */
export const SCORE_MEMORIES_BOUND = 50;

async function prepareScoreMemories(ctx: StepUnitContext): Promise<StepUnitOutcome | null> {
  const { stepName, primaryUserId, scratch } = ctx;
  scratch.proposal = null;
  try {
    const memDb = getMemoryDb(ctx.memory);
    if (!memDb) {
      logInfo(TAG, `[SLEEP] ⏭ ${stepName} — memory database unavailable`);
      return { kind: "skipped" };
    }
    const rows = memDb.prepare(
      `SELECT id, revision, memory_type, content, created_at
       FROM long_term_memories
       WHERE user_id = ? AND superseded_by_id IS NULL AND classification <= 2 AND encrypted = 0
         AND emotion_score IS NULL
         AND (valid_to IS NULL OR valid_to > date('now','localtime'))
       ORDER BY created_at ASC, id ASC LIMIT ?`,
    ).all(primaryUserId, SCORE_MEMORIES_BOUND) as Array<{
      id: number; revision: number; memory_type: string; content: string; created_at: number;
    }>;
    if (rows.length === 0) {
      logInfo(TAG, `[SLEEP] ⏭ ${stepName} — every durable already has an emotion score`);
      return { kind: "skipped" };
    }
    const snapshot = emptySnapshot(ctx.runId, stepName, primaryUserId, ["score"]);
    const lines: string[] = [];
    for (const row of rows) {
      let suppressed = false;
      try {
        suppressed = isSuppressedByForget(memDb, primaryUserId, { durableId: row.id });
      } catch {
        suppressed = true;
      }
      if (suppressed) continue;
      snapshot.shown.set(row.id, row.revision);
      lines.push(`[id=${row.id}] (${row.memory_type}) ${redactSecrets(row.content).slice(0, 500)}`);
    }
    if (lines.length === 0) {
      logInfo(TAG, `[SLEEP] ⏭ ${stepName} — no eligible durables`);
      return { kind: "skipped" };
    }
    scratch.vars.SCORE_CANDIDATES = lines.join("\n");
    scratch.proposal = snapshot;
    return null;
  } catch (err) {
    logWarn(TAG, `[SLEEP] ${stepName} var prep failed: ${err instanceof Error ? err.message : String(err)}`);
    return { kind: "skipped" };
  }
}

async function runScoreMemoriesStep(ctx: StepUnitContext): Promise<StepUnitOutcome> {
  return dispatchPromptStep(ctx, { prepare: prepareScoreMemories });
}

async function prepareRetrospective(ctx: StepUnitContext): Promise<StepUnitOutcome | null> {
  // #1752 R7: retrospective requires a readable daily artifact; skip when legitimately absent and avoid misreporting as model failure
  const { dailySummaryStatus, scratch } = ctx;
  // #1912: a failed prerequisite blocks explicitly — never a clean skip.
  const blocked = checkPrerequisite(dailySummaryStatus, "retrospective");
  if (blocked) {
    logWarn(TAG, `[SLEEP] ⏭ retrospective — ${blocked.detail}`);
    return { kind: "failed", durationS: 0, failure: toBoundedFailure("unknown", blocked.detail), stopWhenEssential: true };
  }
  const effectivePath: string | null = scratch.dailySummaryPath;
  if (!effectivePath) {
    logInfo(TAG, `[SLEEP] ⏭ retrospective — no daily summary artifact (daily-summary: ${dailySummaryStatus})`);
    return { kind: "skipped" };
  }
  const artifact = readDailyArtifact(effectivePath);
  if (!artifact.usable) {
    logWarn(TAG, `[SLEEP] ⏭ retrospective — daily artifact missing or unusable (${effectivePath}) — leaving daily-summary for review`);
    return { kind: "skipped" };
  }
  scratch.retrospectiveBeforeContent = readDailyArtifactRaw(effectivePath);
  if (scratch.retrospectiveBeforeContent === null) {
    logWarn(TAG, `[SLEEP] ⏭ retrospective — daily artifact became unreadable (${effectivePath})`);
    return { kind: "skipped" };
  }
  scratch.vars.DAILY_PATH = scratch.vars.RETRO_PATH = effectivePath;
  scratch.dailySummaryPath = effectivePath;
  return null;
}

async function prepareGc(ctx: StepUnitContext): Promise<StepUnitOutcome | null> {
  const { sleepData, lastSleepTs, scratch } = ctx;
  try {
    const gcMsgs = sleepData.getMessagesAfter(lastSleepTs, sleepData.getPrimaryUserId())
      .filter(m => !m.content.startsWith("[SYSTEM"));
    scratch.gcValidIds = new Set(gcMsgs.map(m => m.id));
    scratch.vars.GC_MESSAGES = gcMsgs.length > 0
      ? gcMsgs.map(m => `[id:${m.id}] [${m.role}] ${m.content.slice(0, 300)}`).join("\n")
      : "No messages since last sleep — respond with [].";
  } catch {
    scratch.gcValidIds = new Set();
    scratch.vars.GC_MESSAGES = "Message query failed — respond with [].";
  }
  return null;
}

async function prepareRetroDerive(ctx: StepUnitContext): Promise<StepUnitOutcome | null> {
  const { stepName, memoryDir, scratch } = ctx;
  const files = knowledgeFileInputs(memoryDir);
  const availability = knowledgeAvailabilitySection(files);
  for (const f of files) {
    scratch.vars[f.name.replace(/\.md$/, "").toUpperCase() + "_PATH"] = f.path;
  }
  scratch.vars.KNOWLEDGE_AVAILABILITY = availability.section;
  const retroRaw = scratch.dailySummaryPath ? readDailyArtifactRaw(scratch.dailySummaryPath) : null;
  scratch.vars.RETRO_CONTENT = retroRaw ?? RETRO_ABSENT_MARKER;

  // #1859: knowledge-file snapshot for the fenced turn — bounded contents
  // plus the 12-char version hash each proposal must echo as `base=`.
  // #1937 D4: promote/retro_invalidate are deleted; retro-derive keeps
  // knowledge_* only.
  const snapshotSections: string[] = [];
  const snapshot = snapshotFor(ctx, stepName,
    ["knowledge_add", "knowledge_remove", "knowledge_update"],
    []);
  if (!snapshot) return { kind: "skipped" };
  for (const name of KNOWLEDGE_FILES) {
    const version = readKnowledgeVersion(memoryDir, name);
    if ("unavailable" in version) {
      snapshot.knowledgeUnavailable.set(name, version.unavailable);
      snapshotSections.push(`### ${name}\n${version.unavailable === "absent" ? "ABSENT — skip its update, report the skip." : "UNREADABLE — report failure for this file."}`);
      continue;
    }
    snapshot.knowledge.set(name, version);
    const file = files.find((f) => f.name === name);
    const content = file?.content ?? null;
    snapshotSections.push(`### ${name} (base=${version.hash.slice(0, 12)})\n${content === null ? "UNREADABLE" : boundKnowledgeSnapshot(content)}`);
  }
  scratch.vars.KNOWLEDGE_SNAPSHOT = snapshotSections.join("\n\n");
  scratch.proposal = snapshot;
  return null;
}

/**
 * #1864: the consolidation due decision is per-run code-owned work. The
 * checkpoint is the latest trustworthy published artifact's declared period;
 * a due weekly wins over a due quarterly, and a due weekly with no sources is
 * a no-work skip that still lets a due quarterly run in the same cycle.
 */
async function prepareConsolidation(ctx: StepUnitContext): Promise<StepUnitOutcome | null> {
  const { memoryDir, now, scratch, sleepData } = ctx;
  // #1863: filter consolidation inputs by verified owner provenance when the
  // owner holds a snapshot; without one the legacy unfiltered behavior
  // applies (isolated tests).
  const owner = sleepData.getOwnerSnapshot() ?? undefined;
  let plan: ConsolidationPlan;
  try {
    plan = planConsolidation(memoryDir, localDate(new Date(now())), owner);
  } catch (err) {
    const failure = toBoundedFailure("service_failed", `consolidation cadence check failed: ${err instanceof Error ? err.message : String(err)}`);
    logWarn(TAG, `[SLEEP] consolidation — ${failure.detail}`);
    return { kind: "failed", durationS: 0, failure, stopWhenEssential: true };
  }
  for (const report of plan.reports) {
    if (report.level === "warn") logWarn(TAG, `[SLEEP] consolidation — ${report.message}`);
    else logInfo(TAG, `[SLEEP] consolidation — ${report.message}`);
  }
  if (plan.target === null) {
    logInfo(TAG, `[SLEEP] ⏭ consolidation — ${plan.skipReason}`);
    return { kind: "skipped" };
  }
  const target = plan.target;
  scratch.consolidation = target;
  scratch.vars.DAILY_INPUT_LIST = target.listSection;
  scratch.vars.COVERED_RANGE = target.coveredRange;
  scratch.vars.MISSING_DATES = target.missingDates.length > 0
    ? target.missingDates.join(", ")
    : "none — full coverage.";
  try {
    const { getLatestConsolidationFile } = await import("../consolidation-search.js");
    // #1863: previous consolidation must also carry verified owner provenance.
    const latest = getLatestConsolidationFile(memoryDir, target.tier, owner);
    scratch.vars.PREVIOUS_CONSOLIDATION_SECTION = previousConsolidationSection(latest?.filePath ?? null);
  } catch {
    scratch.vars.PREVIOUS_CONSOLIDATION_SECTION = previousConsolidationSection(null);
  }
  return null;
}

// ── Prompt-step response hooks ───────────────────────────────────────────────

async function finishGcNoise(ctx: StepUnitContext, response: string): Promise<{ failure: SleepFailure; stopWhenEssential: boolean } | null> {
  // #1807: GC selection is code-owned. Parse the JSON array, validate
  // every ID against the supplied set, persist atomically. Model prose
  // is not success evidence; persistence must succeed first.
  const gcOutcome = await persistGcSelection(ctx.memoryDir, response, ctx.scratch.gcValidIds ?? new Set(), ctx.now(), ctx.noteGcIncompatible);
  if (!gcOutcome.ok) {
    const failure = toBoundedFailure("service_failed", gcOutcome.detail);
    logWarn(TAG, `[SLEEP] ${ctx.stepName} — selection persistence failed: ${gcOutcome.detail}`);
    return { failure, stopWhenEssential: true };
  }
  ctx.scratch.gcCycleSelection = gcOutcome.ids;
  return null;
}

async function finishContradiction(ctx: StepUnitContext, _response: string): Promise<{ failure: SleepFailure; stopWhenEssential: boolean } | null> {
  // #1965: QUESTION_CORRECT / QUESTION_CLOSE are applied by the fenced
  // proposal boundary before this hook and receipts are persisted there.
  // ASK candidates are authorized in settlement from the retained response.
  // #1820: every shown legacy graph row settles exactly once, including a
  // row that produced no accepted RELATE. A failed marker leaves the step
  // unresolved so resume retries it.
  const graphRows = ctx.scratch.proposal?.graphCandidates;
  if (!graphRows || graphRows.size === 0) return null;
  const memDb = getMemoryDb(ctx.memory);
  if (!memDb) {
    return { failure: toBoundedFailure("service_failed", "memory database unavailable for graph settlement"), stopWhenEssential: false };
  }
  const receipts: WriteReceipt[] = [];
  try {
    for (const [id, row] of graphRows) {
      const marked = markDurableGraphExtracted(memDb, {
        userId: ctx.primaryUserId,
        memoryId: id,
        expectedRevision: row.revision,
        at: ctx.now(),
      });
      receipts.push({
        runId: ctx.runId,
        step: ctx.stepName,
        principal: ctx.primaryUserId,
        opId: `${ctx.runId}/${ctx.stepName}/relate-settle-${id}-${row.revision}`,
        op: "relate",
        disposition: marked.marked ? "accepted" : "declined",
        reason: marked.marked ? "graph extraction settled for this run" : "row already settled or no longer eligible",
        memoryId: id,
        at: ctx.now(),
      });
    }
    writeReceipts(ctx.memoryDir, receipts);
    ctx.scratch.proposalReceipts = [...ctx.scratch.proposalReceipts, ...receipts];
    return null;
  } catch (err) {
    return {
      failure: toBoundedFailure("service_failed", `graph settlement failed: ${err instanceof Error ? err.message : String(err)}`),
      stopWhenEssential: false,
    };
  }
}

// ── Shared prompt dispatch ───────────────────────────────────────────────────

interface PromptStepHooks {
  /** Step-specific input preparation; a skip outcome stops before dispatch. */
  prepare?: (ctx: StepUnitContext) => Promise<StepUnitOutcome | null>;
  /** R9 probe for steps whose work may already persist as an artifact. */
  artifactSatisfied?: (ctx: StepUnitContext) => { satisfied: boolean; outputChars: number; artifactPath: string | null };
  /** Step-specific post-processing of a truthy response; may convert ok to failed. */
  finishResponse?: (ctx: StepUnitContext, response: string) => Promise<{ failure: SleepFailure; stopWhenEssential: boolean } | null>;
}

/** Standard prompt-driven step — JIT substitution, dispatch, classification.
 *  #1859: fenced steps dispatch proposal-only; their response is applied
 *  through the candidate boundary and receipts are persisted before the
 *  step may report ok. */
async function dispatchPromptStep(ctx: StepUnitContext, hooks: PromptStepHooks = {}): Promise<StepUnitOutcome> {
  const { stepName, essential, stepLogDir, stepIndex, startMs, stepDeadlineAt, cycleDeadlineAt, runtime, runId, signal, retryDelays, now, budget, memory, memoryDir, sleepData, primaryUserId, scratch } = ctx;

  if (hooks.prepare) {
    const prep = await hooks.prepare(ctx);
    if (prep) return prep;
  }

  const fenced = isProposalOnlyStep(stepName);
  if (fenced && scratch.proposal === null) {
    // A fenced turn without a prepared candidate snapshot must never reach
    // the model: the boundary has nothing to validate against.
    const failure = toBoundedFailure("service_failed", `proposal-only step ${stepName} has no candidate snapshot`);
    logWarn(TAG, `[SLEEP] ${stepName} — ${failure.detail}`);
    return { kind: "failed", durationS: 0, failure, stopWhenEssential: true };
  }

  // #1752 R7: steps appending to DAILY_PATH guard before prompt substitution.
  // Retrospective's own preparation above already covers its absent-artifact
  // case; this guard is what stops skill-review when no artifact exists.
  if (DAILY_ARTIFACT_STEPS.has(stepName) && !scratch.dailySummaryPath) {
    logInfo(TAG, `[SLEEP] ⏭ ${stepName} — no daily summary artifact`);
    return { kind: "skipped" };
  }

  // #1807: shared preparation boundary — validate template bindings
  // before dispatch. A preparation failure is a step-level service
  // diagnostic following essential/non-essential rules; it never
  // triggers provider quarantine or consumes a provider call.
  const prepared = prepareStepDispatch(stepName, ctx.rawPrompt, scratch.vars);
  if (prepared.status !== "ready") {
    if (prepared.status === "no_work") {
      logInfo(TAG, `[SLEEP] ⏭ ${stepName} — ${prepared.reason}`);
      return { kind: "skipped" };
    }
    const failure = toBoundedFailure("service_failed", prepared.detail);
    logWarn(TAG, `[SLEEP] ${stepName} — preparation failed: ${prepared.detail}`);
    return { kind: "failed", durationS: 0, failure, stopWhenEssential: true };
  }
  const prompt = prepared.prompt;
  const basePrompt = scratch.soulPrefix + prompt;
  if (scratch.soulPrefix) scratch.soulPrefix = "";
  // #1912: bounded corrective loop inside ONE work-item allowance. A
  // would-be-ok response runs its finish hook and mechanical completion
  // check; recoverable gaps produce explicit corrective input for another
  // attempt, sharing the unified allowance via the per-step budget
  // attribution. Exhaustion records an unresolved outcome — never success.
  let promptToSend = basePrompt;
  for (;;) {
    const allowance = Math.max(1, remainingAttempts(budget, stepName));
    let response: string | null;
    try {
      response = await sendToRuntime(runtime, promptToSend, stepName, runId, signal, stepDeadlineAt, budget, retryDelays, now, { ...(fenced ? { proposalOnly: true } : {}), cycleDeadlineAt, maxAttempts: allowance });
    } catch (err) {
      if (isSleepModelFailure(err)) {
        recordModelEvidence(ctx, err);
        const reason = (err as SleepModelFailureError).reason;
        // #1752 R9: retrospective empty but artifact present — work was done via tools; don't fail step for missing closing prose
        if (reason === "invalid_response" && hooks.artifactSatisfied) {
          const sat = hooks.artifactSatisfied(ctx);
          if (sat.satisfied) {
            logInfo(TAG, `[SLEEP] ${stepName} empty response but artifact was appended (${sat.artifactPath}) — marking ok per R9`);
            scratch.acceptedOutputChars.set(stepName, sat.outputChars);
            return { kind: "ok", durationS: durationS(Date.now() - startMs) };
          }
        }
        // #1752 R11: invalid_response on non-essential step must not terminate cycle
        const isEssential = sleepStepConfig(stepName)?.essential ?? essential;
        if (reason === "invalid_response" && !isEssential) {
          const failure = failureFromError(err, "unknown");
          logWarn(TAG, `[SLEEP] ${stepName} — invalid_response on non-essential step, continuing (not terminal)`);
          return { kind: "failed", durationS: durationS(Date.now() - startMs), failure, stopWhenEssential: false };
        }
        logWarn(TAG, `[SLEEP] ${stepName} — terminal model failure (${reason}), stopping sleep (not advancing to next phase)`);
        return { kind: "terminal", elapsedMs: Date.now() - startMs, reason, failure: failureFromError(err, "unknown") };
      }
      throw err;
    }
    const elapsedMs = Date.now() - startMs;

    // Checkpoint boundary: after the awaited call, before applying its output.
    if (signal.aborted) return { kind: "aborted" };

    if (response) {
      scratch.acceptedOutputChars.set(stepName, response.length);
      writeFileSync(join(stepLogDir, `${String(stepIndex).padStart(2, "0")}-${stepName}.md`), redactSecrets(response), "utf-8");
      scratch.vars[stepName.toUpperCase().replace(/-/g, "_") + "_OUTPUT"] = response;

      // #1859: apply the fenced step's proposals and persist receipts BEFORE
      // any finish hook or ok report. A receipt failure fails the step: an
      // unrecorded consequential write is an unhandled input.
      if (fenced && scratch.proposal) {
        const memDb = getMemoryDb(memory);
        if (!memDb) {
          const failure = toBoundedFailure("service_failed", `memory database unavailable for ${stepName}`);
          return { kind: "failed", durationS: durationS(elapsedMs), failure, stopWhenEssential: true };
        }
        try {
          const applied = await applyProposals(
            {
              db: memDb,
              sleepData,
              memoryDir,
              snapshot: scratch.proposal,
              alreadyAccepted: loadAcceptedReceipts(memoryDir, [runId, ctx.priorRunId], stepName),
              now,
            },
            response,
          );
          persistProposalReceipts(memoryDir, applied.receipts);
          const accepted = applied.receipts.filter(r => r.disposition === "accepted").length;
          const rejected = applied.receipts.filter(r => r.disposition === "rejected").length;
          if (accepted > 0 || rejected > 0 || applied.overflowDropped > 0) {
            const firstReject = applied.receipts.find(r => r.disposition === "rejected");
            logInfo(TAG, `[SLEEP] ${stepName} proposals: ${accepted} accepted, ${rejected} rejected${applied.overflowDropped > 0 ? `, ${applied.overflowDropped} over budget` : ""}${firstReject?.reason ? ` (first rejection: ${firstReject.reason})` : ""}`);
          }
          scratch.proposalReceipts = applied.receipts;
          // #1912: retain the invocation snapshot for step-13 repair
          // validation — repairs may only target evidenced shown work.
          scratch.proposalByStep.set(stepName, scratch.proposal);
        } catch (err) {
          const failure = toBoundedFailure("service_failed", `receipt persistence failed for ${stepName}: ${err instanceof Error ? err.message : String(err)}`);
          logWarn(TAG, `[SLEEP] ${stepName} — ${failure.detail}`);
          return { kind: "failed", durationS: durationS(elapsedMs), failure, stopWhenEssential: true };
        }
      }

      if (hooks.finishResponse) {
        const converted = await hooks.finishResponse(ctx, response);
        if (converted) {
          // Model-output validation failures earn corrective attempts;
          // infrastructure failures stop — retrying the model cannot fix them.
          if (converted.failure.cause === "invalid_response" && remainingAttempts(budget, stepName) > 0) {
            promptToSend = correctionPrompt(basePrompt, converted.failure.detail ?? "response validation failed", [], budget.callsFor(stepName));
            logWarn(TAG, `[SLEEP] ${stepName} — validation failed, requesting correction (attempt ${budget.callsFor(stepName) + 1}/${MAX_DOMAIN_RETRIES})`);
            continue;
          }
          return { kind: "failed", durationS: durationS(elapsedMs), failure: converted.failure, stopWhenEssential: converted.stopWhenEssential };
        }
      }
      // #1912: mechanical completion check over durable evidence. Missing
      // or invalid output with recoverable evidence produces corrective
      // input; exhaustion records the unresolved outcome truthfully.
      const verdict = checkStepCompletion({
        stepName,
        response,
        receipts: fenced ? scratch.proposalReceipts : [],
        snapshot: fenced ? scratch.proposal : null,
        scratch,
      });
      if (verdict.status === "pass") {
        return { kind: "ok", durationS: durationS(elapsedMs), promptTail: { responseChars: response.length } };
      }
      if (verdict.status === "correct" && remainingAttempts(budget, stepName) > 0) {
        promptToSend = correctionPrompt(basePrompt, verdict.detail, verdict.unresolved, budget.callsFor(stepName));
        logWarn(TAG, `[SLEEP] ${stepName} — completion check failed, requesting correction (attempt ${budget.callsFor(stepName) + 1}/${MAX_DOMAIN_RETRIES}): ${verdict.detail}`);
        continue;
      }
      const detail = verdict.status === "correct"
        ? `allowance exhausted after ${budget.callsFor(stepName)} attempt(s) — ${verdict.detail}`
        : verdict.detail;
      logWarn(TAG, `[SLEEP] ${stepName} — unresolved: ${detail}`);
      return { kind: "failed", durationS: durationS(elapsedMs), failure: toBoundedFailure("unknown", detail), stopWhenEssential: essential };
    }
    // #1752 R9: retrospective empty string with satisfied artifact is not a failure — budget null/abort keeps its meaning
    if (response === "" && !signal.aborted && hooks.artifactSatisfied) {
      const sat = hooks.artifactSatisfied(ctx);
      if (sat.satisfied) {
        logInfo(TAG, `[SLEEP] ${stepName} empty response but artifact was appended (${sat.artifactPath}) — marking ok per R9`);
        scratch.acceptedOutputChars.set(stepName, sat.outputChars);
        logInfo(TAG, `[SLEEP] ✓ ${stepName} (${(elapsedMs / 1000).toFixed(1)}s, artifact satisfied despite empty response)`);
        return { kind: "ok", durationS: durationS(elapsedMs), resetFailures: true };
      }
    }
    // null: budget exhausted or caller aborted mid-call (invalid-response
    // exhaustion now raises the typed terminal error instead). Empty string
    // without artifact satisfaction reports empty/no-response, not tool diagnostic.
    const failure = toBoundedFailure(signal.aborted ? "aborted" : "unknown", signal.aborted ? "cancelled" : "no response");
    return { kind: "failed", durationS: durationS(elapsedMs), failure, stopWhenEssential: false, promptTail: { responseChars: 0 } };
  }
}

// ── Per-step units ───────────────────────────────────────────────────────────

async function runContradictionStep(ctx: StepUnitContext): Promise<StepUnitOutcome> {
  return dispatchPromptStep(ctx, { prepare: prepareContradiction, finishResponse: finishContradiction });
}

async function runOpenLoopsStep(ctx: StepUnitContext): Promise<StepUnitOutcome> {
  return dispatchPromptStep(ctx, { prepare: prepareOpenLoops });
}

async function runRemStep(ctx: StepUnitContext): Promise<StepUnitOutcome> {
  return dispatchPromptStep(ctx, { prepare: prepareRem });
}

async function prepareSkillReview(ctx: StepUnitContext): Promise<StepUnitOutcome | null> {
  // #1912: a failed prerequisite blocks explicitly — never a clean skip.
  const blocked = checkPrerequisite(ctx.dailySummaryStatus, "skill-review");
  if (blocked) {
    logWarn(TAG, `[SLEEP] ⏭ skill-review — ${blocked.detail}`);
    return { kind: "failed", durationS: 0, failure: toBoundedFailure("unknown", blocked.detail), stopWhenEssential: false };
  }
  // #1843 decision 1+2: skill-review needs a readable daily artifact (skip
  // when legitimately absent, never a model failure) plus the bounded dated
  // review window — the same seven-day selection consolidation sees.
  const { memoryDir, now, scratch } = ctx;
  const effectivePath: string | null = scratch.dailySummaryPath;
  if (!effectivePath) {
    logInfo(TAG, `[SLEEP] ⏭ skill-review — no daily summary artifact`);
    return { kind: "skipped" };
  }
  const artifact = readDailyArtifact(effectivePath);
  if (!artifact.usable) {
    logWarn(TAG, `[SLEEP] ⏭ skill-review — daily artifact missing or unusable (${effectivePath})`);
    return { kind: "skipped" };
  }
  const before = readDailyArtifactRaw(effectivePath);
  if (before === null) {
    logWarn(TAG, `[SLEEP] ⏭ skill-review — daily artifact became unreadable (${effectivePath})`);
    return { kind: "skipped" };
  }
  scratch.skillReviewBeforeContent = before;
  scratch.vars.DAILY_PATH = scratch.vars.RETRO_PATH = effectivePath;
  // #1863: same owner-filtered window consolidation sees.
  const selection = consolidationInputs(memoryDir, new Date(now()), false, ctx.sleepData.getOwnerSnapshot() ?? undefined);
  scratch.vars.SKILL_REVIEW_DAILIES = selection.selected.length > 0
    ? selection.listSection
    : "ABSENT — no daily artifacts in the covered range; make no new-skill recommendation.";
  scratch.vars.SKILL_REVIEW_MISSING_DATES = selection.missingDates.length > 0
    ? selection.missingDates.join(", ")
    : "none — full coverage.";
  return null;
}

/** #1843 decision 3: prove the step appended a recommendation section to the
 *  exact artifact bound before the model call. The prefix match rejects
 *  rewrites; the heading check rejects unrelated appends. */
function skillReviewArtifactSatisfied(ctx: StepUnitContext): { satisfied: boolean; outputChars: number; artifactPath: string | null } {
  const effectivePath = ctx.scratch.dailySummaryPath;
  const before = ctx.scratch.skillReviewBeforeContent;
  if (!effectivePath || before === null) return { satisfied: false, outputChars: 0, artifactPath: effectivePath };
  if (!hasAppendedDailyArtifact(effectivePath, before)) return { satisfied: false, outputChars: 0, artifactPath: effectivePath };
  const current = readDailyArtifactRaw(effectivePath);
  if (current === null || !current.slice(before.length).includes("## Recommended skills")) {
    return { satisfied: false, outputChars: 0, artifactPath: effectivePath };
  }
  return { satisfied: true, outputChars: Math.max(1, current.length - before.length), artifactPath: effectivePath };
}

async function finishSkillReview(ctx: StepUnitContext, response: string): Promise<{ failure: SleepFailure; stopWhenEssential: boolean } | null> {
  // #1843 decision 3: two valid outcomes. An appended recommendation section
  // is ok; an explicit no-recommendations reply needs no append and is ok; a
  // claim with nothing appended fails the (non-essential) step.
  const sat = skillReviewArtifactSatisfied(ctx);
  if (sat.satisfied) {
    ctx.scratch.acceptedOutputChars.set("skill-review", sat.outputChars);
    return null;
  }
  if (/^\s*no recommendations\.?\s*$/i.test(response)) {
    return null;
  }
  const failure = toBoundedFailure("invalid_response", "skill-review response claimed recommendations but appended no ## Recommended skills section to the daily artifact");
  logWarn(TAG, `[SLEEP] skill-review — claimed recommendations without an append; failing step (non-essential, cycle continues)`);
  return { failure, stopWhenEssential: false };
}

async function runSkillReviewStep(ctx: StepUnitContext): Promise<StepUnitOutcome> {
  return dispatchPromptStep(ctx, {
    prepare: prepareSkillReview,
    artifactSatisfied: skillReviewArtifactSatisfied,
    finishResponse: finishSkillReview,
  });
}

async function runRetrospectiveStep(ctx: StepUnitContext): Promise<StepUnitOutcome> {
  const { stepName, essential, stepLogDir, stepIndex, startMs, stepDeadlineAt, cycleDeadlineAt, runtime, runId, signal, retryDelays, now, budget, scratch } = ctx;
  // #1884: preparation stays normal-owned (scratch vars, artifact binding);
  // execution lives in shared-execution.ts.
  const prep = await prepareRetrospective(ctx);
  if (prep) return prep;
  // #1752 R7: steps appending to DAILY_PATH guard before prompt substitution.
  if (DAILY_ARTIFACT_STEPS.has(stepName) && !scratch.dailySummaryPath) {
    logInfo(TAG, `[SLEEP] ⏭ ${stepName} — no daily summary artifact`);
    return { kind: "skipped" };
  }
  // #1807: shared preparation boundary — validate template bindings
  // before dispatch. A preparation failure is a step-level service
  // diagnostic following essential/non-essential rules; it never
  // triggers provider quarantine or consumes a provider call.
  const prepared = prepareStepDispatch(stepName, ctx.rawPrompt, scratch.vars);
  if (prepared.status !== "ready") {
    if (prepared.status === "no_work") {
      logInfo(TAG, `[SLEEP] ⏭ ${stepName} — ${prepared.reason}`);
      return { kind: "skipped" };
    }
    const failure = toBoundedFailure("service_failed", prepared.detail);
    logWarn(TAG, `[SLEEP] ${stepName} — preparation failed: ${prepared.detail}`);
    return { kind: "failed", durationS: 0, failure, stopWhenEssential: true };
  }
  const fullPrompt = scratch.soulPrefix + prepared.prompt;
  if (scratch.soulPrefix) scratch.soulPrefix = "";
  // Prepare and the guard above guarantee a bound artifact; kept explicit
  // for type narrowing rather than an assertion.
  const effectivePath = scratch.dailySummaryPath;
  if (effectivePath === null) {
    logInfo(TAG, `[SLEEP] ⏭ ${stepName} — no daily summary artifact`);
    return { kind: "skipped" };
  }
  const beforeContent = scratch.retrospectiveBeforeContent;
  // #1912: bounded corrective loop inside one work-item allowance.
  // Confirmation prose alone is insufficient — the append to the exact
  // bound artifact, preserving earlier content, is the completion evidence.
  let promptToSend = fullPrompt;
  for (;;) {
    const allowance = Math.max(1, remainingAttempts(budget, stepName));
    const outcome = await runSharedRetrospective({
      dailyPath: effectivePath,
      beforeContent,
      prompt: promptToSend,
      send: (p) => sendToRuntime(runtime, p, stepName, runId, signal, stepDeadlineAt, budget, retryDelays, now, { cycleDeadlineAt, maxAttempts: allowance }),
    });
  if (outcome.kind === "modelFailure") {
    recordModelEvidence(ctx, outcome.error);
    const reason = (outcome.error as SleepModelFailureError).reason;
    // Shared already returned okArtifact when an invalid response had
    // satisfied the append probe; reaching here means it did not.
    // #1752 R11: invalid_response on non-essential step must not terminate cycle
    const isEssential = sleepStepConfig(stepName)?.essential ?? essential;
    if (reason === "invalid_response" && !isEssential) {
      const failure = failureFromError(outcome.error, "unknown");
      logWarn(TAG, `[SLEEP] ${stepName} — invalid_response on non-essential step, continuing (not terminal)`);
      return { kind: "failed", durationS: durationS(Date.now() - startMs), failure, stopWhenEssential: false };
    }
    logWarn(TAG, `[SLEEP] ${stepName} — terminal model failure (${reason}), stopping sleep (not advancing to next phase)`);
    return { kind: "terminal", elapsedMs: Date.now() - startMs, reason, failure: failureFromError(outcome.error, "unknown") };
  }
  // Non-model errors keep the original prompt-step behavior: they propagate.
  if (outcome.kind === "failed") throw outcome.error;
  const elapsedMs = Date.now() - startMs;

  // #1752 R9: the invalid-response probe resolves before the abort checkpoint,
  // matching the original catch-path order — bounded evidence is recorded and
  // the appended artifact reports ok even when the signal aborted mid-call.
  if (outcome.kind === "okArtifact" && outcome.source === "invalidResponse") {
    recordModelEvidence(ctx, outcome.error);
    scratch.acceptedOutputChars.set(stepName, outcome.appendedChars);
    logInfo(TAG, `[SLEEP] ${stepName} empty response but artifact was appended (${outcome.artifactPath}) — marking ok per R9`);
    return { kind: "ok", durationS: durationS(elapsedMs) };
  }

  // Checkpoint boundary: after the awaited call, before applying its output.
  if (signal.aborted) return { kind: "aborted" };

  if (outcome.kind === "okResponse") {
    const response = outcome.response;
    scratch.acceptedOutputChars.set(stepName, response.length);
    writeFileSync(join(stepLogDir, `${String(stepIndex).padStart(2, "0")}-${stepName}.md`), redactSecrets(response), "utf-8");
    scratch.vars[stepName.toUpperCase().replace(/-/g, "_") + "_OUTPUT"] = response;
    // #1912: prose alone is insufficient — verify the append to the exact
    // bound artifact, preserving earlier content. Recoverable gaps earn
    // corrective input inside the same allowance; exhaustion is unresolved.
    if (beforeContent === null || !hasAppendedDailyArtifact(effectivePath, beforeContent)) {
      if (remainingAttempts(budget, stepName) > 0) {
        const detail = `retrospective appended nothing to the bound daily artifact (${effectivePath}): append the retrospective covering events, emotional observations, lessons, and recurring errors while preserving earlier content — do not return prose alone`;
        promptToSend = correctionPrompt(fullPrompt, detail, [], budget.callsFor(stepName));
        logWarn(TAG, `[SLEEP] ${stepName} — completion check failed, requesting correction (attempt ${budget.callsFor(stepName) + 1}/${MAX_DOMAIN_RETRIES})`);
        continue;
      }
      const detail = `allowance exhausted after ${budget.callsFor(stepName)} attempt(s) — retrospective never appended to the bound daily artifact; confirmation prose alone is insufficient`;
      logWarn(TAG, `[SLEEP] ${stepName} — unresolved: ${detail}`);
      return { kind: "failed", durationS: durationS(Date.now() - startMs), failure: toBoundedFailure("unknown", detail), stopWhenEssential: true };
    }
    // #1807: retro-derive consumes the persisted artifact, not the
    // closing message. A "done"-only reply still yields full content.
    scratch.vars.RETRO_CONTENT = (scratch.dailySummaryPath ? readDailyArtifactRaw(scratch.dailySummaryPath) : null) ?? response;
    return { kind: "ok", durationS: durationS(Date.now() - startMs), promptTail: { responseChars: response.length } };
  }
  if (outcome.kind === "okArtifact") {
    scratch.acceptedOutputChars.set(stepName, outcome.appendedChars);
    logInfo(TAG, `[SLEEP] ${stepName} empty response but artifact was appended (${outcome.artifactPath}) — marking ok per R9`);
    logInfo(TAG, `[SLEEP] ✓ ${stepName} (${(elapsedMs / 1000).toFixed(1)}s, artifact satisfied despite empty response)`);
    return { kind: "ok", durationS: durationS(elapsedMs), resetFailures: true };
  }
  // Empty string without artifact satisfaction, or a null response:
  // budget null/abort keeps its meaning, never artifact success.
  const failure = toBoundedFailure(signal.aborted ? "aborted" : "unknown", signal.aborted ? "cancelled" : "no response");
  return { kind: "failed", durationS: durationS(elapsedMs), failure, stopWhenEssential: false, promptTail: { responseChars: 0 } };
  } // #1912 corrective loop
}

async function runGcStep(ctx: StepUnitContext): Promise<StepUnitOutcome> {
  return dispatchPromptStep(ctx, { prepare: prepareGc, finishResponse: finishGcNoise });
}

async function runRetroDeriveStep(ctx: StepUnitContext): Promise<StepUnitOutcome> {
  return dispatchPromptStep(ctx, { prepare: prepareRetroDerive });
}

async function runConsolidationStep(ctx: StepUnitContext): Promise<StepUnitOutcome> {
  return dispatchPromptStep(ctx, { prepare: prepareConsolidation, finishResponse: finishConsolidation });
}

/**
 * #1863/#1864: host-published consolidation. The model returns text; abmind
 * binds content, owner, declared period, and the prepared source snapshot,
 * then publishes the weekly/quarterly file after ownership and completion
 * checks. The model-written path is not part of the supported flow, and a
 * failed turn, validation, or write leaves the period due. A failed
 * publication returns a step failure — it never claims success.
 */
async function finishConsolidation(ctx: StepUnitContext, response: string): Promise<{ failure: SleepFailure; stopWhenEssential: boolean } | null> {
  const { memoryDir, scratch, sleepData } = ctx;
  const target = scratch.consolidation;
  if (target === null) {
    logWarn(TAG, `[SLEEP] consolidation — no prepared due target, cannot publish`);
    return { failure: toBoundedFailure("unknown", "consolidation target missing"), stopWhenEssential: true };
  }
  const userId = sleepData.getPrimaryUserId();
  try {
    sleepData.assertWritePrincipal(userId);
  } catch (err) {
    const msg = `consolidation refused: run principal is not the primary owner (${err instanceof Error ? err.message : String(err)})`;
    logWarn(TAG, `[SLEEP] ${msg}`);
    return { failure: toBoundedFailure("unknown", msg), stopWhenEssential: true };
  }
  try {
    const { publishConsolidationFile } = await import("./sleep-daily-summary.js");
    const path = publishConsolidationFile(memoryDir, response, {
      owner: userId,
      tier: target.tier,
      period: target.period,
      coveredRange: target.coveredRange,
      sourcePaths: target.sourcePaths,
    });
    logInfo(TAG, `[SLEEP] ✓ consolidation published (${path})`);
    return null;
  } catch (err) {
    const msg = `consolidation publication failed: ${err instanceof Error ? err.message : String(err)}`;
    logWarn(TAG, `[SLEEP] ${msg}`);
    return { failure: toBoundedFailure("unknown", msg), stopWhenEssential: true };
  }
}
