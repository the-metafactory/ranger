import { readFileSync } from "node:fs";

export function guestChecksSource() {
 return readFileSync(new URL("./apple-guest-checks.ts", import.meta.url), "utf8");
}
