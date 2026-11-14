// Release step that no offline check can replace: asks Polar's production API
// whether a real X Pro key is accepted by the configuration about to ship.
//
//   POLAR_VERIFY_KEY=ZEALOTX-… node tools/verify-production.mjs
//
// The key comes only from the environment: never commit it, and this script
// never prints it. It calls validate only, never activate, so it claims no
// seat. Run it at release time, with Brett's go-ahead.

import { pathToFileURL } from "node:url";
import { buildProConfig, isProConfigured } from "../pro/config.js";
import { normalizeKey } from "../pro/license.js";
import { PRODUCTION_API_BASE } from "./release-guard.mjs";

export const VALIDATE_URL = `${PRODUCTION_API_BASE}/v1/customer-portal/license-keys/validate`;

/**
 * @param {Object} opts
 * @param {string} opts.key          the real key to check
 * @param {Object} opts.config       buildProConfig({ sandbox: false })
 * @param {typeof fetch} opts.fetchImpl
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{ ok: boolean, problems: string[], product: "xPro"|"bundle"|null }>}
 */
export async function verifyProduction({ key, config, fetchImpl, timeoutMs = 15_000 }) {
  const problems = [];
  // Refuse before any request if the build is not a production build.
  if (config?.sandbox !== false) problems.push("configuration is not production");
  if (config?.apiBase !== PRODUCTION_API_BASE) problems.push(`license API host is ${config?.apiBase}, not ${PRODUCTION_API_BASE}`);
  if (!isProConfigured(config)) problems.push("production organization ID and benefit IDs are not set");
  if (!config?.xProBenefitId) problems.push("production benefitIds.xPro is not set");
  const k = normalizeKey(key);
  if (!k) problems.push("no key: set POLAR_VERIFY_KEY");
  if (problems.length) return { ok: false, problems, product: null };

  let res;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetchImpl(VALIDATE_URL, {
      method: "POST",
      credentials: "omit",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      // No activation_id (claims no seat) and no benefit_id (the allow-list is
      // ours to apply, as the extension does).
      body: JSON.stringify({ key: k, organization_id: config.organizationId }),
      signal: ctrl.signal,
    });
    let json = null;
    try {
      json = await resp.json();
    } catch {
      // checked below
    }
    res = { status: resp.status, json };
  } catch (e) {
    return { ok: false, problems: [`could not reach Polar: ${e?.name === "AbortError" ? "timed out" : "network error"}`], product: null };
  } finally {
    clearTimeout(timer);
  }

  if (res.status !== 200) {
    const why = res.status === 404 && res.json?.error === "ResourceNotFound" ? " (key unknown to this organization, revoked or expired)" : "";
    return { ok: false, problems: [`Polar answered ${res.status}${why}`], product: null };
  }
  const data = res.json || {};
  if (data.status !== "granted") problems.push(`key status is ${JSON.stringify(data.status)}, not "granted"`);
  if (data.organization_id != null && String(data.organization_id).toLowerCase() !== config.organizationId) {
    problems.push("key belongs to a different organization");
  }
  const benefit = typeof data.benefit_id === "string" ? data.benefit_id.trim().toLowerCase() : "";
  const product = benefit && benefit === config.xProBenefitId ? "xPro" : benefit && benefit === config.bundleBenefitId ? "bundle" : null;
  if (!benefit) problems.push("answer carries no benefit_id");
  else if (!config.benefitIds.includes(benefit)) problems.push("key's benefit is not on the allow-list: real buyers would be told the key is for a different product");
  return { ok: problems.length === 0, problems, product };
}

// Run directly: node tools/verify-production.mjs
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await verifyProduction({
    key: process.env.POLAR_VERIFY_KEY,
    config: buildProConfig({ sandbox: false }),
    fetchImpl: fetch,
  });
  if (!result.ok) {
    console.error("Production check FAILED:");
    for (const p of result.problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  console.log(`Production check OK: Polar accepts the key for ${result.product === "xPro" ? "X Pro" : "the bundle"} with the configuration about to ship.`);
}
