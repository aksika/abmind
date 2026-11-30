/**
 * identity-block.ts — #1965 bounded speaker identity for sleep extraction and
 * question steps. The assistant display name comes from the installation
 * manifest (agentName); the owner principal comes from the run.
 */

import { join } from "node:path";
import { getAbmindEnv } from "../env-schema.js";
import { readManifest } from "../deploy-lib/manifest.js";

/** Hard bound shared by steps 04 and 05. */
export const IDENTITY_BLOCK_MAX_CHARS = 200;

export function renderIdentityBlock(principal: string, agentName?: string | null): string {
  const name = typeof agentName === "string" ? agentName.trim() : "";
  const raw = name.length > 0
    ? `Assistant: ${name} | Owner: ${principal}`
    : `Owner: ${principal}`;
  return raw.slice(0, IDENTITY_BLOCK_MAX_CHARS);
}

export async function loadIdentityBlock(principal: string): Promise<string> {
  const manifest = await readManifest(join(getAbmindEnv().abmindHome, "manifest.json"));
  return renderIdentityBlock(principal, manifest?.agentName);
}
