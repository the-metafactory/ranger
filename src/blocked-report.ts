/**
 * A worker that cannot do its node says so (cortex#2557, 2026-10-13: the node
 * needed a Myelin export no release carried yet). Two ways in:
 *
 * - **The report file.** The worker writes `.ranger-blocked.md` at the
 *   worktree root, commits nothing, and exits 0. The supervisor reads it and
 *   parks the row with the reason and the resume condition; nothing is pushed
 *   and no PR is opened.
 * - **The note-only branch.** A worker that commits its blocker note instead
 *   (the #2557 worker committed `docs/node-2557-dependency-blocker.md`, sage
 *   read it clean and the PR reached the merge desk) is caught before the
 *   push: a branch whose only change is new markdown files named like a
 *   blocker note, or the report file itself, parks the same way.
 *
 * Both are worker-written text: it is read without following links, capped,
 * and folded to one line before it reaches the journal or a card.
 */

import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { dirtyFiles, GitSafetyError, safeGit } from "./git-ops.ts";
import { BLOCKED_REPORT_FILE } from "./outcomes.ts";

export { BLOCKED_REPORT_FILE };

/** Bytes of a report or note read; the rest is never read. */
export const MAX_REPORT_BYTES = 16_384;
/** Characters each part keeps in the outcome. */
const MAX_PART_CHARS = 300;

export const RULING_CLASSES = ["irreversible", "security", "contract"] as const;
export type RulingClass = (typeof RULING_CLASSES)[number];

export interface BlockedReport {
 reason: string;
 /** What must hold before a resume can succeed; empty when the worker named none. */
 resume: string;
 ruling?: boolean;
 rulingClass?: RulingClass;
 needsRelease?: string;
}

const GAP_LINE = new RegExp(`^\\s*(?:#{1,6}\\s*)?(?:\\*\\*)?gap(?:\\*\\*)?\\s*:\\s*(?:\\*\\*)?\\s*(ruling|code|provisioning)\\b(?:[\\s:(,—–-]*(${RULING_CLASSES.join("|")})\\b)?`, "i");

