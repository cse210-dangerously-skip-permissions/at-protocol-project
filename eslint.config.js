import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig([
  globalIgnores([
    "**/dist/",
    "coverage/",
    "test-results/",
    // Written by `npm run codegen` from lexicons/; CI checks it is current.
    "packages/contracts/src/generated/",
  ]),
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    rules: {
      eqeqeq: "error",
      "no-console": "error",
    },
  },
  {
    // CONTRIBUTING.md: the server, tests, and tooling may log.
    files: [
      "services/**",
      "tools/**",
      "scripts/**",
      "infra/**",
      "e2e/**",
      "**/*.test.ts",
    ],
    rules: {
      "no-console": "off",
    },
  },
  {
    // The attack demo's servers and its two package builds run in plain Node.
    files: ["tools/demo/attack/**/*.{js,mjs}"],
    languageOptions: {
      globals: {
        AbortSignal: "readonly",
        console: "readonly",
        fetch: "readonly",
        process: "readonly",
        URL: "readonly",
      },
    },
  },
  {
    // The shop demo's pages run in the browser.
    files: ["tools/demo/shop/**/*.js"],
    languageOptions: {
      globals: {
        console: "readonly",
        document: "readonly",
        fetch: "readonly",
        localStorage: "readonly",
        setInterval: "readonly",
        URLSearchParams: "readonly",
      },
    },
  },
  {
    files: ["scripts/**/*.mjs"],
    languageOptions: {
      globals: { console: "readonly", process: "readonly" },
    },
  },
  {
    // Plain Node scripts for the local AT network.
    files: ["infra/**/*.mjs"],
    languageOptions: {
      globals: {
        AbortSignal: "readonly",
        Buffer: "readonly",
        console: "readonly",
        fetch: "readonly",
        process: "readonly",
        setTimeout: "readonly",
        URL: "readonly",
        WebSocket: "readonly",
      },
    },
  },
]);
