import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ACTIVATION_LABEL,
  LICENSE_ACTIVATE_TIMEOUT_MS,
  applyRecheck,
  checkLicense,
  emptyLicense,
  isProActive,
  maskKey,
  needsRecheck,
  normalizeKey,
  normalizeLicense,
  releaseActivation,
} from "../pro/license.js";

const DAY = 86400000;
const NOW = Date.UTC(2026, 10, 13, 12);
const ORG = "11111111-2222-4333-8444-555555555555";
const BASE = "https://api.polar.sh";
const GRACE = { graceMs: 14 * DAY };

// Scripted fetch: each call shifts the next { status, json } and records the request.
function fakeFetch(responses) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const next = responses.shift();
    if (!next) throw new Error("unexpected fetch");
    if (next === NOT_FOUND) return { status: 404, json: async () => NOT_FOUND.json };
    if (next.throws) throw new TypeError("network down");
    if (next.hang) {
      // Never answers; gives up only when the caller aborts.
      return new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    }
    const headers = Object.fromEntries(Object.entries(next.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    return {
      status: next.status,
      headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
      json: async () => {
        if (next.json === undefined) throw new SyntaxError("not json");
        return next.json;
      },
    };
  };
  return { impl, calls };
}

const BENEFIT = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const BUNDLE = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const FOREIGN = "cccccccc-3333-4333-8333-cccccccccccc";
// Polar's own "no such key" answer: the only 404 that counts as a verdict.
const NOT_FOUND = { status: 404, json: { error: "ResourceNotFound", detail: "Not found" } };
const opts = (f, extra = {}) => ({
  fetchImpl: f.impl,
  apiBase: BASE,
  organizationId: ORG,
  benefitIds: [BENEFIT, BUNDLE],
  now: NOW,
  ...extra,
});

test("valid key with no activation limit unlocks with one request", async () => {
  const f = fakeFetch([{ status: 200, json: { benefit_id: BENEFIT, status: "granted", limit_activations: null, expires_at: null } }]);
  const r = await checkLicense("  KEY-ABCD-1234  ", opts(f));
  assert.equal(r.ok, true);
  assert.equal(r.license.key, "KEY-ABCD-1234");
  assert.equal(r.license.status, "active");
  assert.equal(r.license.activationId, null);
  assert.equal(r.license.validatedAt, NOW);
  assert.equal(r.license.displayKey, "••••1234");
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, `${BASE}/v1/customer-portal/license-keys/validate`);
  assert.deepEqual(f.calls[0].body, { key: "KEY-ABCD-1234", organization_id: ORG });
  assert.equal(f.calls[0].init.credentials, "omit");
  assert.equal(f.calls[0].init.method, "POST");
});

test("buyer name and email from Polar are never kept", async () => {
  const f = fakeFetch([
    { status: 200, json: { benefit_id: BENEFIT, status: "granted", customer: { email: "buyer@example.com", name: "A Buyer" } } },
  ]);
  const r = await checkLicense("KEY-1", opts(f));
  assert.equal(JSON.stringify(r).includes("buyer@example.com"), false);
  assert.equal(JSON.stringify(r).includes("A Buyer"), false);
});

test("key with an activation limit claims one activation", async () => {
  const f = fakeFetch([
    { status: 200, json: { benefit_id: BENEFIT, status: "granted", limit_activations: 3 } },
    { status: 200, json: { id: "act-1" } },
  ]);
  const r = await checkLicense("KEY-2", opts(f));
  assert.equal(r.ok, true);
  assert.equal(r.license.activationId, "act-1");
  assert.equal(f.calls[1].url, `${BASE}/v1/customer-portal/license-keys/activate`);
  assert.deepEqual(f.calls[1].body, { key: "KEY-2", organization_id: ORG, label: ACTIVATION_LABEL });
});

test("re-check reuses the stored activation and does not claim another", async () => {
  const f = fakeFetch([{ status: 200, json: { benefit_id: BENEFIT, status: "granted", limit_activations: 3 } }]);
  const previous = { ...emptyLicense(), key: "KEY-2", status: "active", activationId: "act-1", validatedAt: NOW - DAY };
  const r = await checkLicense("KEY-2", opts(f, { previous }));
  assert.equal(r.ok, true);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].body.activation_id, "act-1");
  assert.equal(r.license.activationId, "act-1");
});

