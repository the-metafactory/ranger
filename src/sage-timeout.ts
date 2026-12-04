/**
 * The two wall clocks around one `sage review` run (node #613): the per-lens
 * substrate limit ranger hands sage as `--timeout <seconds>`, and ranger's own
 * wait on the whole process. Sage passes the per-lens value to its substrate
 * as `timeoutMs`, which wins over CODEX_TIMEOUT_MS, so it is the only way the
 * host can give a large diff more than sage's 600 s default.
 */

/** Ranger's own wait on one `sage review` process: several lenses, each up to the per-lens limit. */
export const SAGE_REVIEW_WAIT_MS = 40 * 60 * 1000;

/** Sage's per-lens limit when the config does not set one: 25 min. */
export const DEFAULT_SAGE_LENS_TIMEOUT_SEC = 1500;
