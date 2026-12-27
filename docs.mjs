// Read-only access to the public ONVO docs (https://docs.onvopay.com).
// Never sends the API key; only docs.onvopay.com over https is reachable.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";

export const DOCS_ORIGIN = "https://docs.onvopay.com";
const here = dirname(fileURLToPath(import.meta.url));
const LOCAL_OPENAPI = join(here, "scripts", "openapi.yaml");
const TTL_MS = 60 * 60 * 1000;
const cache = new Map(); // url -> { at, value }

/** Accepts "/en/api/x", "en/api/x" or a full docs.onvopay.com URL; returns a safe https URL. */
export function resolveDocsUrl(input) {
  const raw = String(input ?? "").trim();
  if (!raw) throw new Error("A docs path or URL is required");
  const url = new URL(raw, `${DOCS_ORIGIN}/`);
  if (url.protocol !== "https:" || url.hostname !== "docs.onvopay.com" || url.port) {
    throw new Error("Only https://docs.onvopay.com pages can be read");
  }
  url.hash = "";
  url.search = "";
  // Every page has a Markdown twin; prefer it over the HTML shell.
  if (!/\.[a-z0-9]+$/i.test(url.pathname)) url.pathname = `${url.pathname.replace(/\/$/, "")}.md`;
  return url.toString();
}

export async function fetchDocsText(url, { fetchImpl = fetch, timeoutMs = 20_000, now = Date.now() } = {}) {
  const hit = cache.get(url);
  if (hit && now - hit.at < TTL_MS) return hit.value;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "text/markdown,text/plain,*/*" } });
  if (!res.ok) throw new Error(`docs request failed (${res.status}) for ${url}`);
  const value = await res.text();
  cache.set(url, { at: now, value });
  return value;
}

/** Parses llms.txt lines like `- [Title](url): description` under `## Section` headings. */
export function parseLlmsIndex(text) {
  const out = [];
  let section = "";
  for (const line of text.split(/\r?\n/)) {
    const h = line.match(/^##\s+(.+)$/);
    if (h) { section = h[1].trim(); continue; }
    const m = line.match(/^- \[([^\]]+)\]\(([^)]+)\)(?::\s*(.*))?$/);
    if (m) out.push({ section, title: m[1], url: m[2], description: m[3] ?? "" });
  }
  return out;
}

/** Ranks pages by how many query terms appear (title weighs more than description/url). */
export function searchIndex(entries, query, limit = 10) {
  const terms = String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return entries.slice(0, limit);
  return entries
    .map((e) => {
      const title = e.title.toLowerCase();
      const rest = `${e.description} ${e.url}`.toLowerCase();
      let score = 0;
      for (const t of terms) {
        if (title.includes(t)) score += 3;
        if (rest.includes(t)) score += 1;
      }
      return { e, score };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((r) => r.e);
}

/** Live OpenAPI (the bundled copy goes stale); falls back to the local file when offline. */
export async function loadOpenApi(opts = {}) {
  try {
    return { spec: parseYaml(await fetchDocsText(`${DOCS_ORIGIN}/openapi.yaml`, opts)), source: "live" };
  } catch (e) {
    // The local copy is optional: it is ONVO's document and is not shipped here.
    let local;
    try { local = readFileSync(LOCAL_OPENAPI, "utf8"); } catch { throw e; }
    return { spec: parseYaml(local), source: `local copy (live fetch failed: ${e.message})` };
  }
}

function deref(spec, node, seen = new Set(), depth = 0) {
  if (node === null || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map((n) => deref(spec, n, seen, depth));
  if (typeof node.$ref === "string") {
    const ref = node.$ref;
    if (seen.has(ref) || depth > 12) return { $circular: ref };
    const target = ref.replace(/^#\//, "").split("/").reduce((acc, k) => acc?.[k.replace(/~1/g, "/").replace(/~0/g, "~")], spec);
    if (target === undefined) return { $unresolved: ref };
    return deref(spec, target, new Set(seen).add(ref), depth + 1);
  }
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, deref(spec, v, seen, depth)]));
}

const segs = (p) => p.replace(/^\/+|\/+$/g, "").split("/");

/** Finds the spec path for a concrete or templated path ("{x}" segments match any value). */
export function findSpecPath(spec, path) {
  const want = segs(path);
  for (const candidate of Object.keys(spec.paths ?? {})) {
    const have = segs(candidate);
    if (have.length === want.length && have.every((s, i) => (s.startsWith("{") && s.endsWith("}")) || s === want[i])) return candidate;
  }
  return null;
}

/** Full contract of one endpoint (parameters, request body, responses) with $refs resolved. */
export function endpointSchema(spec, method, path) {
  const specPath = findSpecPath(spec, path);
  if (!specPath) throw new Error(`No endpoint matches ${path}. Use onvo_list_endpoints or onvo_docs_search.`);
  const op = spec.paths[specPath][String(method).toLowerCase()];
  if (!op) {
    const have = Object.keys(spec.paths[specPath]).filter((k) => /^(get|post|put|patch|delete)$/.test(k)).map((k) => k.toUpperCase());
    throw new Error(`${specPath} has no ${String(method).toUpperCase()}; available: ${have.join(", ")}`);
  }
  return deref(spec, {
    method: String(method).toUpperCase(),
    path: specPath,
    summary: op.summary,
    description: op.description,
    parameters: op.parameters,
    requestBody: op.requestBody,
    responses: op.responses,
  });
}