test("a different key never inherits the old key's activation", async () => {
  const f = fakeFetch([{ status: 200, json: { benefit_id: BENEFIT, status: "granted", limit_activations: null } }]);
  const previous = { ...emptyLicense(), key: "OLD", status: "active", activationId: "act-old", validatedAt: NOW };
  const r = await checkLicense("NEW", opts(f, { previous }));
  assert.equal("activation_id" in f.calls[0].body, false);
  assert.equal(r.license.activationId, null);
});

test("activation removed on Polar's side is re-claimed", async () => {
  const f = fakeFetch([
    NOT_FOUND,
    { status: 200, json: { benefit_id: BENEFIT, status: "granted", limit_activations: 2 } },
    { status: 200, json: { id: "act-2" } },
  ]);
  const previous = { ...emptyLicense(), key: "KEY-3", status: "active", activationId: "gone", validatedAt: NOW - DAY };
  const r = await checkLicense("KEY-3", opts(f, { previous }));
  assert.equal(r.ok, true);
  assert.equal(r.license.activationId, "act-2");
  assert.equal(f.calls.length, 3);
});

test("activation limit reached is reported and locks", async () => {
  const f = fakeFetch([
    { status: 200, json: { benefit_id: BENEFIT, status: "granted", limit_activations: 1 } },
    { status: 403, json: { error: "NotPermitted", detail: "License key activation limit already reached" } },
  ]);
  const r = await checkLicense("KEY-4", opts(f));
  assert.equal(r.ok, false);
  assert.equal(r.reason, "limit");
  assert.equal(r.license.status, "invalid");
  assert.match(r.message, /1 browser,/);
});

test("unknown, refunded or expired key (404) is rejected", async () => {
  const f = fakeFetch([NOT_FOUND]);
  const r = await checkLicense("NOPE", opts(f));
  assert.equal(r.ok, false);
  assert.equal(r.reason, "invalid");
  assert.equal(r.license.status, "invalid");
  assert.equal(r.license.validatedAt, null);
});

test("a 422 is a bad request, not a verdict on the key: nothing is stored", async () => {
  const f = fakeFetch([{ status: 422, json: {} }]);
  const r = await checkLicense("x", opts(f));
  assert.equal(r.reason, "network");
  assert.equal(r.license, undefined);
  assert.equal(f.calls.length, 1);
});

test("a non-granted status is rejected", async () => {
  const f = fakeFetch([{ status: 200, json: { status: "revoked" } }]);
  const r = await checkLicense("KEY-5", opts(f));
  assert.equal(r.ok, false);
  assert.equal(r.license.status, "invalid");
});

test("network failure, server error and non-JSON never produce a license", async () => {
  for (const response of [{ throws: true }, { status: 500, json: {} }, { status: 200 }, { status: 429, json: {} }]) {
    const f = fakeFetch([response]);
    const r = await checkLicense("KEY-6", opts(f));
    assert.equal(r.ok, false);
    assert.equal(r.reason, "network");
    assert.equal(r.license, undefined);
    assert.equal(f.calls.length, 1, "no retry");
  }
});

test("failed activation call for a server error is treated as unreachable", async () => {
  const f = fakeFetch([
    { status: 200, json: { benefit_id: BENEFIT, status: "granted", limit_activations: 2 } },
    { status: 503, json: {} },
  ]);
  const r = await checkLicense("KEY-7", opts(f));
  assert.equal(r.reason, "network");
  assert.equal(r.license, undefined);
  assert.equal(f.calls.length, 2, "no second activate");
});

test("empty input and missing configuration make no request", async () => {
  const f = fakeFetch([]);
  assert.equal((await checkLicense("   ", opts(f))).reason, "bad_input");
  assert.equal((await checkLicense(null, opts(f))).reason, "bad_input");
  assert.equal((await checkLicense("x".repeat(201), opts(f))).reason, "bad_input");
  assert.equal((await checkLicense("KEY", opts(f, { organizationId: "" }))).reason, "not_configured");
  assert.equal((await checkLicense("KEY", opts(f, { benefitIds: [] }))).reason, "not_configured");
  assert.equal((await checkLicense("KEY", opts(f, { benefitIds: undefined }))).reason, "not_configured");
  assert.equal(f.calls.length, 0);
});

test("trailing slash on the API base is tolerated", async () => {
  const f = fakeFetch([{ status: 200, json: { benefit_id: BENEFIT, status: "granted" } }]);
  await checkLicense("KEY-8", opts(f, { apiBase: "https://sandbox-api.polar.sh//" }));
  assert.equal(f.calls[0].url, "https://sandbox-api.polar.sh/v1/customer-portal/license-keys/validate");
});

