/**
 * Substrate selection policy (node #45): pure functions over the persisted
 * quota readings, unit-tested and shared by the selector and `ranger serve`.
 * Kept apart from the quota readers so a read-only consumer imports no
 * spawning code.
 */
import type { RangerConfig } from "./config.ts";
import type { SubstrateReading } from "./journal.ts";
import type { SubstrateName } from "./store/schema.ts";

export const STRONG_SUBSTRATES: ("claude" | "codex")[] = ["claude", "codex"];

/** Substrates with a reading to share builds by: the strong two, and Pi by its OpenRouter key's monthly allowance. */
export const QUOTA_SUBSTRATES: SubstrateName[] = [...STRONG_SUBSTRATES, "antigravity", "pi"];

/** Max age of a Pi credit reading, minutes. */
export const PI_CREDIT_MAX_AGE_MIN = 10;

export const ANTIGRAVITY_READ_MAX_AGE_MIN = 5;

export type SubstrateConfig = Omit<RangerConfig["substrates"], "claude" | "pi" | "codex" | "antigravity">;

/** The quota substrates `substrates.builds` lets a build run on; all but Antigravity, which is opt-in, when unset. */
export function buildSubstrates(config: SubstrateConfig): SubstrateName[] {
 return QUOTA_SUBSTRATES.filter((name) => config.builds?.includes(name) ?? name !== "antigravity");
}

export function reviewSubstrates(config: SubstrateConfig): SubstrateName[] {
 return config.reviews ?? STRONG_SUBSTRATES;
}

export interface SelectionInput {
 readings: SubstrateReading[];
 now: Date;
 config: SubstrateConfig;
 recentBuilds?: Partial<Record<SubstrateName, number>>;
}

export interface EligibleSubstrate {
 name: SubstrateName;
 headroom: number;
}

export type QuotaWindowKind = "five_hour" | "seven_day";

/** The configured reserve decays linearly over its own quota window. */
export function effectiveThreshold(
 window: QuotaWindowKind,
 reading: SubstrateReading,
 now: Date,
 config: SubstrateConfig,
): number {
 const fiveHour = window === "five_hour";
 const fixed = fiveHour ? config.fiveHourMaxUsedPct : config.sevenDayMaxUsedPct;
 const reset = fiveHour ? reading.fiveHourResetsAt : reading.sevenDayResetsAt;
 if (reset === null) return fixed;
 const resetMs = Date.parse(reset);
 if (!Number.isFinite(resetMs)) return fixed;
 const lengthMs = (fiveHour ? 5 * 60 : 7 * 24 * 60) * 60_000;
 const remaining = Math.min(1, Math.max(0, (resetMs - now.getTime()) / lengthMs));
 return 100 - (100 - fixed) * remaining;
}

export function maxReadingAgeMs(name: SubstrateName, config: SubstrateConfig): number {
 if (name === "pi") return PI_CREDIT_MAX_AGE_MIN * 60_000;
 if (name === "antigravity") return ANTIGRAVITY_READ_MAX_AGE_MIN * 60_000;
 return (name === "claude" ? config.claudeProbeMaxAgeMin : config.codexReadMaxAgeMin) * 60_000;
}

export function isFresh(reading: SubstrateReading, config: SubstrateConfig, now: Date): boolean {
 const ageMs = now.getTime() - Date.parse(reading.readAt);
 return ageMs <= maxReadingAgeMs(reading.substrate, config);
}

/** Minutes since the reading was taken (never negative). */
export function readingAgeMin(reading: SubstrateReading, now: Date): number {
 return Math.max(0, Math.round((now.getTime() - Date.parse(reading.readAt)) / 60_000));
}

/** The reading's capped-until while it is still in the future, else null. */
export function activeCappedUntil(reading: SubstrateReading, now: Date): string | null {
 return reading.cappedUntil !== null && Date.parse(reading.cappedUntil) > now.getTime()
  ? reading.cappedUntil
  : null;
}

/** Capped now: the reading says so, or a capped-until is still in the future. */
export function isCappedAt(reading: SubstrateReading, now: Date): boolean {
 return reading.capped || activeCappedUntil(reading, now) !== null;
}

/**
 * A strong substrate is eligible when its reading is fresh, it is neither
 * capped nor capped-until in the future, it reports at least one window, and
 * every reported window's used% is under its effective threshold. Missing,
 * stale or window-less readings fail closed: a reading with no windows says
 * nothing about the reserve, so it must not look unlimited.
 */
