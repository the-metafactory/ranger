import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../../src/config.ts";
import { containerCodexCommandFor, containerCodexEnv } from "../../src/remote-test/worker-codex.ts";
import { bridgeProgram, BRIDGE_READY_MARKER, startWorkerEgress } from "../../src/remote-test/worker-egress.ts";

const binary = Bun.which("codex");
if (binary === null) throw Error("Install the reviewed Codex CLI before running this host-only probe");
const scratch = await mkdtemp(join(tmpdir(), "ranger-codex-bridge-"));
const socketPath = join(scratch, "egress.sock");
const credential = "synthetic-proxy-only-key";
const projectId = "proj_probe";
const seen: { path: string; authorization: string | null; project: string | null }[] = [];
const message = { id: "msg_probe", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "RANGER_BRIDGE_OK", annotations: [] }] };
const response = { id: "resp_probe", model: "gpt-6.1-sol", status: "completed", output: [message], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
const upstream = Bun.serve({
 hostname: "127.0.0.1", port: 0,
 fetch: async (request) => {
  await request.text();
  seen.push({ path: new URL(request.url).pathname, authorization: request.headers.get("authorization"), project: request.headers.get("openai-project") });
  const events = [
   { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
   { type: "response.output_item.done", output_index: 0, item: message },
   { type: "response.completed", response },
  ];
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
 },
});
let proxy: Awaited<ReturnType<typeof startWorkerEgress>> | undefined;
let bridge: ReturnType<typeof Bun.spawn> | undefined;
try {
 proxy = await startWorkerEgress({ agent: "codex", socketPath, credential, projectId, dial: `http://127.0.0.1:${upstream.port}` });
 const bridgeChild = Bun.spawn([process.execPath, "-e", bridgeProgram({ socketPath, port: 0 })], { env: { HOME: scratch }, stdout: "pipe", stderr: "inherit" });
 bridge = bridgeChild;
 const reader = bridgeChild.stdout.getReader();
 const deadline = setTimeout(() => bridge?.kill(), 10_000);
 let output = "";
 let port: number | undefined;
 try {
  while (port === undefined) {
   const chunk = await reader.read();
   if (chunk.done) throw Error("Bridge exited before readiness");
   output += new TextDecoder().decode(chunk.value);
   const match = new RegExp(`${BRIDGE_READY_MARKER} (\\d+)`).exec(output);
   if (match) port = Number(match[1]);
  }
 } finally {
  clearTimeout(deadline);
  await reader.cancel();
 }
 const config = loadConfig(join(import.meta.dir, "../../ranger.example.yaml")).config;
 const command = containerCodexCommandFor(config, port);
 const home = join(scratch, "home");
 const codexHome = join(home, ".codex");
 await mkdir(codexHome, { recursive: true });
 const env = { ...containerCodexEnv(), HOME: home, CODEX_HOME: codexHome, PATH: `${dirname(Bun.which("node") ?? process.execPath)}:${containerCodexEnv().PATH}` };
 const child = Bun.spawn([binary, ...command.slice(1), "--skip-git-repo-check", "Reply RANGER_BRIDGE_OK without using tools."], {
  cwd: scratch, env, stdout: "pipe", stderr: "pipe",
 });
 const timer = setTimeout(() => child.kill(), 30_000);
 const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
 clearTimeout(timer);
 if (code !== 0 || !stdout.includes("RANGER_BRIDGE_OK")) throw Error(`Codex bridge probe failed (${code}): ${stderr}`);
 if (seen.length === 0 || seen.some(request => request.path !== "/v1/responses" || request.authorization !== `Bearer ${credential}` || request.project !== projectId)) throw Error("Unexpected upstream identity");
 if (stdout.includes(credential) || stderr.includes(credential)) throw Error("Proxy credential reached Codex output");
 const version = Bun.spawnSync([binary, "--version"], { env }).stdout.toString().trim();
 process.stdout.write(`${JSON.stringify({ status: "passed", version, provider: "HTTP loopback via Unix socket", placeholder: true, upstreamCredentialReplaced: true, projectBound: true, codexApiKey: false, openaiApiKey: false })}\n`);
} finally {
 bridge?.kill();
 if (bridge) await bridge.exited;
 await proxy?.close();
 await upstream.stop(true);
 await rm(scratch, { recursive: true, force: true });
}