test("expiry from Polar is stored and enforced", async () => {
  const f = fakeFetch([{ status: 200, json: { benefit_id: BENEFIT, status: "granted", expires_at: "2026-12-01T00:00:00Z" } }]);
  const r = await checkLicense("KEY-9", opts(f));
  assert.equal(r.license.expiresAt, Date.UTC(2026, 11, 1));
  assert.equal(isProActive(r.license, NOW, GRACE), true);
  assert.equal(isProActive(r.license, Date.UTC(2026, 11, 1), GRACE), false);
});

test("isProActive: grace window, clock skew and bad input", () => {
  const lic = { ...emptyLicense(), key: "K", status: "active", validatedAt: NOW };
  assert.equal(isProActive(lic, NOW, GRACE), true);
  assert.equal(isProActive(lic, NOW + 14 * DAY, GRACE), true);
  assert.equal(isProActive(lic, NOW + 14 * DAY + 1, GRACE), false);
  assert.equal(isProActive(lic, NOW - 5 * DAY, GRACE), true); // clock moved back
  assert.equal(isProActive(lic, NaN, GRACE), false);
  assert.equal(isProActive({ ...lic, status: "invalid" }, NOW, GRACE), false);
  assert.equal(isProActive({ ...lic, validatedAt: null }, NOW, GRACE), false);
  assert.equal(isProActive({ status: "active", validatedAt: NOW }, NOW, GRACE), false); // no key
  assert.equal(isProActive(null, NOW, GRACE), false);
  assert.equal(isProActive("active", NOW, GRACE), false);
});

test("needsRecheck: due after the interval, never without a key, still for a rejected key", () => {
  const cfg = { recheckMs: DAY, graceMs: 14 * DAY };
  const lic = { ...emptyLicense(), key: "K", status: "active", validatedAt: NOW, checkedAt: NOW };
  assert.equal(needsRecheck(lic, NOW + DAY - 1, cfg), false);
  assert.equal(needsRecheck(lic, NOW + DAY, cfg), true);
  assert.equal(needsRecheck(lic, NOW - 1, cfg), true); // clock moved back
  assert.equal(needsRecheck({ ...lic, checkedAt: null }, NOW, cfg), true);
  assert.equal(needsRecheck({ ...lic, status: "invalid" }, NOW + DAY - 1, cfg), false);
  assert.equal(needsRecheck({ ...lic, status: "invalid" }, NOW + 9 * DAY, cfg), true);
  assert.equal(needsRecheck(emptyLicense(), NOW, cfg), false);
  assert.equal(needsRecheck(undefined, NOW, cfg), false);
});

test("applyRecheck: outage keeps the license, rejection replaces it", async () => {
  const stored = { ...emptyLicense(), key: "K", status: "active", validatedAt: NOW - DAY, checkedAt: NOW - DAY };
  const outage = applyRecheck(stored, { ok: false, reason: "network", message: "" }, NOW);
  assert.equal(outage.status, "active");
  assert.equal(outage.validatedAt, NOW - DAY);
  assert.equal(outage.checkedAt, NOW);
  assert.equal(stored.checkedAt, NOW - DAY); // input untouched

  const f = fakeFetch([NOT_FOUND]);
  const rejected = applyRecheck(stored, await checkLicense("K", opts(f, { previous: stored })), NOW);
  assert.equal(rejected.status, "invalid");
  assert.equal(isProActive(rejected, NOW, GRACE), false);
});

test("normalizeLicense and maskKey tolerate junk", () => {
  assert.deepEqual(normalizeLicense(undefined), emptyLicense());
  assert.deepEqual(normalizeLicense({ key: "   " }), emptyLicense());
  assert.deepEqual(normalizeLicense({ key: 42, status: "active" }), emptyLicense());
  const n = normalizeLicense({ key: " K-9999 ", status: "weird", validatedAt: "yesterday", activationId: 7 });
  assert.equal(n.key, "K-9999");
  assert.equal(n.status, "none");
  assert.equal(n.validatedAt, null);
  assert.equal(n.activationId, null);
  assert.equal(n.displayKey, "••••9999");
  assert.equal(maskKey(""), "");
  assert.equal(maskKey(null), "");
  assert.equal(maskKey("ab"), "••••ab");
});

test("background re-check never claims a seat the buyer freed in Polar", async () => {
  const f = fakeFetch([
    NOT_FOUND, // stored activation is gone
    { status: 200, json: { benefit_id: BENEFIT, status: "granted", limit_activations: 2 } },
  ]);
  const previous = { ...emptyLicense(), key: "KEY-10", status: "active", activationId: "freed", validatedAt: NOW - DAY };
  const r = await checkLicense("KEY-10", opts(f, { previous, allowActivate: false }));
  assert.equal(r.ok, false);
  assert.equal(r.reason, "invalid");
  assert.equal(r.license.activationId, null);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls.some((c) => c.url.endsWith("/activate")), false);
});

