// ESLint 10 flat config, ported from cortex's eslint.config.js
// (typescript-eslint strictTypeChecked + stylisticTypeChecked, same rule set).
//
// Ranger additions:
//   - ranger/no-comments (eslint/no-comments.ts): code says it, comments don't.
//   - ranger/no-silent-catch (eslint/no-silent-catch.ts): a caught failure never comes back as null, false, [] or {}.
//   - it also bans @ts-ignore / @ts-expect-error / @ts-nocheck outright
//     (ban-ts-comment is off: its message points at @ts-expect-error).
//   - noInlineConfig: `eslint-disable` comments do nothing; the only way to
//     carry a violation is eslint-suppressions.json, which shows in the diff.
//
// Existing violations live in eslint-suppressions.json. ESLint fails when a
// suppressed violation is fixed but still listed, and
// eslint/suppressions-guard.ts fails when a rule's total grows past origin/main
// (say after --suppress-all), so the file only shrinks:
//   bun run lint                       # CI gate
//   bun run lint --prune-suppressions  # after fixing suppressed violations
//   bun run lint:fix

import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";
import { ranger } from "./eslint/plugin.ts";

// Test mode has one owner. Production code that reads it changes behaviour
// under test, so a missing injection still passes (host-load.ts, #304).
const TEST_MODE_OWNER = "src/journal-guard.ts";
const TEST_MODE_MESSAGE = "Only src/journal-guard.ts reads test mode. Take the dependency as a parameter (as ImplementContext.hostLoad does) and let the test inject it.";
const TEST_MODE = [
 { selector: "ImportSpecifier[imported.name=/^(underTest|UNDER_TEST_ENV)$/]", message: TEST_MODE_MESSAGE },
 { selector: "MemberExpression[property.name=/^(RANGER_UNDER_TEST|NODE_ENV)$/], Literal[value=/^(RANGER_UNDER_TEST|NODE_ENV)$/]", message: TEST_MODE_MESSAGE },
];

// Whether a worker row is live has one owner. Inline status checks drifted
// apart: a dead-PID row held its lane (#65), a stale row passed as live (#511).
const LIVENESS_OWNER = "src/liveness.ts";
export const LIVENESS = {
 selector: "BinaryExpression[operator=/^[!=]==$/][right.value='claimed']:matches([left.property.name='status'], [left.name='status'])",
 message: "Ask src/liveness.ts whether a worker is live: isActiveStatus, hasLiveOwner, isStaleOwner or reservationPending.",
};

const PARK_REASON_OWNER = "src/park-reason.ts";
const PARK_TEXT_MESSAGE = "Only src/park-reason.ts reads why a row parked from its sentence. Ask parkReason(row).";
export const PARK_TEXT = [
 { selector: "ImportSpecifier[imported.name=/^([A-Z_]+_OUTCOME|parseHeadPark|parseBlockedOutcome|infrastructureProbeHead|parkedProbeNames|isGateFailedOutcome)$/]", message: PARK_TEXT_MESSAGE },
 { selector: "CallExpression[callee.property.name=/^(test|exec)$/] > .arguments:matches(MemberExpression[property.name='outcome'], LogicalExpression[left.property.name='outcome'])", message: PARK_TEXT_MESSAGE },
 { selector: "CallExpression[callee.property.name=/^(includes|match)$/][callee.object.property.name='outcome']", message: PARK_TEXT_MESSAGE },
];

