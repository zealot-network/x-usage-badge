import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { idsOf } from "../tools/release-guard.mjs";
import {
  POLAR_API_BASE_PRODUCTION,
  POLAR_PRODUCTION,
  POLAR_SANDBOX,
  POLAR_USE_SANDBOX,
  buildProConfig,
  isProConfigured,
  normalizeId,
  proConfig,
  setProConfigForTests,
} from "../pro/config.js";

const ORG = "11111111-2222-4333-8444-555555555555";
const BENEFIT = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";

// Guard: this is the test that stops a sandbox build from shipping.
test("the committed config points at production, not the sandbox", () => {
  assert.equal(POLAR_USE_SANDBOX, false, "POLAR_USE_SANDBOX must be false before committing or packaging");
  const c = buildProConfig();
  assert.equal(c.sandbox, false);
  assert.equal(c.apiBase, POLAR_API_BASE_PRODUCTION);
  assert.equal(c.apiBase, "https://api.polar.sh");
});

test("the committed sandbox block is empty, so no sandbox identifier ships", () => {
  assert.deepEqual(idsOf(POLAR_SANDBOX), []);
  assert.equal(POLAR_SANDBOX.checkoutUrl, "");
  assert.equal(POLAR_SANDBOX.portalUrl, "");
});

test("no production identifier is a sandbox identifier, compared the same way the extension compares", () => {
  const localFile = new URL("../tools/polar-sandbox.local.json", import.meta.url);
  const sandbox = existsSync(localFile) ? JSON.parse(readFileSync(localFile, "utf8")) : POLAR_SANDBOX;
  const sand = new Set(idsOf(sandbox));
  for (const id of idsOf(POLAR_PRODUCTION)) assert.equal(sand.has(id), false, `${id} appears in both`);
  for (const url of [POLAR_PRODUCTION.checkoutUrl, POLAR_PRODUCTION.portalUrl].filter(Boolean)) {
    assert.equal(/sandbox/i.test(url), false, `production URL points at the sandbox: ${url}`);
    assert.match(url, /^https:\/\//);
  }
});

test("the API host follows the environment and cannot be mixed", () => {
  const values = { organizationId: ORG, benefitIds: { xPro: BENEFIT, bundle: "" }, checkoutUrl: "", portalUrl: "" };
  const other = { organizationId: "22222222-3333-4444-8555-666666666666", benefitIds: { xPro: "dddddddd-4444-4444-8444-dddddddddddd", bundle: "" }, checkoutUrl: "", portalUrl: "" };
  const prod = buildProConfig({ sandbox: false, production: values, sandboxValues: other });
  const sand = buildProConfig({ sandbox: true, production: values, sandboxValues: other });
  assert.equal(prod.apiBase, "https://api.polar.sh");
  assert.equal(sand.apiBase, "https://sandbox-api.polar.sh");
  // Each environment takes its identifiers from its own block only.
  assert.equal(prod.organizationId, ORG);
  assert.deepEqual([...prod.benefitIds], [BENEFIT]);
  assert.equal(prod.xProBenefitId, BENEFIT);
  assert.equal(sand.organizationId, other.organizationId);
  assert.deepEqual([...sand.benefitIds], [other.benefitIds.xPro]);
  assert.equal(sand.xProBenefitId, other.benefitIds.xPro);
});

test("configured means an organization and at least one benefit", () => {
  const base = { organizationId: ORG, benefitIds: [BENEFIT] };
  assert.equal(isProConfigured(base), true);
  assert.equal(isProConfigured({ ...base, benefitIds: [] }), false);
  assert.equal(isProConfigured({ ...base, organizationId: "" }), false);
  assert.equal(isProConfigured({ ...base, organizationId: "00000000-0000-0000-0000-000000000000" }), false); // Polar wants a v4 UUID
  assert.equal(isProConfigured({ ...base, benefitIds: ["not-a-uuid"] }), false);
  assert.equal(isProConfigured({ ...base, benefitIds: undefined }), false);
  assert.equal(isProConfigured(null), false);
});

test("empty benefit entries are dropped and ids are lower-cased", () => {
  const c = buildProConfig({ sandbox: false, production: { organizationId: ` ${ORG} `, benefitIds: { xPro: BENEFIT.toUpperCase(), bundle: "  " } } });
  assert.equal(c.organizationId, ORG);
  assert.deepEqual([...c.benefitIds], [BENEFIT]);
});

test("the test override replaces and restores the configuration in effect", () => {
  const before = proConfig();
  setProConfigForTests({ organizationId: ORG, benefitIds: [BENEFIT] });
  assert.equal(isProConfigured(), true);
  assert.equal(proConfig().organizationId, ORG);
  setProConfigForTests();
  assert.deepEqual(proConfig(), before);
});

test("normalizeId trims and lower-cases, and is what buildProConfig uses", () => {
  assert.equal(normalizeId("  AAAAAAAA-1111-4111-8111-AAAAAAAAAAAA \n"), BENEFIT);
  assert.equal(normalizeId(null), "");
  const c = buildProConfig({ sandbox: false, production: { organizationId: ORG.toUpperCase(), benefitIds: { xPro: ` ${BENEFIT.toUpperCase()}` } } });
  assert.equal(c.organizationId, ORG);
  assert.equal(c.xProBenefitId, BENEFIT);
});

test("the test override refuses to run inside the extension", () => {
  const saved = globalThis.chrome;
  globalThis.chrome = { runtime: { id: "abcdefghijklmnopabcdefghijklmnop" } };
  try {
    assert.throws(() => setProConfigForTests({ organizationId: ORG }), /tests only/);
  } finally {
    globalThis.chrome = saved;
  }
});