const NEEDS_RELEASE_LINE = /^\s*(?:#{1,6}\s*)?(?:\*\*)?needs[ -]release(?:\*\*)?\s*:\s*(?:\*\*)?\s*`?([\w.-]+\/[\w.-]+)`?\s*$/i;

const RESUME_LINE = /^\s*(#{1,6}\s*)?(?:\*\*)?resume[ -]condition(?:\*\*)?\s*:?(?:\*\*)?\s*(.*)$/i;
const HEADING = /^\s*#{1,6}\s/;

/** A node a resume condition names: `#12`, or `owner/name#12` when it names the repo too. */
export interface NodeReference {
 repo?: string;
 id: string;
}

const NODE_REFERENCE = /(?:([\w.-]+\/[\w.-]+))?#(\d+)\b/g;
const TRAILING_WORD_BEFORE = /[\w./-]/;

/**
 * The first node a resume condition names, or null. A bare `#12` counts; a
 * reference whose repo differs from the caller's is left to the caller to
 * judge, and `cortex#3459` (a repo prefix, no owner) names no node ranger can
 * resolve, so it is text.
 */
export function namedNodeReference(text: string): NodeReference | null {
 for (const match of text.matchAll(NODE_REFERENCE)) {
  const at = match.index;
  const qualified = !match[0].startsWith("#");
  if (!qualified && at > 0 && TRAILING_WORD_BEFORE.test(text[at - 1])) continue;
  return qualified
   ? { repo: match[0].slice(0, match[0].lastIndexOf("#")), id: match[2] }
   : { id: match[2] };
 }
 return null;
}

function fold(lines: string[]): string {
 const text = lines
  .map((l) => l.replace(/^\s*#{1,6}\s*/, "").trim())
  .filter((l) => l.length > 0)
  .join(" ")
  .replace(/\s+/g, " ")
  .trim();
 return text.length > MAX_PART_CHARS ? `${text.slice(0, MAX_PART_CHARS - 1)}…` : text;
}

/**
 * The reason and the resume condition of a report: everything before the
 * first `Resume condition:` line (or `## Resume condition` heading) is the
 * reason; the line's rest and what follows it, up to the next heading, is
 * the condition.
 */
export function parseBlockedReport(text: string): BlockedReport {
 const lines = text.split(/\r?\n/);
 const gap = lines.map((l) => GAP_LINE.exec(l)).find((m) => m !== null);
 const release = lines.map((l) => NEEDS_RELEASE_LINE.exec(l)).find((m) => m !== null)?.[1];
 const parts = parseParts(lines.filter((l) => !GAP_LINE.test(l) && !NEEDS_RELEASE_LINE.test(l)));
 const parsed = release === undefined ? parts : { ...parts, needsRelease: release };
 if (gap?.[1].toLowerCase() !== "ruling") return parsed;
 const named = (gap[2] as string | undefined)?.toLowerCase() as RulingClass | undefined;
 return named === undefined ? { ...parsed, ruling: true } : { ...parsed, ruling: true, rulingClass: named };
}

export function validWorkerReport(value: string): boolean {
 if (Buffer.byteLength(value) > MAX_REPORT_BYTES || value.includes("\0")) return false;
 const { reason, resume, needsRelease } = parseBlockedReport(value);
 return needsRelease === undefined && reason.length > 0 && resume.length > 0;
}

function parseParts(lines: string[]): BlockedReport {
 const at = lines.findIndex((l) => RESUME_LINE.test(l));
 if (at === -1) return { reason: fold(lines), resume: "" };
 const m = RESUME_LINE.exec(lines[at]) as RegExpExecArray;
 const rest: string[] = [m[2]];
 for (const line of lines.slice(at + 1)) {
  if (HEADING.test(line)) break;
  rest.push(line);
 }
 return { reason: fold(lines.slice(0, at)), resume: fold(rest) };
}

/**
 * A regular file's first bytes, or null: a link, a directory, a FIFO or a
 * missing file is no report. A FIFO would block a plain open until a writer
 * came, so the open never waits (O_NONBLOCK) and the type is checked before
 * it and again on the open descriptor.
 */
function readRegularFile(path: string): string | null {
 let fd: number;
 try {
  if (!lstatSync(path).isFile()) return null;
  fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
 } catch {
  return null;
 }
 try {
  if (!fstatSync(fd).isFile()) return null;
  const buf = Buffer.alloc(MAX_REPORT_BYTES);
  const n = readSync(fd, buf, 0, MAX_REPORT_BYTES, 0);
  return buf.subarray(0, n).toString("utf8");
 } finally {
  closeSync(fd);
 }
}

/** The text of a blocked report an earlier session left uncommitted in `worktree`, or null: a committed one is the note-only check's. */
export async function leftBlockedReport(worktree: string): Promise<string | null> {
 const text = readRegularFile(join(worktree, BLOCKED_REPORT_FILE));
 if (text === null) return null;
 const tracked = await safeGit(["ls-files", "--", BLOCKED_REPORT_FILE], { cwd: worktree, timeoutMs: 10_000 });
 if (tracked.code !== 0) throw new GitSafetyError(`cannot tell whether ${BLOCKED_REPORT_FILE} is committed in ${worktree}: ${tracked.stderr.trim()}`);
 return tracked.stdout.trim().length === 0 ? text : null;
}

/** Put a report back that a session took and did not answer; one the session wrote itself stays. */
export function restoreBlockedReport(worktree: string, text: string): void {
 const path = join(worktree, BLOCKED_REPORT_FILE);
 if (!existsSync(path)) writeFileSync(path, text, { flag: "wx" });
}

/** Uncommitted or untracked files in `worktree`, leaving out an untracked blocked report. */
export async function changesBesideReport(worktree: string): Promise<string[]> {
 return (await dirtyFiles(worktree)).filter((l) => l !== `?? ${BLOCKED_REPORT_FILE}`);
}

/** The worker's blocked report in `worktree`, or null when it wrote none. */
export function readBlockedReport(worktree: string): BlockedReport | null {
 const text = readRegularFile(join(worktree, BLOCKED_REPORT_FILE));
 if (text === null) return null;
 const report = parseBlockedReport(text);
 return report.reason.length > 0 ? report : { ...report, reason: "the worker gave no reason" };
}

/**
 * Drop a report an earlier session left, so only this session's report
 * counts. Untracked by design: a committed one is the note-only check's.
 */
export function discardBlockedReport(worktree: string): void {
 rmSync(join(worktree, BLOCKED_REPORT_FILE), { force: true });
}

/** A file name that says it is a blocker note: `node-2557-dependency-blocker.md`, `BLOCKED.md`. */
const NOTE_NAME = /block(?:er|ed)/i;

/**
 * Whether a branch's changes against its base are only a blocker note: every
 * change adds a markdown file named like one, or it is the report file. Any
 * modified or deleted file, or any other added file, is work.
 */
export function blockerNoteOnly(changes: { status: string; path: string }[]): string[] | null {
 if (changes.length === 0) return null;
 const note = (c: { status: string; path: string }) =>
  basename(c.path) === BLOCKED_REPORT_FILE || (c.status === "A" && /\.md$/i.test(c.path) && NOTE_NAME.test(basename(c.path)));
 return changes.every(note) ? changes.map((c) => c.path) : null;
}

/**
 * The blocked report a note-only branch amounts to, or null when the branch
 * holds work. Its reason and condition come from the note itself when it has
 * a resume condition, else they name the note.
 */
export async function blockerNoteBranch(worktree: string, base: string): Promise<BlockedReport | null> {
 const diff = await safeGit(
  ["--no-replace-objects", "diff", "--name-status", "--no-renames", "-z", `origin/${base}...HEAD`],
  { cwd: worktree, timeoutMs: 30_000 },
 );
 if (diff.code !== 0) return null;
 const fields = diff.stdout.split("\0").filter((f) => f.length > 0);
 const changes: { status: string; path: string }[] = [];
 for (let i = 0; i + 1 < fields.length; i += 2) changes.push({ status: fields[i], path: fields[i + 1] });
 const notes = blockerNoteOnly(changes);
 if (notes === null) return null;
 const named = notes.join(", ");
 const shown = await safeGit(["--no-replace-objects", "show", `HEAD:${notes[0]}`], { cwd: worktree, timeoutMs: 10_000 });
 const parsed = shown.code === 0 ? parseBlockedReport(shown.stdout.slice(0, MAX_REPORT_BYTES)) : { reason: "", resume: "" };
 return {
  reason: `the branch only adds a blocker note (${named}), not an implementation${parsed.reason.length > 0 ? `: ${parsed.reason}` : ""}`,
  resume: parsed.resume,
  ...(parsed.ruling === true ? { ruling: true } : {}),
  ...(parsed.rulingClass === undefined ? {} : { rulingClass: parsed.rulingClass }),
  ...(parsed.needsRelease === undefined ? {} : { needsRelease: parsed.needsRelease }),
 };
}
