import { createHash } from "node:crypto";
import { z } from "zod";
import type { Journal, WorkerRow } from "./journal.ts";
import {
 CI_FAILED_PARK_OUTCOME,
 CRASH_PARK_OUTCOME,
 FRESH_START_FAILURE,
 HOST_LOAD_OUTCOME,
 infrastructureProbeHead,
 isGateFailedOutcome,
 journalOutcome,
 MERGE_GATE_PROBES_FAILED_OUTCOME,
 NEEDS_EYE_CI_RECOVERED_OUTCOME,
 parkedProbeNames,
 parseBlockedOutcome,
 parseHeadPark,
 POLICY_BLOCKED_OUTCOME,
 PROBES_FAILED_OUTCOME,
 REVIEW_CAP_HEAD_MOVED_OUTCOME,
 REVIEW_CAP_OUTCOME,
 startFailureOutcome,
 SUBSTRATE_CAPPED_OUTCOME,
} from "./outcomes.ts";
import { activeRecovery, activeRecoveryReason, recoveryReason, type RecoveryState } from "./recovery.ts";

const causeSchema = z.discriminatedUnion("kind", [
 z.object({ kind: z.literal("review-cap"), headMoved: z.boolean() }),
 z.object({ kind: z.literal("probes-failed"), probes: z.array(z.string()), infrastructureHead: z.string().nullable() }),
 z.object({ kind: z.literal("tests-failed") }),
 z.object({ kind: z.literal("merge-gate"), check: z.string() }),
 z.object({ kind: z.literal("ci-recovered") }),
 z.object({ kind: z.literal("policy-blocked") }),
 z.object({ kind: z.literal("blocked"), reason: z.string(), resume: z.string() }),
 z.object({ kind: z.literal("substrate-capped") }),
 z.object({ kind: z.literal("host-load") }),
 z.object({ kind: z.literal("crash") }),
 z.object({ kind: z.literal("head-mismatch"), how: z.enum(["foreign", "conflict"]), here: z.string(), prHead: z.string() }),
 z.object({ kind: z.literal("checkpoint-replay") }),
 z.object({ kind: z.literal("other") }),
]);
const recoveryKind = z.enum(["infrastructure", "dependency", "human", "unknown"]);
const reasonSchema = z.union([
 causeSchema,
 z.object({ kind: z.literal("recovery"), recovery: recoveryKind, cause: causeSchema }),
]);
const storedSchema = z.object({ sentence: z.string(), reason: reasonSchema, freshStart: z.boolean() });

export type ParkCause = z.infer<typeof causeSchema>;
export type ParkReason = z.infer<typeof reasonSchema>;
export interface StatedPark {
 sentence: string;
 reason: ParkCause;
}
export interface Park {
 sentence: string;
 reason: ParkReason;
 freshStart?: true;
}
export type ParkedRow = Pick<WorkerRow, "outcome"> & Partial<Pick<WorkerRow, "parkReason">>;

export const OTHER = { kind: "other" } as const satisfies ParkCause;

export const plainPark = (sentence: string): StatedPark => ({ sentence, reason: OTHER });

export const recoveryPark = (state: RecoveryState, cause: ParkCause = OTHER): Park =>
 ({ sentence: recoveryReason(state), reason: { kind: "recovery", recovery: state.kind, cause } });

export function heldPark(journal: Journal, scope: string, row: ParkedRow | null): Park {
 const state = activeRecovery(journal, scope);
 if (state === null) return plainPark(activeRecoveryReason(journal, scope));
 const park = recoveryPark(state);
 return row !== null && parkedAs(row, park) ? { ...park, reason: parkReason(row) } : park;
}

export function startFailurePark(row: ParkedRow, detail: string, fresh = false): Park {
 const before = parkReason(row);
 return {
  sentence: startFailureOutcome(row.outcome, detail, fresh),
  reason: before.kind === "ci-recovered" ? OTHER : before,
  ...(fresh ? { freshStart: true } : {}),
 };
}

export function journalPark(park: Park): Park {
 return { ...park, sentence: journalOutcome(park.sentence) };
}

