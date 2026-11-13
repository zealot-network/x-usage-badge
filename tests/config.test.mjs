import { test } from "node:test";
import assert from "node:assert/strict";
import {
  POLAR_API_BASE_PRODUCTION,
  POLAR_PRODUCTION,
  POLAR_SANDBOX,
  POLAR_USE_SANDBOX,
  buildProConfig,
  isProConfigured,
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

test("production and sandbox identifiers are never the same values", () => {
  const prod = [POLAR_PRODUCTION.organizationId, ...Object.values(POLAR_PRODUCTION.benefitIds)].filter(Boolean);
  const sand = [POLAR_SANDBOX.organizationId, ...Object.values(POLAR_SANDBOX.benefitIds)].filter(Boolean);
  for (const id of prod) assert.equal(sand.includes(id), false, `${id} appears in both blocks`);
  for (const url of [POLAR_PRODUCTION.checkoutUrl, POLAR_PRODUCTION.portalUrl].filter(Boolean)) {
    assert.equal(/sandbox/i.test(url), false, `production URL points at the sandbox: ${url}`);
    assert.match(url, /^https:\/\//);
  }
});

test("the API host follows the environment and cannot be mixed", () => {
  const values = { organizationId: ORG, benefitIds: { xPro: BENEFIT, bundle: "" }, checkoutUrl: "", portalUrl: "" };
  const prod = buildProConfig({ sandbox: false, production: values, sandboxValues: POLAR_SANDBOX });
  const sand = buildProConfig({ sandbox: true, production: POLAR_PRODUCTION, sandboxValues: values });
  assert.equal(prod.apiBase, "https://api.polar.sh");
  assert.equal(sand.apiBase, "https://sandbox-api.polar.sh");
  assert.deepEqual([...prod.benefitIds], [BENEFIT]);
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
