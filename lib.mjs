import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const BASE_URL = process.env.ONVO_BASE_URL || "https://api.onvopay.com";
export const CREDENTIALS_PATH =
  process.env.ONVO_CREDENTIALS_FILE || join(homedir(), ".config", "onvopay-mcp", "credentials");

/**
 * Secret key lookup order: ONVO_SECRET_KEY env, then the credentials file
 * (KEY=VALUE lines). The file must not be readable by group/others, so the key
 * never needs to live in any client's MCP config.
 */
export function loadSecretKey(env = process.env, path = CREDENTIALS_PATH) {
  if (env.ONVO_SECRET_KEY?.trim()) return env.ONVO_SECRET_KEY.trim();
  let st;
  try {
    st = statSync(path);
  } catch {
    return null;
  }
  if (st.mode & 0o077) {
    throw new Error(
      `Credentials file ${path} is accessible by other users. Run: chmod 600 "${path}"`,
    );
  }
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?ONVO_SECRET_KEY\s*=\s*["']?([^"'\s#]+)["']?\s*$/);
    if (m) return m[1];
  }
  return null;
}

export function keyMode(key) {
  if (!key) return "none";
  if (key.startsWith("onvo_live_")) return "live";
  if (key.startsWith("onvo_test_")) return "test";
  return "unknown";
}

/** Publishable keys must never be used here: they cannot read data and signal a config mistake. */
export function assertSecretKey(key) {
  if (!key) {
    throw new Error(
      "No ONVO secret key configured. Set ONVO_SECRET_KEY or create ~/.config/onvopay-mcp/credentials (chmod 600) with ONVO_SECRET_KEY=...",
    );
  }
  if (key.includes("publishable")) {
    throw new Error("A publishable key was configured; a secret key (onvo_*_secret_key_*) is required.");
  }
}

const SENSITIVE_FIELD = /^(secret|client_?secret|api_?key|password|token)$/i;

/** Masks credential-like fields ONVO echoes back (e.g. customer.secret) before they reach the model. */
export function scrubSecrets(value) {
  if (Array.isArray(value)) return value.map(scrubSecrets);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, SENSITIVE_FIELD.test(k) && typeof v === "string" ? "[REDACTED]" : scrubSecrets(v)]),
    );
  }
  return value;
}

export function redact(text, key) {
  if (!key) return text;
  return text.split(key).join("[REDACTED_KEY]");
}

const SAFE_PATH = /^\/v1\/[A-Za-z0-9_\-./]*$/;

/** Only /v1 paths, no traversal, no query string inside the path. */
export function normalizePath(path) {
  if (typeof path !== "string" || !SAFE_PATH.test(path) || path.includes("..") || path.includes("//")) {
    throw new Error(`Invalid path "${path}". Use an ONVO API path like /v1/payment-intents/{id}.`);
  }
  return path.replace(/\/+$/, "");
}

/**
 * Writes are an explicit allowlist, never "any POST". Confirming a payment,
 * deleting objects and anything not listed here stay out of reach.
 * `moneyMoving` actions additionally demand `confirm: true` from the caller, as
 * do destructive ones flagged `needsConfirm`. `testKeyOnly` actions are refused
 * unless the configured key is a test key.
 */
export const WRITE_ACTIONS = [
  { re: /^\/v1\/customers$/, method: "POST", name: "create customer", moneyMoving: false },
  { re: /^\/v1\/customers\/[\w-]+$/, method: "POST", name: "update customer", moneyMoving: false },
  { re: /^\/v1\/payment-intents$/, method: "POST", name: "create payment intent", moneyMoving: false },
  { re: /^\/v1\/payment-intents\/[\w-]+\/cancel$/, method: "POST", name: "cancel payment intent", moneyMoving: false },
  { re: /^\/v1\/payment-intents\/[\w-]+\/capture$/, method: "POST", name: "capture payment intent", moneyMoving: true },
  { re: /^\/v1\/refunds$/, method: "POST", name: "create refund", moneyMoving: true },
  // A price decides what future checkouts charge, so it needs confirm=true. It has
  // its own opt-in so it can be allowed without opening customers or refunds.
  { re: /^\/v1\/prices$/, method: "POST", name: "create price", moneyMoving: false, needsConfirm: true, optIn: "ONVO_MCP_ALLOW_PRICE_WRITES" },
  // Cancelling a subscription is a DELETE and stops its billing. Destructive but
  // not money-moving, so it is limited to TEST keys and always needs confirm=true.
  { re: /^\/v1\/subscriptions\/[\w-]+$/, method: "DELETE", name: "cancel subscription", moneyMoving: false, testKeyOnly: true, needsConfirm: true },
];

export function matchWriteAction(method, path) {
  return WRITE_ACTIONS.find((a) => a.method === method && a.re.test(path)) ?? null;
}

export function writesEnabled(env = process.env) {
  return env.ONVO_MCP_ALLOW_WRITES === "1";
}

/** The general switch opens every allowlisted write; `optIn` opens only its own. */
export function writeAllowed(action, env = process.env) {
  return writesEnabled(env) || (action.optIn !== undefined && env[action.optIn] === "1");
}

export function buildQuery(params = {}) {
  const usp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    usp.set(k, String(v));
  }
  const s = usp.toString();
  return s ? `?${s}` : "";
}

export const MAX_OUTPUT_CHARS = 60_000;

export function truncate(text, max = MAX_OUTPUT_CHARS) {
  return text.length <= max ? text : `${text.slice(0, max)}\n…[truncated ${text.length - max} chars; narrow the query or lower limit]`;
}

export const LIST_RESOURCES = {
  "payment-intents": "/v1/payment-intents/account",
  customers: "/v1/customers",
  "payment-methods": "/v1/payment-methods",
  products: "/v1/products",
  prices: "/v1/prices",
  coupons: "/v1/coupons",
  invoices: "/v1/invoices",
  subscriptions: "/v1/subscriptions",
  "connected-accounts": "/v1/connected-accounts",
  "mobile-transfers": "/v1/mobile-transfers/list",
};

export async function onvoFetch({ key, method, path, query, body, fetchImpl = fetch, timeoutMs = 20_000 }) {
  assertSecretKey(key);
  const url = `${BASE_URL}${normalizePath(path)}${buildQuery(query)}`;
  const res = await fetchImpl(url, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      Accept: "application/json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { ok: res.ok, status: res.status, data };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Your own user id on a PaymentIntent: `metadata.user_id`, else a customer
 * description written as `user:<uuid>` (or `portal_user:<uuid>`).
 */
export function appUserIdFrom(paymentIntent, customer) {
  const fromMeta = paymentIntent?.metadata?.user_id;
  if (typeof fromMeta === "string" && UUID.test(fromMeta)) return fromMeta;
  const m = /^(?:portal_)?user:(.+)$/.exec(String(customer?.description ?? "").trim());
  return m && UUID.test(m[1]) ? m[1] : null;
}

/** Link to that user in your own tooling, from a template such as `https://app.example/users/{id}`. */
export function appUserUrl(userId, template = process.env.ONVO_MCP_USER_URL_TEMPLATE) {
  return userId && template ? template.replaceAll("{id}", encodeURIComponent(userId)) : null;
}
