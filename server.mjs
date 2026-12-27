#!/usr/bin/env node
// Global ONVO (OnvoPay) MCP server. stdio transport; works with any MCP client.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  BASE_URL, LIST_RESOURCES, keyMode, loadSecretKey, matchWriteAction, normalizePath,
  onvoFetch, appUserIdFrom, appUserUrl, redact, scrubSecrets, truncate, writeAllowed, writesEnabled,
} from "./lib.mjs";
import {
  DOCS_ORIGIN, endpointSchema, fetchDocsText, loadOpenApi, parseLlmsIndex, resolveDocsUrl, searchIndex,
} from "./docs.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const endpoints = JSON.parse(readFileSync(join(here, "endpoints.json"), "utf8"));

let cachedKey; // resolved lazily so a missing key gives a tool error, not a crash at startup
function secretKey() {
  if (cachedKey === undefined) cachedKey = loadSecretKey();
  return cachedKey;
}

function asResult(payload, isError = false) {
  const text = redact(typeof payload === "string" ? payload : JSON.stringify(scrubSecrets(payload), null, 2), secretKey());
  return { content: [{ type: "text", text: truncate(text) }], ...(isError ? { isError: true } : {}) };
}

async function call(args) {
  try {
    const r = await onvoFetch({ key: secretKey(), ...args });
    return r.ok ? asResult(r.data) : asResult({ status: r.status, error: r.data }, true);
  } catch (e) {
    return asResult(`ONVO request failed: ${e instanceof Error ? e.message : String(e)}`, true);
  }
}

const server = new McpServer({ name: "onvopay", version: "1.2.0" });
const READ = { readOnlyHint: true, openWorldHint: true };

server.registerTool(
  "onvo_status",
  {
    description:
      "Shows which ONVO environment the configured key targets (live/test), whether writes are enabled, and the API base URL. Never reveals the key.",
    inputSchema: {},
    annotations: READ,
  },
  async () => {
    let mode = "none";
    let problem;
    try { mode = keyMode(secretKey()); } catch (e) { problem = e.message; }
    return asResult({ base_url: BASE_URL, key_mode: mode, writes_enabled: writesEnabled(), price_writes_enabled: writeAllowed({ optIn: "ONVO_MCP_ALLOW_PRICE_WRITES" }), ...(problem ? { problem } : {}) });
  },
);

server.registerTool(
  "onvo_list_endpoints",
  {
    description: "Searches the bundled ONVO API index (method, path, summary, query params). Use before onvo_get for unfamiliar resources.",
    inputSchema: { query: z.string().optional().describe("Case-insensitive text matched against path, tag and summary") },
    annotations: { readOnlyHint: true },
  },
  async ({ query }) => {
    const q = query?.toLowerCase();
    const rows = endpoints.filter((e) => !q || `${e.path} ${e.tag} ${e.summary}`.toLowerCase().includes(q));
    return asResult(rows);
  },
);

// ---- Public docs (https://docs.onvopay.com). Read-only, never uses the API key. ----
// Spec paths contain "{id}" templates, which the API-call path check rejects.
function schemaPath(path) {
  const p = String(path ?? "").trim();
  if (!/^\/v1\/[A-Za-z0-9_\-./{}]*$/.test(p) || p.includes("..") || p.includes("//")) {
    throw new Error(`Invalid path "${p}". Use an ONVO path like /v1/subscriptions/{id}.`);
  }
  return p.replace(/\/+$/, "");
}

function docsError(e) {
  return asResult(`ONVO docs request failed: ${e instanceof Error ? e.message : String(e)}`, true);
}

