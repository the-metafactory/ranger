import { expect, test } from "bun:test";
import { decision, rank, validatedPlan } from "../src/planning.ts";
import { fixture, at, repo } from "./planning-fixture.ts";
import { cliPath, testCliEnv } from "./support.ts";

function evaluate(input: ReturnType<typeof fixture>, id = "11", time = at) {
 return decision(validatedPlan(input), repo, id, time);
}

const candidates = ["10", "11", "12"];
const trail = [
 { id: "10", before: 0, after: 1, weight: -1, reasons: ["costMinor:soft", "humanMinutes:below-target"] },
 { id: "11", before: 1, after: 0, weight: 1, reasons: ["humanMinutes:below-target"] },
 { id: "12", before: 2, after: null, weight: -2, reasons: ["costMinor:hard", "humanMinutes:below-target"] },
];

test("rank is stable, reversible and preserves source order when targets tie", () => {
 const plan = validatedPlan(fixture());
 const nodes = candidates.map(id => ({ id }));
 const result = rank(nodes, id => decision(plan, repo, id, at));
 expect(result.trail).toEqual(trail);
 expect(result.ordered).toEqual([nodes[1], nodes[0]]);
 expect(nodes.map(n => n.id)).toEqual(candidates);
 expect(rank(nodes, () => decision(plan, repo, "10", at)).ordered).toEqual(nodes);
});

test("all ancestor constraints apply, only deepest period contributes debt relief", () => {
 const input = fixture();
 const row = structuredClone(input.handoff.entries[0]);
 input.handoff.entries.push(row);
 row.priority = false;
 row.preview.periodId = "year";
 row.preview.actualBps = 6000;
 expect(evaluate(input).weight).toBe(1);
 row.preview.budgets.agentMinutes.used = 90;
 expect(evaluate(input).weight).toBe(-2);
 row.preview.budgets.agentMinutes.used = null;
 expect(evaluate(input).weight).toBe(-2);
 row.preview.budgets.agentMinutes.used = 0;
 row.preview.actualBps = null;
 expect(evaluate(input).weight).toBe(-2);
 row.preview.actualBps = 6000;
 row.preview.protectedTime = true;
 expect(evaluate(input).weight).toBe(-2);
 row.preview.protectedTime = false;
 row.preview.projectId = "Pother";
 row.priority = true;
 expect(evaluate(input).weight).toBe(-1);
});

test("protected exception is per-work, urgent, and cannot clear cost limits", () => {
 const input = fixture();
 input.handoff.entries[0].preview.protectedTime = true;
 input.estimates[1].urgent = true;
 expect(evaluate(input).weight).toBe(-2);
 input.estimates[1].protectedExceptionId = "91111111-2222-4333-8444-555555555555";
 expect(evaluate(input)).toEqual({ weight: 1, reasons: ["humanMinutes:below-target", "protected-exception"] });
 expect(evaluate(input, "10").weight).toBe(-2);
 input.estimates[1].estimated.costMinor = 50;
 expect(evaluate(input).weight).toBe(-2);
 input.estimates[1].estimated.costMinor = null;
 expect(evaluate(input).weight).toBe(-2);
 input.estimates[1].urgent = false;
 expect(() => validatedPlan(input)).toThrow();
});

test("no human demand can proceed during protected time while over human budget", () => {
 const input = fixture();
 const preview = input.handoff.entries[0].preview;
 preview.protectedTime = true;
 preview.budgets.humanMinutes.used = 120;
 input.estimates[1].estimated.humanMinutes = 0;
 expect(evaluate(input).weight).toBe(-2);
 input.estimates[1].estimated.attentionMinutes = 0;
 expect(evaluate(input).weight).toBe(1);
});

test("unknown, expired, replayed or unmatched evidence always holds", () => {
 const input = fixture();
 expect(evaluate(input, "11", at - 1).weight).toBe(-2);
 expect(evaluate(input, "11", at + 60_000).weight).toBe(-2);
 expect(evaluate(input, "123").weight).toBe(-2);
 expect(decision(validatedPlan(input), "acme/different", "11", at).weight).toBe(-2);
 expect(decision(validatedPlan(input), repo, "11", at, true).weight).toBe(-2);
 expect(decision(null, repo, "11", at).weight).toBe(-2);
 input.estimates.splice(1, 1);
 expect(evaluate(input).weight).toBe(-2);
});

