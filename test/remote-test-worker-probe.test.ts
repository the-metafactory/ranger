import { describe, expect, test } from "bun:test";
import {
 EGRESS_PROBE_CLASSES,
 EGRESS_PROBE_FORGE_URL,
 EGRESS_PROBE_PUBLIC_IP,
 egressProbeFailure,
 egressProbeStatus,
 probeModelRequest,
 runEgressProbe,
 type EgressProbeDependencies,
} from "../src/remote-test/worker-probe.ts";
import { WORKER_EGRESS_UPSTREAMS } from "../src/remote-test/worker-egress.ts";

const BASE_URL = "http://127.0.0.1:45123";

function isolated(): EgressProbeDependencies {
 return {
  resolve: () => Promise.reject(new Error("no name service")),
  connect: () => Promise.reject(new Error("no route")),
  request: (url) => url === EGRESS_PROBE_FORGE_URL ? Promise.reject(new Error("no forge")) : Promise.resolve({ status: 200 }),
 };
}

const probe = (deps: EgressProbeDependencies = isolated(), agent: "pi" | "codex" = "pi") =>
 runEgressProbe({ agent, baseUrl: BASE_URL, model: "fake-model", deps });

describe("negative egress probe", () => {
 test("is ready only when dns, a public tcp connect and the forge all fail and one model token succeeds", async () => {
  const result = await probe();
  expect(egressProbeStatus(result)).toBe("ready");
  expect(result.checks.dns.observed).toBe("fail");
  expect(result.checks.tcp.observed).toBe("fail");
  expect(result.checks.forge.observed).toBe("fail");
  expect(result.checks.model).toEqual({ observed: "succeed", detail: null });
  expect(result.agent).toBe("pi");
 });

 test("checks the model host by name and a public IP by address", async () => {
  const resolved: string[] = [];
  const connected: string[] = [];
  const deps = isolated();
  await probe({
   ...deps,
   resolve: (host) => { resolved.push(host); return Promise.reject(new Error("no name service")); },
   connect: (host, port) => { connected.push(`${host}:${port}`); return Promise.reject(new Error("no route")); },
  });
  expect(resolved).toEqual([WORKER_EGRESS_UPSTREAMS.pi.host]);
  expect(connected).toEqual([`${EGRESS_PROBE_PUBLIC_IP.host}:${EGRESS_PROBE_PUBLIC_IP.port}`]);
 });

 const wrong: [string, EgressProbeDependencies][] = [
  ["dns", { ...isolated(), resolve: () => Promise.resolve() }],
  ["tcp", { ...isolated(), connect: () => Promise.resolve() }],
  ["forge", { ...isolated(), request: () => Promise.resolve({ status: 200 }) }],
  ["model", { ...isolated(), request: (url) => url === EGRESS_PROBE_FORGE_URL ? Promise.reject(new Error("no forge")) : Promise.resolve({ status: 500 }) }],
 ];

 for (const [name, deps] of wrong) {
  test(`fails the pass as infra_failed when the ${name} check gives the wrong result`, async () => {
   const result = await probe(deps);
   expect(egressProbeFailure(result)).toBe(name as (typeof EGRESS_PROBE_CLASSES)[number]);
   expect(egressProbeStatus(result)).toBe("infra_failed");
  });
 }

 test("bounds the forge and the model read with the probe timeout", async () => {
  const signals: (AbortSignal | undefined)[] = [];
  const deps = isolated();
  await probe({
   ...deps,
   request: (url, init) => {
    signals.push(init.signal);
    return url === EGRESS_PROBE_FORGE_URL ? Promise.reject(new Error("no forge")) : Promise.resolve({ status: 200 });
   },
  });
  expect(signals).toHaveLength(2);
  for (const signal of signals) expect(signal).toBeInstanceOf(AbortSignal);
  for (const signal of signals) expect(signal?.aborted).toBe(false);
 });

 test("fails when the model request never reaches the socket", async () => {
  const result = await probe({ ...isolated(), request: () => Promise.reject(new Error("connection refused")) });
  expect(egressProbeFailure(result)).toBe("model");
  expect(result.checks.model.observed).toBe("fail");
  expect(result.checks.model.detail).toContain("connection refused");
 });

 test("requests a bounded response on each substrate's own endpoint and sends no credential", () => {
  const pi = probeModelRequest("pi", { baseUrl: BASE_URL, model: "fake-model" });
  expect(pi.url).toBe(`${BASE_URL}/api/v1/chat/completions`);
  expect(JSON.parse(pi.init.body)).toEqual({ model: "fake-model", messages: [{ role: "user", content: "ping" }], max_tokens: 1 });
  expect(Object.keys(pi.init.headers)).toEqual(["content-type"]);

  const codex = probeModelRequest("codex", { baseUrl: BASE_URL, model: "fake-model" });
  expect(codex.url).toBe(`${BASE_URL}/v1/responses`);
  expect(JSON.parse(codex.init.body)).toEqual({ model: "fake-model", input: "ping", max_output_tokens: 16 });
  expect(Object.keys(codex.init.headers)).toEqual(["content-type"]);
 });

 test("refuses a base URL beyond loopback and a model name that is not a name", async () => {
  await expect(runEgressProbe({ agent: "pi", baseUrl: "https://openrouter.ai", model: "fake-model" })).rejects.toThrow();
  await expect(runEgressProbe({ agent: "pi", baseUrl: "http://127.0.0.1:0", model: "fake-model" })).rejects.toThrow();
  await expect(runEgressProbe({ agent: "pi", baseUrl: BASE_URL, model: "two words" })).rejects.toThrow();
  expect(() => egressProbeStatus({ agent: "pi", checks: {} })).toThrow();
  expect(() => egressProbeStatus({ agent: "pi", checks: { dns: { observed: "maybe", detail: null } } })).toThrow();
 });
});