server.registerTool(
  "onvo_docs_search",
  {
    description:
      "Searches the official ONVO docs index (guides + API pages from docs.onvopay.com/en/llms.txt). Returns title, url and description; read a hit with onvo_docs_page. Start here for concepts (subscriptions, schedules, webhooks, 3DS, refunds).",
    inputSchema: {
      query: z.string().optional().describe("Space-separated terms; omit to list the whole index"),
      limit: z.number().int().min(1).max(100).optional().describe("Default 10"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ query, limit }) => {
    try {
      const index = parseLlmsIndex(await fetchDocsText(`${DOCS_ORIGIN}/en/llms.txt`));
      return asResult(searchIndex(index, query, limit ?? 10));
    } catch (e) { return docsError(e); }
  },
);

server.registerTool(
  "onvo_docs_page",
  {
    description:
      "Reads one ONVO docs page as Markdown. Accepts a full docs.onvopay.com URL or a path such as /en/payments/subscriptions. Other hosts are rejected. For an endpoint's exact request/response shape prefer onvo_endpoint_schema.",
    inputSchema: { page: z.string().describe("docs.onvopay.com URL or path, e.g. /en/payments/subscription-schedules") },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ page }) => {
    try { return asResult(await fetchDocsText(resolveDocsUrl(page))); } catch (e) { return docsError(e); }
  },
);

