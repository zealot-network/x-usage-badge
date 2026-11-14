// Run before zipping a release:
//   node --test tests/*.test.mjs && node tools/check-release.mjs
// Exits 1 if the folder must not be packaged as it stands. Offline only; the
// online confirmation is tools/verify-production.mjs.
//
//   --no-sandbox-file   skip the sandbox cross-check (only if no sandbox
//                       organization exists at all)

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { POLAR_PRODUCTION, POLAR_SANDBOX, POLAR_USE_SANDBOX, buildProConfig } from "../pro/config.js";
import { releaseProblems } from "./release-guard.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
const sandboxFile = join(root, "tools", "polar-sandbox.local.json");
const sandboxLocal = existsSync(sandboxFile) ? JSON.parse(readFileSync(sandboxFile, "utf8")) : null;

// Every code file that goes into the zip (tests/, tools/ and dot-folders do not).
const SKIP = new Set(["tests", "tools", "node_modules", ".git", ".tmp"]);
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name) || name.startsWith(".")) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(m?js|html|json)$/.test(name) && name !== "package.json") out.push({ path: relative(root, full), text: readFileSync(full, "utf8") });
  }
  return out;
}

const problems = releaseProblems({
  useSandbox: POLAR_USE_SANDBOX,
  config: buildProConfig({ sandbox: false }),
  production: POLAR_PRODUCTION,
  committedSandbox: POLAR_SANDBOX,
  sandboxLocal,
  allowNoSandboxFile: process.argv.includes("--no-sandbox-file"),
  manifest,
  sources: walk(root),
});

if (problems.length) {
  console.error(`NOT releasable (${problems.length}):`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`OK to package: ${manifest.name} ${manifest.version}. Next: confirm a real key online with tools/verify-production.mjs.`);
