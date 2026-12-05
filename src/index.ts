/**
 * abmind — standalone memory system.
 *
 * Public API: only what external consumers (abtars, future CLIs) need.
 * Internal modules import directly from their source files.
 */

// ── Core ────────────────────────────────────────────────────────────────────

export type { IMemoryCore, IMemorySystem, IOperationalMemoryCore, OperationalMemoryApi } from "./imemory-system.js";
export { MemoryManager } from "./memory-manager.js";

// ── Config ──────────────────────────────────────────────────────────────────

export { loadMemoryConfig, MEMORY_CONFIG_DEFAULTS } from "./memory-config.js";
export type { MemoryConfig } from "./memory-config.js";
export { loadMemoryEnv } from "./mem-config-env.js";
export type { SearchMode, MemoryEnvConfig } from "./mem-config-env.js";

// ── Types ───────────────────────────────────────────────────────────────────

export type {
  MessageRecord,
  SearchResult,
  SearchOptions,
  CascadeDeletePrivateMessagesInputV1,
  CascadeDeleteResultV1,
  InstantStoreParams,
  InstantStoreResult,
  PrivateMemoryRefV1,
  PrivateMutationStatusV1,
  EffectivePrivateMutationContext,
  EditPrivateMemoryInputV1,
  ReclassifyPrivateMemoryInputV1,
  MergePrivateMemoriesInputV1,
  PrivateMutationSafety,
} from "./mem-types.js";

// ── Recall ──────────────────────────────────────────────────────────────────

export { detectCitations } from "./citation-detector.js";
export type { RecallMemoryRef } from "./citation-detector.js";

// ── Owned recall (#1928 M1: owned-v1 contract, C1/C2 packet) ───────────────

export { ownedRecall } from "./owned-recall.js";
export {
  OWNED_RECALL_CONTRACT,
  OWNED_RECALL_FEATURE,
  OWNED_RECALL_POLICY_VERSION,
  OWNED_INPUT_MAX_BYTES,
  OWNED_PACKET_MAX_BYTES,
  OWNED_CONTEXT_MAX_TURNS,
  OWNED_CONTEXT_MAX_BYTES,
  OWNED_PROFILES,
  OWNED_PROFILE_BOUNDS,
  isOwnedRecallProfile,
  isCompleteOwnedRef,
  ownedRefKey,
  validateOwnedRecallRequest,
  partitionOwnedContext,
  renderOwnedText,
} from "./owned-recall-contract.js";
export type {
  OwnedRecallProfile,
  OwnedRecallLayer,
  OwnedRecallStatus,
  OwnedProfileBounds,
  OwnedIdentity,
  OwnedContextSnapshot,
  OwnedFilters,
  OwnedCapacity,
  OwnedRecallRequest,
  OwnedRecallRef,
  OwnedPacketItem,
  OwnedRecallPacket,
} from "./owned-recall-contract.js";

// ── Retrieval projections (#1928 M2: registry, build/verify, status) ────

export {
  RECALL_PROJECTION_VERSION,
  getProjectionState,
  servingGeneration,
  inspectRecallProjection,
  verifyRecallProjection,
  buildRecallProjection,
  indexDurableDocument,
  indexEpisodeDocument,
  dropSourceDocuments,
  reconcileServingDocuments,
  invalidateRecallProjections,
  recallProjectionStatus,
  durableSourceVersion,
  episodeSourceVersion,
  evidenceMessageIds,
  backfillRecallVectors,
} from "./recall-projection-build.js";
export type {
  RecallProjectionStateName,
  RecallProjectionSnapshot,
  RecallProjectionInspection,
  RecallVerifyOutcome,
  RecallBuildOutcome,
  RecallVectorBackfillOutcome,
} from "./recall-projection-build.js";

// ── Owned retrieval pipeline (#1928 M3: indexed stages, fusion) ─────────

export { runOwnedPipeline, anchorHashOf, OwnedPipelineCancelled, OWNED_STAGE_BUDGETS } from "./owned-pipeline.js";
export type { OwnedPipelineRequest, OwnedPipelineItem, OwnedPipelineOutcome, OwnedStageBudgets } from "./owned-pipeline.js";
export { acquireEmbedPermit, resetEmbedGateForTests } from "./owned-embedding-gate.js";
export { searchOwnedSummaries } from "./owned-summaries.js";
export { issueContinuation, resumeContinuation, resetContinuationsForTests } from "./owned-continuation.js";

