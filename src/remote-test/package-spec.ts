const NUMERIC = "(?:0|[1-9][0-9]*)";
const PRERELEASE_ID = `(?:${NUMERIC}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)`;
const VERSION = `${NUMERIC}\\.${NUMERIC}\\.${NUMERIC}(?:-${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*)?`;

export const EXACT_PACKAGE = new RegExp(`^(?:@[a-z0-9._-]+/)?[a-z0-9._-]+@${VERSION}$`);

export function isExactPackageSpec(spec: string): boolean {
 return EXACT_PACKAGE.test(spec);
}

if (import.meta.main) {
 const specs = process.argv.slice(2);
 const bad = specs.find(spec => !isExactPackageSpec(spec));
 if (specs.length === 0 || bad !== undefined) {
  console.error(`package must name an exact version: ${bad ?? "(none given)"}`);
  process.exit(1);
 }
}
