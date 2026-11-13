// Run before zipping a release: node tools/check-release.mjs
// Exits 1 if the folder must not be packaged as it stands. Not shipped in the
// zip (the packaging command excludes tools/ and tests/).

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  POLAR_API_BASE_PRODUCTION,
  POLAR_PRODUCTION,
  POLAR_SANDBOX,
  POLAR_USE_SANDBOX,
  buildProConfig,
  isProConfigured,
} from "../pro/config.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const manifest = JSON.parse(readFileSync(`${root}manifest.json`, "utf8"));
const problems = [];
const check = (ok, message) => { if (!ok) problems.push(message); };
const same = (a, b) => JSON.stringify([...(a || [])].sort()) === JSON.stringify([...b].sort());

// 1. Never a sandbox build.
const config = buildProConfig();
check(POLAR_USE_SANDBOX === false, "pro/config.js: POLAR_USE_SANDBOX is true");
check(config.apiBase === POLAR_API_BASE_PRODUCTION, `license API host is ${config.apiBase}, not production`);

// 2. Production identifiers present, well formed, and not the sandbox ones.
check(isProConfigured(config), "pro/config.js: production organization ID and at least one benefit ID are required");
const sandboxIds = [POLAR_SANDBOX.organizationId, ...Object.values(POLAR_SANDBOX.benefitIds)].filter(Boolean);
for (const id of [config.organizationId, ...config.benefitIds]) {
  check(!sandboxIds.includes(id), `production block holds a sandbox identifier: ${id}`);
}
for (const [name, url] of [["checkoutUrl", POLAR_PRODUCTION.checkoutUrl], ["portalUrl", POLAR_PRODUCTION.portalUrl]]) {
  check(Boolean(url), `pro/config.js: production ${name} is empty`);
  check(!url || (/^https:\/\//.test(url) && !/sandbox/i.test(url)), `pro/config.js: production ${name} is not a production https URL`);
}

// 3. The update must not disable the extension for existing users, and Polar
//    must stay reachable without a host permission.
check(same(manifest.permissions, ["storage", "cookies", "alarms"]), `required permissions changed: ${manifest.permissions}`);
check(same(manifest.host_permissions, ["https://console.x.com/*"]), `required host permissions changed: ${manifest.host_permissions}`);
const allHosts = [...(manifest.host_permissions || []), ...(manifest.optional_host_permissions || [])].join(" ");
check(!/polar\.sh/i.test(allHosts), "manifest declares a host permission for polar.sh; none is needed");

if (problems.length) {
  console.error(`NOT releasable (${problems.length}):`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`OK to package: ${manifest.name} ${manifest.version}, production Polar config, ${config.benefitIds.length} benefit ID(s).`);