// ── Dream questions (#1515) ─────────────────────────────────────────────────

export { DreamQuestionStore } from "./dream-question-store.js";
export type {
  DreamQuestionStatus, DreamQuestionWireProjection, StoredDreamQuestionProjection,
  InsertCandidateInput, InsertCandidateResult, ListResult,
  DismissResult, OfferedDreamQuestion, AskedDreamQuestion, CloseAnsweredResult,
} from "./dream-question-store.js";

// ── Sleep (public entry points only) ────────────────────────────────────────

export { runSleepCycle, SleepInitError, essentialSleepSteps } from "./sleep/orchestrator.js";
export type { SleepCompletionRequest, SleepRuntime, SleepRunMode, SleepRunOptions, SleepTerminalStatus, SleepStepSummary, SleepRunResult, SleepEvent } from "./sleep/contracts.js";
export { type Level, parseLevel, DEFAULT_LEVEL } from "./sleep/levels.js";
export { hasSleepAuditToday } from "./sleep/trigger.js";
export { serveSleep } from "./sleep-service/serve-sleep.js";
export type {
  ServeSleepRequest, ServeSleepPromptResult, ServeSleepRunPrompt,
  ServeSleepProgress, ServeSleepOptions, ServeSleepHandle,
} from "./sleep-service/serve-sleep.js";

// Step manifest (for stepped card display) — additive exports from sleep-pipeline
export { loadSleepSteps } from "./sleep-pipeline.js";
export type { SleepStep } from "./sleep-pipeline.js";

// ── Session context ─────────────────────────────────────────────────────────

export { buildSessionStartContext } from "./session-context.js";
export { renderMemory } from "./memory-renderer.js";
export { buildStatusBlock } from "./status-block.js";
// #1869 — single composition owner for core knowledge across harnesses.
export { readCoreParts, suppressCoreParts, joinCoreParts, isMemoryTestMode, CORE_CLI_ORDER } from "./core-composition.js";
export type { CoreParts } from "./core-composition.js";

// ── Security ────────────────────────────────────────────────────────────────

export { scanForInjection } from "./injection-scanner.js";
export type { ScanResult, InjectionFlag } from "./injection-scanner.js";
export { redactSecrets, SECRET_PATTERNS } from "./redact-secrets.js";

// ── Utilities ───────────────────────────────────────────────────────────────

export { abmindHome } from "./mem-paths.js";
export { scoreFromTags, clampEmotionScore } from "./emotion-utils.js";

// ── Backend (standalone/CLI use) ────────────────────────────────────────────

export { createMemoryBackend, createEmbeddedMemoryBackend, createClientBackend, getMemoryClient, createLocalClient, closeClient, isClient, isManager } from "./backend-factory.js";
export type { MemoryClient } from "./backend-factory.js";
export { SqliteBackend } from "./sqlite-backend.js";
export type { MemoryBackend } from "./memory-backend.js";
export { PrivateMemoryMutationStore } from "./private-memory-mutation-store.js";

// ── Local endpoint and transport (#1380) ────────────────────────────────────

export { LocalEndpointServer } from "./local-endpoint-server.js";
export type { LocalEndpointServerConfig } from "./local-endpoint-server.js";
export { LocalTransport } from "./local-transport.js";
export { createFrameAccumulator, encodeFrame, decodeFrameHead, FrameCodecError, FRAME_HEADER_BYTES, FRAME_MAX_PAYLOAD_BYTES, REQUEST_TIMEOUT_MS } from "./abmind-frame-codec.js";
export type { FrameAccumulator } from "./abmind-frame-codec.js";
export { UnixPeerIdentityProvider, InjectablePeerIdentityProvider, getSocketPeerIdentity } from "./local-peer-identity.js";
export type { LocalPeerIdentity, LocalPeerIdentityProvider } from "./local-peer-identity.js";

// ── Abmind Service Protocol (#1379) ─────────────────────────────────────────

