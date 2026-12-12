import { expect, test } from "bun:test";
import { cliPath, testCliEnv } from "./support.ts";
import { previewPlan } from "../src/plan-preview.ts";

const budget = { used: 20, estimated: 5, soft: 80, hard: 100 };
const budgets = { humanMinutes: budget, agentMinutes: budget, costMinor: budget, attentionMinutes: budget };
const request = {
 version: 1, projectId: "Pdemo", periodId: "2026-W04", policyId: "sample-1",
 protectedTime: false, urgent: false, targetBps: 4000, actualBps: 3000, budgets,
};

test("an allocation gap changes priority, with the signed drift and complete policy evidence", () => {
 const under = previewPlan(request);
 expect(under).toMatchObject({ kind: "preview", version: 1, recommendation: "raise-priority", driftBps: -1000,
  projectId: "Pdemo", periodId: "2026-W04", policyId: "sample-1", reasons: ["below-target"] });
 expect(under.assessments).toHaveLength(4);
 expect(under.assessments[0]).toEqual({ dimension: "humanMinutes", ...budget, projected: 25, state: "within", noDemand: false });
 expect(previewPlan({ ...request, actualBps: 4500 })).toMatchObject({ recommendation: "lower-priority", driftBps: 500 });
 expect(previewPlan({ ...request, actualBps: 4000 })).toMatchObject({ recommendation: "maintain", driftBps: 0 });
 expect(previewPlan(request)).toEqual(under);
});

for (const dimension of Object.keys(budgets)) {
 test(`${dimension} limits apply to projected use at the boundary even below the target`, () => {
  const preview = (estimated: number) => previewPlan({ ...request, budgets: { ...budgets, [dimension]: { ...budget, estimated } } });
  expect(preview(60)).toMatchObject({ recommendation: "lower-priority", reasons: [`${dimension}:soft`, "below-target"] });
  expect(preview(80)).toMatchObject({ recommendation: "defer", reasons: [`${dimension}:hard`, "below-target"] });
 });
}

test("urgent does not bypass protected time or a hard limit and evidence includes all pressures", () => {
 const next = { ...request, protectedTime: true, budgets: {
  ...budgets, attentionMinutes: { ...budget, used: 75 }, costMinor: { ...budget, used: 100, estimated: null },
 } };
 expect(previewPlan(next).recommendation).toBe("defer");
 expect(previewPlan({ ...next, urgent: true })).toMatchObject({ recommendation: "seek-approval",
  reasons: ["costMinor:hard", "attentionMinutes:soft", "protected-time", "below-target"] });
 expect(previewPlan({ ...request, protectedTime: true }).recommendation).toBe("defer");
});

test("fully autonomous work can proceed during protected time without adding to outstanding attention debt", () => {
 const noDemand = { ...budget, used: 101, estimated: 0 };
 const next = { ...request, protectedTime: true, budgets: { ...budgets, attentionMinutes: noDemand, humanMinutes: noDemand } };
 expect(previewPlan(next).recommendation).toBe("raise-priority");
 expect(previewPlan({ ...next, budgets: { ...next.budgets, agentMinutes: noDemand } }).recommendation).toBe("defer");
});

test("unknown readings require review and known hard pressure wins over missing data", () => {
 const next = { ...request, actualBps: null, budgets: { ...budgets, attentionMinutes: { ...budget, estimated: null } } };
 expect(previewPlan({ ...request, actualBps: null }).recommendation).toBe("review");
 expect(previewPlan({ ...next, actualBps: 2000 }).recommendation).toBe("review");
 expect(previewPlan(next)).toMatchObject({ recommendation: "review", driftBps: null, reasons: ["attentionMinutes:unknown", "unknown-share"] });
 expect(previewPlan({ ...next, budgets: { ...next.budgets, costMinor: { ...budget, used: null, estimated: 120 } } }).recommendation).toBe("defer");
});

for (const dimension of ["humanMinutes", "attentionMinutes"]) {
 test(`unknown ${dimension} alone requires deferral during protected time`, () => {
  const zero = { ...budget, estimated: 0 };
  const autonomous = { ...budgets, humanMinutes: zero, attentionMinutes: zero };
  const unknown = { ...autonomous, [dimension]: { ...zero, estimated: null } };
  expect(previewPlan({ ...request, protectedTime: true, budgets: autonomous }).recommendation).toBe("raise-priority");
  expect(previewPlan({ ...request, budgets: unknown }).recommendation).toBe("review");
  expect(previewPlan({ ...request, protectedTime: true, budgets: unknown })).toMatchObject({
   recommendation: "defer", reasons: [`${dimension}:unknown`, "protected-time", "below-target"],
  });
 });
}

test("reject unrecognized fields, missing dimensions, invalid IDs, ranges and noninteger readings", () => {
 for (const change of [
  { version: 2 }, { projectId: "bad" }, { execute: true }, { periodId: "" }, { policyId: "" }, { actualBps: 10001 },
  { targetBps: -1 }, { urgent: 1 }, { budgets: { agentMinutes: budget } },
  ...[{ hard: 79 }, { used: Number.MAX_SAFE_INTEGER }, { estimated: -1 }, { soft: .5 }, { ratio: 25 }]
   .map(extra => ({ budgets: { ...budgets, costMinor: { ...budget, ...extra } } })),
 ]) expect(() => previewPlan({ ...request, ...change })).toThrow();
});

async function run(input: string) {
 const child = Bun.spawn([process.execPath, cliPath, "preview-plan"], {
  env: testCliEnv({ HOME: "/dev/null", PATH: "", RANGER_CONFIG: "/dev/null/missing.yaml" }),
  stdin: new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe",
 });
 const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
 return { stdout, stderr, code };
}

test("preview-plan from stdin runs without a config, journal or access to provider binaries", async () => {
 expect(await run(JSON.stringify(request))).toEqual({ code: 0, stdout: JSON.stringify(previewPlan(request)) + "\n", stderr: "" });
});

async function expectInvalid(input: string) {
 expect(await run(input)).toEqual({ code: 2, stdout: '{"version":1,"kind":"unavailable","reason":"invalid-request"}\n', stderr: "" });
}

test("stdin rejects numeric underflow and fractions before they can masquerade as whole minutes", async () => {
 const zero = { ...budget, estimated: 0 };
 const protectedInput = JSON.stringify({ ...request, protectedTime: true,
  budgets: { ...budgets, humanMinutes: { ...budget, estimated: 3137 }, attentionMinutes: zero },
 });
 for (const token of ["1e-400", "1.00000000000000001"]) {
  await expectInvalid(protectedInput.replace("3137", token));
 }
});

test("duplicate keys cannot hide demand or override protected time", async () => {
 const raw = JSON.stringify({ ...request, protectedTime: true,
  budgets: { ...budgets, humanMinutes: { ...budget, estimated: 0 }, attentionMinutes: { ...budget, estimated: 3137 } },
 });
 for (const input of [
  raw.replace("3137", '15,"estimated":0'),
  raw.replace("3137", '1e-400,"\\u0065stimated":0'),
  raw.replace('"protectedTime":true', '"protectedTime":true,"protectedTime":false'),
 ]) {
  await expectInvalid(input);
 }
});

test("malformed, out-of-contract and oversized stdin never echo data or recommend work", async () => {
 for (const input of ["private", JSON.stringify({ ...request, secret: "private" }), " ".repeat(16385) + JSON.stringify(request)]) {
  await expectInvalid(input);
 }
});
