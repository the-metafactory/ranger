import { z } from "zod";

export const OpenAIProjectIdSchema = z.string().min(6).max(256).regex(/^proj_[a-zA-Z0-9_-]+$/);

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
