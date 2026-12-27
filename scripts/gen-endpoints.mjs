// Regenerates endpoints.json (compact endpoint index) from ONVO's published OpenAPI spec.
import { writeFileSync } from "node:fs";
import { parse } from "yaml";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const res = await fetch("https://docs.onvopay.com/openapi.yaml");
if (!res.ok) throw new Error(`spec download failed (${res.status})`);
const spec = parse(await res.text());
const out = [];
for (const [path, item] of Object.entries(spec.paths ?? {})) {
  for (const method of ["get", "post", "put", "patch", "delete"]) {
    const op = item[method];
    if (!op) continue;
    out.push({
      method: method.toUpperCase(),
      path,
      tag: op.tags?.[0] ?? "",
      summary: op.summary ?? "",
      auth: (op.security ?? []).map((s) => Object.keys(s)[0]).join(",") || "SecretApiKey",
      query: (op.parameters ?? []).filter((p) => p.in === "query").map((p) => p.name),
    });
  }
}
writeFileSync(join(here, "..", "endpoints.json"), JSON.stringify(out, null, 1) + "\n");
console.log(`endpoints.json: ${out.length} operations`);
