import { createHash } from "node:crypto";

export const repo = "acme/widgets";
export const at = Date.parse("2026-10-04T10:00:00Z");
const approvalId = "11111111-2222-4333-8444-555555555555";

export function fixture() {
 const workIds = ["10", "11", "12"].map(id =>
  createHash("sha256").update(JSON.stringify(["github:github.com/acme/widgets", id])).digest("hex"));
 function limit() { return { used: 50 as number | null, soft: 80, hard: 100 }; }
 const budgets = { humanMinutes: limit(), agentMinutes: limit(), costMinor: limit(), attentionMinutes: limit() };
 const entry = {
  startAt: at, endAt: at + 60_000, workIds, priority: true, approvalId,
  preview: {
   version: 1, policyId: "demo", projectId: "Pdemo", periodId: "week",
   measure: "humanMinutes", targetBps: 4_000, actualBps: 3_000 as number | null, protectedTime: false, budgets,
  },
 };
 const costs: (number | null)[] = [30, 1, 50];
 const estimates = workIds.map((workId, index) => ({
  workId, urgent: false, protectedExceptionId: undefined as string | undefined,
  estimated: { humanMinutes: 2, agentMinutes: 10, attentionMinutes: 2, costMinor: costs[index] },
 }));
 return { version: 1, approved: true, estimates,
  handoff: { version: 1, currency: "CHF", observedAt: at, expiresAt: at + 60_000, entries: [entry] } };
}