export default defineConfig(
 js.configs.recommended,
 tseslint.configs.strictTypeChecked,
 tseslint.configs.stylisticTypeChecked,
 {
  linterOptions: { noInlineConfig: true },
  languageOptions: {
   parserOptions: {
    projectService: true,
    tsconfigRootDir: import.meta.dirname,
   },
  },
  plugins: { ranger },
  rules: {
   "ranger/no-comments": "error",
   "ranger/no-silent-catch": "error",
   "@typescript-eslint/ban-ts-comment": "off",

   "@typescript-eslint/no-floating-promises": "error",
   "@typescript-eslint/no-misused-promises": "error",
   "@typescript-eslint/no-deprecated": "error",
   "@typescript-eslint/no-redundant-type-constituents": "error",
   "@typescript-eslint/no-unused-vars": [
    "error",
    {
     argsIgnorePattern: "^_",
     varsIgnorePattern: "^_",
     caughtErrorsIgnorePattern: "^_",
    },
   ],
   "@typescript-eslint/restrict-plus-operands": "error",
   "no-useless-escape": "error",
   "no-useless-assignment": "error",
   "no-control-regex": "error",
   "@typescript-eslint/no-require-imports": "error",
   "@typescript-eslint/use-unknown-in-catch-callback-variable": "error",
   "@typescript-eslint/require-await": "error",
   "@typescript-eslint/no-unnecessary-condition": "error",
   "@typescript-eslint/await-thenable": "error",
   "@typescript-eslint/no-empty-function": "error",
   "@typescript-eslint/no-non-null-assertion": "error",
   "@typescript-eslint/prefer-nullish-coalescing": "error",
   "@typescript-eslint/no-explicit-any": "error",
   "@typescript-eslint/no-unsafe-assignment": "error",
   "@typescript-eslint/no-unsafe-member-access": "error",
   "@typescript-eslint/no-unsafe-call": "error",
   "@typescript-eslint/no-unsafe-argument": "error",
   "@typescript-eslint/no-unsafe-return": "error",
   "@typescript-eslint/no-base-to-string": "error",
   "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true, allowBoolean: true }],
   "@typescript-eslint/return-await": "error",
   "@typescript-eslint/no-unused-expressions": "error",
   "@typescript-eslint/unbound-method": "error",
   "@typescript-eslint/no-confusing-void-expression": "error",
  },
 },
 {
  files: ["src/**/*.ts"],
  ignores: [TEST_MODE_OWNER, LIVENESS_OWNER, PARK_REASON_OWNER],
  rules: { "no-restricted-syntax": ["error", ...TEST_MODE, LIVENESS, ...PARK_TEXT] },
 },
 { files: [TEST_MODE_OWNER], rules: { "no-restricted-syntax": ["error", LIVENESS, ...PARK_TEXT] } },
 { files: [LIVENESS_OWNER], rules: { "no-restricted-syntax": ["error", ...TEST_MODE, ...PARK_TEXT] } },
 { files: [PARK_REASON_OWNER], rules: { "no-restricted-syntax": ["error", ...TEST_MODE, LIVENESS] } },
 {
  // Same test-file carve-out as cortex: tests build any-typed mocks and
  // inject failures through unsafe casts.
  files: ["test/**/*.ts"],
  rules: {
   "ranger/no-silent-catch": "off",
   "@typescript-eslint/no-explicit-any": "off",
   "@typescript-eslint/no-non-null-assertion": "off",
   "@typescript-eslint/no-unsafe-assignment": "off",
   "@typescript-eslint/no-unsafe-member-access": "off",
   "@typescript-eslint/no-unsafe-call": "off",
   "@typescript-eslint/no-unsafe-argument": "off",
   "@typescript-eslint/no-unsafe-return": "off",
   "@typescript-eslint/no-floating-promises": "off",
   "@typescript-eslint/no-misused-promises": "off",
   "@typescript-eslint/restrict-template-expressions": "off",
   "@typescript-eslint/no-unused-vars": "off",
   "@typescript-eslint/no-deprecated": "off",
   "@typescript-eslint/require-await": "off",
   "@typescript-eslint/no-confusing-void-expression": "off",
   "@typescript-eslint/await-thenable": "off",
   "@typescript-eslint/no-unnecessary-condition": "off",
   "@typescript-eslint/no-empty-function": "off",
   "@typescript-eslint/unbound-method": "off",
  },
 },
 {
  // Outside tsconfig's include, so projectService cannot type them.
  ignores: ["node_modules/", "scripts/", "drizzle/", "design/", "docs/", "ops/", ".claude/", ".claude-wt/", "drizzle.config.ts", "eslint.config.ts"],
 },
);
