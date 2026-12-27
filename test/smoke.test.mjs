import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

test("server lists tools over stdio and onvo_status never leaks the key", async () => {
  const server = fileURLToPath(new URL("../server.mjs", import.meta.url));
  const child = spawn("node", [server], {
    env: { ...process.env, ONVO_SECRET_KEY: "onvo_test_secret_key_zzz", ONVO_MCP_ALLOW_WRITES: "", ONVO_MCP_ALLOW_PRICE_WRITES: "" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = [];
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
  });
  const send = (o) => child.stdin.write(JSON.stringify(o) + "\n");
  const waitFor = async (id) => { for (let n = 0; n < 100; n++) { const m = lines.find((l) => l.id === id); if (m) return m; await new Promise((r) => setTimeout(r, 50)); } throw new Error(`no reply ${id}`); };
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
  await waitFor(1);
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const tools = (await waitFor(2)).result.tools.map((t) => t.name).sort();
  assert.deepEqual(tools, ["onvo_docs_page", "onvo_docs_search", "onvo_endpoint_schema", "onvo_get", "onvo_list", "onvo_list_endpoints", "onvo_payment_intent_report", "onvo_status", "onvo_write"]);
  send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "onvo_status", arguments: {} } });
  const status = JSON.stringify((await waitFor(3)).result);
  assert.match(status, /test/);
  assert.doesNotMatch(status, /zzz/);
  assert.match(status, /writes_enabled\\": false/);
  send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "onvo_write", arguments: { method: "POST", path: "/v1/refunds", body: {} } } });
  const w = (await waitFor(4)).result;
  assert.equal(w.isError, true);
  assert.match(w.content[0].text, /Writes are disabled/);
  send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "onvo_write", arguments: { method: "POST", path: "/v1/prices", body: {}, confirm: true } } });
  assert.match((await waitFor(5)).result.content[0].text, /Writes are disabled/);
  child.kill();
});