export { AbmindClient, AbmindClientError } from "./abmind-client.js";
export type { AbmindSystemApi, AbmindPrivateMemoryApi, AbmindOperatorApi, AbmindWikiApi } from "./abmind-client.js";
export type { DoctorCheckResult, DoctorRepairAction, DoctorRepairResult, DoctorStatus } from "./abmind-protocol.js";
export { AbmindService, AbmindRequestLedger } from "./abmind-service.js";
export type { AbmindServiceConfig, ReservationResult } from "./abmind-service.js";
export { EmbeddedTransport } from "./embedded-transport.js";
export { AbmindServiceHost, createEmbeddedAbmind } from "./abmind-service-host.js";
export type { AbmindOwnerConfig, AbmindServicePolicy, EmbeddedCaller, EmbeddedAbmind } from "./abmind-service-host.js";
export { canonicalDatabaseIdentity, createOwnerLease, createProcessIdentityProvider, LinuxProcessIdentity, MacOsProcessIdentity, InjectableProcessIdentity, cleanTombstones, getCanonicalLeaseDir, OwnerLeaseError } from "./abmind-owner-lease.js";
export type { OwnerLease, OwnerLeaseRecordV1, ProcessIdentityProvider, OwnerLeaseConfig } from "./abmind-owner-lease.js";
export type {
  AbmindRequestV1, AbmindResponseV1, AbmindErrorBodyV1, AbmindCurrentV1,
  AbmindErrorCodeV1, AbmindFailureActionV1, AbmindFailureStageV1,
  AbmindMethod, AbmindMethodMap, AbmindCapabilitiesV1,
  AbmindSystemHealthOutput, AbmindSystemStatusOutput, AbmindTransport,
  ServiceCallContext, CallerRole, DomainName, AuthenticatedBy, MethodEntry,
  RecordMessageInput, RecordMessageOutput,
  GetRecentConversationInput, GetRecentConversationOutput,
  GetRuntimeStatusInput, GetRuntimeStatusOutput,
  GetCoreKnowledgeInput, GetCoreKnowledgeOutput,
} from "./abmind-protocol.js";
export {
  ABMIND_PROTOCOL_VERSION, ABMIND_VERSION, METHOD_REGISTRY, CAS_WRITE_ENABLED, PRIVATE_MUTATION_CONTRACT,
  REQUEST_ID_MAX, IDEMPOTENCY_KEY_MAX, PRINCIPAL_ID_MAX,
  REQUEST_MAX_BYTES, RESPONSE_MAX_BYTES, canonicalPayloadHash,
  isMutatingMethod, isIdempotencyRequired, methodDomain, errorBodyV1, errorContract,
} from "./abmind-protocol.js";

// ── Backup ──────────────────────────────────────────────────────────────────

export { createBackup, restoreBackup, verifyBackupFile } from "./backup.js";
export type { BackupResult, RestoreResult } from "./backup.js";

// ── #1660 sealed secrets ────────────────────────────────────────────────────

export { SEALED_FORMAT_VERSION, createSealedProjection } from "./sealed-memory.js";
export type { SealedProjection } from "./sealed-memory.js";
export { findSealedSecrets, resolveSealedSecret } from "./sealed-secret-service.js";
export type {
  SealedSecretRefV1,
  FindSealedSecretsInput,
  ResolveSealedSecretInput,
  ResolveSealedSecretResult,
} from "./sealed-secret-service.js";

// Embedding health (used by abtars onboard)
export { checkEmbeddingHealth } from "./embedding-health.js";
export type { EmbeddingHealth } from "./embedding-health.js";

// ── Host Integration ────────────────────────────────────────────────────────

export type {
  ExecutionIdentity,
  HostLifecycleOptions,
  SleepMarkerRun,
  AmbientContextOption,
  StartSessionInput,
  StartSessionResult,
  SessionContextBlocks,
  SessionRefresh,
  TurnKind,
  TurnFacts,
  PrepareTurnInput,
  PrepareTurnResult,
  CompleteTurnInput,
  CompleteTurnResult,
  ExplicitStoreInput,
  HostDiagnostic,
  SessionPurpose,
  ToolSummary,
  ToolSummaryInput,
  ToolSummaryStatus,
  ObserveToolInput,
  ObserveToolResult,
  EndSessionInput,
  EndSessionResult,
} from "./host-integration/types.js";

