import { parseDocument } from "yaml";
import { z } from "zod";
import { readRequest } from "./request-stdin.ts";

const quantity = z.number().int().min(0).max(Math.floor(Number.MAX_SAFE_INTEGER / 2));
const limit = { used: quantity.nullable(), soft: quantity, hard: quantity };
const ordered = (b: { soft: number; hard: number }) => b.soft <= b.hard;
const budget = z.object({ ...limit, estimated: quantity.nullable() }).strict().refine(ordered);
function fields<T extends z.ZodTypeAny>(schema: T) {
 return { humanMinutes: schema, agentMinutes: schema, costMinor: schema, attentionMinutes: schema };
}
const dimensions = fields(budget);
const measure = z.object({ ...dimensions, outcomes: quantity }).keyof();
type Dimension = keyof typeof dimensions;
const share = z.number().int().min(0).max(10_000).nullable();
const identifier = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/u);
const request = z.object({
 version: z.literal(1),
 projectId: z.string().regex(/^P[A-Za-z0-9_-]{1,127}$/u),
 periodId: identifier,
 policyId: identifier,
 protectedTime: z.boolean(),
 urgent: z.boolean(),
 targetBps: share,
 actualBps: share,
 budgets: z.object(dimensions).strict(),
}).strict();

export const handoffPreview = request.omit({ urgent: true }).extend({
 measure, targetBps: share.unwrap(),
 budgets: z.object(fields(z.object(limit).strict().refine(ordered))).strict(),
}).refine(row => {
 if (row.measure === "outcomes" || row.actualBps === null) return true;
 const used = row.budgets[row.measure].used;
 return used !== null && (used > 0 || row.actualBps === 0);
});
export const estimates = z.object(fields(quantity.nullable())).strict();

type LimitState = "within" | "soft" | "hard" | "unknown";
function isHumanDimension(dimension: Dimension): boolean {
 return dimension === "humanMinutes" || dimension === "attentionMinutes";
}

function assess(dimension: Dimension, values: z.infer<typeof budget>) {
 const { used, estimated, soft, hard } = values;
 const projected = used === null || estimated === null ? null : used + estimated;
 const noDemand = isHumanDimension(dimension) && estimated === 0;
 let state: LimitState;
 if ((projected ?? used ?? estimated ?? 0) >= hard) state = "hard";
 else if (projected === null) state = "unknown";
 else if (projected >= soft) state = "soft";
 else state = "within";
 return { dimension, ...values, projected, state, noDemand };
}

function recommendation(states: LimitState[], drift: number | null, protectedDemand: boolean, urgent: boolean): "raise-priority" | "lower-priority" | "maintain" | "review" | "defer" | "seek-approval" {
 if (protectedDemand || states.includes("hard")) return urgent ? "seek-approval" : "defer";
 if (states.includes("unknown") || drift === null) return "review";
 if (states.includes("soft") || drift > 0) return "lower-priority";
 return drift < 0 ? "raise-priority" : "maintain";
}

export function previewPlan(input: unknown, shareMeasure?: z.infer<typeof measure>) {
 const { budgets, actualBps, targetBps, protectedTime, urgent, ...identity } = request.parse(input);
 const driftBps = actualBps === null || targetBps === null ? null : actualBps - targetBps;
 const assessments = (Object.keys(dimensions) as Dimension[]).map(key => assess(key, budgets[key]));
 const protectedDemand = protectedTime && assessments.some(a => isHumanDimension(a.dimension) && !a.noDemand);
 const states: LimitState[] = [];
 const reasons: string[] = [];
 for (const { dimension, state, noDemand } of assessments) {
  if (noDemand) continue;
  states.push(state);
  if (state !== "within") reasons.push(`${dimension}:${state}`);
 }
 if (protectedDemand) reasons.push("protected-time");
 const relation = driftBps === null ? "unknown-share" : driftBps > 0 ? "above-target" : driftBps < 0 ? "below-target" : "on-target";
 reasons.push(shareMeasure ? `${shareMeasure}:${relation}` : relation);
 return {
  ...identity, kind: "preview" as const, actualBps, targetBps, driftBps, protectedTime, urgent, assessments,
  recommendation: recommendation(states, driftBps, protectedDemand, urgent), reasons,
 };
}

function wholeNumbers(_key: string, value: unknown, context?: { source?: string }): unknown {
 if (typeof value === "number" && context?.source !== String(value)) throw new Error("Expected a decimal integer");
 return value;
}

export function parsePlan(text: string): unknown {
 const input: unknown = JSON.parse(text, wholeNumbers);
 const document = parseDocument(text, { schema: "json", uniqueKeys: true, prettyErrors: false });
 if (document.errors.length) throw new Error("Expected unique JSON object keys");
 return input;
}

export async function runPlanPreview(): Promise<void> {
 let result;
 try {
  result = previewPlan(await readRequest(parsePlan));
 } catch {
  process.stdout.write('{"version":1,"kind":"unavailable","reason":"invalid-request"}\n');
  process.exitCode = 2;
  return;
 }
 process.stdout.write(`${JSON.stringify(result)}\n`);
}