server.registerTool(
  "onvo_endpoint_schema",
  {
    description:
      "Returns the full contract of one ONVO endpoint from the live OpenAPI spec: parameters, request body schema (all properties, required, enums) and responses, with $refs resolved. Use before onvo_write or when an API call fails validation (e.g. 'property x should not exist').",
    inputSchema: {
      method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
      path: z.string().describe("e.g. /v1/subscriptions/{id}/items/{item}; concrete ids are accepted too"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ method, path }) => {
    try {
      const { spec, source } = await loadOpenApi();
      return asResult({ spec_source: source, ...endpointSchema(spec, method, schemaPath(path)) });
    } catch (e) { return docsError(e); }
  },
);

const pageParams = {
  limit: z.number().int().min(1).max(100).optional().describe("1-100, ONVO default 10"),
  startingAfter: z.string().optional().describe("Cursor: id of the last object of the previous page"),
  endingBefore: z.string().optional().describe("Cursor: id of the first object of the next-newer page"),
};

server.registerTool(
  "onvo_list",
  {
    description:
      "Lists ONVO objects (payment-intents, customers, payment-methods, products, prices, coupons, invoices, subscriptions, connected-accounts, mobile-transfers) with cursor pagination and optional createdAt filters. Read-only.",
    inputSchema: {
      resource: z.enum(Object.keys(LIST_RESOURCES)),
      ...pageParams,
      email: z.string().optional().describe("Filter (customers)"),
      createdAtGte: z.string().optional().describe("ISO 8601 UTC, createdAt >="),
      createdAtLte: z.string().optional().describe("ISO 8601 UTC, createdAt <="),
      createdAtGt: z.string().optional(),
      createdAtLt: z.string().optional(),
    },
    annotations: READ,
  },
  async ({ resource, createdAtGte, createdAtLte, createdAtGt, createdAtLt, ...rest }) =>
    call({
      method: "GET",
      path: LIST_RESOURCES[resource],
      query: {
        ...rest,
        "createdAt[gte]": createdAtGte,
        "createdAt[lte]": createdAtLte,
        "createdAt[gt]": createdAtGt,
        "createdAt[lt]": createdAtLt,
      },
    }),
);

server.registerTool(
  "onvo_get",
  {
    description:
      "GET any ONVO /v1 path (e.g. /v1/payment-intents/{id}, /v1/customers/{id}/payment-methods, /v1/refunds/{id}). Read-only.",
    inputSchema: {
      path: z.string().describe("Absolute API path starting with /v1/"),
      query: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
    },
    annotations: READ,
  },
  async ({ path, query }) => call({ method: "GET", path, query }),
);

server.registerTool(
  "onvo_payment_intent_report",
  {
    description:
      "One-call diagnosis of a payment intent: the intent itself plus its customer (if any), fee/net and refunds. Flags missing customer and negative net, and links the payment to your own user id (metadata.user_id). Read-only.",
    inputSchema: { id: z.string() },
    annotations: READ,
  },
  async ({ id }) => {
    try {
      const pi = await onvoFetch({ key: secretKey(), method: "GET", path: `/v1/payment-intents/${encodeURIComponent(id)}` });
      if (!pi.ok) return asResult({ status: pi.status, error: pi.data }, true);
      const d = pi.data ?? {};
      const customerId = d.customerId ?? d.customer?.id ?? null;
      let customer = null;
      if (customerId) {
        const c = await onvoFetch({ key: secretKey(), method: "GET", path: `/v1/customers/${encodeURIComponent(customerId)}` });
        customer = c.ok ? c.data : { status: c.status, error: c.data };
      }
      const flags = [];
      if (!customerId) flags.push("NO_CUSTOMER: payment is not attached to any ONVO customer");
      const fee = Number(d.feeAmount ?? d.fee ?? NaN);
      const amount = Number(d.amount ?? NaN);
      if (Number.isFinite(fee) && Number.isFinite(amount) && amount - fee < 0) flags.push("NEGATIVE_NET: fee exceeds amount");
      const userId = appUserIdFrom(d, customer);
      if (!userId) flags.push("NO_APP_USER: no user id on metadata or customer description");
      return asResult({
        flags,
        app_user_id: userId,
        app_user_url: appUserUrl(userId),
        payment_intent: d,
        customer,
      });
    } catch (e) {
      return asResult(`ONVO request failed: ${e instanceof Error ? e.message : String(e)}`, true);
    }
  },
);

server.registerTool(
  "onvo_write",
  {
    description:
      "Performs an allowlisted ONVO write. DISABLED unless the server runs with ONVO_MCP_ALLOW_WRITES=1 (ONVO_MCP_ALLOW_PRICE_WRITES=1 allows only POST /v1/prices, which needs confirm=true after the user approved the exact product, amount, currency and interval). Allowed: POST /v1/prices, /v1/customers, /v1/customers/{id}, /v1/payment-intents, /v1/payment-intents/{id}/cancel, /v1/payment-intents/{id}/capture, /v1/refunds, and DELETE /v1/subscriptions/{id} (cancel a subscription: TEST keys only). Capture and refunds move money and require confirm=true after the user explicitly approved the exact amount and target; cancelling a subscription also requires confirm=true after the user approved that exact subscription id. Nothing else (confirm, other deletes) is reachable.",
    inputSchema: {
      method: z.enum(["POST", "DELETE"]),
      path: z.string(),
      body: z.record(z.any()).optional(),
      confirm: z.boolean().optional().describe("Required true for actions that move money or change billing"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  async ({ method, path, body, confirm }) => {
    let p;
    try { p = normalizePath(path); } catch (e) { return asResult(e.message, true); }
    const action = matchWriteAction(method, p);
    if (!action) return asResult(`Not an allowed write: ${method} ${p}`, true);
    if (!writeAllowed(action)) {
      return asResult(`Writes are disabled. Start the server with ${action.optIn ? `${action.optIn}=1 or ` : ""}ONVO_MCP_ALLOW_WRITES=1 to enable "${action.name}".`, true);
    }
    if (action.testKeyOnly) {
      let mode = "none";
      try { mode = keyMode(secretKey()); } catch (e) { return asResult(e.message, true); }
      if (mode !== "test") {
        return asResult(`"${action.name}" is only allowed with a TEST key (this key is: ${mode}).`, true);
      }
    }
    if ((action.moneyMoving || action.needsConfirm) && confirm !== true) {
      const why = action.moneyMoving ? "moves money" : "changes billing";
      return asResult(`"${action.name}" ${why}. Ask the user to approve the exact amount/target, then call again with confirm=true.`, true);
    }
    return call({ method, path: p, ...(method === "DELETE" ? {} : { body: body ?? {} }) });
  },
);

await server.connect(new StdioServerTransport());
