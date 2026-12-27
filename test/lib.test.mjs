import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertSecretKey, buildQuery, scrubSecrets, appUserIdFrom, appUserUrl, writeAllowed, keyMode, loadSecretKey, matchWriteAction, normalizePath, onvoFetch, redact, truncate,
} from "../lib.mjs";

test("normalizePath accepts /v1 paths only", () => {
  assert.equal(normalizePath("/v1/customers/abc/"), "/v1/customers/abc");
  for (const bad of ["/v2/x", "v1/x", "/v1/../etc", "/v1//x", "https://evil.com/v1/x", "/v1/x?a=1"]) {
    assert.throws(() => normalizePath(bad), bad);
  }
});

test("write allowlist excludes confirm and deletes", () => {
  assert.ok(matchWriteAction("POST", "/v1/refunds").moneyMoving);
  assert.ok(matchWriteAction("POST", "/v1/payment-intents/abc/cancel"));
  assert.equal(matchWriteAction("POST", "/v1/payment-intents/abc/confirm"), null);
  assert.equal(matchWriteAction("DELETE", "/v1/customers/abc"), null);
  assert.equal(matchWriteAction("DELETE", "/v1/payment-intents/abc"), null);
  assert.equal(matchWriteAction("DELETE", "/v1/subscriptions/abc/items/x"), null);
  assert.equal(matchWriteAction("POST", "/v1/subscriptions/abc"), null);
});

test("cancelling a subscription is allowed only as a confirmed, test-key-only DELETE", () => {
  const a = matchWriteAction("DELETE", "/v1/subscriptions/sub_example_1");
  assert.ok(a);
  assert.equal(a.name, "cancel subscription");
  assert.equal(a.moneyMoving, false);
  assert.equal(a.testKeyOnly, true);
  assert.equal(a.needsConfirm, true);
});

test("secret key: env wins, file must be 0600, publishable rejected", () => {
  assert.equal(loadSecretKey({ ONVO_SECRET_KEY: " onvo_test_secret_key_x " }, "/nope"), "onvo_test_secret_key_x");
  const dir = mkdtempSync(join(tmpdir(), "onvo-"));
  const f = join(dir, "credentials");
  writeFileSync(f, "# c\nONVO_SECRET_KEY=onvo_live_secret_key_abc\n");
  chmodSync(f, 0o644);
  assert.throws(() => loadSecretKey({}, f), /chmod 600/);
  chmodSync(f, 0o600);
  assert.equal(loadSecretKey({}, f), "onvo_live_secret_key_abc");
  assert.equal(loadSecretKey({}, join(dir, "missing")), null);
  assert.throws(() => assertSecretKey("onvo_live_publishable_key_x"), /publishable/);
  assert.throws(() => assertSecretKey(null), /No ONVO secret key/);
  assert.equal(keyMode("onvo_live_secret_key_abc"), "live");
});

test("redact and truncate", () => {
  assert.equal(redact("a SECRET b", "SECRET"), "a [REDACTED_KEY] b");
  assert.match(truncate("x".repeat(100), 10), /truncated 90 chars/);
});

test("buildQuery skips empty values", () => {
  assert.equal(buildQuery({ limit: 5, a: "", b: undefined, "createdAt[gte]": "2026" }), "?limit=5&createdAt%5Bgte%5D=2026");
});

test("onvoFetch sends bearer auth and parses JSON", async () => {
  let seen;
  const r = await onvoFetch({
    key: "onvo_test_secret_key_1", method: "GET", path: "/v1/customers", query: { limit: 2 },
    fetchImpl: async (url, init) => { seen = { url, init }; return new Response('{"data":[]}', { status: 200 }); },
  });
  assert.equal(seen.url, "https://api.onvopay.com/v1/customers?limit=2");
  assert.equal(seen.init.headers.Authorization, "Bearer onvo_test_secret_key_1");
  assert.deepEqual(r, { ok: true, status: 200, data: { data: [] } });
});

test("scrubSecrets masks nested credential-like fields only", () => {
  const out = scrubSecrets({ id: "c1", secret: "JG=x", customer: { secret: "s", name: "n" }, list: [{ token: "t", amount: 1 }] });
  assert.deepEqual(out, { id: "c1", secret: "[REDACTED]", customer: { secret: "[REDACTED]", name: "n" }, list: [{ token: "[REDACTED]", amount: 1 }] });
});

test("price creation needs confirm and has its own opt-in", () => {
  const price = matchWriteAction("POST", "/v1/prices");
  assert.equal(price.needsConfirm, true);
  assert.equal(writeAllowed(price, {}), false);
  assert.equal(writeAllowed(price, { ONVO_MCP_ALLOW_PRICE_WRITES: "1" }), true);
  assert.equal(writeAllowed(price, { ONVO_MCP_ALLOW_WRITES: "1" }), true);
  // The price opt-in opens nothing else, and nothing edits or deletes a price.
  assert.equal(writeAllowed(matchWriteAction("POST", "/v1/refunds"), { ONVO_MCP_ALLOW_PRICE_WRITES: "1" }), false);
  assert.equal(writeAllowed(matchWriteAction("POST", "/v1/customers"), { ONVO_MCP_ALLOW_PRICE_WRITES: "1" }), false);
  assert.equal(matchWriteAction("POST", "/v1/prices/price_1"), null);
  assert.equal(matchWriteAction("DELETE", "/v1/prices/price_1"), null);
});

test("appUserIdFrom prefers metadata, falls back to customer description, rejects junk", () => {
  const id = "00000000-0000-4000-8000-000000000001";
  assert.equal(appUserIdFrom({ metadata: { user_id: id } }, null), id);
  assert.equal(appUserIdFrom({ metadata: {} }, { description: `portal_user:${id}` }), id);
  assert.equal(appUserIdFrom({}, { description: `user:${id}` }), id);
  assert.equal(appUserIdFrom({ metadata: { user_id: "nope" } }, { description: "user:x" }), null);
  assert.equal(appUserIdFrom({}, null), null);
});

test("appUserUrl fills the template and is off without one", () => {
  assert.equal(appUserUrl("u1", "https://app.example/users/{id}"), "https://app.example/users/u1");
  assert.equal(appUserUrl("u1", undefined), null);
  assert.equal(appUserUrl(null, "https://app.example/users/{id}"), null);
});