test("reject ambiguity, unapproved plans and inconsistent windows", () => {
 for (const change of [
  (p: ReturnType<typeof fixture>) => p.approved = false,
  (p: ReturnType<typeof fixture>) => p.estimates.push(p.estimates[0]),
  (p: ReturnType<typeof fixture>) => p.handoff.entries.push(p.handoff.entries[0]),
  (p: ReturnType<typeof fixture>) => p.handoff.entries[0].priority = false,
  (p: ReturnType<typeof fixture>) => p.handoff.entries[0].startAt++,
  (p: ReturnType<typeof fixture>) => p.handoff.expiresAt++,
  (p: ReturnType<typeof fixture>) => p.handoff.entries[0].preview.budgets.costMinor.soft = 101,
 ]) {
  const input = fixture();
  change(input);
  expect(() => validatedPlan(input)).toThrow();
 }
});

async function run(plan: unknown, time = at) {
 const child = Bun.spawn([process.execPath, cliPath, "preview-schedule"], {
  env: testCliEnv({ HOME: "/dev/null", PATH: "", RANGER_CONFIG: "/dev/null/missing.yaml" }),
  stdin: new TextEncoder().encode(JSON.stringify({ version: 1, repo, candidates, plan, at: time })), stdout: "pipe", stderr: "pipe",
 });
 const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
 expect(stderr).toBe("");
 return { ...JSON.parse(stdout), code };
}

test("synthetic dry run without operator settings or provider executables", async () => {
 expect(await run(null)).toMatchObject({ code: 0, ordered: candidates });
 expect(await run(fixture())).toEqual({ version: 1, code: 0, kind: "preview", ordered: ["11", "10"], trail });
 expect(await run(fixture(), at + 60_000)).toMatchObject({ code: 0, ordered: [] });
 expect(await run({ secret: "private" })).toEqual({ version: 1, kind: "unavailable", reason: "invalid-request", code: 2 });
});

test("every approved measure names the share behind a priority decision", () => {
 for (const measure of ["humanMinutes", "agentMinutes", "costMinor", "attentionMinutes", "outcomes"]) {
  const input = fixture();
  const row = input.handoff.entries[0];
  row.preview.measure = measure;
  expect(evaluate(input)).toEqual({ weight: 1, reasons: [measure + ":below-target"] });
  row.preview.actualBps = null;
  expect(evaluate(input)).toEqual({ weight: -2, reasons: [measure + ":unknown-share"] });
 }
});

test("different measures on daily and annual rows stay separate", () => {
 const input = fixture();
 const parent = structuredClone(input.handoff.entries[0]);
 parent.priority = false;
 parent.preview.periodId = "year";
 parent.preview.measure = "outcomes";
 parent.preview.actualBps = 5500;
 input.handoff.entries.push(parent);
 expect(evaluate(input)).toEqual({ weight: 1, reasons: ["humanMinutes:below-target", "outcomes:above-target"] });
 parent.preview.budgets.costMinor.used = 99;
 expect(evaluate(input).weight).toBe(-2);
});

test("a missing, unknown or contradictory measure cannot grant a claim", () => {
 for (const measure of [undefined, "agentHours", "costMinor", "attentionMinutes"]) {
  const input = fixture();
  const preview = input.handoff.entries[0].preview;
  Object.assign(preview, { measure });
  preview.budgets.costMinor.used = null;
  preview.budgets.attentionMinutes.used = 0;
  expect(() => validatedPlan(input)).toThrow();
 }
 const input = fixture();
 const duplicate = structuredClone(input.handoff.entries[0]);
 duplicate.preview.measure = "outcomes";
 input.handoff.entries.push(duplicate);
 expect(() => validatedPlan(input)).toThrow();
});

test("periods compare membership as sets without reordering the supplied evidence", () => {
 const input = fixture();
 const annual = structuredClone(input.handoff.entries[0]);
 annual.priority = false;
 annual.preview.periodId = "annual";
 annual.workIds.reverse();
 input.handoff.entries.push(annual);
 const original = [...annual.workIds];
 expect(evaluate(input).weight).toBe(1);
 expect(annual.workIds).toEqual(original);
 annual.workIds.pop();
 expect(() => validatedPlan(input)).toThrow("ambiguous scope");
});
