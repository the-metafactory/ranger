import type { RangerConfig } from "../src/config.ts";

export const workerSettings: RangerConfig["workers"] = {
 spawnCapPerDay: 10,
 laneSlots: { visual: 1, headless: 1 },
 jobSlots: { visual: 1, headless: 1 },
 wallClockMin: 90,
 maxAttempts: 2,
 probeRequeues: 2,
 deadmanThreshold: 3,
 reviewRounds: 2,
 sageLensTimeoutSec: 1500,
 maxBehindBase: 20,
 noCiGraceMin: 30,
 niceness: 10,
};
