import type { MemoryManager } from "../memory-manager.js";
import { validateIdentity, canAutoWrite, buildProvenance } from "./identity.js";
import { renderWakeUp } from "./render.js";
import type {
  ExecutionIdentity,
  HostLifecycleOptions,
  StartSessionInput,
  StartSessionResult,
  SessionContextBlocks,
  SessionRefresh,
  PrepareTurnInput,
  PrepareTurnResult,
  CompleteTurnInput,
  CompleteTurnResult,
  ExplicitStoreInput,
  CheckpointInput,
  CheckpointResult,
  HostDiagnostic,
  TurnAuthor,
  ToolSummary,
  ToolSummaryInput,
  ObserveToolInput,
  ObserveToolResult,
  EndSessionInput,
  EndSessionResult,
  SessionPurpose,
} from "./types.js";
import { NON_PRIMARY_ORIGINS } from "./types.js";
import { OWNED_RECALL_CONTRACT } from "../owned-recall-contract.js";
import { TOOL_EVIDENCE_MARKER, storageSessionIdFor } from "../sleep/session-classification.js";
import { composeSessionContext } from "../session-context.js";
import { joinCoreParts } from "../core-composition.js";
import { redactSecrets } from "../redact-secrets.js";
import { assertPrimaryMemoryOwner, assertSnapshotOwner, PrimaryIdentityError } from "../user-utils.js";

function makeDiagnostic(operation: string, code: string, message: string): HostDiagnostic {
  return { operation, code, message };
}

/** A completed sleep is the refresh trigger; partial runs also refreshed. */
const REFRESHING_SLEEP_STATUSES: ReadonlySet<string> = new Set(["completed", "partial"]);

/** A version abmind never issued (malformed or foreign) reads as older than
 * every sleep: the host gets one refresh and then holds a real version. */
function parseContextVersion(contextVersion: string): number {
  return /^\d{1,16}$/.test(contextVersion) ? Number(contextVersion) : 0;
}

export class HostMemoryLifecycle {
  private memory: MemoryManager;
  private options: HostLifecycleOptions;

  constructor(memory: MemoryManager, options: HostLifecycleOptions) {
    this.memory = memory;
    this.options = {
      writerId: options.writerId,
      failOpen: options.failOpen !== false,
      ...(options.sessionState !== undefined ? { sessionState: options.sessionState } : {}),
      ...(options.lastSleepRun !== undefined ? { lastSleepRun: options.lastSleepRun } : {}),
    };
  }

  /**
   * #1383 — checkpoint evidence session for an identity. Execution-scoped so
   * equal text in two distinct turns never conflates, durable across restart,
   * and separable from real conversation sessions.
   */
  private checkpointSessionFor(identity: ExecutionIdentity): string {
    const base = storageSessionIdFor(identity.conversationId, identity.purpose);
    return `${base}:precompress:${identity.executionId}:g${identity.generation ?? 0}`;
  }

  /**
   * #1383 — one owner capture path shared by completed turns and checkpoints.
   * Evidence identity is (session, role, content) within the execution-scoped
   * checkpoint lineage: checkpoint retries converge, and completion skips
   * content already checkpointed for the same execution instead of inserting
   * it twice. Exact-match only; partial prose overlap is reported, not merged.
   */
  private captureIntoSession(opts: {
    userId: string;
    targetSession: string;
    dedupSession: string;
    executionLabel: string;
    messages: ReadonlyArray<{ role: "user" | "assistant"; content: string; timestamp?: number }>;
  }): { ids: number[]; reconciled: number; rejected: number } {
    const ids: number[] = [];
    let reconciled = 0;
    let rejected = 0;
    const now = Date.now();
    let known: Set<string> | null = null;
    const knownSet = (): Set<string> => {
      if (known === null) {
        known = new Set();
        try {
          const rows = this.memory.loadRecentMessages(opts.userId, opts.dedupSession, 200);
          for (const r of rows) known.add(`${r.role}\n${r.content}`);
        } catch {
          known = new Set();
        }
      }
      return known;
    };
    for (const msg of opts.messages.slice(0, 50)) {
      const content = msg.content?.trim() ?? "";
      if ((msg.role !== "user" && msg.role !== "assistant") || !content) {
        rejected++;
        continue;
      }
      if (knownSet().has(`${msg.role}\n${content}`)) {
        reconciled++;
        continue;
      }
      const id = this.memory.recordMessage({
        userId: opts.userId,
        sessionId: opts.targetSession,
        role: msg.role,
        content,
        timestamp: msg.timestamp ?? now,
      });
      if (id !== null) {
        ids.push(id);
        knownSet().add(`${msg.role}\n${content}`);
      } else {
        rejected++;
      }
    }
    return { ids, reconciled, rejected };
  }

