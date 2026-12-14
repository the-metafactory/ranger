import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";

const ABLATION_LINE = /^\s*(?:[-*]\s*)?Ablation:\s*(\S.*)$/i;
const ABLATION_HEADING = "## Ablation";
const MAX_REPORT_BYTES = 1_000_000;
const LABEL = /^[\w.-]{1,40}$/;
const NUMBER = /^(?:\d+(?:\.\d+)?|n\/a|unmeasured)$/;
const GATE_VERDICT = /^(?:PASS|ESCALATE|NOT-APPLICABLE)$/;
const GATE_CATEGORIES: readonly (readonly [RegExp, string])[] = [
 [/^the gate needs variants/, "label set"],
 [/^variants not scored/, "variants not scored"],
 [/^too few runs/, "too few runs"],
 [/^ceiling/, "ceiling"],
 [/^no lift over none/, "no lift over none"],
 [/^regression/, "regression"],
 [/^new .* >= old/, "lift over none and no regression"],
];
const STATUS = /^(?:scored|could-not-run)$/;

/** What the worker's commit messages say about its ablation report. */
export type AblationReport =
 | { state: "none" }
 | { state: "unreadable"; reason: string }
 | { state: "read"; text: string };

/** The path of the ablation report the commit messages name, the last one given. */
export function ablationPathFromMessages(messages: string): string | undefined {
 let path: string | undefined;
 for (const line of messages.split(/\r?\n/)) {
  const m = ABLATION_LINE.exec(line);
  if (m !== null) path = m[1].trim().replace(/^`|`$/g, "");
 }
 return path;
}

function cell(value: string | undefined, allowed: RegExp): string {
 return value !== undefined && allowed.test(value) ? value : "?";
}

/** One row per variant: name, status, run count, mean score and cost, copied from the report's Variants table. Only labels and numbers pass. */
export function ablationRows(report: string): string[] {
 const lines = report.split(/\r?\n/);
 const at = lines.findIndex((l) => l.trim() === "## Variants");
 if (at === -1) return [];
 const rows: string[] = [];
 let columns: string[] | undefined;
 for (const line of lines.slice(at + 1)) {
  if (/^#{1,6}\s/.test(line)) break;
  if (!line.trim().startsWith("|")) continue;
  const cells = line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
  if (columns === undefined) { columns = cells; continue; }
  if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
  const header = columns;
  const col = (name: string): string | undefined => cells[header.indexOf(name)];
  const variant = col("Variant");
  if (variant === undefined || !LABEL.test(variant)) continue;
  const parts = [`status ${cell(col("Status"), STATUS)}`, `${cell(col("Runs"), NUMBER)} runs`, `mean score ${cell(col("Mean score"), NUMBER)}`, `cost USD ${cell(col("Cost (USD)"), NUMBER)}`];
  rows.push(`- \`${variant}\`: ${parts.join(", ")}`);
 }
 return rows;
}

/** The gate verdict word and the categories of its reasons, from the report's Gate section; nothing else of the reasons is copied. */
export function ablationGate(report: string): string | undefined {
 const lines = report.split(/\r?\n/);
 const at = lines.findIndex((l) => l.trim() === "## Gate");
 if (at === -1) return undefined;
 let verdict: string | undefined;
 const categories: string[] = [];
 for (const line of lines.slice(at + 1)) {
  if (/^#{1,6}\s/.test(line)) break;
  const v = /^Verdict:\s*(\S+)\s*$/.exec(line.trim());
  if (v !== null && GATE_VERDICT.test(v[1])) verdict = v[1];
  const reason = /^-\s+(.*)$/.exec(line.trim());
  const category = reason === null ? undefined : GATE_CATEGORIES.find(([pattern]) => pattern.test(reason[1]))?.[1];
  if (category !== undefined && !categories.includes(category)) categories.push(category);
 }
 return verdict === undefined ? undefined : `- Gate: ${verdict}${categories.length === 0 ? "" : ` (${categories.join("; ")})`}`;
}

function gateLine(report: string): string[] {
 const gate = ablationGate(report);
 if (gate !== undefined) return [gate];
 const hasHeading = report.split(/\r?\n/).some((l) => l.trim() === "## Gate");
 return hasHeading ? [] : ["- Gate: not stated (report predates the soma#1375 gate)"];
}

/** The PR body's Ablation section: the report's per-variant numbers, or a plain note on why there are none. */
export function ablationSection(report: AblationReport): string[] {
 const head = ["", ABLATION_HEADING, ""];
 if (report.state === "none") return [...head, "No ablation report found."];
 if (report.state === "unreadable") return [...head, `An ablation report was named but not used: ${report.reason}.`];
 const rows = ablationRows(report.text);
 return [...head, ...(rows.length === 0 ? ["An ablation report was named but has no Variants table to copy."] : rows), ...gateLine(report.text)];
}

/** Where `bun run ablation` writes its runs: `$SOMA_HOME/evals/ablation`, else `~/.soma/evals/ablation`. */
export function ablationRoot(env: Record<string, string | undefined> = process.env): string | undefined {
 const home = somaHome(env);
 return home === undefined ? undefined : join(home, "evals", "ablation");
}

function somaHome(env: Record<string, string | undefined>): string | undefined {
 if (env.SOMA_HOME !== undefined && env.SOMA_HOME !== "") return env.SOMA_HOME;
 return env.HOME === undefined || env.HOME === "" ? undefined : join(env.HOME, ".soma");
}

/** Expands a leading `~/`, `$HOME/`, `${HOME}/`, `$SOMA_HOME/` or `${SOMA_HOME}/`; any other path is returned as given. */
export function expandReportPath(path: string, env: Record<string, string | undefined> = process.env): string {
 const m = /^(?:~|\$HOME|\$\{HOME\}|\$SOMA_HOME|\$\{SOMA_HOME\})(?=\/|$)(.*)$/.exec(path);
 if (m === null) return path;
 const prefix = path.slice(0, path.length - m[1].length);
 const base = prefix.includes("SOMA_HOME") ? somaHome(env) : env.HOME === undefined || env.HOME === "" ? undefined : env.HOME;
 return base === undefined ? path : join(base, m[1]);
}

function within(root: string, path: string): boolean {
 const rel = relative(root, path);
 return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** The report the commit messages name, read only from inside the worktree or the ablation root: a regular file, at most 1 MB, checked after realpath. */
export async function branchAblationReport(worktree: string, messages: string | undefined, root: string | undefined = ablationRoot(), env: Record<string, string | undefined> = process.env): Promise<AblationReport> {
 if (messages === undefined) return { state: "unreadable", reason: "git could not list the branch's commits" };
 const path = ablationPathFromMessages(messages);
 if (path === undefined) return { state: "none" };
 try {
  const full = await realpath(resolve(worktree, expandReportPath(path, env)));
  const roots = [await realpath(worktree)];
  if (root !== undefined) {
   try { roots.push(await realpath(root)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  if (!roots.some((allowed) => within(allowed, full))) return { state: "unreadable", reason: "the path is outside the worktree and the ablation root" };
  const info = await stat(full);
  if (!info.isFile()) return { state: "unreadable", reason: "it is not a regular file" };
  if (info.size > MAX_REPORT_BYTES) return { state: "unreadable", reason: "it is over 1 MB" };
  return { state: "read", text: await readFile(full, "utf8") };
 } catch (error) {
  return { state: "unreadable", reason: `it could not be read (${error instanceof Error ? (error as NodeJS.ErrnoException).code ?? "error" : "error"})` };
 }
}
