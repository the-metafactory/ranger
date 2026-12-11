import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import {
 CODEX_BRIDGE_ENV_KEY, CODEX_BRIDGE_PLACEHOLDER, codexContainerEligibility, containerCodexCommandFor, containerCodexEnv, prepareContainerCodexWorker,
 type CodexIneligible, type CodexProjectBudget,
} from "../src/remote-test/worker-codex.ts";

const config = loadConfig(join(import.meta.dir, "..", "ranger.example.yaml")).config;
const now = Date.UTC(2026, 10, 30, 12);
const projectId = "proj_worker";
const budget = (): CodexProjectBudget => ({
 projectId, hardLimitEnforced: true, limitUsd: 20, spentUsd: 4, readAt: now,
 periodStart: Date.UTC(2026, 10, 1), resetsAt: Date.UTC(2026, 11, 1),
});
const options = { projectId, now, maxAgeMs: 120_000 };

describe("container Codex launch", () => {
 test("uses the HTTP bridge provider in the outer sandbox, with pinned model and effort", () => {
  const command = containerCodexCommandFor(config, 43210);
  expect(command.slice(0, 4)).toEqual(["codex", "exec", "--sandbox", "danger-full-access"]);
  expect(command).toContain('approval_policy="never"');
  expect(command).toContain('model_provider="ranger_bridge"');
  expect(command.join(" ")).toContain('base_url = "http://127.0.0.1:43210/v1"');
  expect(command.join(" ")).toContain('wire_api = "responses"');
  expect(command.join(" ")).toContain(`env_key = "${CODEX_BRIDGE_ENV_KEY}"`);
  expect(command.join(" ")).toContain("requires_openai_auth = false");
  expect(command).not.toContain("--add-dir");
  expect(command).not.toContain('approvals_reviewer="auto_review"');
  const pinned = { ...config, substrates: { ...config.substrates, codex: { model: "gpt-test", reasoningEffort: "low" as const } } };
  expect(containerCodexCommandFor(pinned, 1234).slice(-4)).toEqual(["--model", "gpt-test", "-c", 'model_reasoning_effort="low"']);
  expect(() => containerCodexCommandFor(config, 0)).toThrow();
  expect(() => containerCodexCommandFor(config, 65536)).toThrow();
 });

 test("the complete container environment is fixed and holds only the placeholder", () => {
  expect(containerCodexEnv()).toEqual({ HOME: "/tmp", CODEX_HOME: "/work/.codex", PATH: "/usr/local/bin:/usr/bin:/bin", [CODEX_BRIDGE_ENV_KEY]: CODEX_BRIDGE_PLACEHOLDER });
  expect(containerCodexEnv()).not.toHaveProperty("CODEX_API_KEY");
  expect(containerCodexEnv()).not.toHaveProperty("OPENAI_API_KEY");
  const changed = containerCodexEnv();
  changed.OPENAI_API_KEY = "host-key";
  expect(containerCodexEnv()).not.toHaveProperty("OPENAI_API_KEY");
 });

 test("evaluates a fresh budget after the command returns", async () => {
  let clock = now;
  const state = await prepareContainerCodexWorker({
   config, ...options, bridgePort: 43210, now: () => clock,
   readBudget: async () => ({ ...budget(), readAt: ++clock }),
  });
  expect(state.kind).toBe("ready");
 });
 test("budget admission supplies a launch only with a fresh enforced matching project budget", async () => {
  const prepared = await prepareContainerCodexWorker({ config, ...options, bridgePort: 43210, readBudget: async () => budget() });
  expect(prepared).toEqual({
   kind: "ready", eligibility: { kind: "eligible", projectId, remainingUsd: 16, resetsAt: budget().resetsAt },
   command: containerCodexCommandFor(config, 43210), env: containerCodexEnv(),
  });
  expect(await prepareContainerCodexWorker({ config, ...options, bridgePort: 43210, readBudget: () => Promise.reject(Error("budget service down")) })).toEqual({ kind: "ineligible", reason: "unavailable" });
  expect(await prepareContainerCodexWorker({ config, ...options, bridgePort: 43210, readBudget: async () => ({ ...budget(), spentUsd: 20 }) })).toEqual({ kind: "ineligible", reason: "exhausted" });
 });

 test("budget freshness follows the caller policy independently of local quota freshness", async () => {
  const readBudget = async () => ({ ...budget(), readAt: now - 120_000 });
  for (const codexReadMaxAgeMin of [1, 10]) {
   const localConfig = { ...config, substrates: { ...config.substrates, codexReadMaxAgeMin } };
   const preparation = { config: localConfig, ...options, bridgePort: 43210, readBudget };
   expect(await prepareContainerCodexWorker(preparation)).toEqual({ kind: "ineligible", reason: "stale" });
   expect((await prepareContainerCodexWorker({ ...preparation, maxAgeMs: 120_001 })).kind).toBe("ready");
  }
 });
});

describe("container project budget eligibility", () => {
 test("does not require ChatGPT-plan windows", () => {
  expect(codexContainerEligibility(budget(), options)).toEqual({ kind: "eligible", projectId, remainingUsd: 16, resetsAt: budget().resetsAt });
 });

 test.each([
  [undefined, "unavailable"], [null, "unavailable"], [{}, "unavailable"],
  [{ ...budget(), projectId: "proj_other" }, "project"],
  [{ ...budget(), hardLimitEnforced: false }, "unenforced"],
  [{ ...budget(), spentUsd: 20 }, "exhausted"], [{ ...budget(), spentUsd: 21 }, "exhausted"],
  [{ ...budget(), limitUsd: 0 }, "exhausted"],
  [{ ...budget(), readAt: now - options.maxAgeMs }, "stale"], [{ ...budget(), readAt: now + 1 }, "stale"],
  [{ ...budget(), resetsAt: now }, "period"], [{ ...budget(), periodStart: now + 1 }, "period"],
  [{ ...budget(), spentUsd: -1 }, "unavailable"], [{ ...budget(), limitUsd: Infinity }, "unavailable"],
  [{ ...budget(), spentUsd: NaN }, "unavailable"],
 ] satisfies [unknown, CodexIneligible["reason"]][])("refuses unusable budget evidence %#", (input, reason) => {
  expect(codexContainerEligibility(input, options)).toEqual({ kind: "ineligible", reason });
 });

 test("rejects an invalid expected project and clock policy", () => {
  expect(() => codexContainerEligibility(budget(), { ...options, projectId: "wrong" })).toThrow();
  expect(() => codexContainerEligibility(budget(), { ...options, now: NaN })).toThrow();
  expect(() => codexContainerEligibility(budget(), { ...options, maxAgeMs: 0 })).toThrow();
 });
});