  /**
   * #1968 — the owner check is exactly the one behind `private.modelContext`.
   * A foreign or unconfigured principal gets empty owner files, never a
   * failed session: wake-up and history keep their per-principal behavior.
   */
  private passesOwnerCheck(principalId: string): boolean {
    try {
      const snapshot = this.memory.getOwnerSnapshot();
      if (snapshot) assertSnapshotOwner(principalId, snapshot);
      else assertPrimaryMemoryOwner(principalId);
      return true;
    } catch (err) {
      if (err instanceof PrimaryIdentityError) return false;
      throw err;
    }
  }

  /** The owner files only, suppressed under MEMORY_TEST via getSessionParts. */
  private ownerFileBlocks(
    principalId: string,
    parts?: { profile: string; notes: string; coreFacts: string },
  ): Pick<SessionRefresh, "profile" | "notes" | "coreFacts"> {
    if (!this.passesOwnerCheck(principalId)) {
      return { profile: "", notes: "", coreFacts: "" };
    }
    const source = parts ?? this.memory.getSessionParts();
    return { profile: source.profile, notes: source.notes, coreFacts: source.coreFacts };
  }

  private currentSleepMarker(): number | null {
    const run = this.options.lastSleepRun?.() ?? null;
    if (!run || !REFRESHING_SLEEP_STATUSES.has(run.status)) return null;
    return run.finishedAt ?? null;
  }

  /** The opaque owner-file version a host keeps: the `finishedAt` of the last
   * refreshing run, or "0" before any. Callers read the marker before the owner
   * files, so the files a version travels with are never older than it. */
  private contextVersionFor(marker: number | null): string {
    return marker === null ? "0" : String(marker);
  }

  private fullSessionBlocks(identity: ExecutionIdentity, maxChars: number, modelContextTokens?: number): SessionContextBlocks {
    const version = this.contextVersionFor(this.currentSleepMarker());
    // The same composition behind assembleSessionContext; this method only
    // projects it into the universal blocks and owner-gates the owner files.
    const composed = composeSessionContext(this.memory, identity.principalId, {
      ...(modelContextTokens !== undefined ? { modelContextTokens } : {}),
      wakeUpMaxChars: maxChars,
    });
    const ownerFiles = this.ownerFileBlocks(identity.principalId, composed.parts);
    return {
      persona: joinCoreParts(composed.parts, ["soul", "memoryTools"]),
      ...ownerFiles,
      recall: composed.recall,
      wakeUp: composed.wakeUp,
      version,
    };
  }

  /** One shared marker write: a session that never saw a completed run stores
   * null, so the next refresh compares against the real latest sleep. */
  private recordSleepMarker(identity: ExecutionIdentity): void {
    if (!this.options.sessionState) return;
    this.options.sessionState.touch(identity);
    this.options.sessionState.setMarker(identity, this.currentSleepMarker());
  }

  /** Return the refresh once when a newer completed sleep exists. */
  private refreshFor(identity: ExecutionIdentity): SessionRefresh | undefined {
    const state = this.options.sessionState;
    if (!state) return undefined;
    const marker = this.currentSleepMarker();
    const existing = state.peek(identity);
    if (!existing) {
      // Unknown session (restart, or a host that never called startSession):
      // record the marker and do not refresh.
      state.setMarker(identity, marker);
      return undefined;
    }
    if (marker === null || (existing.marker !== null && marker <= existing.marker)) return undefined;
    state.advanceMarker(identity, marker);
    const blocks = this.ownerFileBlocks(identity.principalId);
    if (!blocks.profile && !blocks.notes && !blocks.coreFacts) return undefined;
    return { ...blocks, version: this.contextVersionFor(marker) };
  }