test("a rejected stored key keeps its activation, and reuses it when the key works again", async () => {
  const previous = { ...emptyLicense(), key: "KEY-11", status: "active", activationId: "act-11", validatedAt: NOW - DAY };
  const down = fakeFetch([{ status: 200, json: { status: "disabled" } }]);
  const rejected = await checkLicense("KEY-11", opts(down, { previous, allowActivate: false }));
  assert.equal(rejected.license.status, "invalid");
  assert.equal(rejected.license.activationId, "act-11");

  const up = fakeFetch([{ status: 200, json: { benefit_id: BENEFIT, status: "granted", limit_activations: 1 } }]);
  const restored = await checkLicense("KEY-11", opts(up, { previous: rejected.license, allowActivate: false }));
  assert.equal(restored.ok, true);
  assert.equal(restored.license.activationId, "act-11");
  assert.equal(up.calls.length, 1);
  assert.equal(up.calls[0].body.activation_id, "act-11");
});

test("a 403 from activate that is not about the limit reads as an invalid key", async () => {
  const f = fakeFetch([
    { status: 200, json: { benefit_id: BENEFIT, status: "granted", limit_activations: 2 } },
    { status: 403, json: { error: "NotPermitted", detail: "License key is no longer active." } },
  ]);
  const r = await checkLicense("KEY-12", opts(f));
  assert.equal(r.reason, "invalid");
});

const CADENCE = { recheckMs: DAY, pausedRecheckMs: 30 * 60000, graceMs: 14 * DAY, invalidGiveUpMs: 30 * DAY };

test("while Pro is paused the key is retried every 30 minutes, not on every alarm", () => {
  const stored = { ...emptyLicense(), key: "K", status: "active", validatedAt: NOW - 15 * DAY, checkedAt: NOW - DAY };
  const outage = { ok: false, reason: "network", message: "" };
  const after = applyRecheck(stored, outage, NOW);
  assert.equal(after.checkedAt, NOW); // every attempt is recorded
  assert.equal(needsRecheck(after, NOW + 3 * 60000, CADENCE), false); // the next 3-minute alarm
  assert.equal(needsRecheck(after, NOW + 29 * 60000, CADENCE), false);
  assert.equal(needsRecheck(after, NOW + 30 * 60000, CADENCE), true);
  // Over a day of 3-minute alarms that keep failing: 48 attempts, not 480.
  let lic = after;
  let attempts = 0;
  for (let t = NOW + 3 * 60000; t <= NOW + DAY; t += 3 * 60000) {
    if (needsRecheck(lic, t, CADENCE)) {
      attempts++;
      lic = applyRecheck(lic, outage, t);
    }
  }
  assert.ok(attempts <= 48, `attempts ${attempts}`);
});

test("a check that fails on the last day of grace does not keep Pro paused for a day", () => {
  // Last successful check 13.9 days ago; the failed attempt is recorded now.
  const lic = applyRecheck(
    { ...emptyLicense(), key: "K", status: "active", validatedAt: NOW - 13.9 * DAY, checkedAt: NOW - DAY },
    { ok: false, reason: "network", message: "" },
    NOW
  );
  const graceEnds = lic.validatedAt + 14 * DAY;
  // Within the window: the daily cadence applies.
  assert.equal(needsRecheck(lic, graceEnds - 1, CADENCE), false);
  // Once paused, the next attempt is at most 30 minutes after the last one.
  assert.equal(needsRecheck(lic, Math.max(graceEnds + 1, NOW + 30 * 60000), CADENCE), true);
});

test("Retry-After is honoured: no check before it, and it is capped at a day", async () => {
  const f = fakeFetch([{ status: 429, json: {}, headers: { "Retry-After": "600" } }]);
  const stored = { ...emptyLicense(), key: "K", status: "active", validatedAt: NOW - DAY, checkedAt: NOW - DAY };
  const r = await checkLicense("K", opts(f, { previous: stored, allowActivate: false }));
  assert.equal(r.reason, "network");
  assert.equal(r.retryAfterUntil, NOW + 600000);
  const lic = applyRecheck(stored, r, NOW);
  assert.equal(lic.retryAfterUntil, NOW + 600000);
  assert.equal(needsRecheck(lic, NOW + DAY + 1, { ...CADENCE, recheckMs: 0 }), true);
  assert.equal(needsRecheck(lic, NOW + 599999, { ...CADENCE, recheckMs: 0 }), false);

  const huge = fakeFetch([{ status: 429, json: {}, headers: { "Retry-After": "99999999" } }]);
  const r2 = await checkLicense("K", opts(huge, { previous: stored, allowActivate: false }));
  assert.equal(r2.retryAfterUntil, NOW + DAY);
  // A successful check clears it.
  const ok = fakeFetch([{ status: 200, json: { benefit_id: BENEFIT, status: "granted" } }]);
  const r3 = await checkLicense("K", opts(ok, { previous: lic }));
  assert.equal(applyRecheck(lic, r3, NOW).retryAfterUntil, null);
});

