import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { RangerMapConfig } from "./config.ts";
import type { Journal } from "./journal.ts";
import { parsePlan } from "./plan-preview.ts";
import { decision, digest, rank, validatedPlan } from "./planning.ts";
import { isOperatorPrivate, privateOperatorPath } from "./remote-test/baseline.ts";

type Pin = NonNullable<RangerMapConfig["planning"]>;
type Plan = ReturnType<typeof validatedPlan>;
const verified = new WeakMap<Pin, { sha256: string; plan: Plan }>();

async function load(pin: Pin): Promise<Plan | "unavailable"> {
 try {
  const path = await privateOperatorPath(pin.file, true);
  const file = await open(pin.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
   const stat = await file.stat();
   if (!stat.isFile() || !isOperatorPrivate(stat) || stat.nlink !== 1 || stat.size > 1_048_576) return "unavailable";
   if (await privateOperatorPath(pin.file, true) !== path) return "unavailable";
   const bytes = Buffer.alloc(stat.size + 1);
   const { bytesRead } = await file.read(bytes);
   const value = bytes.subarray(0, bytesRead);
   const sha256 = digest(value);
   if (bytesRead !== stat.size || sha256 !== pin.sha256) return "unavailable";
   const prior = verified.get(pin);
   if (prior?.sha256 === sha256) return prior.plan;
   const plan = validatedPlan(parsePlan(new TextDecoder("utf-8", { fatal: true }).decode(value)));
   verified.set(pin, { sha256, plan });
   return plan;
  } finally { await file.close(); }
 } catch {
  return "unavailable";
 }
}

export async function planningGate(map: RangerMapConfig, journal: Journal, now: () => Date) {
 const pin = map.planning;
 if (!pin) return null;
 const input = await load(pin);
 const plan = input === "unavailable" ? null : input;
 const { repo } = map;
 const key = plan ? "planning:" + digest(JSON.stringify([plan.approvalId, plan.observedAt])) : null;
 function currentDecision() {
  const reserved = key !== null && journal.getHealth(key) !== null;
  const at = now().getTime();
  return (id: string) => decision(plan, repo, id, at, reserved);
 }
 const record = (nodeId: string, phase: string, result: ReturnType<typeof decision>) => {
  const detail = JSON.stringify({ phase, snapshot: pin.sha256, ...result });
  if (journal.lastEventDetail("planning", repo, nodeId) !== detail) journal.recordEvent("planning", { repo, nodeId, detail });
 };
 return {
  order<T extends { id: string }>(nodes: T[]) {
   const { ordered, trail } = rank(nodes, currentDecision());
   for (const { id, ...result } of trail) record(id, "rank", result);
   return ordered;
  },
  refusal(id: string, reserve: boolean) {
   const result = currentDecision()(id);
   if (result.weight === -2 || !key) {
    record(id, "held", result);
    return `#${id} planning held fresh claim (${result.reasons.join(", ")})`;
   }
   if (reserve) {
    journal.setHealth(key, pin.sha256);
    record(id, "reserved", result);
   }
   return null;
  },
 };
}
