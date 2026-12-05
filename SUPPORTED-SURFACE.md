# abmind — Supported Public Surface

The contract external consumers (abtars, future CLIs) may depend on.
**Source of truth: `src/index.ts`**, re-exported via the package `.` entry. Anything listed
here is covered by abmind's version-compatibility promise; changes are semver-significant.

> Introduced 2026-06-28 (#1243) at **0.3.0** to formalize the abtars↔abmind boundary so the
> two products can release independently. abtars declares a required abmind range and checks
> it at boot; abmind is NOT a dependency of abtars — it is discovered at runtime.

## Supported entry points (package `exports`)

| Subpath | Purpose |
|---------|---------|
| `.` (`src/index.ts`) | Primary API — everything below |
| `./deploy-lib` | Release-lifecycle helpers (abtars vendors its own copy; see #1231 — orthogonal) |
| `./pi-extension` | Pi coding-agent extension factory (plain Pi and abtars) |
| `./package.json` | Version introspection (used by abtars boot version check) |

## Retired entry points

- `./openclaw-plugin` (#1899): the OpenClaw lifecycle plugin, `openclaw.plugin.json`
  manifest, and `openclaw.extensions` discovery metadata were removed. Importing
  `abmind/openclaw-plugin` is intentionally unsupported from the release
  containing this change; there is no alias or compatibility module. The
  one-time `abmind migrate-openclaw` transcript importer is unaffected.

## Core
- `MemoryManager` — the memory facade. Includes `available?: boolean`, a **consumer-managed**
  runtime flag (abmind does not read or set it).
- `IMemorySystem`, `IMemoryCore` — consumer-facing interfaces.
- `MemoryConfig`, `MEMORY_CONFIG_DEFAULTS`, `loadMemoryConfig`, `loadMemoryEnv`, `SearchMode`, `MemoryEnvConfig`.

## Recall + citation
- Owned recall (#1928 M4) — `ownedRecall`, `OWNED_RECALL_CONTRACT` (`owned-v1`, advertised as `personal_recall_contract` in negotiation features), `OwnedRecallRequest`/`OwnedRecallPacket`, `OwnedRecallRef` (layer/recordId/owner/version; numeric IDs never identify evidence alone), `validateOwnedRecallRequest`, `OWNED_PROFILE_BOUNDS`. Required profile (`recall_fast` compact regardless of route; `recall_normal`/`recall_full` explicit and never auto-skip), contract admission before searching, owner authorization against the startup snapshot, capacity ceilings per profile, and owner-rendered text with packet accounting. `private.recall` carries the owned request and returns the owner packet; the redundant `private.lifecycleRecall` and the `private.checkWorthRetrieving` preflight are retired with no aliases. `abmind recall --profile ...` exposes all three profiles with capacity/filter options and source-safe refs.
- Retrieval projections (#1928 M2) — `inspectRecallProjection`, `verifyRecallProjection`, `buildRecallProjection` (verified-backup gate, generation barrier, idempotent resume), single-writer maintenance (`indexDurableDocument`, `indexEpisodeDocument`, `dropSourceDocuments`, `reconcileServingDocuments`), restore invalidation (`invalidateRecallProjections`), `recallProjectionStatus`, and `private.getRuntimeStatus` `personal`/`projection` blocks (also routed through MCP `memory_status`). Sealed exact values never enter; `abmind personal --action projection-inspect|projection-build --backup` is the reviewed operator surface.
- Vector upkeep (#1983) — `operator.requestRecallVectors` is an idempotency-keyed, local-only operator request requiring `recall_vector_maintenance` and `canonicalDatabaseIdentity(memoryDbPath)`. It reports `scheduled`, `wrong_database`, or `unavailable`; scheduled means accepted for background work, not completed. The personal CLI requests upkeep after successful corrections, scope changes, and projection builds. If the daemon cannot accept the request, the write still succeeds and the CLI warns that vectors await a later trigger.
- Owned pipeline (#1928 M3/M4) — `runOwnedPipeline` with mapped database stages (Sf.1 Porter, Sf.2/Sf.3 trigrams, Se embeddings with the shared foreground query cap, Ss deterministic signature coverage, S8 source-bound graph), shared deterministic fusion (RRF K=60, context weight 0.5, MMR lambda=0.7), profile work/output limits, safe grounding from verified preserved excerpts with full-only neighbor expansion, full-only bounded S6 summaries, C5 continuation paging, and as-of history resolution. No legacy memory search remains behind any maintained route.
- Generation binding (#1928 C7, folded #1910) — `ExecutionIdentity.generation` survives every lifecycle normalizer and RPC boundary (absent means 0; negative/fractional/non-numeric is rejected, never coerced). Context snapshots are usable only when the request identity names host and conversation and the snapshot matches principal/host/conversation/generation, carries an execution different from the current one, and is complete; otherwise `contextRejected` explains the raw-only search. Continuation handles bind principal, host, conversation, session generation, anchor, filters and serving generation, so a reset/rewind yields `continuation_invalid_identity` and a fresh search. The packet echoes `host`, `conversation`, `execution` and `generation` so a host can drop a late packet after a reset.
- Session purpose and sleep input (#1967) — `ExecutionIdentity.purpose` is `conversation` (default) or `work`; work turns persist under the owner-owned `work:` session prefix. Sleep reads every consumed session id except known non-conversation writers (`_S_` hook breadcrumbs and abtars Browse/Task/Peer/System/Orc/Worker/Dreamy/Healer/Skill markers); legacy `_A_` reads as conversation and `_C_` as work, and pre-compress checkpoints inherit their base conversation. One shared rule drives extraction, daily summary, personal exchanges, episode grouping, coverage and retention.
- Ambient planning (#1908, planner retired #1939) — the ambient planner is
removed; the owned pipeline plans the verbatim raw turn with at most one
contextual plan from eligible completed-turn snapshots (`AmbientContextOption[]`,
now in host-integration types) bound to the current identity. No host translation
or semantic policy objects are accepted.
- `detectCitations`, `RecallMemoryRef`.

## Topic wikis (#1972)
- `WikiStore` — owner-only Markdown vault under `$ABMIND_HOME/topics/`, with topic declaration, versioned page read/write, source ingestion, page removal, staged approval and live-exchange filing. Durable operation and pending-filing state lives under `$ABMIND_HOME/wiki-state/`; topic logs carry the daemon-written machine-readable completed records.
- Wire methods: `private.wikiDeclare`, `private.wikiRead`, `private.wikiSearch`, `private.wikiWrite`, `private.wikiPending`, `private.wikiApprove`. `wikiWrite` stages writes that consume an episode ref (`db:episode:<id>:<owner>:<version>`), a live exchange or supplied UTF-8 source bytes. Only the local owner CLI origin (`owner_cli`) can call `wikiApprove`; it is not a shared model tool. `wikiPending` is local-owner only.
- `AbmindWikiApi` (`client.wiki`) and the exported `Wiki*` input/result types are the client contract. `AbmindClient` exposes `declare`, `read`, `search`, `write`, `pending`, and `approve`.
- Shared model tools: `wiki_declare`, `wiki_read`, `wiki_search`, `wiki_write`; handlers `handleWikiDeclareTool`, `handleWikiReadTool`, `handleWikiSearchTool`, `handleWikiWriteTool`. `memory_recall` accepts a separate `wikiTopic` selector; normal/full recall adds versioned `artifact` refs for wiki pages, and fast recall performs zero wiki work.
- Sleep: `readDeclaredTopicProfiles` supplies valid declared profiles to `builtinTopicProfileSource`; both #1974 grouping paths use them. Session start returns a bounded topic/count offer; a live filing is promoted to a completed log record once sleep persists its episode.
- Owner CLI: `abmind wiki pending|show|approve|reject|declare|read`. Approval requires an interactive terminal and publishes the exact staged bytes.

## Feedback counters (#1913, retired #1928 A13)
- Retired: `private.recordFeedback` and the `bumpCitedCount`/`bumpRejectedCount` helpers are gone with no alias. Reactions resolve the delivered answer for tracking only; no learning write is attempted or claimed. Legacy `cited_count`/`rejected_count` columns remain as historical data with no production reader; durable outcome feedback belongs to #1820.

## System One judgments (#1812, retired #1928 M5)
- Retired: no provider construction, boot health probe, recall reranking, or advisory sleep judging. Historical receipts and artifacts may still carry inert `judgment` JSON; the decoder ignores it and settlement never reads it.

## Context engine + orchestrator (#1940 retired)
- Retired: conversation compaction, durable-context projection and the checkpoint lineage — `ContextEngine`, `ContextOrchestrator`/`ContextResult`/`SummarizeFn`, `renderForContext`/tiered-context types, `CheckpointStore`, and the `private.projectConversationContext` / `private.prepareConversationCompaction` / `private.commitConversationCompaction` methods (no aliases). Legacy `context_summaries`/`context_watermarks`/checkpoint rows stay inert with no production reader; schema is unchanged. Hosts own Pi-side compaction; abmind supplies SOUL, hydration, recall, sleep checkpoints, archive and forget. Remote serving validates `grants.json`: operators must remove the three retired method names from any grant, or the WSS endpoint refuses to start.

## Sleep (#1353 host-neutral contract)
- `runSleepCycle`, `SleepInitError`, `essentialSleepSteps` (lazy manifest-derived set of steps whose failure blocks watermark advance; replaces the eager `ESSENTIAL_STEPS` constant).
- Types: `SleepCompletionRequest`, `SleepRuntime`, `SleepRunMode`, `SleepRunOptions`, `SleepTerminalStatus`, `SleepStepSummary`, `SleepRunResult`, `SleepEvent`.
- `Level` / `parseLevel` / `DEFAULT_LEVEL`, `hasSleepAuditToday`.
- `loadSleepSteps`, `SleepStep` — step manifest for display only, not orchestration. `SleepStep` no longer carries `skippable`; step policy (order, prompt file, `timeoutMs`, `essential`, eligibility) lives in `~/.abmind/config/sleep.json`.
- abmind owns: step ordering, shared variables, wired memory maintenance, essential-step rules, LLM-call budget, checkpoints/resume/catch-up/watermark, and the domain terminal result.
- #1968 owner-side scheduling: a scheduled run is due when no run is active and either no run has finished or 24 h have passed since the last finished run. A daemon timer starts it when a standing `serveSleep` lease is held; otherwise the run is due and starts when the next standing lease opens. `sleep.runtime.open` accepts `standing: true` (per-run leases keep today's behavior). Automatic resume continues a resumable, non-cancelled run, at most once in a row; cancelled runs resume only through explicit `sleep.resume`. Host-issued `sleep.start` is never refused by the 24 h rule. The clock is injectable through `SleepCoordinatorOptions`.
- The host owns: scheduling, admission, model/provider transport (including its own retry/fallback before `SleepRuntime.complete()` may reject), agent/session lifecycle, cancellation on shutdown, and delivery.
- `SleepCompletionRequest.deadlineAt` is the absolute deadline of the current provider attempt: it covers queueing and that attempt's model subcalls. The host must enforce the supplied deadline and must not extend it with its own provider retry clock. Abmind may send a newly refreshed deadline for a later domain retry — the timestamp is per-attempt, not a single immutable logical-step deadline.
- `SleepCompletionRequest.proposalOnly` (#1859) marks turns where the host must withhold every state-changing tool; the model may only return proposal text that abmind validates and applies. A host declares its enforcement by setting `SleepRuntime.proposalOnlyCapable` (daemon-bridged hosts declare it at `sleep.runtime.open` via `capabilities.proposalOnly`); abmind fails a proposal-only step closed without a model call when the runtime does not declare it.
- A host never reads `sleep_*.lock` — `SleepRunResult` (returned) and `SleepEvent` (via `onEvent`) are the only supported ways to learn what happened. Internal lock-file JSON is unexported and may change without notice.
- `SleepTimeoutError` is intentionally NOT exported — a timeout is an internal cancellation reason; the public terminal result is `status: "cancelled"` with `resumable` set truthfully.

## Backend + IPC
- `SqliteBackend`, `MemoryBackend`, `createMemoryBackend`.

## Host integration (#1341, universal host model #1968)
- `ExecutionIdentity`, `HostLifecycleOptions` — identity and options types.
- `StartSessionInput` / `StartSessionResult`, `PrepareTurnInput` / `PrepareTurnResult`, `CompleteTurnInput` / `CompleteTurnResult`, `ExplicitStoreInput` — lifecycle operation types. `prepareTurn` takes the verbatim turn, trusted context, and host capacity, invokes the common fast core, and returns its owner packet; the redundant explicit recall operation is retired.
- Universal entry points (#1968): `startSession` optionally returns the full session blocks (`persona`, `profile`, `notes`, `coreFacts`, `recall`, `wakeUp`, and the opaque owner-file `version`) via `SessionContextBlocks`; absent `fullContext` keeps the wake-up-only response. `prepareTurn` accepts `TurnFacts` (`user`/`scheduled`/`synthetic`; scheduled and synthetic recall explicitly and never carry a Dreamy question) and returns `SessionRefresh` (owner files plus their `version`) once after a newer completed/partial sleep. A host that passes back the version it placed as `contextVersion` gets the refresh from that version alone, across idle gaps, daemon restarts and resumes; without it the daemon session-state marker decides. `completeTurn` accepts #1967 purpose and inline tool summaries, and writes one marked tool-evidence row; `observeTool` holds per-turn summaries in the daemon and `endSession` releases them.
- `HostSessionStateStore` — daemon-shared volatile session state, bounded and idle-expiring. A restart loses only pending summaries and, for hosts that do not pass `contextVersion`, one refresh marker.
- `HostDiagnostic` — safe error diagnostic type.
- `HostMemoryLifecycle` — provider-neutral lifecycle service (wraps `MemoryManager`).
- `validateIdentity`, `isValidIdentityField`, `canAutoWrite`, `buildProvenance` — identity helpers.
- `renderWakeUp` — neutral bounded-text session renderer. Host-side recall rendering, score/age floors, numeric-ref selection, and local clipping are retired.
- Shared tools (#1968): `MEMORY_RECALL_TOOL`, `MEMORY_STORE_TOOL`, `MEMORY_CORRECT_TOOL`, `SECRET_FIND_TOOL`, `WIKI_DECLARE_TOOL`, `WIKI_READ_TOOL`, `WIKI_SEARCH_TOOL`, `WIKI_WRITE_TOOL`, `SHARED_TOOL_DEFINITIONS`, and their handlers (including `handleWikiDeclareTool`/`handleWikiReadTool`/`handleWikiSearchTool`/`handleWikiWriteTool`). `memory_store` has no quota and gates class 3 to the main origin; `secret_find` is main-origin and local-transport only and returns opaque execution-scoped handles. `SecretHandleStore`, `resolveSealedSecretHandle`, and `secretHandleEnvironmentVariable` let a harness inject plaintext only into a shell child's environment.
- `serveSleep` — owner-side standing-lease runner extracted from abtars' sleep capability. The harness supplies only `runPrompt`; abmind decides when sleep runs. It requires a local transport and throws for a signed remote one: sleep steps append to the daily file on the daemon's host, and a remote holder would keep the lease from a harness that can.
- `AbmindConnection` — shared lazy host connection (local socket or named signed-WSS profile), RPC timeout, universal-contract check, reconnect cooldown, and connect listeners. `ConnectionLogger`, `ConnectionSnapshot`, `Connected`, `HostConnectionConfig` are its public types.
- `buildHostIdentity`, `hostOperationKey`, `ContextVersionHolder` — shared host-adapter helpers for execution identity, idempotency keys, and the owner-file version a long-running host passes back as `contextVersion`.
- `createAbmindPiExtension` (`abmind/pi-extension`) — Pi extension factory. Hooks map Pi `session_start`, `before_agent_start`, `tool_result`/`turn_end`, `agent_settled`, `session_before_compact`, `session_compact`, and `session_shutdown` onto the lifecycle entry points; shared tools are registered natively; class-3 literals are scrubbed from later provider context. `PiHostContextProvider` supplies the per-session identity and per-turn facts; plain Pi omits it and gets work purpose, main origin, genuine user turns. `PiSleepRunner` lets a long-running host supply its model for `serveSleep`.
- Consumers import host-integration types directly from `"abmind"`.
- Host adapters (Hermes) are not included — see `docs/integration-guide.md` for the integration pattern.

## Crypto / secrets
- `loadKey`, `encrypt`, `decrypt`, `hasKey`, `deriveKey`, `deriveFromPassphrase`, `getSecretsKey`, `getBackupKey`, and the rest of the `crypto` re-exports.

## NOT supported (internal — may change without notice)
Anything not re-exported from `src/index.ts`: `memory-db.ts` internals,
`sqlite-backend` private members, the `@internal`-marked accessors
(`getMemoryIndex()` / `getDatabase()` / `getDb()`), and embedding/ollama internals. Consumers
that reach past `index.ts` do so at their own risk and may break on minor releases.

## Native dependencies (consumer's responsibility)
`better-sqlite3` and `sqlite-vec` are `optionalDependencies`, resolved by abmind at runtime
from the global `~/.local/lib/node_modules` (or `NODE_PATH`). They are NOT bundled. See
`abmind doctor` for health checks.