export {
  validateIdentity, isValidIdentityField, canAutoWrite, buildProvenance, HostMemoryLifecycle, renderWakeUp,
  buildHostIdentity, hostOperationKey, ContextVersionHolder, AbmindConnection,
  HostSessionStateStore,
  HOST_SESSION_IDLE_MS, HOST_SESSION_MAX_SESSIONS, HOST_SESSION_MAX_EXECUTIONS,
  HOST_SESSION_MAX_SUMMARIES, HOST_SESSION_MAX_SUMMARY_BYTES,
  MEMORY_RECALL_TOOL, MEMORY_STORE_TOOL, MEMORY_CORRECT_TOOL, SECRET_FIND_TOOL,
  WIKI_DECLARE_TOOL, WIKI_READ_TOOL, WIKI_SEARCH_TOOL, WIKI_WRITE_TOOL,
  SHARED_TOOL_DEFINITIONS,
  handleMemoryRecallTool, handleMemoryStoreTool, handleMemoryCorrectTool, handleSecretFindTool,
  handleWikiDeclareTool, handleWikiReadTool, handleWikiSearchTool, handleWikiWriteTool,
  SecretHandleStore, resolveSealedSecretHandle, secretHandleEnvironmentVariable,
  SECRET_HANDLE_TTL_MS, SECRET_HANDLE_MAX,
} from "./host-integration/index.js";
export type {
  HostSessionStateOptions,
  HostIdentityInput, ConnectionLogger, ConnectionSnapshot, Connected, HostConnectionConfig,
  SharedToolDefinition, SharedToolName, SharedToolContext, SharedToolResult,
  SharedToolErrorCode, SecretHandleRef, SecretHandleOptions, SecretFindSuccess,
  ResolveSecretHandleResult,
} from "./host-integration/index.js";

// ── Topic wikis (#1972) ─────────────────────────────────────────────────────

export { WikiStore, readTopicMeta, listTopicMetas, readDeclaredTopicProfiles } from "./wiki/index.js";
export { resolveWikiTopic, searchWikiForRecall, recheckWikiArtifact } from "./wiki/index.js";
export type {
  WikiIdentity, WikiChange, WikiRemoval, WikiSourceInput, WikiLiveExchange,
  WikiDeclareInput, WikiDeclareResult, WikiReadInput, WikiReadResult,
  WikiSearchInput, WikiSearchMatch, WikiSearchResult, WikiCitation, WikiCitationStatus,
  WikiWriteInput, WikiWriteResult, WikiWriteStatus,
  WikiPendingInput, WikiPendingSummary, WikiPendingResult, WikiApproveInput,
  WikiTopicMeta, WikiLogRecord, WikiLiveFilingState, WikiSessionOffer,
  WikiSessionOfferTopic, WikiRecallItem, WikiRecallResult, WikiRecallQuery,
  DeclaredTopicProfile,
} from "./wiki/index.js";

// ── Pi extension (#1975) ─────────────────────────────────────────────────────

export { createAbmindPiExtension } from "../pi-extension/index.js";
export type {
  AbmindPiOptions,
  PiHostContextProvider,
  PiHostSessionContext,
  PiHostTurnContext,
  PiSleepEvent,
  PiSleepRunner,
} from "../pi-extension/types.js";

// ── Remote / Signed WSS (#1381) ──────────────────────────────────────────────

