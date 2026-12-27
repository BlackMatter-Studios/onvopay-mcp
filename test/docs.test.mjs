import { test } from "node:test";
import assert from "node:assert/strict";
import { endpointSchema, findSpecPath, parseLlmsIndex, resolveDocsUrl, searchIndex } from "../docs.mjs";

const spec = {
  paths: {
    "/v1/customers": { get: {}, post: {} },
    "/v1/subscriptions/{id}/items/{item}": {
      patch: { requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Item" } } } } },
    },
  },
  components: { schemas: { Item: { type: "object" } } },
};

test("resolveDocsUrl only allows https docs.onvopay.com and prefers the .md twin", () => {
  assert.equal(resolveDocsUrl("/en/payments/subscriptions"), "https://docs.onvopay.com/en/payments/subscriptions.md");
  assert.equal(resolveDocsUrl("https://docs.onvopay.com/openapi.yaml"), "https://docs.onvopay.com/openapi.yaml");
  assert.throws(() => resolveDocsUrl("https://evil.example/x"));
  assert.throws(() => resolveDocsUrl("http://docs.onvopay.com/x"));
  assert.throws(() => resolveDocsUrl("https://docs.onvopay.com.evil.com/x"));
  assert.throws(() => resolveDocsUrl("//evil.example/x"));
  assert.throws(() => resolveDocsUrl(""));
});

test("parseLlmsIndex + searchIndex rank title matches first", () => {
  const idx = parseLlmsIndex("## Guides\n- [Subscriptions](https://docs.onvopay.com/en/payments/subscriptions.md): charges\n## API\n- [Update a Subscription Item](https://docs.onvopay.com/en/api/x.md): item\n- [Refunds](https://docs.onvopay.com/en/payments/refunds.md): return money");
  assert.equal(idx.length, 3);
  assert.equal(idx[1].section, "API");
  const hits = searchIndex(idx, "subscription item");
  assert.equal(hits[0].title, "Update a Subscription Item");
  assert.equal(searchIndex(idx, "zzz").length, 0);
});

test("endpointSchema resolves templated paths and rejects unknown ones", () => {
  assert.equal(findSpecPath(spec, "/v1/subscriptions/abc123/items/it_1"), "/v1/subscriptions/{id}/items/{item}");
  const s = endpointSchema(spec, "PATCH", "/v1/subscriptions/abc/items/it");
  assert.equal(s.method, "PATCH");
  assert.ok(!JSON.stringify(s).includes('"$ref"'));
  assert.throws(() => endpointSchema(spec, "GET", "/v1/nope"), /No endpoint/);
  assert.throws(() => endpointSchema(spec, "DELETE", "/v1/customers"), /available/);
});
