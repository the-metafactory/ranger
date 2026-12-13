import { guestChecksSource } from "./apple-guest-source.ts" with { type: "macro" };
export { checkGuestLimits, verifyMarker } from "./apple-guest-checks.ts";
import { REMOTE_TEST_LIMITS } from "./profiles.ts";
import { WORKER_USER } from "./worker-contract.ts";

export function guardedAppleProgram(program: string, nonce: string): string {
 if (!/^[a-zA-Z0-9_-]{1,128}$/.test(nonce)) throw Error("Invalid guest nonce");
 const limits = { ...REMOTE_TEST_LIMITS, ...WORKER_USER };
 return `${guestChecksSource()}
const guestRoot = "";
const nonce = ${JSON.stringify(nonce)};
checkGuestLimits(path => fs.readFileSync(guestRoot + path, "utf8"), ${JSON.stringify(limits)});
if (!fs.lstatSync(guestRoot + "/run/ranger-egress.sock").isSocket()) throw Error("Missing Apple proxy");
const work = guestRoot + "/work";
if (!fs.lstatSync(work).isDirectory() || fs.readdirSync(work).length) throw Error("Expected an empty work directory");
const challenge = work + "/.challenge";
fs.writeFileSync(challenge, nonce, { flag: "wx", mode: 0o600 });
fs.renameSync(challenge, work + "/.guest-ready");
const release = work + "/.host-ready";
const until = performance.now() + 10000;
for (;;) {
 if (performance.now() >= until) throw Error("Guest release timed out");
 if (verifyMarker(release, nonce)) {
  if (performance.now() >= until) throw Error("Guest release timed out");
  break;
 }
 await Bun.sleep(20);
}
const modulePath = guestRoot + "/tmp/ranger-" + nonce + ".mjs";
fs.writeFileSync(modulePath, ${JSON.stringify(program)}, { flag: "wx", mode: 0o600 });
try { await import(modulePath); }
finally { fs.unlinkSync(modulePath); }`;
}