test("a rejected key is re-checked daily for 30 days after the first rejection, then never", async () => {
  const stored = { ...emptyLicense(), key: "K", status: "active", validatedAt: NOW - DAY, checkedAt: NOW - DAY };
  const first = applyRecheck(stored, await checkLicense("K", opts(fakeFetch([NOT_FOUND]), { previous: stored, allowActivate: false })), NOW);
  assert.equal(first.status, "invalid");
  assert.equal(first.invalidSince, NOW);
  // A later rejection keeps the first date.
  const again = applyRecheck(first, await checkLicense("K", opts(fakeFetch([NOT_FOUND]), { previous: first, allowActivate: false })), NOW + 10 * DAY);
  assert.equal(again.invalidSince, NOW);
  assert.equal(needsRecheck(again, NOW + 11 * DAY, CADENCE), true);
  assert.equal(needsRecheck(again, NOW + 30 * DAY - 1, CADENCE), true);
  assert.equal(needsRecheck(again, NOW + 30 * DAY, CADENCE), false);
  assert.equal(needsRecheck(again, NOW + 400 * DAY, CADENCE), false);
});

test("releaseActivation posts the activation to deactivate and tolerates failure", async () => {
  const cfg = { apiBase: BASE, organizationId: ORG };
  const lic = { ...emptyLicense(), key: "KEY-13", status: "active", activationId: "act-13", validatedAt: NOW };

  const ok = fakeFetch([{ status: 204 }]);
  assert.deepEqual(await releaseActivation(lic, { ...cfg, fetchImpl: ok.impl }), { released: true, retryAfterUntil: null });
  assert.equal(ok.calls[0].url, `${BASE}/v1/customer-portal/license-keys/deactivate`);
  assert.deepEqual(ok.calls[0].body, { key: "KEY-13", organization_id: ORG, activation_id: "act-13" });
  assert.equal(ok.calls[0].init.credentials, "omit");

  const down = fakeFetch([{ throws: true }]);
  assert.deepEqual(await releaseActivation(lic, { ...cfg, fetchImpl: down.impl }), { released: false, retryAfterUntil: null });

  // A wait Polar asks for is passed back.
  const busy = fakeFetch([{ status: 429, json: {}, headers: { "Retry-After": "60" } }]);
  assert.deepEqual(await releaseActivation(lic, { ...cfg, now: NOW, fetchImpl: busy.impl }), { released: false, retryAfterUntil: NOW + 60_000 });

  const none = fakeFetch([]);
  assert.deepEqual(await releaseActivation({ ...lic, activationId: null }, { ...cfg, fetchImpl: none.impl }), { released: false, retryAfterUntil: null });
  assert.deepEqual(await releaseActivation(null, { ...cfg, fetchImpl: none.impl }), { released: false, retryAfterUntil: null });
  assert.deepEqual(await releaseActivation(lic, { ...cfg, organizationId: "", fetchImpl: none.impl }), { released: false, retryAfterUntil: null });
  assert.equal(none.calls.length, 0);
});

test("a key for a different product is refused without using a seat", async () => {
  const f = fakeFetch([{ status: 200, json: { benefit_id: FOREIGN, status: "granted", limit_activations: 5 } }]);
  const r = await checkLicense("ZEALOTOTHER-1", opts(f));
  assert.equal(r.ok, false);
  assert.equal(r.reason, "wrong_product");
  assert.equal(r.message, "That key is for a different product.");
  assert.equal(r.license.status, "invalid");
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls.some((c) => c.url.endsWith("/activate")), false);
  // The request never names a benefit: two are valid, so the filter is ours.
  assert.equal("benefit_id" in f.calls[0].body, false);
});

