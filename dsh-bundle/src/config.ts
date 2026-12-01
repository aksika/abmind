/**
 * Bundle configuration. Everything here is operator policy; memory behavior
 * stays in abmind behind the lifecycle entry points.
 */

import z from "@deepseek-ai/schemastery";

type Purpose = "conversation" | "work";

export interface Config {
  /** The single abmind principal this dsh instance acts for. */
  principalId: string;
  /** Default session purpose. IM direct chats are conversation and other
   * sessions are work; this overrides both. */
  purpose?: Purpose;
  /** Per agent-preset purpose overrides, keyed by preset id. */
  purposeByPreset?: Record<string, Purpose>;
  /** Per working-directory purpose overrides, keyed by absolute directory. */
  purposeByWorkspace?: Record<string, Purpose>;
  /** Named SignedWssTransport profile; absent uses the local socket. */
  clientProfile?: string;
  /** Provider/model used for sleep maintenance turns. Both are required for
   * sleep service; without them sleep stays unserved. */
  maintenanceProvider?: string;
  maintenanceModel?: string;
  /** Override the abmind memory directory used to locate `daily/`, for a
   * daemon with its own ABMIND_HOME. Absent uses abmind's loadMemoryConfig(). */
  memoryDir?: string;
  /** Bound for one abmind RPC before the bundle treats the daemon as
   * unavailable for that call. */
  rpcTimeoutMs?: number;
  /** Session-start block budget handed to abmind. */
  sessionContextMaxChars?: number;
}

/** Config after defaults; every module reads this shape. */
export type ResolvedConfig = Config & {
  readonly rpcTimeoutMs: number;
  readonly sessionContextMaxChars: number;
};

const DEFAULT_RPC_TIMEOUT_MS = 10_000;
const DEFAULT_SESSION_CONTEXT_MAX_CHARS = 60_000;

const purpose = z.union(["conversation", "work"] as const);

export const Config: z<Config> = z.object({
  principalId: z.string().min(1).required(),
  purpose,
  purposeByPreset: z.dict(purpose),
  purposeByWorkspace: z.dict(purpose),
  clientProfile: z.string(),
  maintenanceProvider: z.string(),
  maintenanceModel: z.string(),
  memoryDir: z.string(),
  rpcTimeoutMs: z.number().min(1).default(DEFAULT_RPC_TIMEOUT_MS),
  sessionContextMaxChars: z.number().min(1).default(DEFAULT_SESSION_CONTEXT_MAX_CHARS),
});

export function resolveConfig(config: Config): ResolvedConfig {
  return {
    ...config,
    rpcTimeoutMs: config.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS,
    sessionContextMaxChars: config.sessionContextMaxChars ?? DEFAULT_SESSION_CONTEXT_MAX_CHARS,
  };
}