export function isEligible(
 reading: SubstrateReading | null,
 config: SubstrateConfig,
 now: Date,
): EligibleSubstrate | null {
 if (reading === null) return null;
 const name = reading.substrate;
 if (!isFresh(reading, config, now)) return null;
 if (isCappedAt(reading, now)) return null;

 // Headroom: the smallest (threshold − used%) over the reported windows.
 let headroom = Infinity;
 if (reading.fiveHourUsedPct !== null) {
  headroom = Math.min(headroom, effectiveThreshold("five_hour", reading, now, config) - reading.fiveHourUsedPct);
 }
 if (reading.sevenDayUsedPct !== null) {
  headroom = Math.min(headroom, effectiveThreshold("seven_day", reading, now, config) - reading.sevenDayUsedPct);
 }
 // No window reported (Infinity) or one at/over its threshold: ineligible.
 if (headroom === Infinity || headroom <= 0) return null;
 return { name, headroom };
}

/** The eligible strong substrates, most headroom first. */
export function eligibleStrong(input: SelectionInput): EligibleSubstrate[] {
 return eligibleAmong(STRONG_SUBSTRATES, input);
}

function eligibleAmong(names: SubstrateName[], input: SelectionInput): EligibleSubstrate[] {
 return names.map((name) =>
  isEligible(input.readings.find((r) => r.substrate === name) ?? null, input.config, input.now),
 )
  .filter((e): e is EligibleSubstrate => e !== null)
  .sort((a, b) => b.headroom - a.headroom);
}

/** How far back selectForBuild counts builds when it shares them out: the short quota window. */
export const BUILD_SHARE_WINDOW_MS = 5 * 60 * 60_000;

/**
 * Implement session or fix pass: the eligible substrates (claude, codex, and
 * Pi while its key allowance has room) share the builds in proportion to
 * their headroom. The next build goes to the one
 * whose recent builds, this one included, are fewest per point of headroom;
 * ties go to the most headroom. Only `substrates.builds` take part. None
 * eligible: Pi, or null (the build waits) when `substrates.builds` leaves Pi out.
 */
export function selectForBuild(input: SelectionInput): SubstrateName | null {
 const allowed = buildSubstrates(input.config);
 const load = (e: EligibleSubstrate): number => ((input.recentBuilds?.[e.name] ?? 0) + 1) / e.headroom;
 return eligibleAmong(allowed, input).sort((a, b) => load(a) - load(b))[0]?.name ?? (allowed.includes("pi") ? "pi" : null);
}

export function selectForReview(input: SelectionInput, authorSubstrate: SubstrateName): SubstrateName | null {
 const eligible = eligibleAmong(reviewSubstrates(input.config), input);
 return eligible.find((e) => e.name !== authorSubstrate)?.name ?? eligible.find((e) => e.name === authorSubstrate)?.name ?? null;
}

/** One line per reading for journal events: what a selection was made on. */
export function describeReadings(readings: SubstrateReading[], now: Date, config: SubstrateConfig): string {
 const parts = QUOTA_SUBSTRATES.flatMap((name) => {
  const r = readings.find((x) => x.substrate === name);
  const optional = name === "pi" || (name === "antigravity" && !buildSubstrates(config).includes(name) && !reviewSubstrates(config).includes(name));
  if (r === undefined) return optional ? [] : [`${name} unread`];
  const age = readingAgeMin(r, now);
  const windows = (["five_hour", "seven_day"] as const).flatMap((window) => {
   const used = window === "five_hour" ? r.fiveHourUsedPct : r.sevenDayUsedPct;
   if (used === null) return [];
   const reset = window === "five_hour" ? r.fiveHourResetsAt : r.sevenDayResetsAt;
   const remaining = reset === null ? "reset unknown" : formatTimeToReset(Date.parse(reset) - now.getTime());
   return [`${window === "five_hour" ? "5h" : "7d"} ${used}% < ${effectiveThreshold(window, r, now, config).toFixed(1)}% (${remaining})`];
  });
  const capped = isCappedAt(r, now);
  return [`${name} ${windows.join(" ") || "no windows"} read ${age}m ago${capped ? " CAPPED" : ""}`];
 });
 return parts.join("; ");
}

function formatTimeToReset(ms: number): string {
 if (!Number.isFinite(ms)) return "reset unknown";
 if (ms <= 0) return "reset reached";
 const hours = ms / 3_600_000;
 const amount = hours >= 24 ? hours / 24 : hours;
 const rounded = amount.toFixed(1).replace(/\.0$/, "");
 return `${rounded}${hours >= 24 ? "d" : "h"} to reset`;
}
