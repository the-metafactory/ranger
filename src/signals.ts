import { OTHER, type ParkCause } from "./park-reason.ts";

/** A failure that parks a node instead of counting toward the dead-man. */
export class ParkSignal extends Error {
 override readonly name = "ParkSignal";
 constructor(message: string, readonly reason: ParkCause = OTHER) {
  super(message);
 }
}

export const parkCause = (error: unknown): ParkCause => error instanceof ParkSignal ? error.reason : OTHER;

/**
 * The supervisor's tests failed, and their one busy-host retry ran on a busy
 * host too and failed (node #297): the host's failure, not the branch's. The
 * run ends without a worker session, its row `failed` with this message, and
 * a resume is queued that starts once the host is quiet. A ParkSignal, so
 * every path that lets a park through lets this through as well.
 */
export class HostLoadPark extends ParkSignal {
 constructor(message: string, readonly host: { load: number; cores: number }) {
  super(message, { kind: "host-load" });
 }
}

/**
 * GitHub refused the read-only token sage reviews under for a rate limit
 * (ranger#492): nothing is wrong with the node. The run ends with its row
 * `failed` and a resume queued behind the token's cooldown, and spends no
 * recovery budget. A ParkSignal, for the same reason as HostLoadPark.
 */
export class ReviewRateLimitWait extends ParkSignal {}

/**
 * No substrate in `substrates.builds` has quota for a build, and Pi is not
 * among them: nothing is wrong with the node. Handled like
 * ReviewRateLimitWait: the row ends `failed` with a resume queued, and no
 * recovery budget is spent.
 */
export class BuildQuotaWait extends ParkSignal {}
