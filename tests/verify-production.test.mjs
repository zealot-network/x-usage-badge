// Exercises tools/verify-production.mjs with a fake fetch only. Nothing here
// contacts Polar.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildProConfig } from "../pro/config.js";
import { VALIDATE_URL, verifyProduction } from "../tools/verify-production.mjs";

const ORG = "11111111-2222-4333-8444-555555555555";
const X_PRO = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const BUNDLE = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const config = buildProConfig({ sandbox: false, production: { organizationId: ORG, benefitIds: { xPro: X_PRO, bundle: BUNDLE } } });

function fake(response) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    if (response.throws) throw new TypeError("down");
    return { status: response.status, json: async () => response.json };
  };
  return { impl, calls };
}

test("a real X Pro key accepted by production passes, with one validate call and no seat", async () => {
  const f = fake({ status: 200, json: { status: "granted", benefit_id: X_PRO, organization_id: ORG } });
  const r = await verifyProduction({ key: " zealotx-abcd ", config, fetchImpl: f.impl });
  assert.deepEqual(r, { ok: true, problems: [], product: "xPro" });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, "https://api.polar.sh/v1/customer-portal/license-keys/validate");
  assert.equal(VALIDATE_URL, f.calls[0].url);
  assert.deepEqual(Object.keys(f.calls[0].body).sort(), ["key", "organization_id"]); // no activation, no benefit filter
  assert.equal(f.calls[0].body.key, "ZEALOTX-ABCD");
  assert.equal(f.calls[0].init.credentials, "omit");
});

test("a bundle key passes and is reported as the bundle", async () => {
  const r = await verifyProduction({ key: "K", config, fetchImpl: fake({ status: 200, json: { status: "granted", benefit_id: BUNDLE } }).impl });
  assert.equal(r.ok, true);
  assert.equal(r.product, "bundle");
});

test("any answer that real buyers would fail on fails the check", async () => {
  const cases = [
    { status: 404, json: { error: "ResourceNotFound" } },
    { status: 500, json: {} },
    { status: 200, json: { status: "granted", benefit_id: "cccccccc-3333-4333-8333-cccccccccccc" } },
    { status: 200, json: { status: "granted" } },
    { status: 200, json: { status: "revoked", benefit_id: X_PRO } },
    { status: 200, json: { status: "granted", benefit_id: X_PRO, organization_id: "22222222-3333-4444-8555-666666666666" } },
    { throws: true },
  ];
  for (const response of cases) {
    const r = await verifyProduction({ key: "K", config, fetchImpl: fake(response).impl });
    assert.equal(r.ok, false, JSON.stringify(response));
    assert.ok(r.problems.length > 0);
  }
});

test("a sandbox or unconfigured build, or no key, is refused before any request", async () => {
  const f = fake({ status: 200, json: { status: "granted", benefit_id: X_PRO } });
  const sandbox = buildProConfig({ sandbox: true, sandboxValues: { organizationId: ORG, benefitIds: { xPro: X_PRO } } });
  const bundleOnly = buildProConfig({ sandbox: false, production: { organizationId: ORG, benefitIds: { xPro: "", bundle: BUNDLE } } });
  for (const [cfg, key] of [[sandbox, "K"], [buildProConfig({ sandbox: false, production: { organizationId: "", benefitIds: {} } }), "K"], [bundleOnly, "K"], [config, ""], [config, undefined]]) {
    const r = await verifyProduction({ key, config: cfg, fetchImpl: f.impl });
    assert.equal(r.ok, false);
  }
  assert.equal(f.calls.length, 0);
});

test("the key never appears in the result", async () => {
  const r = await verifyProduction({ key: "ZEALOTX-SECRET-1", config, fetchImpl: fake({ status: 404, json: { error: "ResourceNotFound" } }).impl });
  assert.equal(JSON.stringify(r).includes("SECRET"), false);
});