const digest = (sentence: string): string => createHash("sha256").update(sentence).digest("hex");

export function parkColumns(park: Park): { outcome: string; parkReason: string } {
 const stored: z.infer<typeof storedSchema> = { sentence: digest(park.sentence), reason: park.reason, freshStart: park.freshStart === true };
 return { outcome: park.sentence, parkReason: JSON.stringify(stored) };
}

function storedPark(row: ParkedRow): z.infer<typeof storedSchema> | undefined {
 if (row.outcome === null || row.parkReason === null || row.parkReason === undefined) return undefined;
 let value: unknown;
 try {
  value = JSON.parse(row.parkReason);
 } catch (error) {
  if (error instanceof SyntaxError) return undefined;
  throw error;
 }
 const parsed = storedSchema.safeParse(value);
 return parsed.success && parsed.data.sentence === digest(row.outcome) ? parsed.data : undefined;
}

const CHECKPOINT_REPLAY = [
 /^worktree [0-9a-f]{40} diverges from checkpoint /,
 /^origin\/\S+ contains the verified replay plus /,
 /^checkpoint replay needs operator:/,
 /^queued checkpoint replay/,
];

function reasonFromText(outcome: string): ParkReason {
 const recovery = recoveryKind.safeParse(/^(\w+) recovery /.exec(outcome)?.[1]);
 if (recovery.success) return { kind: "recovery", recovery: recovery.data, cause: OTHER };
 if (REVIEW_CAP_OUTCOME.test(outcome)) return { kind: "review-cap", headMoved: REVIEW_CAP_HEAD_MOVED_OUTCOME.test(outcome) };
 if (PROBES_FAILED_OUTCOME.test(outcome)) {
  return { kind: "probes-failed", probes: parkedProbeNames(outcome), infrastructureHead: infrastructureProbeHead(outcome) };
 }
 if (MERGE_GATE_PROBES_FAILED_OUTCOME.test(outcome)) return { kind: "merge-gate", check: "probes" };
 if (CI_FAILED_PARK_OUTCOME.test(outcome)) return { kind: "merge-gate", check: "ci-green" };
 if (NEEDS_EYE_CI_RECOVERED_OUTCOME.test(outcome)) return { kind: "ci-recovered" };
 if (isGateFailedOutcome(outcome)) return { kind: "tests-failed" };
 if (POLICY_BLOCKED_OUTCOME.test(outcome)) return { kind: "policy-blocked" };
 const blocked = parseBlockedOutcome(outcome);
 if (blocked !== null) return { kind: "blocked", ...blocked };
 const head = parseHeadPark(outcome);
 if (head !== null) return { kind: "head-mismatch", how: head.kind, here: head.here, prHead: head.prHead };
 if (CHECKPOINT_REPLAY.some(pattern => pattern.test(outcome))) return { kind: "checkpoint-replay" };
 if (HOST_LOAD_OUTCOME.test(outcome)) return { kind: "host-load" };
 if (CRASH_PARK_OUTCOME.test(outcome)) return { kind: "crash" };
 return SUBSTRATE_CAPPED_OUTCOME.test(outcome) ? { kind: "substrate-capped" } : OTHER;
}

export function parkReason(row: ParkedRow): ParkReason {
 return storedPark(row)?.reason ?? reasonFromText(row.outcome ?? "");
}

export function substrateCapped(row: ParkedRow): boolean {
 return parkReason(row).kind === "substrate-capped" || SUBSTRATE_CAPPED_OUTCOME.test(row.outcome ?? "");
}

export function heldByFreshStart(row: ParkedRow): boolean {
 return storedPark(row)?.freshStart ?? row.outcome?.includes(FRESH_START_FAILURE) ?? false;
}

export function probesFailed(reason: ParkReason): boolean {
 return reason.kind === "probes-failed" || (reason.kind === "merge-gate" && reason.check === "probes");
}

export function gateFailed(reason: ParkReason): boolean {
 return probesFailed(reason) || reason.kind === "tests-failed";
}

export function parkedAs(row: ParkedRow, park: Park): boolean {
 return row.outcome === journalOutcome(park.sentence);
}