  /**
   * #1968 deviation: refresh decided from the version the host holds, with no
   * daemon session state. Idle expiry, a daemon restart, or the startSession of
   * a resumed session therefore cannot hide a newer sleep from a host whose
   * placed owner files predate it.
   */
  private refreshFromVersion(identity: ExecutionIdentity, contextVersion: string): SessionRefresh | undefined {
    const marker = this.currentSleepMarker();
    if (marker === null || marker <= parseContextVersion(contextVersion)) return undefined;
    const blocks = this.ownerFileBlocks(identity.principalId);
    if (!blocks.profile && !blocks.notes && !blocks.coreFacts) return undefined;
    return { ...blocks, version: this.contextVersionFor(marker) };
  }

  private mergeToolSummaries(identity: ExecutionIdentity, executionId: string, inline: readonly ToolSummaryInput[] | undefined): ToolSummary[] {
    const held = this.options.sessionState?.takeToolSummaries(identity, executionId) ?? [];
    const merged: ToolSummary[] = [...held];
    const seen = new Set(held.map((s) => `${s.tool}\n${s.status}\n${s.outcome}`));
    for (const summary of inline ?? []) {
      const normalized: ToolSummary = {
        tool: typeof summary.tool === "string" ? summary.tool.trim().slice(0, 128) : "",
        outcome: typeof summary.outcome === "string" ? redactSecrets(summary.outcome).slice(0, 1024) : "",
        status: summary.status,
      };
      if (!normalized.tool || !normalized.outcome
        || (normalized.status !== "ok" && normalized.status !== "error")) {
        continue;
      }
      const key = `${normalized.tool}\n${normalized.status}\n${normalized.outcome}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(normalized);
    }
    return merged.slice(0, 32);
  }

  /**
   * Tool evidence is its own marked row after the reply. Appending it to the
   * reply would defeat exact-match reconciliation against a checkpoint copy
   * and store an already-captured reply twice.
   */
  private toolEvidenceRow(summaries: readonly ToolSummary[]): string {
    const lines = summaries.map((s) => `- ${s.tool} (${s.status}): ${s.outcome}`);
    return `${TOOL_EVIDENCE_MARKER}\n${lines.join("\n")}`;
  }

  async startSession(input: StartSessionInput): Promise<StartSessionResult> {
    try {
      const { identity, diagnostics: idDiag } = validateIdentity(input.identity);
      const allDiags: HostDiagnostic[] = [...idDiag];

      if (idDiag.length > 0) {
        return { ok: false, context: "", diagnostics: allDiags };
      }

      const maxChars = Math.max(1, Math.floor(input.maxChars));
      const context = renderWakeUp(this.memory, maxChars, identity.principalId);
      this.recordSleepMarker(identity);
      if (input.fullContext !== true) {
        return { ok: true, context, diagnostics: allDiags };
      }
      const blocks = this.fullSessionBlocks(identity, maxChars, input.modelContextTokens);
      return { ok: true, context, diagnostics: allDiags, blocks };
    } catch (err) {
      return this.fail<StartSessionResult>("startSession", err);
    }
  }

  async prepareTurn(input: PrepareTurnInput): Promise<PrepareTurnResult> {
    try {
      const { identity, diagnostics: idDiag } = validateIdentity(input.identity);
      const allDiags: HostDiagnostic[] = [...idDiag];

      if (idDiag.length > 0) {
        return {
          packet: {
            contract: OWNED_RECALL_CONTRACT,
            profile: "recall_fast",
            packetId: "invalid-identity",
            principal: identity.principalId,
            status: "unavailable",
            items: [],
            text: "",
            effective: {
              maxItems: 0,
              maxOutputBytes: 0,
              deadlineMs: 0,
              policyVersion: OWNED_RECALL_CONTRACT,
            },
            stageOutcomes: {},
            omissionReasons: idDiag.map((d) => `invalid identity: ${d.message}`),
          },
          diagnostics: allDiags,
        };
      }

      // #1968: only a genuine user turn is Dreamy-eligible. Scheduled and
      // synthetic turns search explicitly, exactly like #1965's operator
      // recalls; the only intent check is the owned-recall Dreamy gate.
      const intent = input.turn?.kind === "scheduled" || input.turn?.kind === "synthetic"
        ? "explicit"
        : "automatic";

      // #1928 M4 — the common fast core owns planning, search, selection
      // and rendering. The host supplies the verbatim turn, trusted
      // context and capacity; it applies no score/age floors, reranking,
      // clipping or local rendering. Fast never auto-escalates.
      const packet = await this.memory.recall({
        contract: OWNED_RECALL_CONTRACT,
        profile: "recall_fast",
        intent,
        identity: {
          principal: identity.principalId,
          ...(identity.host ? { host: identity.host } : {}),
          ...(identity.conversationId ? { conversation: identity.conversationId } : {}),
          ...(identity.executionId ? { execution: identity.executionId } : {}),
          ...(identity.generation !== undefined ? { generation: identity.generation } : {}),
        },
        rawTurn: input.prompt,
        ...(input.context !== undefined && input.context.length > 0
          ? {
              context: input.context.slice(0, 4).map((s) => ({
                text: s.text,
                principal: s.principal,
                host: s.host,
                conversation: s.conversation,
                ...(s.generation !== undefined ? { generation: s.generation } : {}),
                ...(s.executionId !== undefined ? { execution: s.executionId } : {}),
                complete: s.complete,
              })),
            }
          : {}),
        ...(input.capacity !== undefined ? { capacity: { ...input.capacity } } : {}),
      });

      const refresh = input.contextVersion !== undefined
        ? this.refreshFromVersion(identity, input.contextVersion)
        : this.refreshFor(identity);
      return { packet, diagnostics: allDiags, ...(refresh !== undefined ? { refresh } : {}) };
    } catch (err) {
      return this.fail<PrepareTurnResult>("prepareTurn", err, {
        packet: {
          contract: OWNED_RECALL_CONTRACT,
          profile: "recall_fast",
          packetId: "lifecycle-error",
          principal: "unknown",
          status: "unavailable",
          items: [],
          text: "",
          effective: {
            maxItems: 0,
            maxOutputBytes: 0,
            deadlineMs: 0,
            policyVersion: OWNED_RECALL_CONTRACT,
          },
          stageOutcomes: {},
          omissionReasons: [err instanceof Error ? err.message : String(err)],
        },
        diagnostics: [],
      });
    }
  }

  completeTurn(input: CompleteTurnInput): CompleteTurnResult {
    try {
      const { identity, diagnostics: idDiag } = validateIdentity(input.identity);
      if (idDiag.length > 0) {
        return { status: "failed", diagnostic: idDiag[0]! };
      }

      if (!canAutoWrite(identity, this.options.writerId)) {
        return { status: "skipped", reason: "not_owner" };
      }

      if (NON_PRIMARY_ORIGINS.has(identity.origin)) {
        return { status: "skipped", reason: "not_owner" };
      }

      // #1968: purpose is #1967's declaration. A top-level convenience field
      // may mirror identity.purpose but can never disagree with it.
      const purpose: SessionPurpose | undefined = input.purpose ?? identity.purpose;
      if (input.purpose !== undefined && identity.purpose !== undefined && input.purpose !== identity.purpose) {
        return {
          status: "failed",
          diagnostic: makeDiagnostic("completeTurn", "PURPOSE_MISMATCH", "purpose disagrees with identity.purpose"),
        };
      }
      const storageIdentity: ExecutionIdentity = {
        ...identity,
        ...(purpose !== undefined ? { purpose } : {}),
      };

      // Late arrivals keep their own execution: resolve from the call, never
      // rebind to whatever turn is latest. Author is echoed, never inferred.
      const executionId = input.executionId?.trim() || identity.executionId;
      const author: TurnAuthor | undefined =
        input.author !== undefined
          ? {
              ...(typeof input.author.id === "string" && input.author.id ? { id: input.author.id } : {}),
              ...(typeof input.author.name === "string" && input.author.name ? { name: input.author.name } : {}),
            }
          : undefined;

      const now = Date.now();
      const messages: Array<{ role: "user" | "assistant"; content: string; timestamp?: number }> = [];
      if (input.user?.content?.trim()) {
        messages.push({ role: "user", content: input.user.content, timestamp: input.user.timestamp ?? now - 1 });
      }
      if (input.assistant?.content?.trim()) {
        messages.push({ role: "assistant", content: input.assistant.content, timestamp: input.assistant.timestamp ?? now });
      }
      const targetSession = storageSessionIdFor(storageIdentity.conversationId, storageIdentity.purpose);
      if (messages.length === 0) {
        // A completed turn with no text still ends the execution: held tool
        // summaries are not a turn and must not leak into a later one.
        this.options.sessionState?.discardExecution(identity, executionId);
        return { status: "skipped", reason: "empty" };
      }

      const captured = this.captureIntoSession({
        userId: identity.principalId,
        targetSession,
        dedupSession: this.checkpointSessionFor({ ...identity, executionId }),
        executionLabel: executionId,
        messages,
      });

      const summaries = this.mergeToolSummaries(identity, executionId, input.tools);
      let toolRowId: number | null = null;
      if (summaries.length > 0) {
        // Separate marked row after the reply, never appended to reply text.
        // Deduplicated within this execution's lineage only, like the reply:
        // identical evidence from a later turn is that turn's own evidence.
        // Same-key retries replay through the request ledger.
        const toolRow = this.captureIntoSession({
          userId: identity.principalId,
          targetSession,
          dedupSession: this.checkpointSessionFor({ ...identity, executionId }),
          executionLabel: executionId,
          messages: [{ role: "assistant", content: this.toolEvidenceRow(summaries), timestamp: now }],
        });
        toolRowId = toolRow.ids[0] ?? null;
      }

      if (captured.ids.length === 0 && toolRowId === null) {
        return { status: "skipped", reason: "rejected" };
      }

      return {
        status: "recorded",
        messageIds: [...captured.ids, ...(toolRowId !== null ? [toolRowId] : [])],
        reconciled: captured.reconciled,
        executionId,
        ...(author !== undefined ? { author } : {}),
      };
    } catch (err) {
      return this.fail<CompleteTurnResult>("completeTurn", err);
    }
  }

  /**
   * #1968 — hold one bounded tool summary for the current turn. Per-process
   * hook harnesses cannot keep state between hooks, so the daemon owns it
   * until completeTurn merges it into the marked evidence row.
   */
  observeTool(input: ObserveToolInput): ObserveToolResult {
    const executionId = input.executionId?.trim() || input.identity?.executionId?.trim() || "";
    try {
      const { identity, diagnostics } = validateIdentity(input.identity);
      if (diagnostics.length > 0 || !executionId) {
        return { status: "rejected", executionId, reason: "invalid_identity" };
      }
      const tool = typeof input.tool === "string" ? input.tool.trim() : "";
      const outcome = typeof input.outcome === "string" ? input.outcome.trim() : "";
      if (!tool || tool.length > 128 || !outcome || (input.status !== "ok" && input.status !== "error")) {
        return { status: "rejected", executionId, reason: "invalid_summary" };
      }
      const state = this.options.sessionState;
      if (!state) return { status: "rejected", executionId, reason: "invalid_summary" };
      const held = state.holdToolSummary(identity, executionId, { tool, outcome, status: input.status });
      if (!held.held) return { status: "rejected", executionId, reason: "limit" };
      return { status: "held", executionId, held: held.count };
    } catch {
      return { status: "rejected", executionId, reason: "invalid_summary" };
    }
  }

  /** #1968 — release the session; pending summaries are not a turn. */
  endSession(input: EndSessionInput): EndSessionResult {
    try {
      const { identity, diagnostics } = validateIdentity(input.identity);
      if (diagnostics.length > 0) return { status: "skipped", discarded: 0 };
      const discarded = this.options.sessionState?.endSession(identity) ?? 0;
      return { status: "ended", discarded };
    } catch {
      return { status: "skipped", discarded: 0 };
    }
  }

  async store(input: ExplicitStoreInput): Promise<import("../mem-types.js").InstantStoreResult> {
    try {
      const { identity } = validateIdentity(input.identity);

      // #1968: sealed (class-3) stores now pass through this RPC. The owner
      // refuses them from non-main origins here, not only in the shared tool
      // handler, so no adapter can bypass the rule by calling the RPC.
      if (input.classification === 3 && NON_PRIMARY_ORIGINS.has(identity.origin)) {
        return { stored: false, memoriesCount: 0, code: "unauthorized", message: "class-3 stores are main-origin only" };
      }

      return await this.memory.editor.instantStore({
        userId: identity.principalId,
        contentEn: input.contentEn,
        contentOriginal: input.contentOriginal,
        memoryType: input.memoryType,
        emotionScore: input.emotionScore,
        emotionTags: input.emotionTags,
        emotionContext: input.emotionContext,
        keyword: input.keyword,
        confidence: input.confidence,
        sourceMessageIds: input.sourceMessageIds,
        classification: input.classification,
        trust: input.trust,
        integrity: input.integrity,
        credibility: input.credibility,
        topic: input.topic,
        ...(input.sealedLabel !== undefined ? { sealedLabel: input.sealedLabel } : {}),
        ...(input.sealedKeyword !== undefined ? { sealedKeyword: input.sealedKeyword } : {}),
        createdBy: buildProvenance(identity, this.options.writerId, "store"),
      });
    } catch (err) {
      return this.fail<import("../mem-types.js").InstantStoreResult>("store", err, {
        stored: false, memoriesCount: 0, code: "unavailable", message: String(err),
      });
    }
  }

  /**
   * #1383 — durably checkpoint uncommitted host evidence (pre-compress).
   * Messages are recorded under a checkpoint-marked session derived from the
   * conversation, so later extraction can find them without mistaking them
   * for completed conversational turns. Returns the message IDs as the
   * durable acknowledgment; strict-mode callers treat anything else as a
   * failed checkpoint and retain their transcript. Bounded: at most 50
   * messages; empty or fully rejected input reports skipped, never success.
   */
  checkpoint(input: CheckpointInput): CheckpointResult {
    try {
      const { identity, diagnostics: idDiag } = validateIdentity(input.identity);
      if (idDiag.length > 0) {
        return { status: "failed", diagnostic: idDiag[0]! };
      }

      if (!canAutoWrite(identity, this.options.writerId)) {
        return { status: "skipped", reason: "not_owner" };
      }

      if (NON_PRIMARY_ORIGINS.has(identity.origin)) {
        return { status: "skipped", reason: "not_owner" };
      }

      // Evidence rows carry role/content/timestamp only: historical rows are
      // never attributed to the current author. Checkpoint and completion
      // share captureIntoSession, so retries converge instead of duplicating.
      const captured = this.captureIntoSession({
        userId: identity.principalId,
        targetSession: this.checkpointSessionFor(identity),
        dedupSession: this.checkpointSessionFor(identity),
        executionLabel: identity.executionId,
        messages: input.messages,
      });

      if (captured.ids.length === 0) {
        if (input.messages.length === 0) return { status: "skipped", reason: "empty" };
        return {
          status: "skipped",
          reason: captured.reconciled > 0 ? "already_captured" : "all_rejected",
        };
      }
      return {
        status: "checkpointed",
        messageIds: captured.ids,
        rejected: captured.rejected,
        executionId: identity.executionId,
      };
    } catch (err) {
      return this.fail<CheckpointResult>("checkpoint", err);
    }
  }

  private fail<T>(operation: string, err: unknown, fallback?: T): T {
    const diagnostic = makeDiagnostic(
      operation,
      err instanceof Error ? err.name : "UNKNOWN",
      err instanceof Error ? err.message : String(err),
    );

    if (!this.options.failOpen) throw err;

    if (fallback !== undefined) return fallback;

    if (operation === "startSession") {
      return { ok: false, context: "", diagnostics: [diagnostic] } as unknown as T;
    }
    if (operation === "completeTurn" || operation === "checkpoint") {
      return { status: "failed", diagnostic } as unknown as T;
    }
    return { context: "", hits: [], diagnostics: [diagnostic] } as unknown as T;
  }
}
