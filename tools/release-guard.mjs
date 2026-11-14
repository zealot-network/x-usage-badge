// The rules a folder must pass before it is zipped for the Chrome Web Store.
// Pure: tools/check-release.mjs gathers the inputs, tests/release.test.mjs
// exercises the rules. Not shipped (tools/ is excluded from the zip).

import { isProConfigured, normalizeId } from "../pro/config.js";

// Literal on purpose: comparing the configured host with the constant it was
// built from could never fail.
export const PRODUCTION_API_BASE = "https://api.polar.sh";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SANDBOX_HOST = /sandbox(-api)?\.polar\.sh/i;

// Where Polar serves its pages. Checkout links: https://buy.polar.sh/polar_cl_…
// (also accepted on polar.sh). Purchases page: https://polar.sh/<org-slug>/portal.
const CHECKOUT_HOSTS = new Set(["buy.polar.sh", "polar.sh"]);
const PORTAL_HOSTS = new Set(["polar.sh"]);

export const EXPECTED_MANIFEST = Object.freeze({
  permissions: ["storage", "cookies", "alarms"],
  host_permissions: ["https://console.x.com/*"],
  optional_permissions: ["notifications"],
  optional_host_permissions: ["https://hooks.slack.com/*", "https://discord.com/api/webhooks/*"],
});

const sameSet = (a, b) =>
  Array.isArray(a) && JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

/** Identifier values of a { organizationId, benefitIds:{...} } block, normalised, non-empty. */
export function idsOf(block) {
  if (!block || typeof block !== "object") return [];
  return [block.organizationId, ...Object.values(block.benefitIds || {})].map(normalizeId).filter(Boolean);
}

function urlProblem(name, raw, hosts, pathRule) {
  const value = String(raw ?? "").trim();
  if (!value) return `production ${name} is empty`;
  let u;
  try {
    u = new URL(value);
  } catch {
    return `production ${name} is not a URL`;
  }
  if (u.protocol !== "https:") return `production ${name} is not https`;
  if (u.username || u.password || u.port) return `production ${name} carries credentials or a port`;
  if (!hosts.has(u.hostname)) return `production ${name} host ${u.hostname} is not one of ${[...hosts].join(", ")}`;
  if (pathRule && !pathRule.test(u.pathname)) return `production ${name} path ${u.pathname} is not a Polar ${name} path`;
  return null;
}

/**
 * @param {Object} input
 * @param {boolean} input.useSandbox        POLAR_USE_SANDBOX as committed
 * @param {Object} input.config             buildProConfig() for production
 * @param {Object} input.production         POLAR_PRODUCTION as committed
 * @param {Object} input.committedSandbox   POLAR_SANDBOX as committed
 * @param {Object|null} input.sandboxLocal  tools/polar-sandbox.local.json, or null if absent
 * @param {boolean} [input.allowNoSandboxFile]
 * @param {Object} input.manifest
 * @param {{ path: string, text: string }[]} input.sources  Every code file that ships
 * @returns {string[]} problems; empty means releasable
 */
export function releaseProblems({ useSandbox, config, production, committedSandbox, sandboxLocal, allowNoSandboxFile = false, manifest, sources }) {
  const problems = [];
  const check = (ok, message) => {
    if (!ok) problems.push(message);
  };

  // 1. Production, and only production.
  check(useSandbox === false, "pro/config.js: POLAR_USE_SANDBOX is not false");
  check(config?.sandbox === false, "the built configuration is a sandbox configuration");
  check(config?.apiBase === PRODUCTION_API_BASE, `license API host is ${config?.apiBase}, not ${PRODUCTION_API_BASE}`);

  // 2. The production identifiers: present, well formed, X Pro included.
  check(isProConfigured(config), "production organization ID (version-4 UUID) and benefit IDs are required");
  check(UUID.test(normalizeId(production?.benefitIds?.xPro)), "production benefitIds.xPro is required: without it every X Pro buyer is refused");
  for (const [name, value] of Object.entries(production?.benefitIds || {})) {
    const id = normalizeId(value);
    check(!id || UUID.test(id), `production benefitIds.${name} is not a UUID`);
  }

  // 3. No sandbox identifier ships, and none leaked into the production block.
  check(idsOf(committedSandbox).length === 0 && !committedSandbox?.checkoutUrl && !committedSandbox?.portalUrl,
    "pro/config.js: POLAR_SANDBOX must be empty in a release (keep the values in tools/polar-sandbox.local.json)");
  if (sandboxLocal) {
    const sandboxIds = new Set(idsOf(sandboxLocal));
    for (const id of idsOf(production)) check(!sandboxIds.has(id), `production block holds the sandbox identifier ${id}`);
    for (const key of ["checkoutUrl", "portalUrl"]) {
      const p = String(production?.[key] ?? "").trim();
      const s = String(sandboxLocal?.[key] ?? "").trim();
      check(!p || !s || p !== s, `production ${key} is the sandbox ${key}`);
    }
  } else {
    check(allowNoSandboxFile, "tools/polar-sandbox.local.json is missing, so the sandbox cross-check cannot run (pass --no-sandbox-file only if no sandbox organization exists)");
  }

  // 4. The two links buyers are sent to.
  const checkout = urlProblem("checkoutUrl", production?.checkoutUrl, CHECKOUT_HOSTS, null);
  const portal = urlProblem("portalUrl", production?.portalUrl, PORTAL_HOSTS, /^\/[^/]+\/portal(\/|$)/);
  if (checkout) problems.push(checkout);
  if (portal) problems.push(portal);

  // 5. The manifest: the update must not disable existing users, and must not
  //    widen what the extension can reach.
  for (const [key, expected] of Object.entries(EXPECTED_MANIFEST)) {
    check(sameSet(manifest?.[key], expected), `manifest ${key} must be exactly ${JSON.stringify(expected)}, found ${JSON.stringify(manifest?.[key])}`);
  }
  check(!("content_scripts" in (manifest || {})), "manifest must not declare content_scripts");
  check(!("externally_connectable" in (manifest || {})), "manifest must not declare externally_connectable");

  // 6. The code that ships: the test override is used nowhere, and the
  //    sandbox host appears only where it is defined.
  let sandboxHostLines = 0;
  for (const { path, text } of sources || []) {
    const lines = String(text).split("\n");
    lines.forEach((line, i) => {
      if (/setProConfigForTests/.test(line) && path !== "pro/config.js") {
        problems.push(`${path}:${i + 1} calls setProConfigForTests, which is for tests only`);
      }
      if (SANDBOX_HOST.test(line)) {
        if (path === "pro/config.js" && /POLAR_API_BASE_SANDBOX\s*=/.test(line)) sandboxHostLines++;
        else problems.push(`${path}:${i + 1} names a Polar sandbox host`);
      }
    });
  }
  check(sandboxHostLines <= 1, "pro/config.js defines the sandbox host more than once");

  return problems;
}
