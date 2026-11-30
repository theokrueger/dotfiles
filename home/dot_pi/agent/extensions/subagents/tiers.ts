/**
 * Model tiers.
 *
 * An agent names a tier (`cheap`, `standard`, `deep`) instead of a model, and
 * the tier decides which model its child process runs on. One mapping therefore
 * moves every agent on that tier, which is why it lives in one JSON file and not
 * in eight markdown files. Precedence per dispatch is:
 *
 *   agent's `model:` frontmatter → its tier's model → the session's model
 *
 * A tier with no model configured inherits, so the extension changes nothing
 * until models are chosen with `/subagent select`.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const TIERS = ["cheap", "standard", "deep"] as const;
export type Tier = (typeof TIERS)[number];
/** Configured models, by tier. A missing tier inherits the session's model. */
export type TierModels = Partial<Record<Tier, string>>;

/** Where a dispatch's model came from, for `/subagent status`. */
export type ModelSource = "agent" | "tier" | "session";

const FILE = "subagent-tiers.json";

/** `provider/model`, the form `--model` and the model pickers both use. */
export const modelId = (model: { provider: string; id: string }): string =>
  `${model.provider}/${model.id}`;

/** A tier name, case-insensitively, or undefined for anything else. */
export function parseTier(value: unknown): Tier | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.trim().toLowerCase();
  return (TIERS as readonly string[]).includes(name) ? (name as Tier) : undefined;
}

export const isTier = (value: string): value is Tier => parseTier(value) !== undefined;

function file(): string {
  return path.join(getAgentDir(), FILE);
}

/** Read on demand, so `/subagent select` takes effect on the next dispatch. */
export function loadTiers(): TierModels {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file(), "utf8"));
  } catch {
    // Missing or malformed: every tier inherits rather than failing a dispatch.
    return {};
  }
  if (typeof raw !== "object" || raw === null) return {};

  const tiers: TierModels = {};
  for (const tier of TIERS) {
    const model = (raw as Record<string, unknown>)[tier];
    if (typeof model === "string" && model.trim()) tiers[tier] = model.trim();
  }
  return tiers;
}

export function saveTiers(tiers: TierModels): void {
  const target = file();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  // Write then rename: a half-written file would read back as "all inherit".
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(tiers, null, 2)}\n`);
  fs.renameSync(tmp, target);
}

export interface ModelChoice {
  /** Model the child runs on; undefined means the session's own model. */
  model?: string;
  source: ModelSource;
}

/** Apply the precedence above; `sessionModel` is the fallback, not a pin. */
export function resolveModel(
  agent: { model?: string; tier?: Tier },
  tiers: TierModels,
  sessionModel: string | undefined,
): ModelChoice {
  const pinned = agent.model?.trim();
  if (pinned) return { model: pinned, source: "agent" };

  const tiered = agent.tier ? tiers[agent.tier] : undefined;
  if (tiered) return { model: tiered, source: "tier" };

  return { model: sessionModel, source: "session" };
}