test("a 200 off Polar's schema is not a verdict: nothing is stored, nothing is retried", async () => {
  for (const json of [
    {},
    [],
    { status: "granted" },
    { status: "granted", benefit_id: null },
    { status: "granted", benefit_id: "" },
    { status: "granted", benefit_id: 42 },
    { benefit_id: BENEFIT },
    { benefit_id: BENEFIT, status: "pending" },
    { benefit_id: BENEFIT, status: "GRANTED" },
  ]) {
    const f = fakeFetch([{ status: 200, json }]);
    const r = await checkLicense("KEY-20", opts(f));
    assert.equal(r.reason, "network", JSON.stringify(json));
    assert.equal(r.license, undefined);
    assert.equal(f.calls.length, 1);
  }
});

test("a re-check answered off schema keeps a stored active license active", async () => {
  const stored = { ...emptyLicense(), key: "KEY-26", status: "active", validatedAt: NOW - DAY, checkedAt: NOW - DAY };
  for (const json of [{ status: "granted" }, {}]) {
    const f = fakeFetch([{ status: 200, json }]);
    const r = await checkLicense("KEY-26", opts(f, { previous: stored, allowActivate: false }));
    const after = applyRecheck(stored, r, NOW);
    assert.equal(after.status, "active");
    assert.equal(after.validatedAt, NOW - DAY);
    assert.equal(isProActive(after, NOW, GRACE), true);
  }
});

test("revoked and disabled are verdicts", async () => {
  for (const status of ["revoked", "disabled"]) {
    const r = await checkLicense("KEY-27", opts(fakeFetch([{ status: 200, json: { status, benefit_id: BENEFIT } }])));
    assert.equal(r.reason, "invalid");
    assert.equal(r.license.status, "invalid");
  }
});

test("a key whose expiry has passed is refused, not unlocked", async () => {
  const f = fakeFetch([{ status: 200, json: { benefit_id: BENEFIT, status: "granted", limit_activations: 5, expires_at: "2026-11-01T00:00:00Z" } }]);
  const r = await checkLicense("KEY-28", opts(f));
  assert.equal(r.ok, false);
  assert.equal(r.reason, "expired");
  assert.equal(f.calls.length, 1, "no seat claimed for an expired key");
});

test("the activation fallback runs only on Polar's own not-found", async () => {
  const previous = { ...emptyLicense(), key: "KEY-29", status: "active", activationId: "act-29", validatedAt: NOW - DAY };
  for (const response of [{ status: 404, json: { detail: "Not Found" } }, { status: 500, json: {} }, { status: 429, json: {} }]) {
    const f = fakeFetch([response]);
    const r = await checkLicense("KEY-29", opts(f, { previous, allowActivate: false }));
    assert.equal(r.reason, "network");
    assert.equal(f.calls.length, 1, "no fallback request");
  }
});

test("a disabled key keeps this browser's activation, so it returns when re-enabled", async () => {
  const previous = { ...emptyLicense(), key: "KEY-31", status: "active", activationId: "act-31", validatedAt: NOW - DAY };
  const down = fakeFetch([NOT_FOUND, NOT_FOUND]);
  const r = await checkLicense("KEY-31", opts(down, { previous, allowActivate: false }));
  assert.equal(r.reason, "invalid");
  assert.equal(r.license.activationId, "act-31");
  assert.equal(down.calls[1].body.activation_id, undefined);
  // The fallback answered something other than 200 or not-found: keep it too.
  const flaky = fakeFetch([NOT_FOUND, { status: 503, json: {} }]);
  const r2 = await checkLicense("KEY-31", opts(flaky, { previous, allowActivate: false }));
  assert.equal(r2.reason, "network");
  // Re-enabled: validate with the kept activation succeeds, no new seat.
  const up = fakeFetch([{ status: 200, json: { benefit_id: BENEFIT, status: "granted", limit_activations: 5 } }]);
  const r3 = await checkLicense("KEY-31", opts(up, { previous: r.license, allowActivate: false }));
  assert.equal(r3.ok, true);
  assert.equal(r3.license.activationId, "act-31");
  assert.equal(up.calls.length, 1);
});

test("a request that never answers times out as could-not-check", async () => {
  const f = fakeFetch([{ hang: true }]);
  const started = Date.now();
  const r = await checkLicense("KEY-32", opts(f, { timeoutMs: 30 }));
  assert.equal(r.reason, "network");
  assert.equal(r.license, undefined);
  assert.ok(Date.now() - started < 2000);
  const rel = fakeFetch([{ hang: true }]);
  const lic = { ...emptyLicense(), key: "KEY-32", status: "active", activationId: "act-32", validatedAt: NOW };
  assert.equal((await releaseActivation(lic, { fetchImpl: rel.impl, apiBase: BASE, organizationId: ORG, timeoutMs: 30 })).released, false);
});

