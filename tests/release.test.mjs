import { test } from "node:test";
import assert from "node:assert/strict";
import { buildProConfig } from "../pro/config.js";
import { EXPECTED_MANIFEST, releaseProblems } from "../tools/release-guard.mjs";

const ORG = "11111111-2222-4333-8444-555555555555";
const X_PRO = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const BUNDLE = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const SANDBOX_ORG = "99999999-8888-4777-8666-555555555555";
const SANDBOX_X_PRO = "eeeeeeee-1111-4111-8111-eeeeeeeeeeee";

const production = (over = {}) => ({
  organizationId: ORG,
  benefitIds: { xPro: X_PRO, bundle: BUNDLE },
  checkoutUrl: "https://buy.polar.sh/polar_cl_abc123",
  portalUrl: "https://polar.sh/zealot/portal",
  ...over,
});
const sandboxLocal = {
  organizationId: SANDBOX_ORG,
  benefitIds: { xPro: SANDBOX_X_PRO, bundle: "" },
  checkoutUrl: "https://sandbox.polar.sh/checkout/polar_cl_sbx",
  portalUrl: "https://sandbox.polar.sh/zealot/portal",
};
const emptySandbox = { organizationId: "", benefitIds: { xPro: "", bundle: "" }, checkoutUrl: "", portalUrl: "" };
const manifest = (over = {}) => ({ name: "X API Usage Tracker", version: "0.3.0", ...structuredClone(EXPECTED_MANIFEST), ...over });
const configSrc = 'export const POLAR_API_BASE_SANDBOX = "https://sandbox-api.polar.sh";\nexport function setProConfigForTests() {}\n';

function input(over = {}) {
  const prod = over.production ?? production();
  return {
    useSandbox: false,
    config: buildProConfig({ sandbox: false, production: prod }),
    production: prod,
    committedSandbox: emptySandbox,
    sandboxLocal,
    manifest: manifest(),
    sources: [
      { path: "pro/config.js", text: configSrc },
      { path: "background.js", text: "import './pro/runtime.js';" },
    ],
    ...over,
  };
}

test("a correct production build passes", () => {
  assert.deepEqual(releaseProblems(input()), []);
});

test("a sandbox benefit in the production block fails, whatever its case or spacing", () => {
  // The reviewer's reproduction: tests passed and the build was "OK to package".
  for (const leaked of [SANDBOX_X_PRO, SANDBOX_X_PRO.toUpperCase(), ` ${SANDBOX_X_PRO} `]) {
    const p = releaseProblems(input({ production: production({ benefitIds: { xPro: X_PRO, bundle: leaked } }) }));
    assert.ok(p.some((m) => /sandbox identifier/.test(m)), leaked);
  }
  const org = releaseProblems(input({ production: production({ organizationId: SANDBOX_ORG.toUpperCase() }) }));
  assert.ok(org.some((m) => /sandbox identifier/.test(m)));
});

test("the cross-check needs the local sandbox file, unless explicitly waived", () => {
  assert.ok(releaseProblems(input({ sandboxLocal: null })).some((m) => /polar-sandbox\.local\.json/.test(m)));
  assert.deepEqual(releaseProblems(input({ sandboxLocal: null, allowNoSandboxFile: true })), []);
});

test("sandbox values left in the committed config fail", () => {
  const p = releaseProblems(input({ committedSandbox: { ...emptySandbox, benefitIds: { xPro: SANDBOX_X_PRO, bundle: "" } } }));
  assert.ok(p.some((m) => /POLAR_SANDBOX must be empty/.test(m)));
});

test("the X Pro benefit is required; the bundle alone is not enough", () => {
  const p = releaseProblems(input({ production: production({ benefitIds: { xPro: "", bundle: BUNDLE } }) }));
  assert.ok(p.some((m) => /benefitIds\.xPro is required/.test(m)));
});

test("the API host is checked against the literal production host", () => {
  const cfg = { ...buildProConfig({ sandbox: false, production: production() }), apiBase: "https://sandbox-api.polar.sh" };
  assert.ok(releaseProblems(input({ config: cfg })).some((m) => /license API host/.test(m)));
  assert.ok(releaseProblems(input({ useSandbox: true })).some((m) => /POLAR_USE_SANDBOX/.test(m)));
});

test("checkout and portal links must be https on Polar's hosts; a stray space is tolerated", () => {
  assert.deepEqual(releaseProblems(input({ production: production({ checkoutUrl: "  https://buy.polar.sh/polar_cl_abc123 " }) })), []);
  for (const [field, bad] of [
    ["checkoutUrl", "http://buy.polar.sh/polar_cl_abc"],
    ["checkoutUrl", "https://evil.example/polar_cl_abc"],
    ["checkoutUrl", "https://sandbox.polar.sh/checkout/x"],
    ["checkoutUrl", "https://user:pw@buy.polar.sh/x"],
    ["checkoutUrl", "not a url"],
    ["checkoutUrl", ""],
    ["portalUrl", "https://polar.sh/zealot/checkout"],
    ["portalUrl", "https://buy.polar.sh/zealot/portal"],
    ["portalUrl", ""],
  ]) {
    const p = releaseProblems(input({ production: production({ [field]: bad }) }));
    assert.ok(p.some((m) => m.includes(field)), `${field} ${bad}`);
  }
});

test("the manifest must match exactly: no new or widened permissions", () => {
  const cases = [
    { optional_host_permissions: ["<all_urls>"] },
    { optional_host_permissions: [...EXPECTED_MANIFEST.optional_host_permissions, "https://api.polar.sh/*"] },
    { optional_permissions: ["notifications", "tabs"] },
    { permissions: ["storage", "cookies", "alarms", "notifications"] },
    { host_permissions: ["https://console.x.com/*", "https://api.polar.sh/*"] },
    { content_scripts: [] },
    { externally_connectable: { matches: ["https://example.com/*"] } },
  ];
  for (const over of cases) {
    assert.ok(releaseProblems(input({ manifest: manifest(over) })).length > 0, JSON.stringify(over));
  }
});

test("shipped code may not call the test override or name a sandbox host", () => {
  const extra = (path, text) => input({ sources: [{ path: "pro/config.js", text: configSrc }, { path, text }] });
  assert.ok(releaseProblems(extra("pro/runtime.js", "setProConfigForTests({});")).some((m) => /setProConfigForTests/.test(m)));
  assert.ok(releaseProblems(extra("popup.js", 'fetch("https://sandbox-api.polar.sh/x")')).some((m) => /sandbox host/.test(m)));
  assert.ok(releaseProblems(extra("history.html", "<a href='https://sandbox.polar.sh'>")).some((m) => /sandbox host/.test(m)));
  const twice = input({ sources: [{ path: "pro/config.js", text: configSrc + 'const X = "https://sandbox-api.polar.sh";\n' }] });
  assert.ok(releaseProblems(twice).some((m) => /sandbox host/.test(m)));
});
