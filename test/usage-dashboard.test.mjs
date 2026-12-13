/**
 * Usage dashboard tests. Self-contained: they start their own server on a spare port with a
 * small log file, and call no upstream service.
 *
 *   node --test test/usage-dashboard.test.mjs
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SERVER = fileURLToPath(new URL("../server.mjs", import.meta.url));
const PORT = 20000 + Math.floor(Math.random() * 20000);
const ROOT = `http://127.0.0.1:${PORT}/mcp`;

const now = Date.now();
const iso = (msAgo) => new Date(now - msAgo).toISOString();
const call = (site, tool, status, msAgo, extra = {}) =>
  JSON.stringify({ ts: iso(msAgo), event: "tool_call", ...(site && { site }), tool, status, ms: 10, ...extra });

// Oldest first, as the server writes them.
const LOG_LINES = [
  call(null, "kb_relations", "ok", 100 * 86_400_000),                   // before multi-site routing: no site
  call("alpha", "solr_search", "ok", 3.5 * 86_400_000, { session: "s1" }),
  call("alpha", "solr_search", "error", 2 * 3_600_000, { session: "s1" }),
  JSON.stringify({ ts: iso(60_000), event: "resource_read", site: "alpha", status: "ok" }),
  "not json at all",
  call("beta", "mongo_find", "ok", 30 * 60_000, { session: "s2" }),
  call("alpha", "gene_search", "ok", 60_000, { session: "s3" }),
];
// The server can be killed mid-append, so the file may end in half a line.
const TORN_TAIL = '{"ts":"' + iso(0) + '","event":"tool_call","site":"alpha","tool":"solr_se';

let dir, logFile, child;

async function usage(site, query = "") {
  const res = await fetch(`${ROOT}${site ? "/" + site : ""}/usage/data${query}`);
  assert.equal(res.status, 200);
  return res.json();
}

async function waitFor(fn, what) {
  for (let i = 0; i < 100; i++) {
    try { const v = await fn(); if (v) return v; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gramene-mcp-usage-"));
  logFile = path.join(dir, "mcp.log");
  fs.writeFileSync(logFile, LOG_LINES.join("\n") + "\n" + TORN_TAIL);
  child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      MCP_HOST: "127.0.0.1",
      MCP_PORT: String(PORT),
      MCP_LOG_FILE: logFile,
      GRAMENE_SITES: "alpha=http://127.0.0.1:9/alpha,beta=http://127.0.0.1:9/beta",
    },
    stdio: "ignore",
  });
  await waitFor(async () => (await usage()).replaying === false, "the log replay");
});

after(() => {
  child?.kill();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("usage dashboard", () => {
  it("covers the last week unless asked otherwise", async () => {
    const d = await usage();
    assert.equal(d.source, "file");
    assert.equal(d.range, "week");
    assert.deepEqual(d.ranges, ["day", "week", "month", "year", "all"]);
    assert.equal(d.compare, 0);
    assert.equal(d.total, 4);            // the 100-day-old call is outside the week
    assert.equal(d.allTime, 5);          // resource_read, the junk line and the torn tail are not calls
    assert.equal(d.errors, 1);
    assert.equal(d.errorRate, "25.0");
    assert.equal(d.avgMs, 10);
    assert.equal(d.calls1h, 2);
    assert.equal(d.calls24h, 3);
    assert.deepEqual(d.byTool.map((t) => [t.tool, t.calls, t.errors]), [
      ["solr_search", 2, 1], ["mongo_find", 1, 0], ["gene_search", 1, 0],
    ]);
    assert.deepEqual(d.recent.map((e) => e.tool), ["gene_search", "mongo_find", "solr_search", "solr_search"]);   // newest first
    assert.deepEqual(d.sessions.map((s) => s.session), ["s3", "s2", "s1"]);                                         // latest first
    const s1 = d.sessions.find((s) => s.session === "s1");
    assert.equal(s1.calls, 2);
    assert.equal(s1.errors, 1);
    assert.deepEqual(s1.tools, { solr_search: 2 });
    assert.ok(s1.firstSeen < s1.lastSeen);
    assert.equal(d.periods.length, 1);
    assert.equal(d.periods[0].total, 4);
    assert.equal(d.periods[0].sessions, 3);
  });

  it("narrows or widens every figure to the range asked for", async () => {
    const day = await usage(null, "?range=day");
    assert.equal(day.total, 3);
    assert.deepEqual(day.byTool.map((t) => t.tool), ["solr_search", "mongo_find", "gene_search"]);
    assert.equal(day.recent.length, 3);
    const s1 = day.sessions.find((s) => s.session === "s1");
    assert.equal(s1.calls, 1);           // only its call inside the day
    assert.equal(s1.errors, 1);

    assert.equal((await usage(null, "?range=month")).total, 4);
    assert.equal((await usage(null, "?range=year")).total, 5);

    const all = await usage(null, "?range=all");
    assert.equal(all.total, 5);
    assert.equal(all.errorRate, "20.0");
    assert.deepEqual(all.byTool.map((t) => [t.tool, t.calls]), [
      ["solr_search", 2], ["kb_relations", 1], ["mongo_find", 1], ["gene_search", 1],
    ]);
    assert.equal(all.recent.length, 5);
    assert.equal(all.periods[0].from, null);
    assert.equal(all.firstCall, JSON.parse(LOG_LINES[0]).ts);
  });

  it("sets up to five earlier periods of the same length beside the current one", async () => {
    const d = await usage(null, "?range=day&compare=5");
    assert.equal(d.compare, 5);
    assert.deepEqual(d.periods.map((p) => p.offset), [0, 1, 2, 3, 4, 5]);
    assert.deepEqual(d.periods.map((p) => p.total), [3, 0, 0, 1, 0, 0]);   // the 3.5-day-old call is three days back
    assert.deepEqual(d.periods[3].byTool.map((t) => [t.tool, t.calls]), [["solr_search", 1]]);
    assert.equal(d.periods[3].sessions, 1);
    assert.equal(d.periods[0].sessions, 3);
    for (let k = 0; k < 5; k++) {
      assert.equal(d.periods[k].from, d.periods[k + 1].to, "periods meet end to end");
      assert.equal(Date.parse(d.periods[k].to) - Date.parse(d.periods[k].from), 86_400_000);
    }
    assert.equal(d.total, d.periods[0].total);

    assert.deepEqual((await usage(null, "?range=week&compare=1")).periods.map((p) => p.total), [4, 0]);
    assert.deepEqual((await usage(null, "?range=month&compare=3")).periods.map((p) => p.total), [4, 0, 0, 1]);   // 100 days is three 30-day months back

    const all = await usage(null, "?range=all&compare=3");   // all time has nothing before it
    assert.equal(all.compare, 0);
    assert.equal(all.periods.length, 1);
  });

  it("rejects a range or a comparison it does not offer", async () => {
    for (const q of ["?range=fortnight", "?compare=6", "?compare=-1", "?compare=1.5", "?range=day&compare=two"]) {
      const res = await fetch(`${ROOT}/usage/data${q}`);
      assert.equal(res.status, 400, q);
      assert.ok((await res.json()).error);
    }
  });

  it("keeps each site's dashboard to that site's calls", async () => {
    const alpha = await usage("alpha");
    assert.equal(alpha.total, 3);
    assert.equal(alpha.allTime, 3);
    assert.equal(alpha.errors, 1);
    assert.deepEqual(alpha.sessions.map((s) => s.session), ["s3", "s1"]);
    assert.ok(alpha.recent.every((e) => e.site === "alpha"));
    assert.deepEqual((await usage("alpha", "?range=day&compare=3")).periods.map((p) => p.total), [2, 0, 0, 1]);

    const beta = await usage("beta");
    assert.equal(beta.total, 1);
    assert.deepEqual(beta.byTool.map((t) => t.tool), ["mongo_find"]);
  });

  it("serves a page with the range and comparison controls", async () => {
    const html = await (await fetch(`${ROOT}/alpha/usage`)).text();
    assert.match(html, /id="ranges"/);
    assert.match(html, /id="compare"/);
    assert.match(html, /\/mcp\/alpha\/usage\/data\?range=/);
  });

  it("adds a call made now to its site and to the all-sites view, and to the file", async () => {
    const res = await fetch(`${ROOT}/beta`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "<b>no_such_tool</b>", arguments: {} } }),
    });
    assert.equal(res.status, 200);
    assert.ok((await res.json()).error, "an unknown tool is an RPC error");

    const beta = await usage("beta");
    assert.equal(beta.total, 2);
    assert.equal(beta.errors, 1);
    assert.equal(beta.recent[0].tool, "<b>no_such_tool</b>");
    assert.equal(beta.calls1h, 2);

    const all = await usage(null, "?range=all");
    assert.equal(all.total, 6);
    assert.equal(all.recent[0].tool, "<b>no_such_tool</b>");
    assert.equal((await usage("alpha")).total, 3);

    await waitFor(() => fs.readFileSync(logFile, "utf8").includes("no_such_tool"), "the log append");
  });
});