test("the bundle benefit unlocks Pro, whatever its letter case", async () => {
  const f = fakeFetch([{ status: 200, json: { benefit_id: BUNDLE.toUpperCase(), status: "granted", limit_activations: null } }]);
  const r = await checkLicense("ZEALOTALL-1", opts(f));
  assert.equal(r.ok, true);
  assert.equal(r.license.status, "active");
});

test("a background re-check applies the product check too", async () => {
  const previous = { ...emptyLicense(), key: "KEY-21", status: "active", activationId: "act-21", validatedAt: NOW - DAY };
  const f = fakeFetch([{ status: 200, json: { benefit_id: FOREIGN, status: "granted", limit_activations: 5 } }]);
  const r = await checkLicense("KEY-21", opts(f, { previous, allowActivate: false }));
  assert.equal(r.reason, "wrong_product");
  assert.equal(applyRecheck(previous, r, NOW, { graceMs: 14 * DAY }).status, "invalid");
});

test("an activation that comes back for another product is released and refused", async () => {
  const f = fakeFetch([
    { status: 200, json: { benefit_id: BENEFIT, status: "granted", limit_activations: 5 } },
    { status: 200, json: { id: "act-x", license_key: { benefit_id: FOREIGN } } },
    { status: 204 },
  ]);
  const r = await checkLicense("KEY-22", opts(f));
  assert.equal(r.reason, "wrong_product");
  assert.equal(f.calls[2].url, `${BASE}/v1/customer-portal/license-keys/deactivate`);
  assert.equal(f.calls[2].body.activation_id, "act-x");
});

test("a 404 that is not Polar's own answer keeps the stored license", async () => {
  const stored = { ...emptyLicense(), key: "KEY-23", status: "active", validatedAt: NOW - DAY, checkedAt: NOW - DAY };
  for (const response of [
    { status: 404, json: { detail: "Not Found" } }, // retired API version, or a proxy
    { status: 404 }, // not JSON at all
    { status: 404, json: { error: "SomethingElse" } },
  ]) {
    const f = fakeFetch([response]);
    const r = await checkLicense("KEY-23", opts(f, { previous: stored, allowActivate: false }));
    assert.equal(r.reason, "network");
    assert.equal(r.license, undefined);
    const after = applyRecheck(stored, r, NOW, { graceMs: 14 * DAY });
    assert.equal(after.status, "active");
    assert.equal(isProActive(after, NOW, GRACE), true);
    assert.equal(f.calls.length, 1); // no retry
  }
});

test("a 429, a 400 and a 5xx keep the stored license and are not retried", async () => {
  const stored = { ...emptyLicense(), key: "KEY-24", status: "active", validatedAt: NOW - DAY, checkedAt: NOW - DAY };
  for (const status of [429, 400, 500, 503]) {
    const f = fakeFetch([{ status, json: { error: "RateLimited", detail: "slow down" } }]);
    const r = await checkLicense("KEY-24", opts(f, { previous: stored, allowActivate: false }));
    assert.equal(r.reason, "network");
    assert.equal(r.license, undefined);
    assert.equal(applyRecheck(stored, r, NOW, { graceMs: 14 * DAY }).status, "active");
    assert.equal(f.calls.length, 1);
  }
});

test("an activate error that is not Polar's verdict uses no seat and stores nothing", async () => {
  for (const response of [{ status: 403, json: { detail: "Forbidden" } }, { status: 404, json: { detail: "Not Found" } }, { status: 429, json: {} }]) {
    const f = fakeFetch([{ status: 200, json: { benefit_id: BENEFIT, status: "granted", limit_activations: 5 } }, response]);
    const r = await checkLicense("KEY-25", opts(f));
    assert.equal(r.reason, "network");
    assert.equal(r.license, undefined);
    assert.equal(f.calls.length, 2, "no second activate");
  }
});

test("keys are trimmed, stripped of inner whitespace and upper-cased before sending", async () => {
  assert.equal(normalizeKey("  zealotx-1b2c \n 3d4e\t"), "ZEALOTX-1B2C3D4E");
  assert.equal(normalizeKey(null), "");
  const f = fakeFetch([{ status: 200, json: { benefit_id: BENEFIT, status: "granted" } }]);
  const r = await checkLicense(" zealotx-aaaa bbbb\n", opts(f));
  assert.equal(f.calls[0].body.key, "ZEALOTX-AAAABBBB");
  assert.equal(r.license.key, "ZEALOTX-AAAABBBB");
});