export {
  SignedWssTransport,
  type SignedWssTransportOptions,
  ABMIND_WSS_PROTOCOL_VERSION, ABMIND_WSS_DOMAIN_HELLO, ABMIND_WSS_DOMAIN_REQUEST,
  WSS_HELLO_CHALLENGE_BYTES, WSS_HELLO_EXPIRY_MS, WSS_PEER_ID_MAX,
  WSS_CONNECTION_ID_MAX, WSS_FRAME_ID_MAX, WSS_MAX_RAW_FRAME_BYTES,
  WSS_MAX_BODY_BYTES, WSS_NONCE_BYTES, WSS_TIMESTAMP_WINDOW_SEC,
  WSS_AUTH_RESPONSE_MAX_BYTES, WSS_MAX_INFLIGHT, WSS_MAX_QUEUED_WRITE_BYTES,
  WSS_HANDSHAKE_TIMEOUT_MS, WSS_REQUEST_TIMEOUT_MS, WSS_IDLE_TIMEOUT_MS,
  WSS_RECONNECT_BASE_MS, WSS_RECONNECT_MAX_MS, WSS_RECONNECT_MAX_ATTEMPTS,
  WSS_OUTBOX_MAX_ENTRIES, WSS_OUTBOX_MAX_ENTRY_BYTES, WSS_OUTBOX_MAX_FILE_BYTES,
  buildRequestCanonical, buildHelloCanonical,
  signHello, verifyHello, signRequest, verifyRequestSignature,
  generateSigningKey, deriveVerifyKey, verifyCertificatePin,
  NonceStore, RequestOutbox, RemoteAudit,
  loadEndpointConfig, loadEnrollments, loadGrants, loadGrantsWithDrops, loadClientProfiles,
  resolveRemoteContext, isMethodAllowed,
  makeDefaultGrant, DEFAULT_REMOTE_GRANT_METHODS,
  AUDIT_MAX_RECORD_BYTES, AUDIT_MAX_FILE_BYTES,
  type SignedHelloV1, type WssAuthFields,
  type SignedAbmindRequestFrameV1, type AbmindResponseFrameV1,
  type WssServerFrameV1, type WssClientFrameV1, type WssTransportCapabilities,
  type VerifyResult,
  type NonceClaimResult, type NonceClaimResultOk,
  type NonceClaimResultReplay, type NonceClaimResultStoreError,
  type OutboxEntryV2, type OutboxFile, type TerminalUnknownRecord,
  type RemoteEndpointConfig, type RemoteEnrollmentV1,
  type RemoteGrantV1, type RemoteClientProfileV1, type RemoteConfig, type GrantDrop,
  type RemoteAuditRecordV1,
  type AbmindRouteState, type AbmindRouteReasonCode,
  type AbmindRouteSnapshotV1, type AbmindDeliveryState,
  type RetryFailureClass,
  ABMIND_ROUTE_CONFORMANCE_V1,
  ROUTE_RETRY_MAX_ATTEMPTS, ROUTE_RETRY_DEADLINE_MS,
  ROUTE_RETRY_BASE_MS, ROUTE_RETRY_MAX_MS, ROUTE_RETRY_JITTER_MS,
  ROUTE_TERMINAL_UNKNOWN_MAX_ENTRIES, ROUTE_TERMINAL_UNKNOWN_RETENTION_MS,
  ROUTE_METHOD_MAX_BYTES,
  type RouteControllerSigning, type RouteControllerCallbacks,
  type RouteControllerOptions,
} from "./remote/index.js";

// Crypto (secret vault)
export { encrypt, decrypt, hasKey, loadKey, getSecretsKey, getBackupKey, deriveKey, deriveFromPassphrase, writeKeyVerify, validateKey, loadKeyFromFile, _resetKeyCache } from "./crypto.js";

export { readFromKeyring, writeToKeyring } from "./keyring.js";
export { metaGet, metaGetInt, metaSet, metaIncrement } from "./meta-store.js";

// ── Operational Memory (#1371, #1372) ─────────────────────────────────────

export type {
  OperationalDraft,
  OperationalMemoryProjection,
  OperationalMemoryVersion,
  OperationalRecallHit,
  OperationalWriteResult,
  OperationalResult,
  Page,
  PageRequest,
  DraftListQuery,
  OperationalRecallQuery,
  SubmitOperationalDraftInput,
  CreateDraftInput,
  PromoteDraftInput,
  RejectDraftInput,
  ReviseOperationalMemoryInput,
  RetireOperationalMemoryInput,
  ScopeLevel,
  DraftStatus,
  MemoryStatus,
  EvidenceEntry,
  ProvenanceMap,
  NormalizedScope,
  OperationalScope,
} from "./operational-memory-types.js";
export {
  computeContentHash,
  normalizeScope,
  getScopeValue,
  validateCreateDraftInput,
  validatePromoteDraftInput,
  validateRejectDraftInput,
  validateReviseInput,
  validateRetireInput,
  ValidationError,
  ID_MAX,
  ACTOR_SOURCE_MAX,
  SCOPE_VALUE_MAX,
  LESSON_MAX,
  CONTENT_MAX,
  REASON_MAX,
  QUERY_MAX,
  PAGE_LIMIT_DEFAULT,
  PAGE_LIMIT_MAX,
  CURSOR_MAX,
  PAGE_SERIALIZED_MAX,
  RECALL_SCAN_CHUNK,
  RECALL_EXAMINE_MAX,
} from "./operational-memory-types.js";
