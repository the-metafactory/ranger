import { z } from "zod";
import type { RangerConfig } from "../config.ts";
import { codexModelArgs } from "../substrate.ts";
import { bridgeModelBaseUrl } from "./worker-egress.ts";
import { OpenAIProjectIdSchema } from "./worker-contract.ts";

export const CODEX_BRIDGE_ENV_KEY = "RANGER_CODEX_BRIDGE_KEY";
export const CODEX_BRIDGE_PLACEHOLDER = "ranger-bridge-placeholder";

export const CodexProjectBudgetSchema = z.object({
 projectId: OpenAIProjectIdSchema,
 hardLimitEnforced: z.boolean(),
 limitUsd: z.number().finite().nonnegative(),
 spentUsd: z.number().finite().nonnegative(),
 readAt: z.number().int().nonnegative().safe(),
 periodStart: z.number().int().nonnegative().safe(),
 resetsAt: z.number().int().nonnegative().safe(),
}).strict();
export type CodexProjectBudget = z.infer<typeof CodexProjectBudgetSchema>;

export type CodexContainerEligibility =
 | { kind: "eligible"; projectId: string; remainingUsd: number; resetsAt: number }
 | { kind: "ineligible"; reason: "unavailable" | "project" | "unenforced" | "stale" | "period" | "exhausted" };

export type CodexEligible = Extract<CodexContainerEligibility, { kind: "eligible" }>;
export type CodexIneligible = Extract<CodexContainerEligibility, { kind: "ineligible" }>;
export type ContainerCodexPrepared = CodexIneligible | {
 kind: "ready";
 eligibility: CodexEligible;
 command: string[];
 env: Record<string, string>;
};

export function codexContainerEligibility(input: unknown, options: { projectId: string; now: number; maxAgeMs: number }): CodexContainerEligibility {
 const projectId = OpenAIProjectIdSchema.parse(options.projectId);
 const now = z.number().int().nonnegative().safe().parse(options.now);
 const maxAgeMs = z.number().int().positive().safe().parse(options.maxAgeMs);
 const parsed = CodexProjectBudgetSchema.safeParse(input);
 if (!parsed.success) return { kind: "ineligible", reason: "unavailable" };
 const budget = parsed.data;
 if (budget.projectId !== projectId) return { kind: "ineligible", reason: "project" };
 if (!budget.hardLimitEnforced) return { kind: "ineligible", reason: "unenforced" };
 if (budget.readAt > now || now - budget.readAt >= maxAgeMs) return { kind: "ineligible", reason: "stale" };
 if (budget.periodStart > budget.readAt || budget.resetsAt <= now || budget.periodStart >= budget.resetsAt) return { kind: "ineligible", reason: "period" };
 if (budget.spentUsd >= budget.limitUsd) return { kind: "ineligible", reason: "exhausted" };
 return { kind: "eligible", projectId, remainingUsd: budget.limitUsd - budget.spentUsd, resetsAt: budget.resetsAt };
}

export function containerCodexCommandFor(config: Pick<RangerConfig, "substrates">, bridgePort: number): string[] {
 const baseUrl = `${bridgeModelBaseUrl(bridgePort)}/v1`;
 return [
  "codex", "exec", "--sandbox", "danger-full-access", "-c", 'approval_policy="never"',
  "-c", 'model_provider="ranger_bridge"',
  "-c", `model_providers.ranger_bridge={ name = "Ranger bridge", base_url = "${baseUrl}", wire_api = "responses", env_key = "${CODEX_BRIDGE_ENV_KEY}", requires_openai_auth = false }`,
  ...codexModelArgs(config),
 ];
}

export function containerCodexEnv(): Record<string, string> {
 return {
  HOME: "/tmp",
  CODEX_HOME: "/work/.codex",
  PATH: "/usr/local/bin:/usr/bin:/bin",
  [CODEX_BRIDGE_ENV_KEY]: CODEX_BRIDGE_PLACEHOLDER,
 };
}

export async function prepareContainerCodexWorker(options: {
 config: Pick<RangerConfig, "substrates">;
 projectId: string;
 bridgePort: number;
 readBudget: () => Promise<unknown>;
 maxAgeMs: number;
 now?: number | (() => number);
}): Promise<ContainerCodexPrepared> {
 let budget: unknown;
 try {
  budget = await options.readBudget();
 } catch {
  return { kind: "ineligible", reason: "unavailable" };
 }
 const eligibility = codexContainerEligibility(budget, {
  projectId: options.projectId,
  now: typeof options.now === "function" ? options.now() : options.now ?? Date.now(),
  maxAgeMs: options.maxAgeMs,
 });
 if (eligibility.kind === "ineligible") return eligibility;
 return { kind: "ready", eligibility, command: containerCodexCommandFor(options.config, options.bridgePort), env: containerCodexEnv() };
}