test("re-entering a stored key in different case reuses its activation", async () => {
  const previous = { ...emptyLicense(), key: "ZEALOTX-AB12", status: "active", activationId: "act-30", validatedAt: NOW - DAY };
  const f = fakeFetch([{ status: 200, json: { benefit_id: BENEFIT, status: "granted", limit_activations: 5 } }]);
  const r = await checkLicense("zealotx-ab12 ", opts(f, { previous }));
  assert.equal(r.ok, true);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].body.activation_id, "act-30");
});

test("a background re-check of an already rejected key sends one request, and keeps its activation", async () => {
  const stored = { ...emptyLicense(), key: "KEY-33", status: "invalid", activationId: "act-33", invalidSince: NOW - DAY, checkedAt: NOW - DAY };
  const f = fakeFetch([NOT_FOUND]);
  const r = await checkLicense("KEY-33", opts(f, { previous: stored, allowActivate: false }));
  assert.equal(f.calls.length, 1, "no fallback request");
  assert.equal(f.calls[0].body.activation_id, "act-33");
  assert.equal(r.reason, "invalid");
  assert.equal(r.license.activationId, "act-33");
  // Re-enabled on its own seat: back with that one request.
  const up = fakeFetch([{ status: 200, json: { benefit_id: BENEFIT, status: "granted", limit_activations: 5 } }]);
  const back = await checkLicense("KEY-33", opts(up, { previous: stored, allowActivate: false }));
  assert.equal(back.ok, true);
  assert.equal(back.license.activationId, "act-33");
  // Re-entered by the user: the fallback still runs, so a freed seat is re-claimed.
  const entered = fakeFetch([NOT_FOUND, { status: 200, json: { benefit_id: BENEFIT, status: "granted", limit_activations: 5 } }, { status: 200, json: { id: "act-34" } }]);
  const again = await checkLicense("KEY-33", opts(entered, { previous: stored }));
  assert.equal(again.ok, true);
  assert.equal(again.license.activationId, "act-34");
  assert.equal(entered.calls.length, 3);
});

test("over the 30 days after a refund, a key holding an activation costs one request a day", () => {
  // Counted with the cadence rules rather than the network: 30 checks, one request each.
  let lic = { ...emptyLicense(), key: "K", status: "invalid", activationId: "act", invalidSince: NOW, checkedAt: NOW };
  let checks = 0;
  for (let t = NOW + 3 * 60000; t <= NOW + 40 * DAY; t += 3 * 60000) {
    if (needsRecheck(lic, t, CADENCE)) {
      checks++;
      lic = { ...lic, checkedAt: t };
    }
  }
  assert.equal(checks, 29);
});

test("an activate request with no usable answer says a seat may have been used", async () => {
  assert.equal(LICENSE_ACTIVATE_TIMEOUT_MS, 30_000);
  const limited = { status: 200, json: { benefit_id: BENEFIT, status: "granted", limit_activations: 5 } };
  const extra = { timeoutMs: 1000, activateTimeoutMs: 30 };
  for (const lost of [{ throws: true }, { hang: true }, { status: 200 }, { status: 504 }]) {
    const f = fakeFetch([limited, lost]);
    const r = await checkLicense("KEY-40", opts(f, extra));
    assert.equal(r.reason, "network");
    assert.equal(r.license, undefined);
    assert.equal(r.seatMayBeUsed, true);
    assert.match(r.message, /may have used one of your key's seats.*Polar purchases page/);
    assert.equal(f.calls[1].body.label, "X API Usage Tracker (Chrome)");
  }
  // Failing at validate, or being refused by Polar, uses no seat.
  for (const answers of [[{ throws: true }], [{ hang: true }], [limited, { status: 429, json: {} }]]) {
    const r = await checkLicense("KEY-40", opts(fakeFetch(answers), { timeoutMs: 30 }));
    assert.equal(r.reason, "network");
    assert.equal(r.seatMayBeUsed, undefined);
    assert.equal(/seat/.test(r.message), false);
  }
});

test("the activate request is given longer than the others", async () => {
  const f = fakeFetch([{ status: 200, json: { benefit_id: BENEFIT, status: "granted", limit_activations: 5 } }]);
  const slow = async (url, init) => {
    if (url.endsWith("/validate")) return f.impl(url, init);
    await new Promise((r) => setTimeout(r, 60));
    return { status: 200, json: async () => ({ id: "act-41" }) };
  };
  const r = await checkLicense("KEY-41", opts({ impl: slow }, { timeoutMs: 20, activateTimeoutMs: 1000 }));
  assert.equal(r.ok, true);
  assert.equal(r.license.activationId, "act-41");
});
