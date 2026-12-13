import { createHash } from "node:crypto";
import { z } from "zod";
import { estimates, handoffPreview, parsePlan, previewPlan } from "./plan-preview.ts";
import { isGithubRepo, parseForgeRef, qualifiedRepo } from "./forge-ref.ts";
import { readRequest } from "./request-stdin.ts";

const time = z.number().int().nonnegative().safe();
const workId = z.string().regex(/^[a-f0-9]{64}$/);
const approval = z.string().uuid().toLowerCase().refine(id => /[1-8]/.test(id[14]) && /[89ab]/.test(id[19]));
const entry = z.object({
 startAt: time, endAt: time, priority: z.boolean(), approvalId: approval,
 preview: handoffPreview, workIds: z.array(workId).min(1),
}).strict();
const estimate = z.object({
 workId, estimated: estimates, urgent: z.boolean(), protectedExceptionId: approval.optional(),
}).strict();
const envelope = z.object({
 version: z.literal(1), approved: z.literal(true),
 handoff: z.object({
  version: z.literal(1), observedAt: time, expiresAt: time, currency: z.string().regex(/^[A-Z]{3}$/),
  entries: z.array(entry).min(1).max(384),
 }).strict(),
 estimates: z.array(estimate).min(1),
}).strict();

type Row = z.infer<typeof entry>;
type Estimate = z.infer<typeof estimate>;

export function digest(value: string | Buffer) {
 return createHash("sha256").update(value).digest("hex");
}

function unique(values: string[]) {
 return new Set(values).size === values.length;
}

export function validatedPlan(input: unknown) {
 const { handoff, estimates } = envelope.parse(input);
 const { observedAt, expiresAt, entries } = handoff;
 const { approvalId, preview: { policyId } } = entries[0];
 const projects = new Map<string, string>();
 const priorities = new Set<string>();
 const periods = new Set<string>();
 const membership = new Map<string, Row[]>();
 if (expiresAt <= observedAt || expiresAt - observedAt > 60_000) throw Error("invalid window");
 for (const row of entries) {
  const { projectId, periodId } = row.preview;
  const key = JSON.stringify([projectId, periodId]);
  const members = [...row.workIds].sort().join(",");
  if (row.approvalId !== approvalId || row.preview.policyId !== policyId ||
      row.startAt !== observedAt || row.endAt !== expiresAt || periods.has(key) ||
      !unique(row.workIds) || (projects.get(projectId) ?? members) !== members ||
      (row.priority && priorities.has(projectId))) throw Error("ambiguous scope");
  projects.set(projectId, members);
  periods.add(key);
  if (row.priority) priorities.add(projectId);
  for (const id of row.workIds) {
   const rows = membership.get(id) ?? [];
   rows.push(row);
   membership.set(id, rows);
  }
 }
 if (projects.size !== priorities.size) throw Error("missing priority");
 const byWork = new Map<string, Estimate>();
 const exceptions = new Set([approvalId]);
 for (const item of estimates) {
  const exception = item.protectedExceptionId;
  if (byWork.has(item.workId) || !membership.has(item.workId) ||
      (exception && (!item.urgent || exceptions.has(exception)))) throw Error("ambiguous estimate");
  if (exception) exceptions.add(exception);
  byWork.set(item.workId, item);
 }
 return { observedAt, expiresAt, approvalId, byWork, membership };
}

type Plan = ReturnType<typeof validatedPlan>;
const weights = { "raise-priority": 1, maintain: 0, "lower-priority": -1, review: -2, defer: -2, "seek-approval": -2 };

function assessment(row: Row, item: Estimate) {
 const { measure, ...preview } = row.preview;
 const budget = (key: keyof Estimate["estimated"]) => ({ ...preview.budgets[key], estimated: item.estimated[key] });
 const noDemand = item.estimated.humanMinutes === 0 && item.estimated.attentionMinutes === 0;
 const exception = preview.protectedTime && !noDemand && item.protectedExceptionId;
 const result = previewPlan({
  ...preview, protectedTime: preview.protectedTime && !exception, urgent: item.urgent,
  budgets: {
   humanMinutes: budget("humanMinutes"), agentMinutes: budget("agentMinutes"),
   attentionMinutes: budget("attentionMinutes"), costMinor: budget("costMinor"),
  },
 }, measure);
 const weight = weights[result.recommendation];
 const reasons = [...result.reasons];
 if (noDemand) reasons.push("zero-human-and-attention");
 if (exception) reasons.push("protected-exception");
 return { weight, reasons, priority: row.priority };
}

export function decision(plan: Plan | null, repo: string, id: string, now: number, consumed = false) {
 const hold = (reason: string) => ({ weight: -2, reasons: [reason] });
 if (!plan || !isGithubRepo(repo)) return hold("unavailable");
 if (!Number.isSafeInteger(now) || now < plan.observedAt || now >= plan.expiresAt) return hold("outside-window");
 if (consumed) return hold("already-reserved");
 const key = digest(JSON.stringify([qualifiedRepo(parseForgeRef(repo)), id]));
 const estimate = plan.byWork.get(key);
 const rows = plan.membership.get(key);
 if (!rows || !estimate) return hold("missing-evidence");
 const evidence = rows.map(row => assessment(row, estimate));
 const weight = Math.min(...evidence.filter(row => row.priority || row.weight === -2).map(row => row.weight));
 return { weight, reasons: [...new Set(evidence.flatMap(row => row.reasons))] };
}

export function rank<T extends { id: string }>(nodes: T[], evaluate: (id: string) => ReturnType<typeof decision>) {
 const records = nodes.map((node, index) => ({ node, before: index, ...evaluate(node.id) }));
 const allowed = records.filter(r => r.weight > -2).sort((a, b) => b.weight - a.weight);
 const positions = new Map(allowed.map((record, index) => [record, index]));
 return {
  ordered: allowed.map(record => record.node),
  trail: records.map(record => ({ id: record.node.id, before: record.before, after: positions.get(record) ?? null,
   weight: record.weight, reasons: record.reasons })),
 };
}

const dryRun = z.object({
 version: z.literal(1), repo: z.string().refine(isGithubRepo), at: time, plan: envelope.nullable(),
 candidates: z.array(z.string().regex(/^[1-9]\d*$/)).refine(unique),
}).strict();

export async function runSchedulePreview() {
 try {
  const input = dryRun.parse(await readRequest(parsePlan));
  const plan = input.plan && validatedPlan(input.plan);
  const { ordered, trail } = rank(input.candidates.map(id => ({ id })), id =>
   plan ? decision(plan, input.repo, id, input.at) : { weight: 0, reasons: ["disabled"] });
  process.stdout.write(JSON.stringify({ version: 1, kind: "preview", ordered: ordered.map(n => n.id), trail }) + "\n");
 } catch {
  process.stdout.write('{"version":1,"kind":"unavailable","reason":"invalid-request"}\n');
  process.exitCode = 2;
 }
}
