import fs from "node:fs";
import http from "node:http";
import readline from "node:readline";
import { randomUUID } from "node:crypto";

/**
 * Gramene MCP Server — bridges Claude to the public Gramene REST API
 * (https://data.gramene.org).
 *
 * Environment variables:
 *   MCP_HOST             Listen address          (default: 127.0.0.1)
 *   MCP_PORT             Listen port             (default: 8787)
 *   MCP_ALLOWED_ORIGINS  Comma-separated origins (default: localhost only)
 *   MCP_MAX_BODY_BYTES   Max request body size   (default: 1048576 / 1 MB)
 *   MCP_LOG              Set to "false" to disable JSON logging to stderr  (default: true)
 *   MCP_LOG_FILE         Path to append JSON log lines (persists across restarts). Replayed
 *                        once at startup to fill the usage dashboard; without it the
 *                        dashboard covers the calls made since the server started.
 *   MCP_UI_TBROWSE_HTML  Path to the built tbrowse MCP App page (default: ui/tbrowse.html
 *                        beside this file). When the file is missing the gene_tree_view
 *                        tool still works but returns text only.
 *
 *   GRAMENE_SITES        Sites to serve, as comma-separated id=apiBase pairs, e.g.
 *                          v69=https://data.gramene.org/v69,sorghum_v11=https://data.sorghumbase.org/sorghum_v11
 *                        or as a JSON array that can also describe each site:
 *                          [{"id":"v69","apiBase":"https://data.gramene.org/v69","description":"..."}]
 *                        Each site is served at /mcp/<id>; the first entry also
 *                        answers the bare /mcp path. Takes precedence over
 *                        GRAMENE_API_BASE.
 *   GRAMENE_API_BASE     Single-site shorthand: Gramene REST API base URL
 *                          (default: https://data.gramene.org/v69)
 *                        The site id is the URL's last path segment (e.g. v69).
 */

const HOST = process.env.MCP_HOST || "127.0.0.1";
const PORT = Number(process.env.MCP_PORT || "8787");
const MAX_BODY_BYTES = Number(process.env.MCP_MAX_BODY_BYTES || "1048576");

// --- Sites ---
// A site pairs a URL-safe id with a Gramene REST API base. MCP traffic for a
// site arrives at /mcp/<id>, and every tool call made there queries that
// site's API and fills that site's reference-doc cache.
const RESERVED_SITE_IDS = new Set(["usage"]);

function parseSites() {
  const spec = (process.env.GRAMENE_SITES || "").trim();
  let entries;
  if (/^[[{]/.test(spec)) {
    entries = JSON.parse(spec);
  } else if (spec) {
    entries = spec.split(",").map((s) => s.trim()).filter(Boolean).map((pair) => {
      const eq = pair.indexOf("=");
      if (eq <= 0) throw new Error(`GRAMENE_SITES: expected id=url, got "${pair}"`);
      return { id: pair.slice(0, eq).trim(), apiBase: pair.slice(eq + 1).trim() };
    });
  } else {
    const apiBase = process.env.GRAMENE_API_BASE || "https://data.gramene.org/v69";
    entries = [{ id: new URL(apiBase).pathname.split("/").filter(Boolean).pop() || "default", apiBase }];
  }
  if (!Array.isArray(entries)) throw new Error("GRAMENE_SITES JSON must be an array");

  const sites = new Map();
  for (const { id, apiBase, description } of entries) {
    if (typeof id !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(id) || RESERVED_SITE_IDS.has(id)) {
      throw new Error(`Invalid site id "${id}"`);
    }
    if (sites.has(id)) throw new Error(`Duplicate site id "${id}"`);
    sites.set(id, {
      id,
      apiBase: new URL(apiBase).toString().replace(/\/$/, ""),
      description: description || null,
      refCache: {
        experiments: new Map(),
        assays:      new Map(),
        PO:          new Map(),
        germplasm:   new Map(),
      },
    });
  }
  if (sites.size === 0) throw new Error("GRAMENE_SITES defines no sites");
  return sites;
}

const SITES = parseSites();
const DEFAULT_SITE = SITES.values().next().value;

// Sent as `instructions` in the initialize reply. Every site exposes the same
// tool names, so this is how a client connected to several sites tells them apart.
function siteInstructions(site) {
  return [
    `This server serves the Gramene site "${site.id}", backed by the REST API at ${site.apiBase}.`,
    site.description,
    `All tools and prompts on this server read only this site's data. Other Gramene MCP servers ` +
      `offer the same tool names for other releases or species collections: use the one whose site ` +
      `matches the user's question, and say which site results came from when several are connected.`,
    `To list this site's genome assemblies, call mongo_find with collection "maps".`,
  ].filter(Boolean).join("\n\n");
}

// Single source of truth for server identity. Used by both the MCP `initialize`
// reply (over JSON-RPC) and the GET /mcp discovery endpoint (for clients that
// want to inspect transport, protocol versions, and capabilities without an
// initialize round-trip — modeled on https://pubmed.caseyjhand.com/mcp).
const SERVER_NAME = "gramene-mcp";
const SERVER_VERSION = "0.10.0";
const SERVER_DESCRIPTION =
  "MCP server bridging AI agents to the Gramene plant genomics database " +
  "via the public REST API at data.gramene.org. Tools cover gene search, " +
  "comparative genomics, expression, ontology / QTL annotations, predicted " +
  "loss-of-function germplasm, and literature cross-references.";
const SERVER_HOMEPAGE = "https://github.com/warelab/gramene-mcp";
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26"];
const SESSION_HEADER = "Mcp-Session-Id";
const SERVER_CAPABILITIES = {
  tools:     { listChanged: false },
  prompts:   { listChanged: false },
  resources: { listChanged: false },
  logging:   false,
};

// --- MCP Apps (SEP-1865, extension "io.modelcontextprotocol/ui") ---
// A tool whose definition carries `_meta.ui.resourceUri` asks the host to
// render that `ui://` resource in a sandboxed iframe next to the tool result.
// The page is one self-contained HTML file, built from apps/tbrowse into
// ui/tbrowse.html (see apps/tbrowse/vite.config.js) and read once at startup.
const UI_MIME_TYPE = "text/html;profile=mcp-app";
const TBROWSE_UI_URI = "ui://gramene-mcp/tbrowse.html";
const TBROWSE_UI_PATH =
  process.env.MCP_UI_TBROWSE_HTML || new URL("./ui/tbrowse.html", import.meta.url);

function loadUiHtml(path) {
  try {
    return fs.readFileSync(path, "utf8");
  } catch (e) {
    console.error(`MCP App page not found (${e?.message || e}); gene_tree_view will return text only. Build it with: npm run build:ui`);
    return null;
  }
}

const UI_RESOURCES = new Map();
{
  const html = loadUiHtml(TBROWSE_UI_PATH);
  if (html !== null) {
    UI_RESOURCES.set(TBROWSE_UI_URI, {
      uri: TBROWSE_UI_URI,
      name: "tbrowse_gene_tree",
      title: "Gene tree viewer (tbrowse)",
      description:
        "Interactive gene-tree viewer: phylogeny, labels, protein alignment, gene " +
        "neighbourhoods and gene structures. Rendered by hosts that support MCP Apps " +
        "when gene_tree_view is called.",
      html,
    });
  }
}

// The page fetches the tree and its companion data straight from the site's
// REST API, so that origin (and only that one) is opened in the sandbox CSP.
function uiResourceMeta(site) {
  return {
    ui: {
      csp: { connectDomains: [new URL(site.apiBase).origin] },
      prefersBorder: true,
    },
  };
}

function getServerDiscoveryDoc(site) {
  return {
    status: "ok",
    server: {
      name: SERVER_NAME,
      version: SERVER_VERSION,
      description: SERVER_DESCRIPTION,
      homepage: SERVER_HOMEPAGE,
      environment: process.env.NODE_ENV || "production",
      transport: "http",
      sessionMode: "session",
    },
    protocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
    capabilities: {
      tools:     SERVER_CAPABILITIES.tools     !== false,
      prompts:   SERVER_CAPABILITIES.prompts   !== false,
      resources: SERVER_CAPABILITIES.resources !== false,
      logging:   SERVER_CAPABILITIES.logging   !== false,
    },
    site: { id: site.id, apiBase: site.apiBase, description: site.description },
    sites: [...SITES.values()].map((s) => ({
      id: s.id, apiBase: s.apiBase, description: s.description, mcp: `/mcp/${s.id}`,
    })),
    endpoints: {
      mcp:       `/mcp/${site.id}`,
      dashboard: `/mcp/${site.id}/usage`,
      stats:     `/mcp/${site.id}/usage/data`,
    },
    auth: { mode: "none" },
  };
}

const ALLOWED_ORIGINS = new Set(
  (process.env.MCP_ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);
const ALLOW_ALL_ORIGINS = ALLOWED_ORIGINS.has("*");

// --- Logging ---
// Writes a single JSON line to stderr. Set MCP_LOG=false to suppress.
// Optionally appends to MCP_LOG_FILE for dashboard persistence across restarts.
const LOGGING_ENABLED = process.env.MCP_LOG !== "false";
const LOG_FILE = process.env.MCP_LOG_FILE || null;

function log(event) {
  if (!LOGGING_ENABLED) return;
  const entry = { ts: new Date().toISOString(), ...event };
  process.stderr.write(JSON.stringify(entry) + "\n");
  if (entry.event === "tool_call") {
    if (usageReady) recordUsage(entry);
    else usagePending.push(entry);
  }
  if (LOG_FILE) {
    fs.appendFile(LOG_FILE, JSON.stringify(entry) + "\n", () => {});
  }
}

// --- Usage stats ---
// Every tool call is kept as one row of a compact column store (23 bytes a call), in time
// order, so the dashboard can be asked for any window: a binary search finds the window's first
// row and one pass over the rest counts it. With MCP_LOG_FILE set the store is filled at
// startup by replaying the file as a stream, then by each call as it is logged. The dashboard
// never reads the file: read whole it stops fitting in one JS string at ~512 MB ("Invalid
// string length"), which once emptied every dashboard.
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
// Fixed lengths, counted back from now. A month is 30 days and a year 365.
const USAGE_RANGES = { day: DAY_MS, week: 7 * DAY_MS, month: 30 * DAY_MS, year: 365 * DAY_MS, all: Infinity };
const DEFAULT_USAGE_RANGE = "week";
const RECENT_EVENTS = 100;
const DASHBOARD_SESSIONS = 50;
const MAX_COMPARE = 5;            // earlier periods the dashboard can set beside the current one

// Tool, session and site names are stored once; rows hold their index. Index 0 means "none".
function nameTable() {
  return { names: [undefined], index: new Map() };
}

function nameIndex(table, name) {
  if (name === undefined || name === null) return 0;
  const key = String(name);
  let i = table.index.get(key);
  if (i === undefined) {
    i = table.names.length;
    table.names.push(key);
    table.index.set(key, i);
  }
  return i;
}

const USAGE_COLUMNS = ["ts", "tool", "session", "site", "ms", "failed"];
const usage = {
  n: 0,
  ts: new Float64Array(4096),       // ms since the epoch; never decreases from row to row
  tool: new Uint32Array(4096),
  session: new Uint32Array(4096),
  site: new Uint16Array(4096),
  ms: new Uint32Array(4096),
  failed: new Uint8Array(4096),
  tools: nameTable(),
  sessions: nameTable(),
  sites: nameTable(),
  siteTotals: [0],                  // all-time calls, by site index
  siteFirst: [0],                   // time of the first call, by site index
  recentAll: [],                    // the last RECENT_EVENTS events, oldest first
  recentBySite: [],                 // the same per site, by site index
};

function pushRecent(list, e) {
  list.push(e);
  if (list.length > RECENT_EVENTS) list.shift();
}

function recordUsage(e) {
  if (usage.n === usage.ts.length) {
    for (const c of USAGE_COLUMNS) {
      const bigger = new usage[c].constructor(usage[c].length * 2);
      bigger.set(usage[c]);
      usage[c] = bigger;
    }
  }
  const i = usage.n++;
  // The binary search needs rows in time order, so an entry stamped earlier than the one
  // before it (appends can land out of order by a millisecond), or not stamped, takes its time.
  const prev = i ? usage.ts[i - 1] : 0;
  const ts = Date.parse(e.ts);
  usage.ts[i] = ts >= prev ? ts : prev;
  usage.tool[i] = nameIndex(usage.tools, e.tool);
  usage.session[i] = nameIndex(usage.sessions, e.session);
  usage.ms[i] = e.ms > 0 ? Math.min(e.ms, 0xffffffff) : 0;
  usage.failed[i] = e.status === "ok" ? 0 : 1;

  const site = nameIndex(usage.sites, e.site);    // 0 for entries from before multi-site routing
  usage.site[i] = site;
  if (!usage.siteTotals[site]) usage.siteFirst[site] = usage.ts[i];
  usage.siteTotals[site] = (usage.siteTotals[site] || 0) + 1;
  pushRecent(usage.recentAll, e);
  if (site) pushRecent(usage.recentBySite[site] || (usage.recentBySite[site] = []), e);
}

// Index of the first row at or after time t (usage.n when there is none).
function firstRowAtOrAfter(t) {
  let lo = 0;
  let hi = usage.n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (usage.ts[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Count the rows of one site (every site when site is null) stamped in [from, to).
// wanted is the site's index, or -1 when it has no call yet.
function countWindow(site, wanted, from, to, withSessions) {
  const nTools = usage.tools.names.length;
  const calls = new Float64Array(nTools);
  const errs = new Float64Array(nTools);
  const msSum = new Float64Array(nTools);
  const seen = new Uint8Array(usage.sessions.names.length);
  const sessions = withSessions ? new Map() : null;
  let total = 0, errors = 0, totalMs = 0, sessionCount = 0;
  let lastSession = 0, s = null;

  const end = to === Infinity ? usage.n : firstRowAtOrAfter(to);
  for (let i = firstRowAtOrAfter(from); i < end; i++) {
    if (site && usage.site[i] !== wanted) continue;
    const t = usage.tool[i], failed = usage.failed[i], ms = usage.ms[i];
    total++; errors += failed; totalMs += ms;
    calls[t]++; errs[t] += failed; msSum[t] += ms;

    const si = usage.session[i];
    if (!si) continue;
    if (!seen[si]) { seen[si] = 1; sessionCount++; }
    if (!sessions) continue;
    if (si !== lastSession) {
      lastSession = si;
      s = sessions.get(si);
      if (!s) sessions.set(si, (s = { si, calls: 0, errors: 0, first: usage.ts[i], last: 0, tools: new Map() }));
    }
    s.calls++; s.errors += failed;
    s.last = usage.ts[i];                          // rows are in time order
    s.tools.set(t, (s.tools.get(t) || 0) + 1);
  }

  const byTool = [];
  for (let t = 0; t < nTools; t++) {
    if (!calls[t]) continue;
    byTool.push({ tool: usage.tools.names[t], calls: calls[t], errors: errs[t], totalMs: msSum[t], avgMs: Math.round(msSum[t] / calls[t]) });
  }
  byTool.sort((a, b) => b.calls - a.calls);

  return {
    total,
    errors,
    errorRate: total ? ((errors / total) * 100).toFixed(1) : "0.0",
    avgMs: total ? Math.round(totalMs / total) : 0,
    sessionCount,
    byTool,
    sessions,
  };
}

// Dashboard stats for one site (all sites when site is null) over one of USAGE_RANGES, with up
// to MAX_COMPARE earlier periods of the same length for comparison ("all" has none). Every
// top-level figure covers the current period, except calls1h, calls24h, allTime and firstCall.
function usageStats(site, range, compare) {
  const now = Date.now();
  const length = USAGE_RANGES[range];              // Infinity for "all"
  const wanted = site ? usage.sites.index.get(site.id) ?? -1 : 0;
  const earlier = length === Infinity ? 0 : compare;

  // Period k covers [now - (k+1)·length, now - k·length); period 0 is the current one.
  const periods = [];
  for (let k = 0; k <= earlier; k++) {
    const from = now - (k + 1) * length;
    const to = k ? now - k * length : Infinity;
    const w = countWindow(site, wanted, from, to, k === 0);
    periods.push({ offset: k, from, to: k ? to : now, ...w });
  }
  const current = periods[0];

  let calls1h = 0, calls24h = 0;
  for (let i = firstRowAtOrAfter(now - DAY_MS); i < usage.n; i++) {
    if (site && usage.site[i] !== wanted) continue;
    calls24h++;
    if (usage.ts[i] >= now - HOUR_MS) calls1h++;
  }

  const allTime = site ? usage.siteTotals[wanted] || 0 : usage.n;
  const first = site ? usage.siteFirst[wanted] : usage.ts[0];
  const recent = site ? usage.recentBySite[wanted] || [] : usage.recentAll;
  const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);

  return {
    range,
    ranges: Object.keys(USAGE_RANGES),
    compare: earlier,
    maxCompare: MAX_COMPARE,
    total: current.total,
    allTime,
    firstCall: allTime ? iso(first) : null,
    errors: current.errors,
    errorRate: current.errorRate,
    avgMs: current.avgMs,
    calls1h,
    calls24h,
    byTool: current.byTool,
    periods: periods.map((p) => ({
      offset: p.offset, from: iso(p.from), to: iso(p.to),
      total: p.total, errors: p.errors, errorRate: p.errorRate, avgMs: p.avgMs,
      sessions: p.sessionCount, byTool: p.byTool,
    })),
    sessions: [...current.sessions.values()]
      .sort((a, b) => b.last - a.last)
      .slice(0, DASHBOARD_SESSIONS)
      .map((x) => {
        // Keyed by a name the client sent, so it has no prototype to collide with.
        const tools = Object.create(null);
        for (const [t, n] of x.tools) tools[usage.tools.names[t]] = n;
        return {
          session: usage.sessions.names[x.si], calls: x.calls, errors: x.errors,
          firstSeen: new Date(x.first).toISOString(), lastSeen: new Date(x.last).toISOString(), tools,
        };
      }),
    recent: recent.filter((e) => !(Date.parse(e.ts) < current.from)).reverse(),
    source: LOG_FILE ? "file" : "memory",
    buffered: usage.n,
    replaying: !usageReady,
  };
}

let usageReady = true;        // false while replayLogFile is reading the file
const usagePending = [];      // calls logged during the replay; added after it, so order holds

// Fold the tool calls already in MCP_LOG_FILE into the store. Call before the server starts
// listening: the file's size is taken synchronously, so anything logged afterwards lies beyond
// it and is counted once, from usagePending.
async function replayLogFile() {
  usageReady = false;
  const t0 = Date.now();
  let size = 0;
  let events = 0;
  let error;
  try { size = fs.statSync(LOG_FILE).size; } catch { /* no log file yet */ }
  if (size > 0) {
    try {
      const input = fs.createReadStream(LOG_FILE, { end: size - 1 });
      const lines = readline.createInterface({ input, crlfDelay: Infinity });
      input.on("error", (err) => { error = err?.message || String(err); lines.close(); });
      for await (const line of lines) {
        let e;
        try { e = JSON.parse(line); } catch { continue; }   // a torn or foreign line
        if (e && e.event === "tool_call") { recordUsage(e); events++; }
      }
    } catch (err) {
      error = err?.message || String(err);
    }
  }
  for (const e of usagePending) recordUsage(e);
  usagePending.length = 0;
  usageReady = true;
  log({ event: "usage_replay", status: error ? "error" : "ok", events, bytes: size, ms: Date.now() - t0, ...(error && { error }) });
}

// --- Session tracking ---
// Sessions are created on 'initialize' and identified by a UUID returned in the
// Mcp-Session-Id response header. Clients echo it back on subsequent requests.
// Sessions older than SESSION_TTL_MS are pruned on each new initialize.
// A session belongs to the site it was initialized on.
const SESSION_TTL_MS = 24 * 3600_000; // 24 hours
const activeSessions = new Map(); // id -> { site, created, lastSeen }

function getOrCreateSession(sessionId, site) {
  if (sessionId && activeSessions.get(sessionId)?.site === site.id) return sessionId;
  return null;
}

function pruneOldSessions() {
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const [id, s] of activeSessions) {
    if (new Date(s.lastSeen).getTime() < cutoff) activeSessions.delete(id);
  }
}

// --- Per-process memo for reference collections ---
//
// expression_for_genes joins gene expression fields with experiment / assay /
// PO metadata. To keep this fast without holding an in-memory copy of those
// collections, we memoize per-id docs the first time they're fetched from the
// API. Reference data is slow-changing, so a process-lifetime cache is fine —
// restart the server to refresh. Each site keeps its own cache (site.refCache)
// since ids can resolve to different docs across releases.
async function fetchRefDocs(site, collection, ids) {
  const cache = site.refCache[collection];
  if (!cache) throw new Error(`refCache: unknown collection ${collection}`);
  const missing = [];
  for (const id of ids) if (!cache.has(id)) missing.push(id);
  if (missing.length > 0) {
    // The API caps results at 'rows' (default 20). Chunk requests to be safe.
    const CHUNK = 200;
    for (let i = 0; i < missing.length; i += CHUNK) {
      const chunk = missing.slice(i, i + CHUNK);
      // Pass idList as an array so each element is appended as its own
      // ?idList=… param — the API rejects single bare integer values.
      const docs = await apiGet(site, `/${collection}`, {
        idList: chunk.map(String),
        rows: chunk.length,
      });
      for (const doc of (Array.isArray(docs) ? docs : [])) {
        cache.set(doc._id, doc);
      }
      // Negative-cache misses so we don't refetch every call.
      for (const id of chunk) if (!cache.has(id)) cache.set(id, null);
    }
  }
  const out = new Map();
  for (const id of ids) {
    const doc = cache.get(id);
    if (doc) out.set(id, doc);
  }
  return out;
}

// --- Helpers ---
function send(res, status, bodyObj, headers = {}) {
  const body = bodyObj ? JSON.stringify(bodyObj) : "";
  res.writeHead(status, {
    "Content-Type": bodyObj
      ? "application/json; charset=utf-8"
      : "text/plain; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function jsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id, code, message, data) {
  const err = { code, message, ...(data !== undefined ? { data } : {}) };
  return { jsonrpc: "2.0", id, error: err };
}

async function readJson(req) {
  const chunks = [];
  let totalBytes = 0;
  for await (const c of req) {
    totalBytes += c.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new Error(`Request body exceeds ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) throw new Error("Empty body");
  return JSON.parse(raw);
}

const LOCALHOST_PATTERNS = [
  "http://localhost:",
  "https://localhost:",
  "http://127.0.0.1:",
  "https://127.0.0.1:",
  "http://[::1]:",
  "https://[::1]:",
];

// Origins that always pass the Origin check (in addition to localhost and any
// values configured via MCP_ALLOWED_ORIGINS). These are the well-known origins
// for hosted MCP clients that connect to public servers.
const DEFAULT_ALLOWED_ORIGINS = new Set([
  "https://claude.ai",
  "https://www.claude.ai",
  "https://api.anthropic.com",
]);

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;                      // no Origin header → allow
  if (ALLOW_ALL_ORIGINS) return true;            // MCP_ALLOWED_ORIGINS=* → allow all
  if (DEFAULT_ALLOWED_ORIGINS.has(origin)) return true;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  return LOCALHOST_PATTERNS.some((p) => origin.startsWith(p));
}

function corsHeaders(req) {
  const origin = req.headers.origin;
  // Echo back the request Origin if allowed; otherwise wildcard is fine for
  // read-only/no-auth flows but credentialed requests need an explicit echo.
  const allowOrigin = origin && originAllowed(req) ? origin : "*";
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, X-Requested-With, Mcp-Session-Id, MCP-Protocol-Version",
    "Access-Control-Expose-Headers": "Mcp-Session-Id",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

const KB_RELATIONS = {
  search_index: {
    genes: {
      endpoint: "/search",
      fields: {
        taxonomy__ancestors: {
          type: "int[]",
          references: { mongo: { collection: "taxonomy", key: "_id" } },
          description: "Taxonomy ancestor ids (match taxonomy._id)"
        },
        GO__ancestors: {
          type: "int[]",
          references: { mongo: { collection: "gene_ontology", key: "_id" } }
        },
        PO__ancestors: {
          type: "int[]",
          references: { mongo: { collection: "plant_ontology", key: "_id" } }
        },
        TO__ancestors: {
          type: "int[]",
          references: { mongo: { collection: "trait_ontology", key: "_id" } }
        },
        domains__ancestors: {
          type: "int[]",
          references: { mongo: { collection: "domains", key: "_id" } }
        },
        pathways__ancestors: {
          type: "int[]",
          references: { mongo: { collection: "pathways", key: "_id" } }
        },
        QTL_TO__ancestors: {
          type: "string[]",
          references: { mongo: { collection: "qtls", key: "_id" } },
          description: "QTL stable IDs whose interval overlaps this gene's locus. Each value joins to the qtls mongo collection (qtls._id), where each QTL document carries its TO terms, location, population, and source publications."
        },
        compara_idx: {
          type: "pint",
          description: "Single compara index for this gene (unique per species)"
        },
        compara_idx_multi: {
          type: "pint[]",
          description: "Multi-species compara index IDs for this gene. Use as the 'to' field in {!graph} traversals"
        },
        "compara_neighbors_*": {
          type: "pint[]",
          dynamicField: true,
          description: "IDs of the ±N flanking genes (e.g. compara_neighbors_10). Values are compara_idx_multi values of neighbors. Use as the 'from' field in {!graph} traversals"
        },
        pan_tree: {
          type: "string",
          description: "Pan-gene tree identifier"
        },
        // Homology fields (Ensembl Compara classification)
        // 'homologs' = all genes in the same gene tree → use gene_tree field
        // 'orthologs' = subset of homologs separated by speciation events
        // 'paralogs'  = subset of homologs separated by duplication events
        gene_tree: {
          type: "string",
          description: "Gene family tree stable ID (e.g. SB10GT_332720). All genes sharing this ID are homologs (orthologs + paralogs). Use gene_tree:<id> to retrieve the full homolog set."
        },
        gene_tree_root_taxon_id: {
          type: "pint",
          description: "NCBI taxon ID of the root node of the gene family tree. Indicates the deepest clade covered by this homolog set."
        },
        homology__all_orthologs: {
          type: "string[]",
          description: "Union of all ortholog types across all species — genes inferred to descend from the same ancestral gene via speciation (not duplication). Use this field when any ortholog is acceptable regardless of duplication history."
        },
        homology__ortholog_one2one: {
          type: "string[]",
          description: "Highest-confidence orthologs: strict 1:1 relationship — exactly one gene in each species. Implies no lineage-specific duplications since the speciation event. Preferred for cross-species functional inference (e.g. homology__ortholog_one2one:SORBI_3006G095600)."
        },
        homology__ortholog_one2many: {
          type: "string[]",
          description: "1:many orthologs — one gene in this species, multiple orthologs in the target species (duplication occurred in the target lineage after speciation). Lower confidence for 1:1 functional equivalence."
        },
        homology__ortholog_many2many: {
          type: "string[]",
          description: "Many:many orthologs — duplications occurred in both lineages after speciation. Lowest-confidence ortholog type; may include functional divergence."
        },
        homology__within_species_paralog: {
          type: "string[]",
          description: "Intra-species paralogs — genes in the same species that diverged by gene duplication. Use to find paralogous gene families within a genome."
        },
        homology__gene_split: {
          type: "string[]",
          description: "Gene-split pairs — two gene models that together represent one ancestral gene, typically due to assembly fragmentation. The split partners share a gene tree and are listed here."
        },
        "homology__*": {
          type: "string[]",
          dynamicField: true,
          description: "Other dynamic homology relationship fields following the homology__<type> pattern. The specific fields above cover all types currently populated in Gramene."
        },
        system_name: {
          type: "string",
          description: "Genome assembly identifier, e.g. 'sorghum_bicolor_btx623'. Facet on this field to count genes per genome — essential for PAV/CNV analysis across a pangenome."
        },
        transcript__length: {
          type: "pint",
          description: "Length in base pairs of the canonical transcript (longest CDS-containing isoform). Suitable for range faceting to generate transcript length distributions. E.g. range facet with start=0, end=30000, gap=500."
        },
        transcript__count: {
          type: "pint",
          description: "Number of annotated transcript isoforms for this gene locus."
        },
        transcript__exons: {
          type: "pint",
          description: "Number of exons in the canonical transcript. Range facet with start=1, end=50, gap=1 gives exon count distribution."
        },
        "protein__length": {
          type: "pint[]",
          description: "Lengths in amino acids of all annotated protein isoforms for this gene. Array because genes may have multiple isoforms."
        },
        map: {
          type: "string",
          description: "Assembly map name (e.g. GCA_000003195.3). Matches maps._id in MongoDB."
        },
        capabilities: {
          type: "string[]",
          description: "Multi-valued tag listing what data is available on the gene. Use as a fast pre-filter before expensive ancestor or facet queries. Vocabulary observed in production: 'location', 'pubs' (literature xrefs), 'taxonomy', 'xrefs', 'expression' (has *__expr / l2fc / pval Solr fields), 'familyRoot', 'homology' (Compara gene tree), 'domains' (InterPro), 'GO', 'PO', 'TO', 'pathways' (Plant Reactome), 'Grassius', 'MAKER', 'QTL_TO' (gene falls inside a curated QTL), 'VEP' (predicted loss-of-function germplasm). Examples: fq=['capabilities:expression'] (only genes with RNA-seq data); fq=['capabilities:VEP','taxonomy__ancestors:4558'] (sorghum genes with VEP coverage)."
        },
        // Literature cross-references
        "PUBMED__xrefs": {
          type: "string[]",
          description: "PubMed cross-references for this gene. Values are PMID strings (e.g. '31597271') or DOI strings prefixed with 'DOI:' (e.g. 'DOI:10.1016/j.cj.2016.06.014'). Only present on genes with capabilities:pubs. Use the pubmed_for_genes tool to collect PMID/DOI lists for a set of genes; resolve those IDs to bibliographic detail via a PubMed-focused MCP."
        },
        "GenBank__xrefs": {
          type: "string[]",
          description: "GenBank protein accession cross-references (e.g. 'EES10882')."
        },
        // VEP (Variant Effect Prediction) loss-of-function fields
        // Field name encoding: VEP__{consequence}__{zygosity}__{species}__{study_id}__attr_ss
        // Merged totals:       VEP__merged__{EMS|NAT}__attr_ss
        "VEP__*__attr_ss": {
          type: "string[]",
          dynamicField: true,
          description: "Ensembl VEP predicted loss-of-function alleles. Each field name encodes the consequence (e.g. stop_gained, splice_acceptor_variant), zygosity (het/homo), species (e.g. sorghum_bicolor), and study_id. Values are germplasm ens_id strings. Use the vep_for_gene tool to retrieve and decode these fields with full germplasm metadata."
        },
        "VEP__merged__EMS__attr_ss": {
          type: "string[]",
          description: "Union of all EMS (ethyl-methanesulfonate) mutagenesis germplasm with any LOF allele in this gene. Useful for counting total EMS knockout lines."
        },
        "VEP__merged__NAT__attr_ss": {
          type: "string[]",
          description: "Union of all natural diversity germplasm with any LOF allele in this gene. Useful for counting total natural accessions with LOF variants."
        }
      }
    },
    suggestions: {
      endpoint: "/suggest",
      queryPattern: "Server-side suggester: pass the free-text term as 'q' and the API applies its own field boosts and grouping.",
      fields: {
        name:      { type: "string",  description: "Gene or feature name" },
        ids:       { type: "string",  description: "Gene/feature identifiers" },
        synonym:   { type: "string",  description: "Synonyms and aliases" },
        text:      { type: "string",  description: "Full-text search field" },
        relevance: { type: "float",   description: "Boost score from the suggester" },
        fq_field:  { type: "string",  description: "Search-index field name to use as fq in /search" },
        fq_value:  { type: "string|int", description: "Value to filter on in /search" }
      }
    }
  },
  collections: {
    // Reachable via mongo_find / mongo_lookup_by_ids (which call the API's
    // /<collection> endpoints — see the public Gramene REST API for shapes).
    taxonomy: { key: "_id", type: "int", labelField: "name",
      description: "NCBI taxonomy nodes. _id = taxon_id integer." },
    GO: { key: "_id", type: "int", labelField: "name",
      description: "Gene Ontology terms. _id = integer part of GO:XXXXXXX. Has 'ancestors' int[] field." },
    PO: { key: "_id", type: "int", labelField: "name",
      description: "Plant Ontology terms. _id = integer part of PO:XXXXXXX. Has 'ancestors' int[] field." },
    TO: { key: "_id", type: "int", labelField: "name",
      description: "Trait Ontology terms. _id = integer part of TO:XXXXXXX. Has 'ancestors' int[] field. Use to find trait-relevant terms for QTL scoring." },
    domains: { key: "_id", type: "int", labelField: "name",
      description: "Protein domain definitions." },
    pathways: { key: "_id", type: "int", labelField: "name",
      description: "Pathway definitions." },
    genes: { key: "_id", type: "string", labelField: "name",
      description: "Gene metadata. _id = gene stable ID. Has location {region, start, end, strand, map}, xrefs, biotype, taxon_id, system_name, gene_idx. Homology subdocument: homology.gene_tree = {id, representative: {closest: {id, description, percent_identity, taxon_id}, model: {...}}, root_taxon_id}. Homology.homologous_genes mirrors the homology__* search-index fields keyed by relationship type (ortholog_one2one, ortholog_one2many, ortholog_many2many, within_species_paralog, gene_split), each containing an array of {id, system_name, ...} objects." },
    genetrees: { key: "_id", type: "string",
      description: "Compara gene trees. _id = tree stable ID (e.g. SB10GT_332720). Hierarchical node structure with taxon_id, node_type, children." },
    qtls: { key: "_id", type: "string",
      description: "QTL records. _id = QTL identifier. Has location {map, region, start, end}, source, description, and terms[] (TO term IDs like 'TO:0000396'). Use to find QTL intervals for a trait." },
    experiments: { key: "_id", type: "string",
      description: "Expression experiment metadata. _id = experiment accession (e.g. E-MTAB-5956). Has type ('Baseline'|'Differential'), taxon_id, name, description, factors[]." },
    assays: { key: "_id", type: "string",
      description: "Assay group metadata. _id = '{experiment}.{group}'. Has characteristic[] and factor[] arrays with {type, label, ontology?, id?, int_id?}. The int_id is the integer PO/EFO term ID for filtering by tissue or condition." },
    expression: { key: "_id", type: "string",
      description: "Expression values per gene. _id = gene stable ID. Dynamic keys are experiment accessions; values are arrays of {group, value} (Baseline: TPM/FPKM) or {group, l2fc, p_value} (Differential). Use expression_for_genes tool to join with assay/experiment metadata." },
    maps: { key: "_id", type: "string",
      description: "Genome assembly metadata. _id = assembly map name (e.g. GCA_000003195.3), matching the 'map' field on gene documents. Key field: in_compara (boolean) — true if this genome was included in the Compara gene tree analysis and therefore has homology/PAV data. Use this to distinguish genomes with homology info from those without before interpreting PAV/CNV facet results." },
    germplasm: { key: "_id", type: "string",
      description: "Germplasm accession metadata. _id = germplasm ens_id (e.g. 'SGT_PI514460', 'ARS105') matching values in VEP__* search-index fields. Fields: pub_id (public accession name/ID), stock_center (genebank code: ARS, IRRI, ICRISAT, sorbmutdb, NCBI, etc.), germplasm_dbid (numeric ID for stock center hyperlink), subpop (subpopulation classification), pop_id (study ID matching VEP field name). Used by vep_for_gene to enrich germplasm IDs with links and metadata." },
  }
};

// The collection names served by the /<collection> endpoints.
const COLLECTIONS = [
  "genes", "genetrees", "maps", "domains", "taxonomy",
  "GO", "PO", "TO", "qtls", "pathways",
  "expression", "assays", "experiments", "germplasm",
  // Synteny blocks from the site's compara database, one document per block per side. Present on
  // sites whose compara has synteny (not rice). Prefer the synteny_blocks tool, which does the
  // overlap query; this is for reading a block by its number (filter {block: N}).
  "synteny",
  // Rich per-gene expression summary: the Mongo source behind the expr_*__attr_*
  // search fields (tau, max_tpm, breadth, per_organ, activated_by/repressed_by).
  // Use gene_search to FIND genes by those values; this to READ one gene's profile.
  "expression_attributes",
  // "homologs" (2.68M docs) is deliberately NOT listed yet: the /{collection}
  // catch-all that serves it is fixed in the deployed swagger tree but the service
  // has not been restarted, so requests still fail. Add it once that lands.
];

// --- Gramene REST API helpers ---
function apiUrl(site, path, params) {
  const url = new URL(`${site.apiBase}${path}`);
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null) continue;
    if (k === "idList") {
      // The API's swagger declares idList as type=array (CSV). When a single
      // numeric value is passed bare (?idList=3702) the validator coerces it
      // back to an integer and rejects the request. A trailing comma forces
      // it to parse as an array.
      const values = Array.isArray(v) ? v.map(String) : [String(v)];
      let csv = values.join(",");
      if (values.length === 1) csv += ",";
      url.searchParams.set(k, csv);
    } else if (Array.isArray(v)) {
      v.forEach((x) => url.searchParams.append(k, String(x)));
    } else {
      url.searchParams.set(k, String(v));
    }
  }
  return url.toString();
}

// Requests to the Gramene API had no timeout at all: a slow Solr query (a wide facet
// over a 5.4M-doc core, say) would hang the tool call forever, and this process serves
// three sites, so one stuck call ties up a connection for everyone.
const API_TIMEOUT_MS = Number(process.env.GRAMENE_API_TIMEOUT_MS || "30000");

async function apiGet(site, path, params) {
  const url = apiUrl(site, path, params);
  const r = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  }).catch((e) => {
    if (e?.name === "TimeoutError" || /abort/i.test(e?.message || "")) {
      throw new Error(`Gramene API timed out after ${API_TIMEOUT_MS}ms on ${path} — narrow the query (fewer rows, smaller facet.limit)`);
    }
    throw e;
  });
  if (!r.ok) {
    const txt = await r.text().catch(() => "");
    throw new Error(`Gramene API HTTP ${r.status} on ${path}: ${txt || r.statusText}`);
  }
  return r.json();
}

// /search wraps the Solr genes core; it accepts standard Solr query params
// (q, fq, fl, rows, start, sort, defType, facet.*, stats.*) and returns the
// raw Solr response.
async function searchFetch(site, args) {
  const {
    q,
    fq,
    fl,
    rows = 10,
    start = 0,
    sort,
    defType,
    facet,
    stats,
  } = args || {};

  if (!q || typeof q !== "string") {
    throw new Error("search requires a non-empty string 'q'");
  }

  // The Gramene API returns no documents for a `q` whose top level is a
  // disjunction ("a:1 OR a:2", "id:(X OR Y)"), on every site, while the same
  // expression nested under a conjunction works. Anchor such queries on *:*.
  // Local-param queries ({!graph …}) are left alone: wrapping would change
  // what the parser applies to.
  const solrQ = /^\s*\{!/.test(q) || !/\sOR\s|\|\|/.test(q) ? q : `*:* AND (${q})`;

  // Faceting and stats. The Gramene API forwards only `facet.field`,
  // `json.facet` and `stats.field` to Solr; every other facet.* / f.<field>.*
  // parameter is dropped without an error. So:
  //   - per-field options (limit, mincount, missing) ride along as local
  //     params on facet.field — `{!facet.limit=-1 facet.mincount=1}field`;
  //   - pivot and range facets are sent as json.facet and their response is
  //     folded back into the classic facet_counts.facet_pivot / facet_ranges
  //     shapes (see foldJsonFacets);
  //   - percentiles go as local params on stats.field.
  // Without this a field facet silently fell back to Solr's default of 100
  // values including zero counts, and pivots and ranges returned nothing.
  const facetParams = {};
  const jsonFacet = {};
  if (facet) {
    facetParams["facet"] = "true";
    const mincount = facet.mincount ?? 1;
    if (facet.field) {
      const local = [`facet.mincount=${Number(mincount)}`];
      if (facet.limit !== undefined) local.push(`facet.limit=${Number(facet.limit)}`);
      if (facet.missing) local.push("facet.missing=true");
      const fields = Array.isArray(facet.field) ? facet.field : [facet.field];
      facetParams["facet.field"] = fields.map((f) =>
        String(f).startsWith("{!") ? String(f) : `{!${local.join(" ")}}${f}`);
    }
    // Pivot: "field1,field2[,field3]" → nested terms facets.
    if (facet.pivot) {
      const pivots = Array.isArray(facet.pivot) ? facet.pivot : [facet.pivot];
      const limit = facet.limit !== undefined ? Number(facet.limit) : 100;
      const pivotMin = Number(facet.pivot_mincount ?? mincount);
      pivots.forEach((spec, i) => {
        const fields = String(spec).split(",").map((f) => f.trim()).filter(Boolean);
        let node = null;
        for (const f of fields.reverse()) {
          node = { type: "terms", field: f, limit, mincount: pivotMin, ...(node && { facet: { pivot: node } }) };
        }
        if (node) jsonFacet[`pivot_${i}`] = node;
      });
    }
    // Range: { field, start, end, gap, include?, other?, hardend? }.
    if (facet.range) {
      const ranges = Array.isArray(facet.range) ? facet.range : [facet.range];
      ranges.forEach((r, i) => {
        if (!r?.field) return;
        jsonFacet[`range_${i}`] = {
          type: "range", field: r.field, start: r.start ?? 0, end: r.end, gap: r.gap,
          ...(r.include && { include: r.include }),
          ...(r.other && { other: r.other }),
          ...(r.hardend !== undefined && { hardend: !!r.hardend }),
        };
      });
    }
    if (Object.keys(jsonFacet).length) facetParams["json.facet"] = JSON.stringify(jsonFacet);
  }

  const statsParams = {};
  if (stats) {
    statsParams["stats"] = "true";
    const fields = Array.isArray(stats.field) ? stats.field : [stats.field];
    // Naming percentiles as a local param switches off the default statistics,
    // so list those explicitly alongside it.
    const pct = stats.percentiles ? String(stats.percentiles).replace(/[^0-9.,]/g, "") : "";
    statsParams["stats.field"] = fields.map((f) => (pct
      ? `{!percentiles="${pct}" min=true max=true sum=true count=true missing=true mean=true stddev=true}${f}`
      : f));
  }

  const res = await apiGet(site, "/search", {
    q: solrQ, fq, fl, rows, start, sort, defType, wt: "json",
    ...facetParams, ...statsParams,
  });
  return Object.keys(jsonFacet).length ? foldJsonFacets(res, facet, jsonFacet) : res;
}

// Rewrite a json.facet response (`facets`) into the classic shapes the tool
// descriptions promise: facet_counts.facet_pivot["a,b"] = [{field, value,
// count, pivot?}] and facet_counts.facet_ranges[field] = {counts: [start,
// count, …], gap, start, end, before?, after?, between?}.
function foldJsonFacets(res, facet, jsonFacet) {
  const raw = res?.facets;
  if (!raw || typeof raw !== "object") return res;
  const fc = (res.facet_counts ??= {});
  const pivotNode = (def, bucket) => ({
    field: def.field, value: bucket.val, count: bucket.count,
    ...(def.facet?.pivot && { pivot: (bucket.pivot?.buckets || []).map((b) => pivotNode(def.facet.pivot, b)) }),
  });
  const pivots = Array.isArray(facet.pivot) ? facet.pivot : facet.pivot ? [facet.pivot] : [];
  pivots.forEach((spec, i) => {
    const def = jsonFacet[`pivot_${i}`];
    if (!def) return;
    (fc.facet_pivot ??= {})[String(spec)] = (raw[`pivot_${i}`]?.buckets || []).map((b) => pivotNode(def, b));
  });
  const ranges = Array.isArray(facet.range) ? facet.range : facet.range ? [facet.range] : [];
  ranges.forEach((r, i) => {
    const def = jsonFacet[`range_${i}`];
    const got = raw[`range_${i}`];
    if (!def || !got) return;
    (fc.facet_ranges ??= {})[r.field] = {
      counts: (got.buckets || []).flatMap((b) => [b.val, b.count]),
      gap: def.gap, start: def.start, end: def.end,
      ...(got.before && { before: got.before.count }),
      ...(got.after && { after: got.after.count }),
      ...(got.between && { between: got.between.count }),
    };
  });
  delete res.facets;
  return res;
}

// /suggest wraps the Solr suggestions core. Only q / fq / rows / start are
// meaningful — the suggester applies its own field boosts and grouping. The
// response is a Solr "grouped" envelope (grouped.category.groups[].doclist).
async function suggestFetch(site, { q, fq, rows = 10, start = 0 } = {}) {
  if (!q || typeof q !== "string") {
    throw new Error("suggest requires a non-empty string 'q'");
  }
  return apiGet(site, "/suggest", { q, fq, rows, start });
}

// /<collection> endpoints translate query params into a MongoDB find on the
// named collection. Supported params: q (text), idList, rows, start, fl
// (returns only listed fields), taxon_id, db_type, subset, plus any other
// query param becomes a top-level equality filter on the document.
async function collectionFetch(site, collection, params) {
  if (!COLLECTIONS.includes(collection)) {
    throw new Error(`Unknown collection: ${collection}. Allowed: ${COLLECTIONS.join(", ")}`);
  }
  return apiGet(site, `/${collection}`, params || {});
}

// --- Result-size policy -------------------------------------------------------
// Every tool result is pretty-printed into ONE text block that lands directly in the
// model's context. A 1000-doc Solr response is megabytes of JSON, which exhausts the
// context before the agent can read any of it. Cap centrally, in the dispatcher, so
// the pre-existing tools are covered too.
const RESULT_MAX_BYTES = Number(process.env.MCP_MAX_RESULT_BYTES || "200000");
const RESULT_SAMPLE_DOCS = 20;
const DEFAULT_GENE_FL =
  "id,name,description,system_name,taxon_id,region,start,end,strand,biotype";

function capRows(rows, { def = 50, max = 200, name = "rows" } = {}) {
  if (rows === undefined || rows === null) return def;
  if (!Number.isInteger(rows) || rows < 0) throw new Error(`${name} must be a non-negative integer`);
  return Math.min(rows, max);
}

function capArray(a, max, name) {
  if (!Array.isArray(a) || a.length === 0) throw new Error(`${name} must be a non-empty array`);
  if (a.length > max) throw new Error(`${name} accepts at most ${max} entries (got ${a.length})`);
  return a;
}

// Trim the biggest doc array and SAY SO, rather than truncating the JSON text (which
// would hand the model unparseable output) or silently dropping rows.
function capResultText(result) {
  let text = JSON.stringify(result, null, 2);
  if (Buffer.byteLength(text) <= RESULT_MAX_BYTES) return text;
  const trimmed = structuredClone(result);
  const paths = [["response", "docs"], ["docs"], ["genes"], ["sequences"], ["items"], ["by_genome"]];
  // Trim repeatedly: one pass is not enough. With fl=* a single gene document can carry
  // thousands of rsIDs, so even 20 docs can exceed the budget on their own. Halve until
  // it fits or we are down to a single element.
  let keep = RESULT_SAMPLE_DOCS;
  for (let pass = 0; pass < 8; pass++) {
    let touched = false;
    for (const path of paths) {
      let node = trimmed;
      for (let i = 0; i < path.length - 1; i++) node = node?.[path[i]];
      const key = path[path.length - 1];
      const arr = node?.[key];
      if (Array.isArray(arr) && arr.length > keep) {
        const total = trimmed._truncated?.total ?? arr.length;
        node[key] = arr.slice(0, keep);
        trimmed._truncated = {
          reason: `result exceeded ${RESULT_MAX_BYTES} bytes`,
          path: path.join("."), kept: keep, total,
          advice: "narrow 'fl' (attribute fields like rsid__attr_ss hold thousands of values), lower 'rows', or ask for a summary (rows:0 with a facet).",
        };
        touched = true;
      }
    }
    text = JSON.stringify(trimmed, null, 2);
    if (Buffer.byteLength(text) <= RESULT_MAX_BYTES) return text;
    if (!touched && keep <= 1) break;
    keep = keep > 1 ? Math.floor(keep / 2) : 1;
    if (keep < 1) keep = 1;
  }
  // Still too big with a single element — the individual document is the problem. Say so
  // rather than handing back unparseable truncated JSON.
  if (Buffer.byteLength(text) > RESULT_MAX_BYTES) {
    return JSON.stringify({
      _truncated: {
        reason: `result exceeded ${RESULT_MAX_BYTES} bytes even at one element`,
        advice: "a single document is too large — request specific fields with 'fl' instead of '*'.",
      },
      ...(trimmed._truncated && { detail: trimmed._truncated }),
    }, null, 2);
  }
  return text;
}

function solrEscapeValue(v) {
  // Wraps value in quotes for use in fq clauses (field:"value").
  // Safe for spaces and special chars; fine for numeric IDs too.
  const s = String(v);
  const escaped = s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

// --- Filter-tree serialization -------------------------------------------------
// Verbatim port of gramene-search src/bundles/filters.js:
// selectGrameneFiltersQueryString (:641-695), EXPANSIONS (:91-116),
// escapeForQuery (:150-152), formatIntervalValue (:43-46).
// Keep the regexes and the BRANCH ORDER character-identical: if this drifts, the same
// saved view returns different genes in the web UI and here, silently.
const FT_HAS_SPACES    = /^[^\[\(].*\s/;
const FT_IS_QUERY      = /\([a-zA-Z0-9_]+:[a-zA-Z0-9_]+\s/;
const FT_IS_REGION     = /^\(map:/;
const FT_ID_WITH_COLON = /^[a-zA-Z0-9_]+:[a-zA-Z0-9_]+$/;

const FT_EXPANSIONS = {
  orthologs:    { from: "homology__all_orthologs",          to: "id" },
  paralogs:     { from: "homology__within_species_paralog", to: "id" },
  neighborhood: { from: "compara_neighbors_10",             to: "compara_idx_multi" },
};

// Backslash FIRST, then quote — the order matters, or the backslashes added for the
// colon-escaped values get un-escaped by Solr's inner parser and the query degenerates
// to the whole index (5,407,132 rows instead of 789,630, HTTP 200, no error).
function ftEscapeForQuery(sub) {
  return String(sub).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

// QTL suggestion documents in sorghum_suggestions11 store a CONTAINMENT interval —
// "(map:M AND region:R AND start:[S TO E])" — with no end clause, so every gene that
// starts before the interval and reaches into it is missed. The client's
// formatIntervalValue already emits the correct OVERLAP form; these 13,461 stored docs
// predate it. Rewrite on the way past so callers get the right genes without waiting
// for a suggestions reindex.
const FT_INTERVAL_CONTAIN =
  /^\(map:(\S+) AND region:(\S+) AND start:\[(\d+) TO (\d+)\]\)$/;
function ftNormalizeInterval(v) {
  const m = FT_INTERVAL_CONTAIN.exec(String(v));
  if (!m) return String(v);
  return `(map:${m[1]} AND region:${m[2]} AND start:[* TO ${m[4]}] AND end:[${m[3]} TO *])`;
}

function ftOwnQuery(node, depth) {
  if (depth > 12) throw new Error("filter tree nested deeper than 12 levels");
  if (Object.prototype.hasOwnProperty.call(node, "children")) {
    // Only AND and OR are valid infix operators; anything else would be interpolated
    // raw and produce a Solr 400 that surfaces as blank results, not an error.
    const op = (node.operation === "AND" || node.operation === "OR") ? node.operation : "OR";
    const kids = Array.isArray(node.children) ? node.children : [];
    if (kids.length > 200) throw new Error("filter node has more than 200 children");
    // SORT before joining — keeps query strings canonical across clients.
    return `(${kids.map((c) => ftGetQuery(c, depth + 1)).sort().join(` ${op} `)})`;
  }
  if (!node.fq_field || node.fq_value === undefined || node.fq_value === null) {
    throw new Error("filter leaf requires 'fq_field' and 'fq_value'");
  }
  const raw = node.fq_field === "location" ? ftNormalizeInterval(node.fq_value) : String(node.fq_value);
  // Branch order is load-bearing and matches filters.js exactly.
  if (node.fq_field === "location" && FT_IS_REGION.test(raw)) return `${raw}`;
  if (FT_IS_QUERY.test(raw))       return `${raw.replace(/:/g, "\\:")}`;
  if (FT_HAS_SPACES.test(raw))     return `${node.fq_field}:"${raw}"`;
  if (FT_ID_WITH_COLON.test(raw))  return `${node.fq_field}:${raw.replace(/:/g, "\\:")}`;
  return `${node.fq_field}:${raw}`;
}

function ftGetQuery(node, depth = 0) {
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    throw new Error("each filter node must be an object");
  }
  const negate = node.negate ? "NOT " : "";
  const clause = ftOwnQuery(node, depth);
  const expType = (typeof node.expand === "string" && node.expand) ? node.expand : null;
  if (!expType) return `${negate}${clause}`;
  const spec = FT_EXPANSIONS[expType];
  // Unknown expansion (e.g. a link from a newer client): degrade to the un-expanded
  // clause rather than emitting something broken.
  if (!spec) return `${negate}${clause}`;
  // An expansion of nothing must match nothing; '*:*' here would turn an empty group
  // into "every gene in the index".
  if (!clause || clause === "()") return `${negate}(*:* AND NOT *:*)`;
  // The braces MUST stay inside the quoted _query_ value. A bare {!graph …} in q fails
  // SILENTLY — 0 rows in some shapes, millions in others, always HTTP 200.
  const graph = `{!graph from=${spec.from} to=${spec.to} maxDepth=1 returnRoot=true}`;
  return `${negate}(_query_:"${graph}${ftEscapeForQuery(clause)}")`;
}

function ftQueryString(root) {
  if (!root || typeof root !== "object") throw new Error("gene_search: 'filters' must be an object");
  if (root.rightIdx === 1) return "*:*";          // empty tree, per filters.js:693
  return `*:* AND (${ftGetQuery(root, 0)})`;
}

// gramene-bedify emits chromStart > chromEnd for minus-strand features (verified:
// "1 14899 14503 EER93047-1 0 -"), which bedtools and IGV reject. Normalize on the way
// out; the upstream bug is filed separately.
function normalizeBed(raw) {
  return String(raw)
    .split("\n")
    .filter((l) => l.length > 0)
    .map((line) => {
      const f = line.split("\t");
      if (f.length >= 3) {
        const a = Number(f[1]), b = Number(f[2]);
        if (Number.isFinite(a) && Number.isFinite(b) && a > b) { f[1] = String(b); f[2] = String(a); }
      }
      return f.join("\t");
    })
    .join("\n");
}

function compileBoolFilter(node) {
  if (!node || typeof node !== "object") throw new Error("filter must be an object");

  // term node: { term: { field, value } }
  if (node.term) {
    const { field, value } = node.term;
    if (!field || value === undefined) throw new Error("term requires field and value");
    // If you know values are numeric IDs you can skip quoting; quoting is safer universally.
    return `(${field}:${solrEscapeValue(value)})`;
  }

  // op node: { op: "AND"|"OR"|"NOT", args: [...] }
  const op = String(node.op || "").toUpperCase();
  const args = Array.isArray(node.args) ? node.args : [];
  if (!["AND", "OR", "NOT"].includes(op)) throw new Error(`Unknown op: ${op}`);
  if (args.length === 0) throw new Error(`${op} requires args`);

  if (op === "NOT") {
    if (args.length !== 1) throw new Error("NOT requires exactly 1 arg");
    return `(NOT ${compileBoolFilter(args[0])})`;
  }

  // AND/OR
  const compiled = args.map(compileBoolFilter);
  return `(${compiled.join(` ${op} `)})`;
}

// --- mongo_find filter translation ---
//
// The public API's /<collection> endpoints only support id-based lookup
// (`idList=…`) and top-level field-equality filters (each extra query param
// becomes an equality predicate; arrays become $in). Anything richer — $gt,
// $lt, $regex, $where, $and, $or, dotted paths — is not supported.
//
// translateFilterToParams() converts a *restricted* MongoDB-style filter into
// the API's query-param shape, and throws on anything the API can't express.

const REJECTED_FILTER_OPS = [
  "$where", "$accumulator", "$function",
  "$and", "$or", "$nor", "$not",
  "$gt", "$gte", "$lt", "$lte", "$ne", "$exists",
  "$regex", "$text", "$expr", "$type", "$mod", "$all", "$elemMatch", "$size",
];

function translateFilterToParams(filter) {
  if (filter === null || filter === undefined) return {};
  if (typeof filter !== "object" || Array.isArray(filter)) {
    throw new Error("filter must be a plain object");
  }
  const params = {};
  for (const [key, value] of Object.entries(filter)) {
    if (REJECTED_FILTER_OPS.includes(key)) {
      throw new Error(`Operator '${key}' is not supported by the Gramene REST API`);
    }
    if (key.startsWith("$")) {
      throw new Error(`Operator '${key}' is not supported by the Gramene REST API`);
    }
    if (key.includes(".")) {
      throw new Error(`Dotted path '${key}' is not supported by the Gramene REST API`);
    }
    if (key === "_id") {
      params.idList = translateIdClause(value);
      continue;
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      // Only {$in: [...]} is allowed inside a value.
      const keys = Object.keys(value);
      if (keys.length === 1 && keys[0] === "$in" && Array.isArray(value.$in)) {
        params[key] = value.$in.map(String);
        continue;
      }
      for (const k of keys) {
        if (REJECTED_FILTER_OPS.includes(k) || k.startsWith("$")) {
          throw new Error(`Operator '${k}' on field '${key}' is not supported by the Gramene REST API`);
        }
      }
      throw new Error(`Nested object filter on '${key}' is not supported by the Gramene REST API`);
    }
    params[key] = String(value);
  }
  return params;
}

function translateIdClause(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === "$in" && Array.isArray(value.$in)) {
      return value.$in.map(String);
    }
    throw new Error("_id supports only direct equality or {$in: [...]}");
  }
  return [String(value)];
}

// Compile a Solr {!graph} local-params query string from structured inputs.
// Produces e.g.: {!graph from=compara_neighbors_10 to=compara_idx_multi maxDepth=1}gene_tree:X
//
// maxDepth is hard-coded to 1. Deeper traversals on the genes core are
// expensive and have proven error-prone in practice. Multi-hop relationships
// are expressed by chaining two graph queries (e.g. orthologs → neighbors)
// rather than by raising the depth.
function compileGraphQuery(from, to, seedQuery, opts = {}) {
  if (!from || !to || !seedQuery) {
    throw new Error("graph query requires 'from', 'to', and 'seed_q'");
  }
  const localParams = { from, to, maxDepth: 1 };
  if (opts.traversalFilter) {
    // Wrap in quotes if it contains spaces
    const tf = String(opts.traversalFilter);
    localParams.traversalFilter = tf.includes(" ") ? `"${tf.replace(/"/g, '\\"')}"` : tf;
  }
  if (opts.returnRoot !== undefined) localParams.returnRoot = !!opts.returnRoot;

  const lp = Object.entries(localParams)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");

  return `{!graph ${lp}}${seedQuery}`;
}

// --- Tool implementations ---

async function tool_genes_in_region(args, site) {
  const { region, start, end, taxon_id, map: mapFilter, fl, rows = 200, sort } = args || {};
  if (!region || start === undefined || end === undefined) {
    throw new Error("genes_in_region requires 'region', 'start', and 'end'");
  }
  // Coordinates only mean something on one assembly, and a chromosome name
  // alone matches every genome that has a "6".
  if (!mapFilter || typeof mapFilter !== "string") {
    throw new Error(
      "genes_in_region requires 'map': the assembly the coordinates are on (e.g. 'GCA_000003195.3'). " +
      "Coordinates are not comparable between assemblies. List assemblies with mongo_find(collection:'maps'); " +
      "a gene's is location.map, a QTL's is location.map.");
  }
  // Return genes whose coordinates overlap [start, end]:
  //   gene.start <= region_end  AND  gene.end >= region_start
  const q = `region:${solrEscapeValue(String(region))}`;
  const fq = [
    `start:[* TO ${Number(end)}]`,
    `end:[${Number(start)} TO *]`,
  ];
  fq.push(`map:${solrEscapeValue(mapFilter)}`);
  // No longer advertised (map already fixes the genome) but still honoured.
  if (taxon_id !== undefined) fq.push(`taxonomy__ancestors:${Number(taxon_id)}`);
  return searchFetch(site, { q, fq, fl, rows, sort });
}

// Solr field names encode experiment IDs by replacing each '-' with '_':
//   E_GEOD_98817_g4__expr             → experiment "E-GEOD-98817", group "g4"
//   E_GEOD_54705_g5_g7_l2fc_attr_f    → experiment "E-GEOD-54705", contrast g5→g7
// Recover the original experiment ID by re-joining the leading underscore-
// separated tokens with dashes, stopping at the first group token "gN".
function parseBaselineField(field) {
  // strip "__expr" suffix → "<E_…>_g<N>"
  if (!field.endsWith("__expr")) return null;
  const stem = field.slice(0, -"__expr".length);
  const parts = stem.split("_");
  // group token is the trailing "gN"
  const groupIdx = parts.length - 1;
  if (!/^g\d+$/.test(parts[groupIdx])) return null;
  return {
    experiment: parts.slice(0, groupIdx).join("-"),
    group: parts[groupIdx],
  };
}

function parseDifferentialField(field) {
  // strip "_l2fc_attr_f" or "_pval_attr_f" suffix → "<E_…>_gC_gT"
  let metric;
  let stem;
  if (field.endsWith("_l2fc_attr_f")) { metric = "l2fc"; stem = field.slice(0, -"_l2fc_attr_f".length); }
  else if (field.endsWith("_pval_attr_f")) { metric = "p_value"; stem = field.slice(0, -"_pval_attr_f".length); }
  else return null;

  const parts = stem.split("_");
  if (parts.length < 3) return null;
  const treatmentIdx = parts.length - 1;
  const controlIdx   = parts.length - 2;
  if (!/^g\d+$/.test(parts[controlIdx]) || !/^g\d+$/.test(parts[treatmentIdx])) return null;
  return {
    experiment: parts.slice(0, controlIdx).join("-"),
    control_group:   parts[controlIdx],
    treatment_group: parts[treatmentIdx],
    metric,
  };
}

// Tissue extraction for an assay document (factor preferred over characteristic).
function assayTissue(assay) {
  if (!assay) return null;
  return (
    assay.factor?.find((f) => f.type === "organism part")?.label ??
    assay.characteristic?.find((c) => c.type === "organism part")?.label ??
    null
  );
}

// All PO int_ids attached to an assay (factor and characteristic).
function assayPoIds(assay) {
  const ids = new Set();
  for (const list of [assay?.factor, assay?.characteristic]) {
    if (!Array.isArray(list)) continue;
    for (const f of list) if (typeof f?.int_id === "number") ids.add(f.int_id);
  }
  return ids;
}

// Compute the contrast: factors whose values differ between control and
// treatment assays. Each entry is { type, control, treatment }. Factor types
// shared across both with identical values are reported as `shared_factors`.
function diffAssayFactors(controlAssay, treatmentAssay) {
  const cFactors = controlAssay?.factor   || [];
  const tFactors = treatmentAssay?.factor || [];
  const types = new Set([
    ...cFactors.map((f) => f.type),
    ...tFactors.map((f) => f.type),
  ]);
  const contrast = [];
  const shared = [];
  for (const type of types) {
    const c = cFactors.find((f) => f.type === type)?.label ?? null;
    const t = tFactors.find((f) => f.type === type)?.label ?? null;
    if (c === t) shared.push({ type, label: c });
    else contrast.push({ type, control: c, treatment: t });
  }
  return { contrast, shared };
}

async function tool_expression_for_genes(args, site) {
  const {
    gene_ids,
    experiment_type,  // "Baseline" | "Differential" | undefined (both)
    taxon_id,         // integer — filter experiments by species (the species the experiment was done in)
    po_terms,         // int[] — PO term int_ids; either control or treatment assay must match
    detail = "auto",  // "auto" | "summary" | "full"
  } = args || {};
  if (!["auto", "summary", "full"].includes(detail)) {
    throw new Error("expression_for_genes: detail must be 'auto', 'summary' or 'full'");
  }

  if (!Array.isArray(gene_ids) || gene_ids.length === 0) {
    throw new Error("expression_for_genes requires a non-empty 'gene_ids' array");
  }
  if (gene_ids.length > 500) {
    throw new Error("expression_for_genes: max 500 gene_ids per call");
  }

  const wantBaseline     = !experiment_type || experiment_type === "Baseline";
  const wantDifferential = !experiment_type || experiment_type === "Differential";

  // 1. Fetch gene docs from /search with the expression fields included.
  const flParts = ["id", "name", "description", "expressed_in_gxa_attr_ss"];
  if (wantBaseline)     flParts.push("*__expr");
  if (wantDifferential) flParts.push("*_l2fc_attr_f", "*_pval_attr_f");
  // The public API's default /search parser ignores Lucene operators in q,
  // so put the multi-id OR clause in fq (which is parsed as raw lucene).
  const idClause = `id:(${gene_ids.join(" OR ")})`;
  const solrResp = await searchFetch(site, {
    q: "*:*",
    fq: [idClause, "capabilities:expression"],
    fl: flParts.join(","),
    rows: gene_ids.length,
  });
  const docs = solrResp?.response?.docs || [];

  // 2. Collect referenced experiment + assay IDs from the gene docs so we can
  //    fetch their metadata from /experiments and /assays in batches.
  const expIds = new Set();
  const assayIds = new Set();
  const baselineRefs = []; // [{doc, field, value, experiment, group}]
  const diffRefsByDoc = new Map(); // doc → Map(key → {experiment, control_group, treatment_group, l2fc?, p_value?})

  for (const doc of docs) {
    if (wantBaseline) {
      for (const [field, value] of Object.entries(doc)) {
        if (!field.endsWith("__expr") || value == null) continue;
        const parsed = parseBaselineField(field);
        if (!parsed) continue;
        expIds.add(parsed.experiment);
        assayIds.add(`${parsed.experiment}.${parsed.group}`);
        baselineRefs.push({ doc, value, ...parsed });
      }
    }
    if (wantDifferential) {
      const contrasts = new Map();
      for (const [field, value] of Object.entries(doc)) {
        const parsed = parseDifferentialField(field);
        if (!parsed || value == null) continue;
        expIds.add(parsed.experiment);
        assayIds.add(`${parsed.experiment}.${parsed.control_group}`);
        assayIds.add(`${parsed.experiment}.${parsed.treatment_group}`);
        const key = `${parsed.experiment}__${parsed.control_group}__${parsed.treatment_group}`;
        const slot = contrasts.get(key) || {
          experiment:      parsed.experiment,
          control_group:   parsed.control_group,
          treatment_group: parsed.treatment_group,
        };
        slot[parsed.metric] = value;
        contrasts.set(key, slot);
      }
      if (contrasts.size > 0) diffRefsByDoc.set(doc, contrasts);
    }
  }

  // 3. Fetch experiment + assay docs via the API.
  const experimentDocs = expIds.size > 0
    ? await fetchRefDocs(site, "experiments", [...expIds])
    : new Map();
  const assayDocs = assayIds.size > 0
    ? await fetchRefDocs(site, "assays", [...assayIds])
    : new Map();

  // 4. Build the set of experiments allowed by the type / taxon filters.
  const allowedExperiments = new Set();
  for (const [id, exp] of experimentDocs) {
    if (experiment_type && exp.type !== experiment_type) continue;
    if (taxon_id !== undefined && Number(exp.taxon_id) !== Number(taxon_id)) continue;
    allowedExperiments.add(id);
  }

  // 5. PO term expansion. If callers passed PO ints, fetch the corresponding
  //    PO docs to discover ancestors, then treat the union as "matching".
  const poInfo = { requested: null, expanded: false, ancestors_used: [] };
  let allowedPoIds = null;
  let strictPoIds  = null;
  if (po_terms && po_terms.length > 0) {
    strictPoIds  = new Set(po_terms.map(Number));
    poInfo.requested = [...strictPoIds];
    allowedPoIds = new Set(strictPoIds);
    const poDocs = await fetchRefDocs(site, "PO", [...strictPoIds]);
    for (const id of strictPoIds) {
      const poDoc = poDocs.get(id);
      if (Array.isArray(poDoc?.ancestors)) {
        for (const a of poDoc.ancestors) if (!strictPoIds.has(a)) {
          allowedPoIds.add(a);
          poInfo.ancestors_used.push(a);
        }
      }
    }
  }

  // 6. Walk each gene doc, joining with the prefetched experiment + assay docs.
  const genes = {};
  let strictMatchedAny = false;

  // Group baseline refs by doc for per-gene processing.
  const baselineByDoc = new Map();
  for (const ref of baselineRefs) {
    if (!baselineByDoc.has(ref.doc)) baselineByDoc.set(ref.doc, []);
    baselineByDoc.get(ref.doc).push(ref);
  }

  for (const doc of docs) {
    const baseline = [];
    const differential = [];

    if (wantBaseline) {
      for (const ref of baselineByDoc.get(doc) || []) {
        if (!allowedExperiments.has(ref.experiment)) continue;
        const assay = assayDocs.get(`${ref.experiment}.${ref.group}`);
        const poIds = assayPoIds(assay);
        if (allowedPoIds) {
          let matched = false;
          for (const id of poIds) if (allowedPoIds.has(id)) { matched = true; break; }
          if (!matched) continue;
          if (!strictMatchedAny) {
            for (const id of poIds) if (strictPoIds.has(id)) { strictMatchedAny = true; break; }
          }
        }
        const exp = experimentDocs.get(ref.experiment);
        baseline.push({
          experiment:      ref.experiment,
          experiment_name: experimentLabel(exp),
          group:           ref.group,
          value:           ref.value,
          tissue:          assayTissue(assay),
          factors:         assay?.factor ?? [],
        });
      }
    }

    if (wantDifferential) {
      const contrasts = diffRefsByDoc.get(doc);
      if (contrasts) for (const slot of contrasts.values()) {
        if (!allowedExperiments.has(slot.experiment)) continue;
        const cAssay = assayDocs.get(`${slot.experiment}.${slot.control_group}`);
        const tAssay = assayDocs.get(`${slot.experiment}.${slot.treatment_group}`);
        if (allowedPoIds) {
          const cIds = assayPoIds(cAssay);
          const tIds = assayPoIds(tAssay);
          let matched = false;
          for (const id of cIds) if (allowedPoIds.has(id)) { matched = true; break; }
          if (!matched) for (const id of tIds) if (allowedPoIds.has(id)) { matched = true; break; }
          if (!matched) continue;
          if (!strictMatchedAny) {
            for (const id of cIds) if (strictPoIds.has(id)) { strictMatchedAny = true; break; }
            if (!strictMatchedAny) for (const id of tIds) if (strictPoIds.has(id)) { strictMatchedAny = true; break; }
          }
        }
        const exp = experimentDocs.get(slot.experiment);
        const { contrast, shared } = diffAssayFactors(cAssay, tAssay);
        differential.push({
          experiment:      slot.experiment,
          experiment_name: experimentLabel(exp),
          control_group:   slot.control_group,
          treatment_group: slot.treatment_group,
          control_tissue:    assayTissue(cAssay),
          treatment_tissue:  assayTissue(tAssay),
          control_factors:   cAssay?.factor ?? [],
          treatment_factors: tAssay?.factor ?? [],
          contrast,
          shared_factors: shared,
          l2fc:    slot.l2fc    ?? null,
          p_value: slot.p_value ?? null,
        });
      }
    }

    genes[doc.id] = {
      name: doc.name ?? null,
      description: doc.description ?? null,
      experiments_with_data: doc.expressed_in_gxa_attr_ss ?? [],
      baseline,
      differential,
    };
  }

  // Fill in entries for requested gene_ids that returned no Solr doc (no
  // expression data, or filtered out by capabilities:expression).
  for (const gid of gene_ids) {
    if (!genes[gid]) {
      genes[gid] = {
        name: null,
        description: null,
        experiments_with_data: [],
        baseline: [],
        differential: [],
      };
    }
  }

  // If the PO filter is active and produced rows, but only via ancestor
  // expansion, mark expanded:true. If no row matched even with ancestors, the
  // result is just empty — which the caller sees from the empty arrays.
  if (allowedPoIds && !strictMatchedAny) {
    const anyMatched = Object.values(genes).some(
      (g) => g.baseline.length || g.differential.length
    );
    if (anyMatched) poInfo.expanded = true;
  }

  // One gene can carry hundreds of sample rows (~450 bytes each). Past a
  // modest row count, hand back per-tissue and per-contrast summaries instead
  // unless the caller asked for the rows.
  const totalRows = Object.values(genes).reduce((n, g) => n + g.baseline.length + g.differential.length, 0);
  const summarize = detail === "summary" ||
    (detail === "auto" && Buffer.byteLength(JSON.stringify(genes)) > EXPRESSION_AUTO_FULL_BYTES);
  if (summarize) {
    for (const [id, g] of Object.entries(genes)) genes[id] = summarizeExpression(g);
  }

  const result = {
    gene_count:       gene_ids.length,
    experiment_count: allowedExperiments.size,
    detail:           summarize ? "summary" : "full",
    ...(summarize && {
      note: `${totalRows} sample rows were summarised (baseline by tissue, differential as counts plus the strongest ` +
        `significant contrasts). For the rows themselves pass detail:"full" and narrow the request with ` +
        `experiment_type, po_terms, taxon_id or fewer genes.`,
    }),
    genes,
  };
  if (po_terms && po_terms.length > 0) result.po_filter = poInfo;
  return result;
}

// Size up to which detail:"auto" returns every row. Measured in bytes, not
// rows: a differential row carries both assays' factors and runs ~1.7 kB,
// four times a baseline row.
const EXPRESSION_AUTO_FULL_BYTES = 25_000;

// Differential experiments have no short `name`, only a long description.
function experimentLabel(exp) {
  if (!exp) return null;
  if (exp.name) return exp.name;
  const d = typeof exp.description === "string" ? exp.description.trim() : "";
  return d ? (d.length > 140 ? `${d.slice(0, 137)}…` : d) : null;
}
const EXPRESSION_TOP_CONTRASTS = 12;
const EXPRESSION_TOP_TISSUES = 20;

// Collapse one gene's rows: baseline → one line per tissue (max, median, the
// experiment with the highest value); differential → counts and the
// significant contrasts with the largest fold change.
function summarizeExpression(g) {
  const byTissue = new Map();
  for (const row of g.baseline) {
    const key = row.tissue ?? "unspecified";
    if (!byTissue.has(key)) byTissue.set(key, []);
    byTissue.get(key).push(row);
  }
  const median = (xs) => {
    const a = [...xs].sort((x, y) => x - y);
    const m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  };
  const round = (x) => Math.round(x * 100) / 100;
  const baselineByTissue = [...byTissue.entries()].map(([tissue, rows]) => {
    const top = rows.reduce((best, r) => (Number(r.value) > Number(best.value) ? r : best));
    return {
      tissue,
      n_samples: rows.length,
      n_experiments: new Set(rows.map((r) => r.experiment)).size,
      max: round(Number(top.value)),
      median: round(median(rows.map((r) => Number(r.value)))),
      // The sample behind `max`, with its factors: a tissue label alone does
      // not say which stage, cultivar or treatment gave the value.
      max_in: {
        experiment: top.experiment, experiment_name: top.experiment_name, group: top.group,
        factors: (top.factors || []).map((f) => `${f.type}: ${f.label}`),
      },
    };
  }).sort((a, b) => b.max - a.max);

  const isSig = (r) => r.p_value !== null && r.p_value < 0.05 && r.l2fc !== null && Math.abs(r.l2fc) >= 1;
  const sig = g.differential.filter(isSig).sort((a, b) => Math.abs(b.l2fc) - Math.abs(a.l2fc));
  const describe = (r) => ({
    experiment: r.experiment,
    experiment_name: r.experiment_name,
    tissue: r.treatment_tissue ?? r.control_tissue,
    contrast: r.contrast.map((c) => `${c.type}: ${c.control ?? "—"} → ${c.treatment ?? "—"}`),
    l2fc: round(r.l2fc),
    p_value: r.p_value,
  });

  const names = new Map();
  for (const r of [...g.baseline, ...g.differential]) if (!names.has(r.experiment)) names.set(r.experiment, r.experiment_name);

  return {
    name: g.name,
    description: g.description,
    n_experiments_with_data: g.experiments_with_data.length,
    experiments: [...names.entries()].map(([experiment, experiment_name]) => ({ experiment, experiment_name })),
    baseline_summary: {
      n_rows: g.baseline.length,
      unit: "TPM/FPKM",
      n_tissues: baselineByTissue.length,
      // Highest first; the tail is the tissues where the gene is lowest.
      by_tissue: baselineByTissue.slice(0, EXPRESSION_TOP_TISSUES),
      ...(baselineByTissue.length > EXPRESSION_TOP_TISSUES && {
        tissues_not_listed: baselineByTissue.length - EXPRESSION_TOP_TISSUES,
      }),
    },
    differential_summary: {
      n_contrasts: g.differential.length,
      n_significant: sig.length,
      significance: "p_value < 0.05 and |l2fc| >= 1",
      n_up: sig.filter((r) => r.l2fc > 0).length,
      n_down: sig.filter((r) => r.l2fc < 0).length,
      top_significant: sig.slice(0, EXPRESSION_TOP_CONTRASTS).map(describe),
    },
  };
}

// --- VEP (Variant Effect Prediction) tool ---

// Study/population metadata keyed by species → study_id
// Derived from Gramene/SorghumBase front-end VEP.js
const VEP_STUDY_INFO = {
  sorghum_bicolor: {
    "1": { label: "Purdue EMS",              type: "EMS" },
    "2": { label: "USDA Lubbock EMS",        type: "EMS" },
    "3": { label: "Lozano",                  type: "NAT" },
    "4": { label: "USDA Lubbock EMS",        type: "EMS" },
    "5": { label: "Boatwright SAP",          type: "NAT" },
    "7": { label: "Kumar BAP",               type: "NAT" },
    "8": { label: "Lasky landraces",         type: "NAT" },
    "9": { label: "Sorghum Genomics Toolbox",type: "NAT" },
  },
  zea_maysb73: {
    "15": { label: "MaizeGDB 2024",          type: "NAT" },
  },
  oryza_sativa: {
    "7":  { label: "Rice 3K",                type: "NAT" },
    "20": { label: "19K-RGP",               type: "NAT" },
    "29": { label: "Rice USDA mini core",    type: "NAT" },
    "38": { label: "RAPDB 2024",             type: "NAT" },
  },
  oryza_aus:           { "20": { label: "19K-RGP", type: "NAT" } },
  oryza_sativa117425:  { "20": { label: "19K-RGP", type: "NAT" } },
  oryza_sativair64rs2: { "20": { label: "19K-RGP", type: "NAT" } },
  oryza_sativamh63:    { "20": { label: "19K-RGP", type: "NAT" } },
};

// Stock-center genebank URL templates
const VEP_GENEBANK_URLS = {
  ARS:      "https://npgsweb.ars-grin.gov/gringlobal/accessiondetail.aspx?id=",
  IRRI:     "https://www.irri.org/genesys-rice#/a/",
  xIRRI:    "https://gringlobal.irri.org/gringlobal/accessiondetail?id=",
  ICRISAT:  "https://genebank.icrisat.org/IND/PassportSummary?ID=",
  sorbmutdb:"https://www.depts.ttu.edu/igcast/sorbmutdb.php",
  maizeGDB: "https://wgs.maizegdb.org/",
  NCBI:     "https://www.ncbi.nlm.nih.gov/biosample/?term=",
};

/**
 * Parse a VEP__ Solr dynamic field name into its semantic parts.
 * Returns null for unknown/malformed names.
 * Regular:  VEP__{consequence}__{zygosity}__{species}__{study_id}__attr_ss
 * Merged:   VEP__merged__{type}__attr_ss
 */
function parseVepFieldName(fieldName) {
  if (!fieldName.startsWith("VEP__")) return null;
  const parts = fieldName.split("__");
  // parts[0] = "VEP", last = "attr_ss"
  if (parts[1] === "merged") {
    // VEP__merged__{EMS|NAT}__attr_ss
    return { merged: true, type: parts[2] };
  }
  if (parts.length >= 6) {
    const [, consequence, zygosity, species, study_id] = parts;
    const studyMap = VEP_STUDY_INFO[species] || {};
    const studyInfo = studyMap[study_id] || { label: `Study ${study_id}`, type: "unknown" };
    return {
      merged: false,
      consequence: consequence.replaceAll("_", " "),
      zygosity: zygosity === "het" ? "heterozygous" : "homozygous",
      species,
      study_id,
      study_label: studyInfo.label,
      study_type: studyInfo.type,
    };
  }
  return null;
}

const VEP_DEFAULT_ACCESSIONS = 20;
const VEP_MAX_ACCESSIONS = 5000;

async function tool_vep_for_gene(args, site) {
  const { gene_ids, include_germplasm_details = true } = args || {};
  if (!Array.isArray(gene_ids) || gene_ids.length === 0) {
    throw new Error("vep_for_gene requires a non-empty 'gene_ids' array");
  }
  // A gene can have well over a thousand carrier accessions (~75 bytes each
  // before metadata), which no client will pass to the model. Every group
  // always reports its full `count`; this caps how many accessions it lists.
  const maxAccessions = args?.max_accessions === undefined ? VEP_DEFAULT_ACCESSIONS : Number(args.max_accessions);
  if (!Number.isInteger(maxAccessions) || maxAccessions < 0 || maxAccessions > VEP_MAX_ACCESSIONS) {
    throw new Error(`vep_for_gene: max_accessions must be an integer from 0 to ${VEP_MAX_ACCESSIONS}`);
  }
  if (gene_ids.length > 50) {
    throw new Error("vep_for_gene: max 50 gene_ids per call");
  }

  // 1. Fetch VEP__ dynamic fields from /search
  // The API's default q-parser doesn't honor Lucene OR; put the id clause in fq.
  const idClause = `id:(${gene_ids.join(" OR ")})`;
  const solrResp = await searchFetch(site, {
    q: "*:*",
    fq: [idClause],
    fl: "id,VEP__*",
    rows: gene_ids.length,
  });

  const solrDocs = solrResp?.response?.docs ?? [];

  // 2. Collect the germplasm ens_ids that will actually be listed (the first
  //    max_accessions of each consequence group; the merged totals list none).
  const allEnsIds = new Set();
  for (const doc of solrDocs) {
    for (const [field, values] of Object.entries(doc)) {
      if (!field.startsWith("VEP__") || !Array.isArray(values)) continue;
      const parsed = parseVepFieldName(field);
      if (!parsed || parsed.merged) continue;
      values.slice(0, maxAccessions).forEach((v) => allEnsIds.add(v));
    }
  }

  // 3. Look up germplasm metadata via the API.
  let germplasmMap = {};
  if (allEnsIds.size > 0 && include_germplasm_details) {
    const germDocs = await fetchRefDocs(site, "germplasm", [...allEnsIds]);
    for (const [id, g] of germDocs) germplasmMap[id] = g;
  }

  // 4. Build structured result per gene
  const result = {};
  for (const doc of solrDocs) {
    const geneId = doc.id;
    const groups = [];
    let emsTotal = 0, natTotal = 0;

    for (const [field, values] of Object.entries(doc)) {
      if (!field.startsWith("VEP__") || !Array.isArray(values)) continue;
      const parsed = parseVepFieldName(field);
      if (!parsed) continue;

      if (parsed.merged) {
        // Merged totals for summary
        if (parsed.type === "EMS") emsTotal = values.length;
        else if (parsed.type === "NAT") natTotal = values.length;
        continue;
      }

      // Enrich with germplasm metadata when available
      const accessions = values.slice(0, maxAccessions).map((ens_id) => {
        const g = germplasmMap[ens_id];
        if (!g) return { ens_id };
        const entry = { ens_id, pub_id: g.pub_id, stock_center: g.stock_center };
        if (g.germplasm_dbid && g.germplasm_dbid !== "0") {
          const url = VEP_GENEBANK_URLS[g.stock_center];
          if (url) entry.genebank_url = `${url}${g.germplasm_dbid}`;
        }
        if (g.subpop && g.subpop !== "?") entry.subpopulation = g.subpop;
        return entry;
      });

      groups.push({
        consequence:  parsed.consequence,
        zygosity:     parsed.zygosity,
        species:      parsed.species,
        study_label:  parsed.study_label,
        study_type:   parsed.study_type,
        count:        values.length,
        accessions,
        ...(values.length > accessions.length && { accessions_listed: accessions.length }),
      });
    }

    // Sort groups: EMS first, then by consequence, then zygosity
    groups.sort((a, b) => {
      const typeOrd = (a.study_type === "EMS" ? 0 : 1) - (b.study_type === "EMS" ? 0 : 1);
      if (typeOrd !== 0) return typeOrd;
      return a.consequence.localeCompare(b.consequence) || a.zygosity.localeCompare(b.zygosity);
    });

    result[geneId] = {
      summary: {
        total_lof_accessions: emsTotal + natTotal,
        ems_accessions: emsTotal,
        nat_accessions: natTotal,
        group_count: groups.length,
        germplasm_metadata_available: Object.keys(germplasmMap).length > 0,
      },
      groups,
    };
  }

  // Note any requested genes with no VEP data
  for (const gid of gene_ids) {
    if (!result[gid]) {
      result[gid] = { summary: { total_lof_accessions: 0, note: "no VEP data in index" }, groups: [] };
    }
  }

  const truncated = Object.values(result).some((g) => g.groups.some((grp) => grp.accessions_listed !== undefined));
  return {
    gene_count: Object.keys(result).length,
    ...(truncated && {
      note: `Groups list at most ${maxAccessions} accessions (accessions_listed); 'count' is always the full number. ` +
        `Pass max_accessions (up to ${VEP_MAX_ACCESSIONS}) for more, ideally for one gene at a time.`,
    }),
    genes: result,
  };
}

// Enrichment analysis is intentionally NOT exposed as an MCP tool. It is
// implemented as a client-side skill that operates on (ontology, foreground
// term-frequency array, background term-frequency array). The MCP server's
// job ends with returning facet-count arrays via solr_search.


// --- PubMed cross-reference lookup ---
//
// This tool returns the PMID and DOI cross-references stored on each gene
// document in the Solr genes index. It does NOT call NCBI E-utilities to
// resolve those IDs into paper metadata (title, authors, journal, abstract).
// Resolving PubMed IDs into bibliographic records is the job of a separate,
// PubMed-focused MCP server — feed this tool's output into that one.

async function tool_pubmed_for_genes(args, site) {
  const { gene_ids } = args || {};
  if (!gene_ids || !gene_ids.length) {
    throw Object.assign(new Error("gene_ids is required (non-empty array)"), { code: -32602 });
  }
  if (gene_ids.length > 500) {
    throw Object.assign(new Error("gene_ids limited to 500"), { code: -32602 });
  }

  // Fetch PUBMED__xrefs from /search, restricted to genes flagged with publications.
  // The API's default q-parser doesn't honor Lucene OR; put the id clause in fq.
  const idClause = `id:(${gene_ids.join(" OR ")})`;
  const solrResult = await searchFetch(site, {
    q: "*:*",
    fq: [idClause, "capabilities:pubs"],
    fl: "id,name,description,PUBMED__xrefs",
    rows: gene_ids.length,
  });
  const docs = solrResult?.response?.docs || [];

  // Index Solr results so missing genes can be filled with empty entries below.
  const docMap = Object.fromEntries(docs.map((d) => [d.id, d]));
  const allPmids = new Set();
  const allDois = new Set();

  const genes = {};
  let genesWithRefs = 0;

  for (const geneId of gene_ids) {
    const doc = docMap[geneId];
    if (!doc) {
      genes[geneId] = { name: null, description: null, pmids: [], dois: [], count: 0 };
      continue;
    }
    const refs = doc.PUBMED__xrefs || [];
    const pmids = [];
    const dois = [];
    for (const ref of refs) {
      if (ref.startsWith("DOI:")) {
        const doi = ref.slice(4);
        dois.push(doi);
        allDois.add(doi);
      } else if (/^\d+$/.test(ref)) {
        pmids.push(ref);
        allPmids.add(ref);
      }
    }
    const count = pmids.length + dois.length;
    if (count > 0) genesWithRefs++;
    genes[geneId] = {
      name: doc.name || null,
      description: doc.description || null,
      pmids,
      dois,
      count,
    };
  }

  return {
    gene_count: gene_ids.length,
    genes_with_refs: genesWithRefs,
    total_unique_pmids: allPmids.size,
    total_unique_dois: allDois.size,
    genes,
  };
}

async function tool_solr_search(args, site) {
  return searchFetch(site, args);
}

// /suggest does NOT apply field boosts of its own — it pipes `q` straight to Solr's
// /query handler, which has no default field, so a bare term matches NOTHING.
// Verified: q=msd2 -> 0 groups; the boosted form below -> 5. The web client has always
// supplied the boosts itself (gramene-search/src/bundles/api.js:33); so must we.
const SUGGEST_SIMPLE = /^[A-Za-z0-9_.:+-]+$/;

function boostedSuggestQuery(term) {
  const t = String(term).trim();
  if (!t) throw new Error("solr_suggest: 'term' is empty");
  if (t.length > 200) throw new Error("solr_suggest: 'term' longer than 200 chars");
  if (!SUGGEST_SIMPLE.test(t)) {
    // Phrases and Lucene metacharacters: quote it and drop the prefix wildcards,
    // which are meaningless against a phrase.
    const p = `"${t.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
    return `{!boost b=relevance}name:${p}^5 synonym:${p}^3 text:${p}^1`;
  }
  return `{!boost b=relevance}name:${t}^5 ids:${t}^5 ids:${t}*^3 ` +
         `synonym:${t}^3 synonym:${t}*^2 text:${t}*^1`;
}

async function tool_solr_suggest(args, site) {
  const { term, q, fq, rows = 10, start = 0 } = args || {};
  if (!term && !q) throw new Error("solr_suggest requires 'term' or 'q'");
  // 'term' = free text, gets the boosts. 'q' = caller-built raw Solr query, verbatim.
  const query = term ? boostedSuggestQuery(term) : q;
  const res = await suggestFetch(site, { q: query, fq, rows, start });
  return args?.include_taxa ? res : slimSuggestions(res);
}

// A suggestion lists every genome it occurs in (taxon_id) with a gene count
// for each (taxon_freq). On a pan-genome site that is two arrays of 100+
// numbers per suggestion, and a common word returned ~50 kB — more than a
// client will hand to the model. Keep short lists as they are; replace long
// ones with the genome count and the five best-represented genomes.
const SUGGEST_TAXA_INLINE = 8;
function slimSuggestions(res) {
  for (const group of res?.grouped?.category?.groups || []) {
    for (const doc of group.doclist?.docs || []) {
      delete doc._version_;
      delete doc.score;
      const taxa = doc.taxon_id;
      if (!Array.isArray(taxa) || taxa.length <= SUGGEST_TAXA_INLINE) continue;
      const freq = Array.isArray(doc.taxon_freq) ? doc.taxon_freq : [];
      doc.n_genomes = taxa.length;
      doc.top_genomes = taxa
        .map((t, i) => ({ taxon_id: t, n_genes: freq[i] ?? null }))
        .sort((x, y) => (y.n_genes ?? 0) - (x.n_genes ?? 0))
        .slice(0, 5);
      delete doc.taxon_id;
      delete doc.taxon_freq;
    }
  }
  return res;
}

async function tool_solr_search_bool(args, site) {
  const {
    q = "*:*",
    filter,
    fl,
    rows = 10,
    start = 0,
    sort,
    defType,
    extra_fq,
  } = args || {};

  const fq = [];
  if (filter) fq.push(compileBoolFilter(filter));
  if (Array.isArray(extra_fq)) fq.push(...extra_fq);

  return searchFetch(site, {
    q, fq: fq.length ? fq : undefined, fl, rows, start, sort, defType,
  });
}

async function tool_solr_graph(args, site) {
  const {
    from,
    to,
    seed_q,
    traversalFilter,
    returnRoot = true,
    fq,
    fl,
    rows = 100,
    start = 0,
    sort,
  } = args || {};

  const q = compileGraphQuery(from, to, seed_q, { traversalFilter, returnRoot });
  return searchFetch(site, { q, fq, fl, rows, start, sort });
}

async function tool_mongo_list_collections() {
  // The public API exposes a fixed enum of collections — return it as a list
  // of name-only entries (compatible with the historical mongo shape).
  return {
    count: COLLECTIONS.length,
    collections: COLLECTIONS.map((name) => ({ name })),
  };
}

async function tool_mongo_find(args, site) {
  const {
    collection,
    filter = {},
    projection,
    limit = 50,
    skip = 0,
  } = args || {};

  if (!collection || typeof collection !== "string") {
    throw new Error("mongo_find requires string 'collection'");
  }
  if (typeof filter !== "object" || filter === null || Array.isArray(filter)) {
    throw new Error("'filter' must be an object");
  }

  // 'sort' was previously accepted; the public API doesn't expose sorting, so
  // we ignore it silently rather than fail (sort isn't critical for any current
  // workflow).
  const params = translateFilterToParams(filter);
  const fl = projectionToFl(projection);
  if (fl) params.fl = fl;
  params.rows = Math.min(Math.max(limit, 0), 1000);
  if (skip) params.start = skip;

  const docs = await collectionFetch(site, collection, params);
  const arr = Array.isArray(docs) ? docs : [];
  // Honor projection: { _id: 0 } → strip _id from each doc. The API's `fl`
  // already excludes _id when an fl list is set; this catches the case where
  // the caller only specified { _id: 0 } with no positive fields.
  if (projection && projection._id === 0) {
    for (const d of arr) delete d._id;
  }
  return { count: arr.length, docs: arr };
}

async function tool_mongo_lookup_by_ids(args, site) {
  const { collection, ids, projection } = args || {};
  if (!collection) throw new Error("collection required");
  if (!Array.isArray(ids)) throw new Error("ids must be an array");
  if (ids.length === 0) return { count: 0, docs: [] };

  const params = {
    idList: ids.map(String),
    rows: ids.length,
  };
  const fl = projectionToFl(projection);
  if (fl) params.fl = fl;

  const docs = await collectionFetch(site, collection, params);
  const arr = Array.isArray(docs) ? docs : [];
  if (projection && projection._id === 0) {
    for (const d of arr) delete d._id;
  }
  return { count: arr.length, docs: arr };
}

// Translate a MongoDB-style projection ({ field: 1, ... }) into the API's
// `fl` (comma-separated field list). Returns null for an empty / exclusion-only
// projection so the API can return all fields.
function projectionToFl(projection) {
  if (!projection || typeof projection !== "object") return null;
  const include = Object.entries(projection)
    .filter(([k, v]) => v === 1 || v === true)
    .map(([k]) => k);
  return include.length > 0 ? include.join(",") : null;
}

// --- Tool registry (definition + handler in one place) ---
const SOLR_QUERY_SCHEMA = {
  type: "object",
  properties: {
    q: { type: "string", description: "Solr query string" },
    fq: { type: "array", items: { type: "string" }, description: "Filter query strings" },
    fl: { type: "string", description: "Comma-separated field list to return" },
    rows: { type: "integer", minimum: 0, maximum: 1000, description: "Max documents to return (default 10)" },
    start: { type: "integer", minimum: 0, description: "Offset for pagination" },
    sort: { type: "string", description: "Sort clause, e.g. 'score desc'" },
    defType: { type: "string", description: "Query parser type, e.g. 'edismax'" },
    facet: {
      type: "object",
      description: [
        "Field facet counting. Returns facet_counts.facet_fields (flat) or facet_counts.facet_pivot (nested).",
        "Use with rows:0 to get counts without fetching documents.",
        "",
        "Flat facet — count genes per genome:",
        '  { "field": "system_name", "mincount": 1, "limit": -1 }',
        "",
        "Pivot facet — nested counts (e.g. per gene family per genome):",
        '  { "pivot": "gene_tree,system_name", "pivot_mincount": 1 }',
        "Returns facet_counts.facet_pivot['gene_tree,system_name'] — an array of",
        "{ field, value, count, pivot: [{field, value, count}, ...] } objects.",
        "",
        "Combined graph + pivot — single query for CNV across a genomic neighborhood:",
        '  q="{!graph from=compara_neighbors_10 to=compara_idx_multi}gene_tree:<id>"',
        '  fq=["taxonomy__ancestors:4558"]  // restrict to sorghum genomes',
        '  rows=0',
        '  facet={ "pivot": "gene_tree,system_name", "pivot_mincount": 1 }',
        "→ for each gene family in the region, shows copy count per genome assembly.",
        "",
        "Fields: field (string|string[]), mincount, limit, missing,",
        "        pivot (comma-separated field string or array of such strings),",
        "        pivot_mincount (int, minimum count per pivot leaf, default 1).",
      ].join("\n"),
      properties: {
        field:          { description: "Field name(s) for flat faceting. String or array of strings." },
        mincount:       { type: "integer", description: "Min count for flat facet values (0=include zeros, 1=default)" },
        limit:          { type: "integer", description: "Max flat facet values per field (-1 = unlimited)" },
        missing:        { type: "boolean", description: "Include count for documents missing this field" },
        pivot:          { description: "Pivot (nested) facet: comma-separated fields e.g. 'gene_tree,system_name'. Can also be an array for multiple independent pivots." },
        pivot_mincount: { type: "integer", description: "Min count for pivot facet leaf nodes (default 1)" },
        range: {
          description: [
            "Range facet — distributes numeric field values into equal-width buckets.",
            "Returns facet_counts.facet_ranges.<field>.counts as [bucket_start, count, ...] pairs.",
            "Use with rows:0 to get counts only.",
            "",
            "Single range example — transcript length distribution:",
            '  { "range": { "field": "transcript__length", "start": 0, "end": 20000, "gap": 500, "other": "after" } }',
            "Result: facet_counts.facet_ranges.transcript__length.counts = [0, 42, 500, 381, ...]",
            "",
            "Multiple ranges (array) — length and exon count together:",
            '  { "range": [',
            '      { "field": "transcript__length", "start": 0, "end": 30000, "gap": 1000 },',
            '      { "field": "transcript__exons",  "start": 0, "end": 50,    "gap": 1 }',
            '  ] }',
            "",
            "Fields per range object:",
            "  field    (string, required) — Solr numeric field to bucket",
            "  start    (number) — range start (default 0)",
            "  end      (number, required) — range end (exclusive)",
            "  gap      (number, required) — bucket width",
            "  other    ('before'|'after'|'between'|'none'|'all') — extra count buckets",
            "  include  ('lower'|'upper'|'edge'|'outer'|'all') — bucket boundary inclusion",
            "  hardend  (boolean) — if true, last bucket ends exactly at 'end'",
          ].join("\n"),
        },
      },
    },
    stats: {
      type: "object",
      description: [
        "Solr field statistics. Returns min, max, sum, mean, stddev, count, missing for numeric fields.",
        "Result is in response.stats.stats_fields.<field_name>.",
        "Use with rows:0 to get statistics without fetching documents.",
        "",
        "Examples:",
        '  stats: { "field": "transcript__length" }',
        '  stats: { "field": ["transcript__length", "protein__length"], "percentiles": "10,25,50,75,90,95" }',
        "",
        "Percentiles require the Solr TDigest stats component and return a map of {pct: value}.",
      ].join("\n"),
      properties: {
        field:       { description: "Field name or array of field names to compute statistics for." },
        percentiles: { type: "string", description: "Comma-separated percentile values to compute, e.g. '25,50,75,95'. Requires TDigest support." },
      },
    },
  },
  required: ["q"],
};

// --- SorghumBase v11 tools -----------------------------------------------------

// /saved_views and /gene_lists key on a site FAMILY ("sorghum"), not the release id
// ("sorghum_v11"). Override per site with userDataSite in GRAMENE_SITES if that ever
// stops holding.
function userDataSite(site) {
  return site.userDataSite || String(site.id).replace(/_v\d+[a-z]?$/, "");
}

const GENE_SEARCH_MAX_BED_IDS = 5000;

async function tool_gene_search(args, site) {
  const {
    filters, saved_view_hash, genomes, extra_fq, fl, sort,
    facets, facet_limit = 50, stats,
    output = "docs", bed_feature = "gene", bed_combiner = "canonical", start = 0,
  } = args || {};
  const rows = capRows(args?.rows, { def: 50, max: 200 });

  let tree = filters;
  let savedView = null;
  if (saved_view_hash) {
    if (filters) throw new Error("gene_search: pass either 'filters' or 'saved_view_hash', not both");
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(saved_view_hash)) throw new Error("gene_search: bad saved_view_hash");
    const got = await apiGet(site, "/saved_views", { hash: saved_view_hash });
    const doc = Array.isArray(got) ? got[0] : got;
    tree = doc?.state?.filters;
    if (!tree) throw new Error(`gene_search: saved view ${saved_view_hash} has no state.filters (private views need a Bearer token)`);
    savedView = { hash: saved_view_hash, label: doc.label ?? null, site: doc.site ?? null };
  }
  if (!tree) throw new Error("gene_search requires 'filters' or 'saved_view_hash'");

  const q = ftQueryString(tree);
  const fq = [];
  // The genome subset belongs in fq, never in q. These are SYNTHETIC per-assembly
  // taxon ids (4558006 …), not NCBI ids — get them from /maps.
  if (genomes !== undefined) {
    const g = capArray(genomes, 300, "genomes");
    for (const t of g) if (!Number.isInteger(t)) throw new Error("genomes must be integers");
    fq.push(`taxon_id:(${g.join(" OR ")})`);
  }
  if (extra_fq !== undefined) {
    if (!Array.isArray(extra_fq) || extra_fq.length > 10) throw new Error("extra_fq must be an array of at most 10 strings");
    for (const c of extra_fq) if (typeof c !== "string") throw new Error("extra_fq entries must be strings");
    fq.push(...extra_fq);
  }

  if (output === "count") {
    const res = await searchFetch(site, { q, fq, rows: 0 });
    return { query: q, fq, ...(savedView && { saved_view: savedView }), numFound: res.response?.numFound ?? 0 };
  }

  if (output === "bed") {
    // wt=bed on /search is broken (it routes to /export, which needs docValues on id).
    // Resolve ids first, then use the Mongo-backed /genes path, which works.
    if (!["gene", "transcript", "exon", "intron", "CDS", "utr5", "utr3"].includes(bed_feature)) {
      throw new Error(`gene_search: bad bed_feature '${bed_feature}'`);
    }
    if (!["canonical", "all"].includes(bed_combiner)) throw new Error("gene_search: bed_combiner must be 'canonical' or 'all'");
    const hits = await searchFetch(site, { q, fq, fl: "id", rows: GENE_SEARCH_MAX_BED_IDS, sort: "gene_idx asc" });
    const total = hits.response?.numFound ?? 0;
    const ids = (hits.response?.docs || []).map((d) => d.id);
    if (total > ids.length) {
      throw new Error(`gene_search: ${total} genes exceeds the ${GENE_SEARCH_MAX_BED_IDS}-gene BED cap — narrow the filter`);
    }
    if (!ids.length) return { query: q, fq, n_genes: 0, bed: "" };
    const url = apiUrl(site, "/genes", { idList: ids, wt: "bed", bedFeature: bed_feature, bedCombiner: bed_combiner, rows: ids.length });
    const r = await fetch(url, { headers: { Accept: "text/plain" }, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
    if (!r.ok) throw new Error(`gene_search bed: HTTP ${r.status}: ${(await r.text().catch(() => "")).slice(0, 300)}`);
    return {
      query: q, fq, n_genes: ids.length, bed_feature, bed_combiner,
      bed: normalizeBed(await r.text()),
      note: "chromStart/chromEnd normalized here; the upstream BED writer emits start>end on minus-strand features.",
    };
  }

  const res = await searchFetch(site, {
    q, fq, start,
    rows: output === "facets" ? 0 : rows,
    fl: output === "facets" ? undefined : (fl || DEFAULT_GENE_FL),
    sort,
    ...(facets && { facet: { field: capArray(facets, 5, "facets"), limit: facet_limit, mincount: 1 } }),
    ...(stats && { stats: { field: capArray(stats, 5, "stats") } }),
  });
  return { query: q, fq, ...(savedView && { saved_view: savedView }), ...res };
}

// PTV ⊆ PAV ⊆ all. Counts are genes carrying the field, across all genomes of the site.
const RSID_SEVERITY_FIELD = {
  all: "rsid__attr_ss",
  PAV: "rsid_PAV__attr_ss",
  PTV: "rsid_PTV__attr_ss",
};

async function tool_variant_genes(args, site) {
  const { rsid, severity = "all", genomes, sample_size = 5 } = args || {};
  if (typeof rsid !== "string" || !/^rs\d{1,20}$/.test(rsid)) {
    throw new Error("variant_genes: 'rsid' must match /^rs\\d+$/ (e.g. rs162569336)");
  }
  const field = RSID_SEVERITY_FIELD[severity];
  if (!field) throw new Error(`variant_genes: severity must be one of ${Object.keys(RSID_SEVERITY_FIELD).join(", ")}`);
  if (!Number.isInteger(sample_size) || sample_size < 0 || sample_size > 50) {
    throw new Error("variant_genes: sample_size must be an integer 0..50");
  }
  const fq = [];
  if (genomes !== undefined) {
    const g = capArray(genomes, 300, "genomes");
    for (const t of g) if (!Number.isInteger(t)) throw new Error("genomes must be integers");
    fq.push(`taxon_id:(${g.join(" OR ")})`);
  }
  const q = `${field}:${solrEscapeValue(rsid)}`;
  const res = await searchFetch(site, {
    q, fq, rows: sample_size, sort: "system_name asc",
    fl: "id,system_name,taxon_id,region,start,end,biotype",
    facet: { field: "system_name", limit: -1, mincount: 1 },
  });
  const ff = res.facet_counts?.facet_fields?.system_name || [];
  const byGenome = [];
  for (let i = 0; i < ff.length; i += 2) byGenome.push({ system_name: ff[i], n_genes: ff[i + 1] });
  return {
    rsid, severity, solr_field: field, query: q,
    n_genes: res.response?.numFound ?? 0,
    n_genomes: byGenome.length,
    by_genome: byGenome,
    sample_genes: res.response?.docs || [],
    note:
      "rsIDs are PROJECTED across the pan-genome, so one rsID maps to the orthologous " +
      "gene in every assembly carrying it: n_genes is a fan-out, not a count of distinct " +
      "variants. PTV (truncating) subset of PAV (protein-altering) subset of all. For full " +
      `docs in one genome, call gene_search with {"fq_field":"${field}","fq_value":"${rsid}"} ` +
      "plus genomes:[<taxon_id>].",
  };
}

// Homology fields are INVERTED: gene B's homology__* lists gene A's id, so one query on
// A's id returns every homolog of A — no second round-trip, no graph traversal.
// The neighborhood modes are two-step, and the seed fields are DIFFERENT INDEX SPACES:
// neighbors_N is keyed on gene_idx, compara_neighbors_N on compara_idx. Seeding the
// compara field with a gene_idx returns a plausible but WRONG answer (22 vs 21 genes
// for SORBI_3001G100000, whose gene_idx is 1059 and compara_idx 1028).
const EXPAND_MODES = {
  orthologs:            { field: "homology__all_orthologs",          seed: "id" },
  one2one:              { field: "homology__ortholog_one2one",       seed: "id" },
  one2many:             { field: "homology__ortholog_one2many",      seed: "id" },
  many2many:            { field: "homology__ortholog_many2many",     seed: "id" },
  paralogs:             { field: "homology__within_species_paralog", seed: "id" },
  gene_split:           { field: "homology__gene_split",             seed: "id" },
  tree:                 { field: "gene_tree",                        seed: "gene_tree" },
  neighborhood:         { field: "neighbors_",                       seed: "gene_idx" },
  compara_neighborhood: { field: "compara_neighbors_",               seed: "compara_idx" },
};

async function tool_expand_gene_set(args, site) {
  const { gene_ids, mode, window = 10, genomes, fl, facet_by_genome = true } = args || {};
  capArray(gene_ids, 50, "gene_ids");
  for (const g of gene_ids) {
    if (typeof g !== "string" || !g || g.length > 128) throw new Error("gene_ids must be non-empty strings of at most 128 chars");
  }
  const spec = EXPAND_MODES[mode];
  if (!spec) throw new Error(`expand_gene_set: mode must be one of ${Object.keys(EXPAND_MODES).join(", ")}`);
  const rows = capRows(args?.rows, { def: 50, max: 200 });
  const twoStep = spec.seed !== "id";
  if (twoStep && ![5, 10, 20].includes(window)) throw new Error("expand_gene_set: window must be 5, 10 or 20");

  let clauses, seeds = null;
  if (!twoStep) {
    clauses = gene_ids.map((g) => `${spec.field}:${solrEscapeValue(g)}`);
  } else {
    const look = await searchFetch(site, {
      q: `id:(${gene_ids.map(solrEscapeValue).join(" OR ")})`,
      fl: `id,${spec.seed}`, rows: gene_ids.length,
    });
    seeds = (look.response?.docs || []).filter((d) => d[spec.seed] !== undefined && d[spec.seed] !== null);
    if (!seeds.length) throw new Error(`expand_gene_set: none of the seed genes has a ${spec.seed} value (mode ${mode})`);
    const fieldName = spec.field.endsWith("_") ? `${spec.field}${window}` : spec.field;
    clauses = seeds.map((d) => `${fieldName}:${solrEscapeValue(d[spec.seed])}`);
  }

  const fq = [];
  if (genomes !== undefined) {
    const g = capArray(genomes, 300, "genomes");
    for (const t of g) if (!Number.isInteger(t)) throw new Error("genomes must be integers");
    fq.push(`taxon_id:(${g.join(" OR ")})`);
  }
  const q = clauses.join(" OR ");
  const res = await searchFetch(site, {
    q, fq, rows, fl: fl || DEFAULT_GENE_FL,
    sort: twoStep ? "gene_idx asc" : "system_name asc",
    // mincount 0: a genome with no member is the interesting row in a
    // presence/absence question, so list every genome on the site.
    ...(facet_by_genome && { facet: { field: "system_name", limit: -1, mincount: 0 } }),
  });
  const ff = res.facet_counts?.facet_fields?.system_name || [];
  const byGenome = [];
  for (let i = 0; i < ff.length; i += 2) byGenome.push({ system_name: ff[i], n_genes: ff[i + 1] });
  byGenome.sort((x, y) => y.n_genes - x.n_genes || x.system_name.localeCompare(y.system_name));
  return {
    mode, query: q,
    ...(twoStep && { window, seed_field: spec.seed, seeds }),
    n_genes: res.response?.numFound ?? 0,
    ...(facet_by_genome && {
      n_genomes: byGenome.filter((g) => g.n_genes > 0).length,
      by_genome_note: "Every genome on the site is listed, and the seed gene is counted in its own genome. n_genes 0 means no member there: the gene is absent, " +
        "was not annotated, the genome is not in the gene trees (maps.in_compara false), or it is outside the genomes filter.",
    }),
    by_genome: byGenome,
    genes: res.response?.docs || [],
    note: twoStep
      ? `neighbors_${window}/compara_neighbors_${window} hold the centre gene's own index AND its ±${window} neighbours, so one query returns the whole ${2 * window + 1}-gene window. Seeded from ${spec.seed} — gene_idx and compara_idx are different index spaces.`
      : "Homology fields are inverted, so this is a single query on the seed id, not a traversal.",
  };
}

const RESOLVE_MAX_IDS = 1000;

async function tool_resolve_gene_ids(args, site) {
  const { ids } = args || {};
  capArray(ids, RESOLVE_MAX_IDS, "ids");
  for (const v of ids) {
    if (typeof v !== "string" || !v) throw new Error("every id must be a non-empty string");
    if (v.length > 255) throw new Error(`id longer than 255 chars: ${v.slice(0, 40)}…`);
  }
  const r = await fetch(apiUrl(site, "/gene_lists/validate", {}), {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(ids),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`resolve_gene_ids: HTTP ${r.status}: ${(await r.text().catch(() => "")).slice(0, 300)}`);
  const v = await r.json();
  return {
    ...v,
    counts: {
      submitted: ids.length,
      resolved: v.resolved?.length ?? 0,
      ambiguous: v.ambiguous?.length ?? 0,
      unknown: v.unknown?.length ?? 0,
    },
    note:
      "Matches the stable id AND alt_id (alt_id is indexed lowercased, so case is ignored). " +
      "An input hitting more than one gene lands in 'ambiguous' even if one hit is an exact " +
      "stable id. Feed resolved[].id into gene_search / expand_gene_set / gene_sequence.",
  };
}

async function tool_saved_searches(args, site) {
  const { kind = "views", hash, is_public = true } = args || {};
  if (!["views", "lists"].includes(kind)) throw new Error("saved_searches: kind must be 'views' or 'lists'");
  const rows = capRows(args?.rows, { def: 20, max: 100 });
  const siteKey = userDataSite(site);

  if (kind === "views" && hash) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(hash)) throw new Error("saved_searches: bad hash");
    const got = await apiGet(site, "/saved_views", { hash });
    const d = Array.isArray(got) ? got[0] : got;
    if (!d) throw new Error(`saved_searches: no saved view with hash ${hash} (private views need a Bearer token)`);
    return {
      hash, label: d.label ?? null, site: d.site ?? null, createdAt: d.createdAt ?? null,
      filters: d.state?.filters ?? null,
      genomes: d.state?.genomes ?? null,
      note: "Pass 'filters' straight to gene_search, or call gene_search with saved_view_hash.",
    };
  }

  const docs = await apiGet(site, kind === "views" ? "/saved_views" : "/gene_lists",
                            { site: siteKey, isPublic: !!is_public, rows });
  const arr = Array.isArray(docs) ? docs : [];
  return {
    kind, site: siteKey, n: arr.length,
    items: arr.map((d) => ({
      hash: d.hash ?? null, label: d.label ?? null, createdAt: d.createdAt ?? null,
      ...(kind === "lists" ? { n_genes: d.n_genes ?? null } : { has_filters: !!d.state?.filters }),
    })),
    ...(kind === "lists" && {
      warning:
        "Metadata only. A gene list stores a hash, not its member ids; membership lives as " +
        "saved_search tags on gene documents, and q=saved_search:* returns 0 in this release " +
        "(the existing lists were tagged against the previous core). Lists saved against v11 " +
        "will resolve.",
    }),
  };
}

// --- Ensembl REST client (pansite mirror) --------------------------------------
// Deliberately NOT routed through apiGet: this is a different service with different
// failure modes, and one process serves three sites, so a hung Ensembl call must not
// tie up unrelated traffic. Patterns ported from the swagger app's hardened variation
// client (gramene-swagger/api/helpers/primers/variation/client.js: createLru :91-116,
// readCapped :206-232, breaker :265-290, origin-pinned buildUrl :300-330), with its
// tuning constants (primers/config.js:51-83) kept identical so the two age together.
// Release 115 is static, so caching is aggressive. No retry loop by design: timeout +
// breaker + cache, never a thundering herd.
const ENS_BASE = (process.env.GRAMENE_ENSEMBL_BASE || "https://data.gramene.org/pansite-ensembl-115").replace(/\/$/, "");
const ENS = {
  timeoutMs: 8000, maxConcurrent: 4, maxBytes: 1_000_000,
  cacheEntries: 500, cacheTtlMs: 3_600_000,
  breakerFailures: 3, breakerWindowMs: 60_000, breakerOpenMs: 60_000,
};
const ENS_MAX_IDS = 25, ENS_MAX_EXPAND = 10_000, ENS_MAX_REGION_BP = 1_000_000;

const ensState = { cache: new Map(), inflight: new Map(), fails: [], openUntil: 0, active: 0, queue: [] };

function ensCacheGet(key) {
  const hit = ensState.cache.get(key);
  if (!hit) return undefined;
  if (hit.expires <= Date.now()) { ensState.cache.delete(key); return undefined; }
  ensState.cache.delete(key); ensState.cache.set(key, hit);   // LRU bump
  return hit.value;
}
function ensCacheSet(key, value) {
  ensState.cache.set(key, { value, expires: Date.now() + ENS.cacheTtlMs });
  while (ensState.cache.size > ENS.cacheEntries) ensState.cache.delete(ensState.cache.keys().next().value);
}
function ensRecordFailure() {
  const now = Date.now();
  ensState.fails = ensState.fails.filter((t) => now - t < ENS.breakerWindowMs);
  ensState.fails.push(now);
  if (ensState.fails.length >= ENS.breakerFailures) {
    ensState.openUntil = now + ENS.breakerOpenMs;
    ensState.fails = [];
  }
}
async function ensAcquire() {
  if (ensState.active < ENS.maxConcurrent) { ensState.active++; return; }
  await new Promise((resolve) => ensState.queue.push(resolve));
  ensState.active++;
}
function ensRelease() {
  ensState.active--;
  const next = ensState.queue.shift();
  if (next) next();
}
// An Ensembl overlap response can be megabytes; stop reading rather than buffering it.
async function ensReadCapped(res, cap) {
  const len = Number(res.headers.get("content-length") || "0");
  if (len > cap) throw new Error(`Ensembl response larger than ${cap} bytes`);
  const reader = res.body?.getReader?.();
  if (!reader) return (await res.text()).slice(0, cap + 1);
  const chunks = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > cap) { try { await reader.cancel(); } catch {} throw new Error(`Ensembl response larger than ${cap} bytes`); }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

function ensUrl(path, params) {
  const u = new URL(String(path).replace(/^\//, ""), ENS_BASE + "/");
  if (u.href.indexOf(ENS_BASE + "/") !== 0) throw new Error("ensembl: refusing off-origin URL");
  for (const [k, v] of Object.entries(params || {})) {
    // An array repeats the parameter (feature=gene&feature=variation, so_term=…&so_term=…),
    // which Ensembl REST reads as a list. Scalars keep their old single-value behaviour.
    if (Array.isArray(v)) { for (const x of v) if (x !== undefined && x !== null && x !== "") u.searchParams.append(k, String(x)); }
    else if (v !== undefined && v !== null && v !== false && v !== "") u.searchParams.set(k, String(v));
  }
  u.searchParams.set("content-type", "application/json");
  return u.href;
}

async function ensFetch(path, params, body) {
  if (Date.now() < ensState.openUntil) {
    throw new Error("Ensembl REST is temporarily unavailable (circuit open after repeated failures); retry in ~60s");
  }
  const url = ensUrl(path, params);
  const key = (body ? "POST " : "GET ") + url + (body ? "\n" + JSON.stringify(body) : "");
  const cached = ensCacheGet(key);
  if (cached !== undefined) return cached;
  if (ensState.inflight.has(key)) return ensState.inflight.get(key);

  const run = (async () => {
    await ensAcquire();
    try {
      const r = await fetch(url, {
        method: body ? "POST" : "GET",
        redirect: "error",
        headers: {
          Accept: "application/json",
          "User-Agent": `${SERVER_NAME}/${SERVER_VERSION}`,
          ...(body && { "Content-Type": "application/json" }),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(ENS.timeoutMs),
      });
      const text = await ensReadCapped(r, ENS.maxBytes);
      if (!r.ok) {
        // Error bodies are not always JSON — /map/translation returns an HTML 500.
        let msg = text.slice(0, 200);
        try { msg = JSON.parse(text).error || msg; } catch {}
        if (r.status === 429 || r.status >= 500) ensRecordFailure();
        throw new Error(`Ensembl REST HTTP ${r.status} on ${path}: ${msg}`);
      }
      const value = JSON.parse(text);
      ensCacheSet(key, value);
      return value;
    } catch (e) {
      if (e?.name === "TimeoutError" || /abort|fetch failed|ECONN|network/i.test(e?.message || "")) ensRecordFailure();
      throw e;
    } finally {
      ensRelease();
      ensState.inflight.delete(key);
    }
  })();
  ensState.inflight.set(key, run);
  return run;
}

// sorghum_tx430nano is a CONTIG assembly (Contig_1, Contig_10 …) with no chromosomes,
// so a chr:start-end request against it fails with "No slice found". Validate first.
async function ensAssertRegion(species, region) {
  const info = await ensFetch(`/info/assembly/${encodeURIComponent(species)}`, {});
  const names = new Set((info.top_level_region || []).map((r) => String(r.name)));
  if (names.size && !names.has(String(region))) {
    const sample = [...names].slice(0, 5).join(", ");
    throw new Error(`region '${region}' is not a top-level region of ${species} (it has ${names.size}, e.g. ${sample})`);
  }
}

// species= is effectively mandatory: without it Ensembl scans all 267 cores — measured
// 6.64s vs 0.08s, and one cold species-less call returned 502 after 60s. One Solr query
// gets system_name for the whole batch.
async function ensSpeciesForGenes(site, geneIds) {
  const res = await searchFetch(site, {
    q: `id:(${geneIds.map(solrEscapeValue).join(" OR ")})`,
    fl: "id,system_name", rows: geneIds.length,
  });
  const bySpecies = new Map();
  const found = new Set();
  for (const d of res.response?.docs || []) {
    if (!d.system_name) continue;
    found.add(d.id);
    if (!bySpecies.has(d.system_name)) bySpecies.set(d.system_name, []);
    bySpecies.get(d.system_name).push(d.id);
  }
  const missing = geneIds.filter((g) => !found.has(g));
  if (!bySpecies.size) {
    throw new Error(`gene_sequence: none of those ids are in this index — run resolve_gene_ids first (${missing.slice(0, 3).join(", ")}…)`);
  }
  return { bySpecies, missing };
}

async function tool_gene_sequence(args, site) {
  const {
    gene_ids, region, species, type = "genomic",
    expand_5prime = 0, expand_3prime = 0, mask, multiple_sequences = true,
  } = args || {};
  if (!["genomic", "cds", "cdna", "protein"].includes(type)) throw new Error(`gene_sequence: bad type '${type}'`);
  if (mask !== undefined && !["hard", "soft"].includes(mask)) throw new Error("gene_sequence: mask must be 'hard' or 'soft'");
  for (const [n, v] of [["expand_5prime", expand_5prime], ["expand_3prime", expand_3prime]]) {
    if (!Number.isInteger(v) || v < 0 || v > ENS_MAX_EXPAND) throw new Error(`gene_sequence: ${n} must be an integer 0..${ENS_MAX_EXPAND}`);
  }
  if (!!gene_ids === !!region) throw new Error("gene_sequence: pass exactly one of 'gene_ids' or 'region'");

  if (region) {
    const { species: sp, region: r, start, end, strand = 1 } = region || {};
    if (typeof sp !== "string" || !/^[a-z0-9_]{1,64}$/.test(sp)) throw new Error("gene_sequence: region.species is required (Ensembl system_name)");
    if (typeof r !== "string" || !r) throw new Error("gene_sequence: region.region is required");
    if (!Number.isInteger(start) || !Number.isInteger(end) || end < start) throw new Error("gene_sequence: bad region.start/region.end");
    if (end - start > ENS_MAX_REGION_BP) throw new Error(`gene_sequence: region wider than ${ENS_MAX_REGION_BP} bp`);
    if (![1, -1].includes(strand)) throw new Error("gene_sequence: region.strand must be 1 or -1");
    await ensAssertRegion(sp, r);
    const got = await ensFetch(`/sequence/region/${encodeURIComponent(sp)}/${encodeURIComponent(r)}:${start}..${end}:${strand}`,
                               { mask, expand_5prime: expand_5prime || undefined, expand_3prime: expand_3prime || undefined });
    return { species: sp, region: `${r}:${start}-${end}`, strand, length: (got.seq || "").length, ...got };
  }

  capArray(gene_ids, ENS_MAX_IDS, "gene_ids");
  for (const g of gene_ids) if (typeof g !== "string" || !g || g.length > 128) throw new Error("gene_ids must be non-empty strings");

  let bySpecies, missing = [];
  if (species) {
    if (!/^[a-z0-9_]{1,64}$/.test(species)) throw new Error("gene_sequence: 'species' must be an Ensembl system_name (e.g. sorghum_bicolor)");
    bySpecies = new Map([[species, gene_ids]]);
  } else {
    ({ bySpecies, missing } = await ensSpeciesForGenes(site, gene_ids));
  }

  const sequences = [];
  for (const [sp, ids] of bySpecies) {
    const got = await ensFetch("/sequence/id", {
      species: sp, type,
      mask, expand_5prime: expand_5prime || undefined, expand_3prime: expand_3prime || undefined,
      // Without this, type != genomic on a multi-transcript gene is a hard 400. Setting
      // it turns each response into an array, which is why we always normalize below.
      ...(type !== "genomic" && multiple_sequences && { multiple_sequences: 1 }),
    }, { ids });
    for (const seq of (Array.isArray(got) ? got : [got])) {
      sequences.push({
        species: sp,
        query: seq.query ?? null,
        id: seq.id ?? null,
        molecule: seq.molecule ?? type,
        length: (seq.seq || "").length,
        seq: seq.seq ?? null,
      });
    }
  }
  return {
    type, n_sequences: sequences.length,
    total_bp: sequences.reduce((a, x) => a + x.length, 0),
    ...(missing.length && { not_in_index: missing }),
    sequences,
    gotchas: [
      "protein/cds responses carry the TRANSCRIPT or TRANSLATION id in 'id'; the id you asked for is echoed in 'query'.",
      "canonical_transcript from /lookup/id has a TRAILING DOT ('SORBI_3004G085600.1.') — strip it before reuse.",
      "this mirror has NO Compara (/info/comparas is empty), so /homology and /genetree do not work: use expand_gene_set for orthologs and paralogs.",
    ],
  };
}

// --- lof_variants_for_gene: predicted loss-of-function VARIANTS in a gene ---
// Complements vep_for_gene, which answers WHO carries a LoF allele (germplasm, from VEP
// fields pre-indexed on the gene docs) but not WHICH variants they are. This asks the
// Ensembl mirror for the variants themselves and classifies them per transcript.
//
// Behaviour of the mirror that shapes this, all measured 2026-12-01 on MSD2 (SORBI_3006G095600):
//  - overlap/region with feature=gene AND feature=variation AND so_term filters returns the
//    gene record and only the candidate variants in one ~0.3 s call. so_term needs the ontology
//    db, registered on the mirror the same day; before that it was a 400.
//  - overlap's consequence_type is the most severe over ALL transcripts: MSD2 has 10 candidates
//    but only 3 are LoF on the canonical transcript. Hence per-transcript VEP, with canonical=1.
//  - EVA insertions are stored with start == end instead of start = end + 1. VEP rejects them
//    singly and SILENTLY DROPS them from a batch. Re-running them by region with end = start - 1
//    gives consequences identical to their tmp_ twins, so they are repaired, not lost.
//  - Those EVA insertions duplicate tmp_ study variants at the same position and allele, so
//    variants are de-duplicated on (start, allele string) and counted once.
//  - VEP POST of 25 ids takes ~0.6-0.9 s; 100 ids hung past 60 s reproducibly. Batches of 25.
//  - A species with a core but no variation db returns its genes and silently no variants.
//    /info/variation/{species} errors in that case, so it is checked first; otherwise "no LoF
//    variants" and "no data" would look the same. (zea_maysb73 is in this state.)
const LOF_SO_TERMS = [
  "transcript_ablation", "splice_acceptor_variant", "splice_donor_variant",
  "stop_gained", "frameshift_variant", "stop_lost", "start_lost",
];
const LOF_MAX_GENES = 10;
const LOF_VEP_BATCH = 25;
const LOF_DEFAULT_VARIANTS = 100, LOF_MAX_VARIANTS = 500;

function chunk(a, n) { const out = []; for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n)); return out; }

async function ensHasVariation(species) {
  try {
    const sources = await ensFetch(`/info/variation/${encodeURIComponent(species)}`, {});
    return Array.isArray(sources) && sources.length > 0;
  } catch (e) {
    // Only a 4xx means "no variation db"; a 5xx, 429, timeout or open breaker is an outage
    // and must not be reported as absence of data.
    if (/Ensembl REST HTTP 4(?!29)\d\d/.test(e?.message || "")) return false;
    throw e;
  }
}

// VEP every candidate, repairing the malformed EVA insertions that a batch drops silently.
// Returns Map(id -> VEP record) and the ids that could not be annotated, with a reason.
async function lofVep(species, region, variants) {
  const byId = new Map();
  for (const ids of chunk(variants.map((v) => v.id), LOF_VEP_BATCH)) {
    const got = await ensFetch(`/vep/${encodeURIComponent(species)}/id`, {}, { ids, canonical: 1 });
    for (const r of Array.isArray(got) ? got : []) byId.set(r.id ?? r.input, r);
  }
  const dropped = variants.filter((v) => !byId.has(v.id));
  const repairable = dropped.filter((v) => v.alleles?.[0] === "-" && v.start === v.end);
  for (const batch of chunk(repairable, LOF_VEP_BATCH)) {
    const lines = batch.map((v) => `${region} ${v.start} ${v.start - 1} ${v.alleles.join("/")} 1 ${v.id}`);
    const got = await ensFetch(`/vep/${encodeURIComponent(species)}/region`, {}, { variants: lines, canonical: 1 });
    for (const r of Array.isArray(got) ? got : []) { r._repaired = true; byId.set(r.id, r); }
  }
  const notAnnotated = dropped.filter((v) => !byId.has(v.id)).map((v) => ({
    id: v.id, location: `${region}:${v.start}`, alleles: (v.alleles || []).join("/"),
    reason: repairable.includes(v) ? "VEP rejected it even with repaired insertion coordinates" : "VEP returned no record for it",
  }));
  return { byId, notAnnotated };
}

async function lofForGene(doc, consequences, maxVariants) {
  const { id: geneId, system_name: species, region } = doc;
  const start = Number(doc.start), end = Number(doc.end);
  if (!region || !Number.isInteger(start) || !Number.isInteger(end)) {
    return { gene_id: geneId, species, error: "the index has no coordinates for this gene" };
  }
  if (end - start > ENS_MAX_REGION_BP) return { gene_id: geneId, species, error: `gene spans more than ${ENS_MAX_REGION_BP} bp` };

  const feats = await ensFetch(`/overlap/region/${encodeURIComponent(species)}/${encodeURIComponent(region)}:${start}-${end}`,
                               { feature: ["gene", "variation"], so_term: consequences });
  // The mirror's own record of the gene must sit where the index says. If it does not, the
  // index and the mirror are on different assemblies for this species and every variant
  // position would be meaningless, so refuse rather than guess.
  const g = feats.find((f) => f.feature_type === "gene" && f.id === geneId);
  if (!g) return { gene_id: geneId, species, error: `the Ensembl mirror has no gene ${geneId} at ${region}:${start}-${end} — its assembly for ${species} likely differs from this site's` };
  if (g.start !== start || g.end !== end) {
    return { gene_id: geneId, species, error: `coordinates differ: index ${region}:${start}-${end}, mirror ${region}:${g.start}-${g.end} — different assemblies` };
  }
  const canonical = (g.canonical_transcript || doc.canonical_transcript__attr_s || "").replace(/\.$/, "") || null;  // the mirror adds a trailing dot

  const candidates = feats.filter((f) => f.feature_type === "variation");

  // Zero candidates is ambiguous: no LoF, or no variant data here at all. /info/variation cannot
  // tell them apart -- oryza_sativa lists an EVA source yet returns no variants of any kind (its
  // variation db is VCF-backed and the mirror has no VCF config). So when nothing matched, count
  // every variant in the gene. Any candidate already proves data exists, so only this case pays.
  let variantsInGene;
  if (!candidates.length) {
    try {
      variantsInGene = (await ensFetch(`/overlap/region/${encodeURIComponent(species)}/${encodeURIComponent(region)}:${start}-${end}`,
                                       { feature: "variation" })).length;
    } catch (e) {
      if (!/larger than/.test(e?.message || "")) throw e;
      variantsInGene = `more than ${Math.floor(ENS.maxBytes / 270)}`;   // ~270 bytes per variant record
    }
  }
  const { byId, notAnnotated } = candidates.length ? await lofVep(species, region, candidates) : { byId: new Map(), notAnnotated: [] };
  const cand = new Map(candidates.map((v) => [v.id, v]));

  // Keep a variant only if VEP calls one of the SEARCHED consequences on a transcript of THIS
  // gene. The so_term prefilter works on the variant's consequences over every transcript, so
  // it also admits variants whose consequence is on an overlapping neighbouring gene.
  // (With the default terms -- VEP's HIGH-impact LoF set -- this equals "HIGH on this gene".)
  const want = new Set(consequences);
  const hit = (t) => (t.consequence_terms || []).some((x) => want.has(x));
  const kept = [];
  let otherGeneOnly = 0;
  for (const [id, r] of byId) {
    const txs = (r.transcript_consequences || []).filter((t) => t.gene_id === geneId);
    const matched = txs.filter(hit);
    if (!matched.length) { otherGeneOnly++; continue; }
    const c = cand.get(id) || {};
    kept.push({
      id,
      location: `${r.seq_region_name ?? region}:${r.start}`,
      alleles: r.allele_string ?? (c.alleles || []).join("/"),
      source: c.source ?? null,
      on_canonical_transcript: matched.some((t) => t.canonical === 1),
      consequences: txs.map((t) => ({
        transcript_id: t.transcript_id,
        canonical: t.canonical === 1,
        impact: t.impact,
        terms: t.consequence_terms,
      })),
      ...(r._repaired && { repaired_coordinates: true }),
      _key: `${r.start}|${r.allele_string}`,
    });
  }

  // One event can be catalogued twice (an EVA rs id and a study tmp_ id); count it once.
  // Within a duplicate pair the well-formed record leads (a repaired EVA insertion follows its
  // study twin), so the primary entry has clean coordinates and names the study.
  const pos = (v) => Number(v.location.split(":")[1]);
  const groups = new Map();
  for (const v of kept.sort((a, b) => pos(a) - pos(b) || (!!a.repaired_coordinates - !!b.repaired_coordinates) || a.id.localeCompare(b.id))) {
    const prim = groups.get(v._key);
    if (!prim) { groups.set(v._key, v); continue; }
    (prim.also_ids ||= []).push(v.id);
    if (v.source && v.source !== prim.source) (prim.also_sources ||= []).push(v.source);
  }
  const distinct = [...groups.values()].map(({ _key, ...v }) => v)
    .sort((a, b) => (b.on_canonical_transcript - a.on_canonical_transcript) || (pos(a) - pos(b)));

  const tally = (vs, f) => vs.reduce((m, v) => { for (const k of f(v)) m[k] = (m[k] || 0) + 1; return m; }, {});
  const termsOf = (v, canonOnly) => [...new Set(v.consequences.filter((t) => !canonOnly || t.canonical).flatMap((t) => t.terms).filter((x) => want.has(x)))];
  const onCanon = distinct.filter((v) => v.on_canonical_transcript);

  return {
    gene_id: geneId,
    name: doc.name ?? null,
    species,
    location: `${region}:${start}-${end}:${doc.strand ?? g.strand}`,
    canonical_transcript: canonical,
    // Neutral names: with the default terms these are LoF variants, but a caller may search
    // other consequences (e.g. missense_variant), and "lof_variants: 69" would then be false.
    counts: {
      variants: distinct.length,
      on_canonical_transcript: onCanon.length,
      on_other_transcripts_only: distinct.length - onCanon.length,
      by_consequence: tally(distinct, (v) => termsOf(v, false)),
      by_consequence_on_canonical: tally(onCanon, (v) => termsOf(v, true)),
      by_source: tally(distinct, (v) => [v.source ?? "unknown"]),
      duplicate_ids_merged: kept.length - distinct.length,
      candidates_not_in_this_gene: otherGeneOnly,
      ...(variantsInGene !== undefined && { variants_of_any_kind_in_gene: variantsInGene }),
    },
    ...(variantsInGene === 0 && {
      no_variant_data_in_gene: true,
      coverage_note: `The Ensembl mirror holds no variants of any kind in this gene, so 0 here means no data, not evidence that ${species} lacks such alleles.`,
    }),
    variants_listed: Math.min(distinct.length, maxVariants),
    variants: distinct.slice(0, maxVariants),
    ...(notAnnotated.length && { not_annotated: notAnnotated }),
  };
}

async function tool_lof_variants_for_gene(args, site) {
  const { gene_ids, consequences = LOF_SO_TERMS, max_variants = LOF_DEFAULT_VARIANTS } = args || {};
  if (!Array.isArray(gene_ids) || !gene_ids.length) throw new Error("lof_variants_for_gene requires a non-empty 'gene_ids' array");
  capArray(gene_ids, LOF_MAX_GENES, "gene_ids");
  for (const g of gene_ids) if (typeof g !== "string" || !g || g.length > 128) throw new Error("gene_ids must be non-empty strings");
  if (!Array.isArray(consequences) || !consequences.length || consequences.some((c) => typeof c !== "string" || !/^[a-z0-9_]{1,64}$/.test(c))) {
    throw new Error("lof_variants_for_gene: 'consequences' must be a non-empty array of Sequence Ontology term names, e.g. ['stop_gained']");
  }
  if (!Number.isInteger(max_variants) || max_variants < 0 || max_variants > LOF_MAX_VARIANTS) {
    throw new Error(`lof_variants_for_gene: max_variants must be an integer from 0 to ${LOF_MAX_VARIANTS}`);
  }

  const ids = [...new Set(gene_ids)];
  const res = await searchFetch(site, {
    q: `id:(${ids.map(solrEscapeValue).join(" OR ")})`,
    fl: "id,name,system_name,region,start,end,strand,canonical_transcript__attr_s",
    rows: ids.length,
  });
  const docs = new Map((res.response?.docs || []).map((d) => [d.id, d]));
  const notInIndex = ids.filter((g) => !docs.has(g));

  const hasVar = new Map();
  const genes = [], noVariationData = [];
  for (const g of ids) {
    const doc = docs.get(g);
    if (!doc) continue;
    const sp = doc.system_name;
    if (!hasVar.has(sp)) hasVar.set(sp, await ensHasVariation(sp));
    if (!hasVar.get(sp)) { noVariationData.push({ gene_id: g, species: sp }); continue; }
    try {
      genes.push(await lofForGene(doc, consequences, max_variants));
    } catch (e) {
      if (/circuit open/i.test(e?.message || "")) throw e;
      genes.push({ gene_id: g, species: sp, error: e?.message || String(e) });
    }
  }
  if (!genes.length && !noVariationData.length) {
    throw new Error(`lof_variants_for_gene: none of ${ids.join(", ")} is in this site's index — find the stable id with solr_suggest or resolve_gene_ids`);
  }

  return {
    consequences_searched: consequences,
    genes,
    ...(noVariationData.length && {
      no_variation_data: noVariationData,
      no_variation_note: "The Ensembl mirror has no variation database for these species, so absence of variants here means no data, not no LoF.",
    }),
    ...(notInIndex.length && { not_in_index: notInIndex }),
    notes: [
      "A variant is listed when VEP calls one of consequences_searched on a transcript of the gene. The default terms are VEP's HIGH-impact loss-of-function set; there is no LOFTEE filtering, so e.g. a stop_gained in the last exon is not downgraded.",
      "on_canonical_transcript is the headline call; a variant that hits only an alternative transcript is listed but counted separately (counts.on_other_transcripts_only).",
      "no_variant_data_in_gene means the mirror has no variants of any kind there: report it as a data gap, never as 'no LoF alleles'.",
      "For WHICH germplasm accessions carry these alleles (and seed-order links), call vep_for_gene with the same gene_ids.",
      "Variant ids: rs… are EVA; tmp_<chr>_<pos>_<ref>_<alt> are study imports such as EMS mutant libraries (see 'source'). An event catalogued under both is listed once, with the other id in also_ids.",
    ],
  };
}

// --- blast_search: sequence similarity search through gramene-blast -------------
// gramene-blast is the service behind the Ensembl browsers' BLAST tool: an EBI-style job queue
// (POST /run -> job id, GET /status/:id, GET /result/:id/json) over the databases in
// /scratch/olson/fasta. Things about it that shape this tool, all measured 2026-12-01:
//  - A database is <system_name>/<Ucfirst(system_name)>.<assembly.default>.<type>. One directory
//    can hold several assemblies of a species (59 genome/site pairs do), so the assembly cannot be
//    guessed: it comes from maps.assembly_default (core meta assembly.default, NOT assembly.name).
//  - FASTA headers are bare ids: transcript ids in cdna/cds, TRANSLATION ids in pep. Translation
//    ids are unrelated to anything indexed for ~45% of genomes (BTx623's are GenBank accessions),
//    so pep.all hits cannot be tied to genes. A protein query therefore runs as tblastn against
//    cds.all: same hits and scores as blastp against pep.all, about a second slower, and every
//    hit is a transcript id. pep.all is never used.
//  - A job id is a hash of the request, so an identical request reuses the same job and its
//    cached result. That makes this tool resumable with no state: if a search outlives the wait,
//    calling again with the same arguments collects it.
//  - The queue runs 3 jobs at a time and is shared with browser users, hence the caps below.
//  - Jobs usually take 0.2-6 s; tblastn against a large genome has taken 73 s, blastn 274 s.
const BLAST_BASE = (process.env.GRAMENE_BLAST_BASE || "http://localhost:2502").replace(/\/$/, "");
const BLAST = {
  maxGenomes: 4, maxNt: 20_000, maxAa: 5_000, minLen: 12,
  defaultHits: 10, maxHits: 50,
  defaultWaitS: 40, maxWaitS: 90, pollMs: 1000,
  httpTimeoutMs: 10_000, maxResultBytes: 4_000_000,
  // unfinished jobs this server may have in the shared queue at once
  maxOutstanding: Number(process.env.GRAMENE_BLAST_MAX_OUTSTANDING || "6"),
  locusGapBp: 10_000,           // genome HSPs closer than this, same strand, are one locus
  mapsTtlMs: 600_000,
};
const blastState = { maps: new Map(), outstanding: new Map(), hasTranscripts: new Map() };

// Does this site's index carry transcript ids at all? (v69 predates the field.) Asked once per
// site, so that an unmapped hit can be explained correctly: a site without the field is not the
// same thing as a database built from another annotation.
async function blastSiteHasTranscripts(site) {
  if (blastState.hasTranscripts.has(site.id)) return blastState.hasTranscripts.get(site.id);
  let has = true;
  try { has = ((await searchFetch(site, { q: "transcript_ids__attr_ss:*", rows: 0 })).response?.numFound || 0) > 0; } catch { /* assume it does */ }
  blastState.hasTranscripts.set(site.id, has);
  return has;
}

async function blastHttp(path, { form, json = false } = {}) {
  let r;
  try {
    r = await fetch(BLAST_BASE + path, {
      method: form ? "POST" : "GET",
      redirect: "error",
      headers: form ? { "Content-Type": "application/x-www-form-urlencoded" } : {},
      body: form ? new URLSearchParams(form).toString() : undefined,
      signal: AbortSignal.timeout(BLAST.httpTimeoutMs),
    });
  } catch (e) {
    throw new Error(`BLAST service is not reachable from this MCP server (${BLAST_BASE}): ${e?.message || e}`);
  }
  const text = await ensReadCapped(r, BLAST.maxResultBytes);
  return { ok: r.ok, status: r.status, body: json && r.ok ? JSON.parse(text) : text.trim() };
}

// genome maps of this site, by system_name (cached: they change only when a site is rebuilt)
async function blastGenomes(site) {
  const hit = blastState.maps.get(site.id);
  if (hit && hit.expires > Date.now()) return hit.byName;
  const maps = await apiGet(site, "/maps", { rows: -1 });
  const byName = new Map();
  for (const m of Array.isArray(maps) ? maps : []) {
    if (m.type === "genome" && m.system_name) byName.set(m.system_name, { map: m._id, display_name: m.display_name ?? null, assembly: m.assembly_default ?? null });
  }
  if (!byName.size) throw new Error(`site ${site.id} returned no genome maps`);
  blastState.maps.set(site.id, { byName, expires: Date.now() + BLAST.mapsTtlMs });
  return byName;
}

function blastCleanSequence(input, declared) {
  const lines = String(input).replace(/\r/g, "").split("\n");
  if (lines.filter((l) => l.startsWith(">")).length > 1) throw new Error("blast_search: one sequence per call (the input holds several FASTA records)");
  const seq = lines.filter((l) => !l.startsWith(">")).join("").replace(/[\s\d]/g, "").toUpperCase();
  if (!seq) throw new Error("blast_search: 'sequence' holds no residues");
  if (/[^A-Z*-]/.test(seq)) throw new Error("blast_search: 'sequence' contains characters that are not sequence letters");
  const acgt = (seq.match(/[ACGTUN]/g) || []).length;
  const type = declared || (acgt / seq.length >= 0.9 ? "nucleotide" : "protein");
  const max = type === "protein" ? BLAST.maxAa : BLAST.maxNt;
  if (seq.length < BLAST.minLen) throw new Error(`blast_search: sequence is ${seq.length} residues; the minimum is ${BLAST.minLen}`);
  if (seq.length > max) throw new Error(`blast_search: sequence is ${seq.length} residues; the maximum for a ${type} query is ${max}`);
  return { seq: seq.replace(/\*$/, ""), type };
}

// The request gramene-blast expects (the fields the Ensembl tool sends). Everything here is part
// of the job's identity, so it must be deterministic for a repeat call to find the same job.
function blastParams({ program, database, seq, type, evalue, targets, hsps }) {
  const p = {
    program, database, sequence: `>query\n${seq}`, stype: type === "protein" ? "protein" : "dna",
    exp: String(evalue), alignments: String(targets), scores: String(targets), hsps: String(hsps),
    filter: "T", gapalign: "1", dropoff: "0", title: "gramene-mcp",
  };
  if (program === "blastn") Object.assign(p, { match_scores: "1,-3", gapopen: "5", gapext: "2" });
  else if (program === "tblastx") Object.assign(p, { matrix: "BLOSUM62" });       // tblastx is ungapped: no gap costs
  else Object.assign(p, { matrix: "BLOSUM62", gapopen: "11", gapext: "1", compstats: "F" });
  return p;
}

const blastUnion = (ivs) => {          // total length covered by [a,b] intervals
  let total = 0, end = -Infinity;
  for (const [a, b] of ivs.map(([x, y]) => (x <= y ? [x, y] : [y, x])).sort((p, q) => p[0] - q[0])) {
    if (a > end) { total += b - a + 1; end = b; } else if (b > end) { total += b - end; end = b; }
  }
  return total;
};
const blastRound = (x, d = 1) => (x == null ? null : Math.round(x * 10 ** d) / 10 ** d);
const blastHsp = (h, withSeqs) => ({
  evalue: h.evalue, bits: blastRound(h.bits), identity_pct: blastRound(h.identity), align_len: h.align_len,
  query_start: h.query_start, query_end: h.query_end, hit_start: h.hit_start, hit_end: h.hit_end,
  ...(withSeqs && h.qseq && { qseq: h.qseq, midline: h.midline, hseq: h.hseq }),
});

// cdna/cds hits are transcripts: collapse them to genes through the index.
async function blastGeneHits(site, g, result, qlen, maxHits, withSeqs) {
  const perTx = result.hits.map((h) => {
    const best = h.hsps.reduce((a, b) => (b.bits > a.bits ? b : a));
    return {
      transcript_id: h.id, evalue: Math.min(...h.hsps.map((x) => x.evalue)), bits: blastRound(best.bits),
      identity_pct: blastRound(best.identity), align_len: best.align_len,
      query_coverage_pct: blastRound(100 * blastUnion(h.hsps.map((x) => [x.query_start, x.query_end])) / qlen),
      n_hsps: h.hsps.length, best,
    };
  });
  // 1. transcript id -> gene, exact (the field is a lower-cased keyword, so match on lower case)
  const txGene = new Map(), genes = new Map();
  const ids = [...new Set(perTx.map((t) => t.transcript_id))];
  const lookup = async (field, values, onDoc) => {
    for (const part of chunk(values, 40)) {
      let res;
      try {
        res = await searchFetch(site, {
          q: "*:*", fq: [`${field}:(${part.map(solrEscapeValue).join(" OR ")})`, `map:${solrEscapeValue(g.map)}`],
          fl: "id,name,description,transcript_ids__attr_ss", rows: part.length * 3,
        });
      } catch { return false; }         // a site without the field (v69) answers with an error
      for (const d of res.response?.docs || []) { genes.set(d.id, d); onDoc(d); }
    }
    return true;
  };
  await lookup("transcript_ids__attr_ss", ids, (d) => { for (const t of d.transcript_ids__attr_ss || []) txGene.set(String(t).toLowerCase(), d.id); });
  // 2. fallback: the database may carry another annotation's transcript ids for the same genes
  //    (v70's sorghum_bicolor). Strip the transcript suffix and require an EXACT gene id in this
  //    same assembly, which cannot match a different gene.
  const stemOf = (id) => id.replace(/([._-][TtPp]?\d{1,3})$/, "");
  const unresolved = ids.filter((id) => !txGene.has(id.toLowerCase()) && stemOf(id) !== id);
  const byStem = new Map();
  if (unresolved.length) {
    const have = new Set();
    await lookup("id", [...new Set(unresolved.map(stemOf))], (d) => have.add(d.id));
    for (const id of unresolved) if (have.has(stemOf(id))) byStem.set(id, stemOf(id));
  }
  const out = new Map();
  for (const t of perTx) {
    const viaTx = txGene.get(t.transcript_id.toLowerCase());
    const gid = viaTx || byStem.get(t.transcript_id) || null;
    const key = gid || `tx:${t.transcript_id}`;
    const cur = out.get(key);
    if (cur) { cur.transcripts_hit.push(t.transcript_id); continue; }      // perTx is best-first
    const doc = gid ? genes.get(gid) : null;
    const { best, ...stats } = t;
    out.set(key, {
      gene_id: gid, name: doc?.name ?? null, description: doc?.description ?? null,
      ...(gid && !viaTx && { gene_matched_by: "id stem (the database's transcript ids differ from this site's)" }),
      ...stats, transcripts_hit: [t.transcript_id],
      ...(withSeqs && best.qseq && { alignment: blastHsp(best, true) }),
    });
  }
  const hits = [...out.values()];
  const unmapped = hits.filter((h) => !h.gene_id).length;
  const siteHasTx = unmapped ? await blastSiteHasTranscripts(site) : true;
  return {
    n_hits: hits.length, hits: hits.slice(0, maxHits),
    ...(unmapped && {
      hits_without_gene: unmapped,
      warning: !siteHasTx
        ? `This site's index does not record transcript ids, so ${unmapped} of ${hits.length} hits are reported as transcripts without a gene. The hits are real; use target:'genome' to get coordinates and the genes there, or search a newer release.`
        : unmapped === hits.length
        ? `None of the ${hits.length} hits could be tied to a gene on this site: the BLAST database for ${g.name} appears to be from a different annotation than this site's index. The hits are real sequence matches; use target:'genome' to get coordinates and the genes there.`
        : `${unmapped} of ${hits.length} hits could not be tied to a gene on this site (transcript ids not in its index).`,
    }),
  };
}

// genome hits are HSPs on chromosomes: chain them into loci and name the genes there.
async function blastGenomeLoci(site, g, result, qlen, maxHits, withSeqs) {
  const hsps = [];
  for (const h of result.hits) {
    for (const x of h.hsps) {
      const minus = x.hit_start > x.hit_end || /^-/.test(String(x.frame).split("/")[1] || "") || /\/minus$/.test(x.strand);
      hsps.push({ ...x, region: h.id, start: Math.min(x.hit_start, x.hit_end), end: Math.max(x.hit_start, x.hit_end), strand: minus ? -1 : 1 });
    }
  }
  hsps.sort((a, b) => a.region.localeCompare(b.region) || a.strand - b.strand || a.start - b.start);
  const loci = [];
  for (const h of hsps) {
    const last = loci[loci.length - 1];
    if (last && last.region === h.region && last.strand === h.strand && h.start - last.end <= BLAST.locusGapBp) {
      last.end = Math.max(last.end, h.end); last.parts.push(h);
    } else loci.push({ region: h.region, strand: h.strand, start: h.start, end: h.end, parts: [h] });
  }
  const shaped = loci.map((l) => {
    const best = l.parts.reduce((a, b) => (b.bits > a.bits ? b : a));
    return {
      region: l.region, start: l.start, end: l.end, strand: l.strand,
      evalue: Math.min(...l.parts.map((x) => x.evalue)), bits: blastRound(best.bits),
      total_bits: blastRound(l.parts.reduce((a, x) => a + x.bits, 0)),
      identity_pct: blastRound(best.identity),
      query_coverage_pct: blastRound(100 * blastUnion(l.parts.map((x) => [x.query_start, x.query_end])) / qlen),
      n_hsps: l.parts.length,
      hsps: l.parts.sort((a, b) => b.bits - a.bits).slice(0, 5).map((x, i) => ({ ...blastHsp(x, withSeqs && i === 0), start: x.start, end: x.end })),
    };
  }).sort((a, b) => b.total_bits - a.total_bits);
  const top = shaped.slice(0, maxHits);
  // overlapping genes for the listed loci, in one filter query (an OR in q returns nothing here)
  let annotated = true;
  for (const part of chunk(top, 25)) {
    try {
      const res = await searchFetch(site, {
        q: "*:*", rows: 500, fl: "id,name,region,start,end,strand",
        fq: [`map:${solrEscapeValue(g.map)}`,
             part.map((l) => `(region:${solrEscapeValue(l.region)} AND start:[* TO ${l.end}] AND end:[${l.start} TO *])`).join(" OR ")],
      });
      const docs = res.response?.docs || [];
      for (const l of part) {
        const here = docs.filter((d) => String(d.region) === l.region && d.start <= l.end && d.end >= l.start);
        l.genes = here.slice(0, 5).map((d) => ({ gene_id: d.id, name: d.name ?? null, start: d.start, end: d.end, strand: d.strand }));
        if (here.length > 5) l.genes_total = here.length;
      }
    } catch { annotated = false; }
  }
  return {
    n_loci: shaped.length, loci: top,
    ...(!annotated && { warning: "The gene lookup for these loci failed; coordinates are still valid (use genes_in_region with this map)." }),
  };
}

async function tool_blast_search(args, site) {
  const {
    sequence, genomes, target = "genes", sequence_type, translated = false,
    evalue = 1e-5, max_hits = BLAST.defaultHits, include_alignments = false, wait_seconds = BLAST.defaultWaitS,
  } = args || {};
  if (typeof sequence !== "string" || !sequence.trim()) throw new Error("blast_search requires 'sequence'");
  if (!Array.isArray(genomes) || !genomes.length) throw new Error("blast_search requires 'genomes': an array of genome system_names (e.g. ['sorghum_bicolor'])");
  capArray(genomes, BLAST.maxGenomes, "genomes");
  if (!["genes", "genome"].includes(target)) throw new Error("blast_search: target must be 'genes' or 'genome'");
  if (sequence_type !== undefined && !["protein", "nucleotide"].includes(sequence_type)) throw new Error("blast_search: sequence_type must be 'protein' or 'nucleotide'");
  if (typeof evalue !== "number" || !(evalue > 0) || evalue > 1000) throw new Error("blast_search: evalue must be a number between 0 and 1000");
  if (!Number.isInteger(max_hits) || max_hits < 1 || max_hits > BLAST.maxHits) throw new Error(`blast_search: max_hits must be an integer from 1 to ${BLAST.maxHits}`);
  if (typeof wait_seconds !== "number" || wait_seconds < 0 || wait_seconds > BLAST.maxWaitS) throw new Error(`blast_search: wait_seconds must be 0 to ${BLAST.maxWaitS}`);
  const { seq, type } = blastCleanSequence(sequence, sequence_type);
  if (translated && type !== "nucleotide") throw new Error("blast_search: translated applies to nucleotide queries only (a protein query is always compared as protein)");
  if (translated && target === "genome") throw new Error("blast_search: a translated nucleotide search of a whole genome (tblastx) is too slow to offer; use target:'genes'");

  const program = type === "protein" ? "tblastn" : translated ? "tblastx" : "blastn";
  const dbType = target === "genome" ? "dna.toplevel" : type === "protein" || translated ? "cds.all" : "cdna.all";
  // genes: ask for extra targets because several transcripts collapse into one gene.
  // genome: targets are chromosomes; what matters is HSPs per chromosome.
  const targets = target === "genome" ? 50 : Math.min(150, max_hits * 3);
  const hsps = target === "genome" ? 20 : 5;

  const known = await blastGenomes(site);
  const searches = [];
  for (const name of [...new Set(genomes)]) {
    const g = typeof name === "string" ? known.get(name) : null;
    if (!g) {
      const near = [...known.keys()].filter((k) => typeof name === "string" && name && (k.includes(name.toLowerCase()) || name.toLowerCase().includes(k))).slice(0, 6);
      searches.push({ genome: name, status: "ERROR", error: `not a genome of this site${near.length ? ` — did you mean ${near.join(", ")}?` : "; list them with mongo_find(collection:'maps') and use system_name"}` });
      continue;
    }
    const entry = { genome: name, display_name: g.display_name, assembly: g.assembly, map: g.map };
    searches.push(entry);
    if (!g.assembly) { Object.assign(entry, { status: "ERROR", error: "this site's maps collection has no assembly_default for the genome, so its BLAST database cannot be named" }); continue; }
    const database = `ensemblgenomes/plants/${name}/${name[0].toUpperCase()}${name.slice(1)}.${g.assembly}.${dbType}`;
    const params = blastParams({ program, database, seq, type, evalue, targets, hsps });
    const key = JSON.stringify(Object.entries(params).filter(([k]) => k !== "title").sort());
    // At the cap, ask the service which of our jobs are really still unfinished: a search that
    // was submitted and never collected must not hold its slot.
    if (!blastState.outstanding.has(key) && blastState.outstanding.size >= BLAST.maxOutstanding) {
      for (const [k, v] of blastState.outstanding) {
        const st = (await blastHttp(`/status/${encodeURIComponent(v.job)}`)).body;
        if (st !== "QUEUED" && st !== "RUNNING") blastState.outstanding.delete(k);
      }
    }
    if (!blastState.outstanding.has(key) && blastState.outstanding.size >= BLAST.maxOutstanding) {
      Object.assign(entry, { status: "ERROR", error: "the BLAST queue is busy with earlier searches from this server; try again in a minute" });
      continue;
    }
    const sub = await blastHttp("/run", { form: params });
    if (!sub.ok) {
      Object.assign(entry, { status: "ERROR", error: /Database not found/.test(sub.body) ? `no ${dbType} BLAST database on disk for ${name} (${g.assembly})` : `BLAST service refused the search: ${sub.body.slice(0, 200)}` });
      continue;
    }
    blastState.outstanding.set(key, { job: sub.body });
    Object.assign(entry, { job_id: sub.body, status: "QUEUED", _key: key, _g: { ...g, name } });
  }

  // wait for the jobs, within the budget
  const deadline = Date.now() + wait_seconds * 1000;
  const live = () => searches.filter((s) => s.job_id && !["FINISHED", "ERROR", "NOT_FOUND"].includes(s.status));
  for (let first = true; live().length; first = false) {
    await new Promise((r) => setTimeout(r, first ? 250 : BLAST.pollMs));
    for (const s of live()) s.status = (await blastHttp(`/status/${encodeURIComponent(s.job_id)}`)).body || s.status;
    if (Date.now() >= deadline) break;
  }

  for (const s of searches) {
    const { _key, _g } = s; delete s._key; delete s._g;
    if (!s.job_id) continue;
    if (s.status === "FINISHED" || s.status === "ERROR" || s.status === "NOT_FOUND") blastState.outstanding.delete(_key);
    if (s.status === "NOT_FOUND") { Object.assign(s, { status: "ERROR", error: "the BLAST service lost this job; call again to resubmit it" }); continue; }
    if (s.status !== "FINISHED" && s.status !== "ERROR") continue;
    const res = await blastHttp(`/result/${encodeURIComponent(s.job_id)}/json${include_alignments ? "" : "?seqs=0"}`, { json: true });
    if (!res.ok) { Object.assign(s, { status: "ERROR", error: String(res.body).replace(/^Job \S+ is ERROR, not FINISHED:?\s*/, "").slice(0, 300) || "the search failed" }); continue; }
    const m = /T(\d+)H(\d+)M([\d.]+)S/.exec(res.body.runtime || "");
    if (m) s.runtime_s = blastRound(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]));
    const qlen = res.body.query?.length || seq.length;
    Object.assign(s, !res.body.hits.length
      ? (target === "genome" ? { n_loci: 0, loci: [] } : { n_hits: 0, hits: [] })
      : target === "genome"
        ? await blastGenomeLoci(site, _g, res.body, qlen, max_hits, include_alignments)
        : await blastGeneHits(site, _g, res.body, qlen, max_hits, include_alignments));
  }

  const pending = searches.filter((s) => s.status === "QUEUED" || s.status === "RUNNING");
  if (searches.every((s) => s.status === "ERROR") && searches.every((s) => !s.job_id)) {
    throw new Error(`blast_search: ${searches.map((s) => `${s.genome}: ${s.error}`).join("; ")}`);
  }
  return {
    query: { type, length: seq.length },
    program, database: dbType, evalue,
    complete: !pending.length,
    ...(pending.length && {
      next: `${pending.length} search(es) are still running. Call blast_search again with EXACTLY the same arguments to collect them — the job is found by its arguments, nothing is re-run, and finished genomes come back from cache.`,
    }),
    searches,
    notes: [
      program === "tblastn" && target === "genes" ? "Protein query compared against translated CDS (tblastn vs cds.all): equivalent to blastp against the proteome, and every hit names a transcript and its gene." : null,
      target === "genes" ? "Hits are genes; transcripts_hit lists the transcripts of that gene that matched, statistics are for the best one. query_coverage_pct is the share of the query aligned." : "Loci are chains of HSPs on one strand within 10 kb (e.g. the exons of one gene). genes:[] means nothing is annotated there on this site — a possible unannotated or pseudogene copy.",
      "No hits at this evalue is a real negative for the genomes searched, not missing data. A search entry with status ERROR was not searched.",
      include_alignments ? "Runs of X (protein) or N (DNA) in an aligned query are low-complexity sequence masked by the search filter, not unknown residues in the input." : null,
    ].filter(Boolean),
  };
}

// --- synteny_blocks: synteny blocks from the site's `synteny` collection ---------
// The Ensembl REST API has no synteny endpoint, so the blocks of each site's compara database
// are loaded into mongo (gramene-mongodb/synteny/load.js) and served at /synteny. A block is a
// pair of intervals, one in each of two genomes; every block is stored from both sides, so a
// query about either genome finds it. /synteny?l=<map>:<region>:<start>:<end> is an overlap
// query; top-level fields are equality filters, and a repeated one is an $in.
// What the data is like (surveyed 2026-12-01), because it shapes the answers:
//  - Pairs are stars around references, not all-vs-all. On the sorghum site each genome pairs
//    with BTx623, maize B73 and rice; on the maize site with B73, sorghum, rice and Arabidopsis;
//    on the grapevine site ONLY with Arabidopsis and tomato (no Vitis-Vitis pairs).
//  - Many genomes have none (97 of 128 on the sorghum site), and the rice site has no synteny
//    at all. So "no blocks" has three different meanings, which are told apart below.
//  - Block size varies a lot (median side 0.1 Mb on grapevine, 0.8 Mb on v70, up to 413 Mb), so
//    a block locates a region, not a gene: no position inside a block is interpolated here.
const SYNTENY = { defaultBlocks: 50, maxBlocks: 300, maxTargets: 10, partnersTtlMs: 600_000, summaryRows: 40 };
const syntenyState = { partners: new Map() };

async function syntenyGet(site, params) {
  try {
    return await apiGet(site, "/synteny", { rows: -1, ...params });
  } catch (e) {
    if (/HTTP 4\d\d on \/synteny/.test(e?.message || "")) {
      throw new Error(`synteny_blocks: site ${site.id} has no synteny data (its API does not serve /synteny)`);
    }
    throw e;
  }
}

// which genomes this genome has blocks with, and how many (cached: it reads every block of the genome)
async function syntenyPartners(site, genome) {
  const key = `${site.id}|${genome}`;
  const hit = syntenyState.partners.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  const docs = await syntenyGet(site, { system_name: genome, fl: "target_system_name" });
  const counts = new Map();
  for (const d of docs) counts.set(d.target_system_name, (counts.get(d.target_system_name) || 0) + 1);
  const value = [...counts].map(([g, blocks]) => ({ genome: g, blocks })).sort((a, b) => b.blocks - a.blocks || a.genome.localeCompare(b.genome));
  syntenyState.partners.set(key, { value, expires: Date.now() + SYNTENY.partnersTtlMs });
  return value;
}

const syntenySide = (s) => ({ region: s.region, start: s.start, end: s.end, strand: s.strand, length: s.end - s.start + 1 });

async function tool_synteny_blocks(args, site) {
  const { gene_id, genome, region, start, end, target_genomes, max_blocks = SYNTENY.defaultBlocks } = args || {};
  if (!!gene_id === !!genome) throw new Error("synteny_blocks: pass exactly one of 'gene_id' or 'genome' (a system_name)");
  if (!Number.isInteger(max_blocks) || max_blocks < 1 || max_blocks > SYNTENY.maxBlocks) throw new Error(`synteny_blocks: max_blocks must be an integer from 1 to ${SYNTENY.maxBlocks}`);
  if (target_genomes !== undefined) {
    if (!Array.isArray(target_genomes) || !target_genomes.length || target_genomes.some((t) => typeof t !== "string" || !t)) throw new Error("synteny_blocks: target_genomes must be a non-empty array of system_names");
    capArray(target_genomes, SYNTENY.maxTargets, "target_genomes");
  }
  const hasRegion = region !== undefined || start !== undefined || end !== undefined;
  if (gene_id && hasRegion) throw new Error("synteny_blocks: region/start/end go with 'genome', not with 'gene_id'");
  if (hasRegion) {
    if (typeof region !== "string" && typeof region !== "number") throw new Error("synteny_blocks: 'region' (chromosome or scaffold name) is required with start/end");
    if (String(region).includes(":")) throw new Error("synteny_blocks: region names containing ':' are not supported");
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) throw new Error("synteny_blocks: start and end must be integers with 1 <= start <= end");
  }

  const known = await blastGenomes(site);          // system_name -> { map, display_name, assembly }
  let query, gene = null;
  if (gene_id) {
    const res = await searchFetch(site, { q: `id:${solrEscapeValue(gene_id)}`, fl: "id,name,system_name,map,region,start,end,strand", rows: 1 });
    const d = res.response?.docs?.[0];
    if (!d) throw new Error(`synteny_blocks: gene ${gene_id} is not in this site's index — find the stable id with solr_suggest or resolve_gene_ids`);
    gene = { id: d.id, name: d.name ?? null, strand: d.strand };
    query = { genome: d.system_name, map: d.map, region: String(d.region), start: d.start, end: d.end };
  } else {
    const g = known.get(genome);
    if (!g) {
      const near = [...known.keys()].filter((k) => k.includes(String(genome).toLowerCase())).slice(0, 6);
      throw new Error(`synteny_blocks: '${genome}' is not a genome of this site${near.length ? ` — did you mean ${near.join(", ")}?` : "; list them with mongo_find(collection:'maps') and use system_name"}`);
    }
    query = { genome, map: g.map, ...(hasRegion && { region: String(region), start, end }) };
  }
  const unknownTargets = (target_genomes || []).filter((t) => !known.has(t));
  if (unknownTargets.length) throw new Error(`synteny_blocks: not genomes of this site: ${unknownTargets.join(", ")}`);
  const targetFilter = target_genomes ? { target_system_name: [...new Set(target_genomes)] } : {};
  const assembly = known.get(query.genome)?.assembly ?? null;
  const head = { genome: query.genome, assembly, map: query.map, ...(gene && { gene }) };
  const dataNotes = [
    "Synteny on this site is reference-centred: a genome usually has blocks with a few reference genomes, not with every other genome. See 'partners' (call with only 'genome') for what exists.",
  ];

  // ---- mode 1: which genomes does this genome have synteny with ----
  if (!gene && !hasRegion && !target_genomes) {
    const partners = await syntenyPartners(site, query.genome);
    return {
      mode: "partners", ...head, n_partners: partners.length, partners,
      ...(!partners.length && { no_synteny_for_genome: true }),
      notes: [partners.length ? "Each entry is a genome with synteny blocks against this one. Add target_genomes for the chromosome correspondence, or region/start/end (or a gene_id) for the blocks at a locus."
                              : `No synteny blocks were computed for ${query.genome} on this site. That is missing data, not evidence of no synteny.`, ...dataNotes],
    };
  }

  // ---- mode 2: how the chromosomes of two genomes correspond ----
  if (!gene && !hasRegion) {
    const docs = await syntenyGet(site, { system_name: query.genome, ...targetFilter, fl: "location,target,orientation" });   // the API takes fl as CSV
    const byTarget = new Map();
    for (const d of docs) {
      const t = d.target.system_name, k = `${d.location.region}\t${d.target.region}`;
      if (!byTarget.has(t)) byTarget.set(t, new Map());
      const m = byTarget.get(t);
      if (!m.has(k)) m.set(k, { region: d.location.region, target_region: d.target.region, blocks: 0, bp: 0, target_bp: 0, collinear_blocks: 0, inverted_blocks: 0 });
      const c = m.get(k);
      c.blocks++; c.bp += d.location.end - d.location.start + 1; c.target_bp += d.target.end - d.target.start + 1;
      if (d.orientation > 0) c.collinear_blocks++; else if (d.orientation < 0) c.inverted_blocks++;
    }
    const partners = byTarget.size < target_genomes.length ? await syntenyPartners(site, query.genome) : null;
    return {
      mode: "correspondence", ...head,
      targets: target_genomes.map((t) => {
        const m = byTarget.get(t);
        if (!m) return { genome: t, blocks: 0, no_synteny_with_target: true };
        const rows = [...m.values()].sort((a, b) => b.bp - a.bp);
        return {
          genome: t, assembly: known.get(t)?.assembly ?? null, map: known.get(t)?.map,
          blocks: rows.reduce((a, r) => a + r.blocks, 0), region_pairs: rows.length,
          region_pairs_listed: Math.min(rows.length, SYNTENY.summaryRows),
          correspondence: rows.slice(0, SYNTENY.summaryRows),
        };
      }),
      ...(partners && { partners_available: partners.map((p) => p.genome) }),
      notes: ["correspondence lists pairs of regions (chromosomes) by the bases of this genome covered by blocks between them (bp); target_bp is the same on the other side. Largest first. collinear_blocks and inverted_blocks count blocks by relative orientation (gene order the same, or reversed); any remainder has no recorded orientation.",
              ...(partners ? ["A target with no_synteny_with_target has no blocks against this genome on this site: missing data, not a negative. partners_available lists the genomes that do."] : []), ...dataNotes],
    };
  }

  // ---- mode 3: the blocks overlapping a gene or region ----
  const docs = await syntenyGet(site, { l: `${query.map}:${query.region}:${query.start}:${query.end}`, ...targetFilter });
  const blocks = docs.map((d) => ({
    block: d.block,
    target_genome: d.target.system_name,
    query: syntenySide(d.location),
    target: { map: d.target.map, ...syntenySide(d.target) },
    // 0 = the source compara did not record it (a few hundred blocks on the all-plants site)
    orientation: d.orientation > 0 ? "collinear" : d.orientation < 0 ? "inverted" : "not recorded",
    contains_query: d.location.start <= query.start && d.location.end >= query.end,
  })).sort((a, b) => a.target_genome.localeCompare(b.target_genome) || b.query.length - a.query.length);
  const found = [...new Set(blocks.map((b) => b.target_genome))];
  const out = {
    mode: "blocks", ...head, region: query.region, start: query.start, end: query.end,
    n_blocks: blocks.length, target_genomes_found: found,
    blocks_listed: Math.min(blocks.length, max_blocks), blocks: blocks.slice(0, max_blocks),
  };
  const notes = [
    "Each block pairs an interval of this genome ('query') with one of the target genome. A block locates a region, not a gene: for the orthologous gene use expand_gene_set, and for the genes in a target interval use genes_in_region with target.map.",
    "contains_query:false means the block covers only part of the queried interval.",
  ];
  const missing = (target_genomes || []).filter((t) => !found.includes(t));
  if (!blocks.length || missing.length) {
    const partners = await syntenyPartners(site, query.genome);
    const names = new Set(partners.map((p) => p.genome));
    if (!partners.length) {
      out.no_synteny_for_genome = true;
      notes.unshift(`No synteny blocks were computed for ${query.genome} on this site. That is missing data, not evidence of no synteny.`);
    } else {
      const notPartner = missing.filter((t) => !names.has(t));
      if (notPartner.length) { out.no_synteny_with_target = notPartner; notes.unshift(`${notPartner.join(", ")}: no synteny was computed against ${query.genome} on this site (missing data, not a negative).`); }
      const realGap = target_genomes ? missing.filter((t) => names.has(t)) : (blocks.length ? [] : ["any partner"]);
      if (realGap.length) notes.unshift(`This interval lies outside every synteny block with ${realGap.join(", ")}: a real gap in the blocks (a breakpoint, a lineage-specific region, or too few collinear genes there).`);
      out.partners_available = partners.map((p) => p.genome);
    }
  }
  out.notes = [...notes, ...dataNotes];
  return out;
}

// --- gene_tree_view: open a gene tree in the tbrowse MCP App ---
// The model-facing result is a short summary; the page itself loads the tree
// from the site's API, so nothing large passes through the conversation.
const NOT_TREE_KEYS = new Set(["homologous_genes", "supertree"]);

// Mirrors tbrowse-core's grameneGeneTreeRef: `homology.gene_tree`, or the
// first clade tree set (v70: `homology.wheat = {id}`), whose key is also the
// Solr field holding the tree id.
function geneTreeRef(homology) {
  if (!homology || typeof homology !== "object") return null;
  const idOf = (v) => (v && typeof v === "object" && typeof v.id === "string" && v.id ? v.id : null);
  const main = idOf(homology.gene_tree);
  if (main) return { id: main, field: "gene_tree" };
  for (const [key, v] of Object.entries(homology)) {
    if (NOT_TREE_KEYS.has(key)) continue;
    const id = idOf(v);
    if (id) return { id, field: key };
  }
  return null;
}

const TREE_ID_PATTERN = /^[A-Za-z0-9_.-]+$/;

async function tool_gene_tree_view(args, site) {
  const geneId = typeof args?.gene_id === "string" ? args.gene_id.trim() : "";
  let treeId = typeof args?.tree_id === "string" ? args.tree_id.trim() : "";
  if (!geneId && !treeId) throw new Error("Provide gene_id or tree_id");
  if (treeId && !TREE_ID_PATTERN.test(treeId)) throw new Error(`Invalid tree_id "${treeId}"`);

  let treeField = "gene_tree";
  let gene = null;
  if (geneId) {
    const docs = await apiGet(site, "/genes", { idList: geneId });
    const doc = Array.isArray(docs) ? docs[0] : null;
    if (!doc) throw new Error(`Gene ${geneId} not found on site ${site.id}. Use solr_suggest or gene_search to find the stable id.`);
    gene = {
      id: doc._id,
      name: doc.name ?? null,
      description: doc.description ?? null,
      system_name: doc.system_name ?? null,
    };
    if (!treeId) {
      const ref = geneTreeRef(doc.homology);
      if (!ref) throw new Error(`Gene ${doc._id} has no gene tree on site ${site.id} (its genome may not be in the Compara analysis).`);
      treeId = ref.id;
      treeField = ref.field;
    }
  }

  // Size of the tree, for the model's summary. Best effort: the view does
  // not depend on it.
  let geneCount = null;
  let genomes = null;
  try {
    const r = await searchFetch(site, {
      q: `${treeField}:${treeId}`,
      rows: 0,
      facet: { field: "system_name", limit: -1, mincount: 1 },
    });
    geneCount = r?.response?.numFound ?? null;
    const flat = r?.facet_counts?.facet_fields?.system_name;
    if (Array.isArray(flat)) {
      genomes = 0;
      for (let i = 1; i < flat.length; i += 2) if (flat[i] > 0) genomes++;
    }
  } catch {
    // leave the counts null
  }
  if (geneCount === 0 && !geneId) {
    throw new Error(`No genes on site ${site.id} belong to tree ${treeId}. Check the id, or pass gene_id instead.`);
  }

  return {
    site: site.id,
    apiBase: site.apiBase,
    treeId,
    treeField,
    ...(gene ? { geneId: gene.id, gene } : {}),
    geneCount,
    genomes,
    view: UI_RESOURCES.has(TBROWSE_UI_URI)
      ? "An interactive tbrowse viewer for this tree is shown to the user in hosts that support MCP Apps. Do not repeat the tree as text."
      : "No interactive viewer is installed on this server; describe the tree from other tools if needed.",
  };
}

const TOOL_REGISTRY = {
  gene_tree_view: {
    definition: {
      name: "gene_tree_view",
      title: "View gene tree",
      description: [
        "Show the user an interactive gene-tree viewer (tbrowse) for one gene family: the",
        "Compara phylogeny with speciation/duplication nodes, gene labels, the protein",
        "alignment with domains, ±10-gene neighbourhoods and gene structures. In hosts that",
        "support MCP Apps the viewer appears inline; the user can collapse, prune and search",
        "the tree there.",
        "",
        "Use when the user asks to see, show, browse or visualise a gene tree, gene family,",
        "homologs or orthologs/paralogs of a gene. Pass gene_id (the tree is pivoted on that",
        "gene) or a known tree_id. Find a gene id first with solr_suggest or gene_search.",
        "",
        "Returns only a summary (tree id, number of genes and genomes) — the viewer loads the",
        "tree itself. For homolog lists as data, use expand_gene_set instead.",
      ].join("\n"),
      inputSchema: {
        type: "object",
        properties: {
          gene_id: {
            type: "string",
            description: "Gene stable ID whose tree to show (e.g. SORBI_3006G095600). The view is centred on this gene.",
          },
          tree_id: {
            type: "string",
            description: "Gene tree ID, when already known (the gene doc's homology.gene_tree.id). Optional if gene_id is given.",
          },
        },
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
      ...(UI_RESOURCES.has(TBROWSE_UI_URI)
        ? { _meta: { ui: { resourceUri: TBROWSE_UI_URI }, "ui/resourceUri": TBROWSE_UI_URI } }
        : {}),
    },
    handler: tool_gene_tree_view,
    // Also return the result object as structuredContent: the MCP App reads
    // it from there (hosts do not add structuredContent to model context).
    structured: true,
  },
  gene_search: {
    definition: {
      name: "gene_search",
      description: [
        "Search this site's genes with the SAME filter tree the web UI uses. Start here for",
        "anything expressible as a filter; it is the only tool that can run a saved view.",
        "",
        "Routing:",
        "  free text ('what genes relate to drought?') -> solr_suggest FIRST, then paste the",
        "    returned fq_field/fq_value in here as a leaf",
        "  coordinates -> genes_in_region      homology -> expand_gene_set",
        "  one rsID    -> variant_genes        raw Solr -> solr_search",
        "  one gene's full expression profile -> mongo_find(collection:'expression_attributes')",
        "",
        "Filter tree. Leaf: {fq_field, fq_value}. Branch: {operation:'AND'|'OR', children:[…]}.",
        "Any node may carry negate:true (applies to the whole subtree) and",
        "expand:'orthologs'|'paralogs'|'neighborhood' (graph-expands that node's match set).",
        "",
        "Worked leaves (ids and counts in the examples are from SorghumBase; fields are the same on every site):",
        "  expression, categorical",
        "    {fq_field:'expr_class__attr_ss',        fq_value:'tissue_specific'}",
        "    {fq_field:'expr_specific_to__attr_ss',  fq_value:'root'}       # 16 organs",
        "    {fq_field:'expr_organ_level__attr_ss',  fq_value:'leaf:high'}",
        "      pass organ:level RAW — the colon is escaped for you",
        "      levels: not_expressed < low < medium < high < very_high. Each is a separate value:",
        "      'leaf:high' does NOT include 'leaf:very_high', so OR the levels you mean.",
        "    {fq_field:'expressed_in_gxa_attr_ss',   fq_value:'E-MTAB-5956'}",
        "      note the SINGLE underscore before attr_ss, unlike every other expr_* field",
        "  expression, numeric (not in the suggestion index — only reachable here)",
        "    {fq_field:'expr_tau__attr_f',               fq_value:'[0.9 TO *]'}",
        "    {fq_field:'expr_max_tpm__attr_f',           fq_value:'[100 TO *]'}",
        "    {fq_field:'expr_n_organs_detected__attr_i', fq_value:'[10 TO *]'}",
        "  MAKER gene-model quality (DOUBLE underscores)",
        "    {fq_field:'MAKER__AED__attr_f', fq_value:'[0 TO 0.1]'}  # ~259,782 high-confidence",
        "    AED 0 = fully evidence-supported, 1 = unsupported. For the distribution use",
        "    stats:['MAKER__AED__attr_f'] with output:'facets', not a facet (it is a float).",
        "  variants   {fq_field:'rsid_PTV__attr_ss', fq_value:'rs872208282'}",
        "  ontology   {fq_field:'GO__ancestors', fq_value:'6950'}  # integer ids",
        "",
        "genomes:[…] takes SYNTHETIC per-assembly taxon ids (4558006 …, from /maps), not NCBI",
        "ids, and is applied as a filter query — never put it in the tree.",
        "",
        "output: 'docs' (default) | 'facets' (rows:0 + facet counts, for whole-set questions)",
        "| 'count' | 'bed' (genome-browser track for the matched genes, max 5000).",
      ].join("\n"),
      inputSchema: {
        type: "object",
        properties: {
          filters: { type: "object", description: "Filter tree. Leaf {fq_field,fq_value}; branch {operation,children}; optional negate/expand on any node." },
          saved_view_hash: { type: "string", description: "Run a shared saved view's stored filter tree. Mutually exclusive with 'filters'." },
          genomes: { type: "array", items: { type: "integer" }, maxItems: 300, description: "Synthetic per-assembly taxon ids; omit for all genomes." },
          extra_fq: { type: "array", items: { type: "string" }, maxItems: 10 },
          fl: { type: "string", description: "Field list. Default omits attribute fields — name them explicitly to get rsid/expr/MAKER values back." },
          rows: { type: "integer", minimum: 0, maximum: 200, description: "Default 50, capped at 200." },
          start: { type: "integer", minimum: 0 },
          sort: { type: "string" },
          facets: { type: "array", items: { type: "string" }, maxItems: 5 },
          facet_limit: { type: "integer", description: "Default 50; -1 for unlimited." },
          stats: { type: "array", items: { type: "string" }, maxItems: 5, description: "Numeric fields for min/max/mean/stddev." },
          output: { type: "string", enum: ["docs", "facets", "count", "bed"] },
          bed_feature: { type: "string", enum: ["gene", "transcript", "exon", "intron", "CDS", "utr5", "utr3"] },
          bed_combiner: { type: "string", enum: ["canonical", "all"] },
        },
      },
    },
    handler: tool_gene_search,
  },

  variant_genes: {
    definition: {
      name: "variant_genes",
      description: [
        "Find the genes a dbSNP-style rsID falls in, summarized by genome.",
        "",
        "rsIDs are PROJECTED across the pan-genome, so one rsID lands on the orthologous gene",
        "in every assembly carrying it: rs872208282 hits 327 genes across 100 genomes. The",
        "returned n_genes is therefore a fan-out, NOT a count of distinct variants. This tool",
        "returns per-genome counts plus a small sample instead of 327 near-identical documents.",
        "",
        "severity is a ladder, PTV subset of PAV subset of all:",
        "  all  rsid__attr_ss      any overlapping variant",
        "  PAV  rsid_PAV__attr_ss  protein-altering (missense, in-frame indel, and all PTVs)",
        "  PTV  rsid_PTV__attr_ss  protein-truncating (stop gained/lost, start lost,",
        "                          frameshift, splice site)",
        "",
        "For full gene documents in one genome, use gene_search with the same field and value",
        "plus genomes:[<taxon_id>]. To discover valid rsIDs, solr_suggest returns them under",
        "the 'Variants: rsID' category.",
      ].join("\n"),
      inputSchema: {
        type: "object",
        properties: {
          rsid: { type: "string", description: "e.g. rs162569336" },
          severity: { type: "string", enum: ["all", "PAV", "PTV"], description: "Default 'all'." },
          genomes: { type: "array", items: { type: "integer" }, maxItems: 300 },
          sample_size: { type: "integer", minimum: 0, maximum: 50, description: "Example genes to return. Default 5." },
        },
        required: ["rsid"],
      },
    },
    handler: tool_variant_genes,
  },

  expand_gene_set: {
    definition: {
      name: "expand_gene_set",
      description: [
        "Expand seed genes to their homologs, gene-tree family, or genomic neighbourhood.",
        "",
        "modes:",
        "  orthologs   all orthologs (one2one + one2many + many2many)",
        "  one2one / one2many / many2many   a single ortholog class",
        "  paralogs    within-species paralogs        gene_split  split-gene relations",
        "  tree        every gene in the seed's Compara tree (whole family)",
        "  neighborhood          +/- window genes in GENOME order",
        "  compara_neighborhood  +/- window genes in COMPARA order (syntenic, crosses genomes)",
        "",
        "The seed genes are part of the result: they appear in `genes`, in `n_genes` and in their",
        "own genome's row of `by_genome`. So paralogs of one gene returns the gene plus its paralogs,",
        "and a single-copy ortholog shows 1 in every genome including the seed's.",
        "",
        "The homology fields are INVERTED — a gene's record lists the ids it is a homolog OF —",
        "so this is one query per seed, not a traversal. The two neighbourhood modes are seeded",
        "from different index spaces (gene_idx vs compara_idx) and the tool picks the right one;",
        "mixing them returns a plausible but wrong answer.",
        "",
        "window is 5, 10 or 20 and returns 2*window+1 genes (the seed plus its neighbours).",
      ].join("\n"),
      inputSchema: {
        type: "object",
        properties: {
          gene_ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 50 },
          mode: { type: "string", enum: ["orthologs", "one2one", "one2many", "many2many", "paralogs", "gene_split", "tree", "neighborhood", "compara_neighborhood"] },
          window: { type: "integer", enum: [5, 10, 20], description: "Neighbourhood modes only. Default 10." },
          genomes: { type: "array", items: { type: "integer" }, maxItems: 300 },
          fl: { type: "string" },
          rows: { type: "integer", minimum: 0, maximum: 200 },
          facet_by_genome: { type: "boolean", description: "Per-genome counts for every genome on the site, including zeros (see by_genome_note), plus n_genomes. Default true; false omits both." },
        },
        required: ["gene_ids", "mode"],
      },
    },
    handler: tool_expand_gene_set,
  },

  gene_sequence: {
    definition: {
      name: "gene_sequence",
      description: [
        "Fetch sequence from the Ensembl REST mirror: genomic, CDS, cDNA or protein for genes,",
        "or any genomic interval. Covers the genomes of this site.",
        "",
        "Two ways to call it:",
        "  gene_ids:[…]  up to 25 ids; species is inferred from the index automatically",
        "  region:{species,region,start,end,strand}  fastest path when you already have",
        "                                            coordinates (validated against the assembly)",
        "",
        "expand_5prime / expand_3prime add flanking sequence (promoter analysis); mask:'hard'",
        "replaces repeats with N, mask:'soft' lower-cases them.",
        "",
        "This mirror has NO Compara, so it cannot answer homology — use expand_gene_set. It",
        "also has no gene symbols or xrefs: use solr_suggest / gene_search for those.",
        "Protein and CDS responses identify the transcript or translation in 'id'; the id you",
        "asked for comes back in 'query'.",
      ].join("\n"),
      inputSchema: {
        type: "object",
        properties: {
          gene_ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 25 },
          region: { type: "object", description: "{species, region, start, end, strand?} — species is an Ensembl system_name such as sorghum_bicolor." },
          species: { type: "string", description: "Optional for gene_ids (inferred); supplying it skips a lookup." },
          type: { type: "string", enum: ["genomic", "cds", "cdna", "protein"], description: "Default 'genomic'." },
          expand_5prime: { type: "integer", minimum: 0, maximum: 10000 },
          expand_3prime: { type: "integer", minimum: 0, maximum: 10000 },
          mask: { type: "string", enum: ["hard", "soft"] },
          multiple_sequences: { type: "boolean", description: "Default true; required for non-genomic types on multi-transcript genes." },
        },
      },
    },
    handler: tool_gene_sequence,
  },

  lof_variants_for_gene: {
    definition: {
      name: "lof_variants_for_gene",
      title: "Loss-of-function variants in a gene",
      description: [
        "List the predicted loss-of-function VARIANTS in one or more genes: stop-gained,",
        "frameshift, splice acceptor/donor, start/stop lost and transcript ablation, each with",
        "its position, alleles, source study and per-transcript VEP consequence.",
        "",
        "Use for: \"what LoF variants are in MSD2?\", \"is there a stop-gained in this gene?\",",
        "\"which EMS mutations knock out SORBI_3006G095600?\". Pass stable gene ids — for a",
        "symbol such as MSD2, find the id first with solr_suggest or gene_search.",
        "",
        "How to read it: on_canonical_transcript marks variants that are LoF on the canonical",
        "transcript (the headline count); variants that are LoF only on an alternative",
        "transcript are listed but counted separately. Each distinct event is counted once even",
        "when two catalogues hold it (an EVA rs id and a study tmp_ id) — see also_ids.",
        "no_variant_data_in_gene: true means the mirror holds no variants of any kind in that",
        "gene — a data gap, not evidence the gene has no LoF alleles.",
        "",
        "Companion tool: vep_for_gene answers WHICH germplasm accessions carry LoF alleles",
        "(with seed-order links); this tool answers WHICH variants they are. Use both for",
        "\"LoF variants in X and lines I can order\".",
        "",
        "Coverage: in practice this is sorghum_bicolor (BTx623), whose variation spans EVA, EMS",
        "mutant libraries and diversity panels. Most other genomes have no variation data on the",
        "mirror (no_variation_data); rice lists a source but currently serves no variants",
        "(no_variant_data_in_gene). Both mean no data, not no LoF. Genes whose index",
        "coordinates disagree with the mirror's assembly are reported with an error, not guessed.",
      ].join("\n"),
      inputSchema: {
        type: "object",
        properties: {
          gene_ids: {
            type: "array", items: { type: "string" }, minItems: 1, maxItems: LOF_MAX_GENES,
            description: `Gene stable IDs (max ${LOF_MAX_GENES}), e.g. ['SORBI_3006G095600'].`,
          },
          consequences: {
            type: "array", items: { type: "string" },
            description: `Sequence Ontology consequence names to search for. Default: ${LOF_SO_TERMS.join(", ")}.`,
          },
          max_variants: {
            type: "integer", minimum: 0, maximum: LOF_MAX_VARIANTS,
            description: `Variants listed per gene (default ${LOF_DEFAULT_VARIANTS}); counts always cover all of them. 0 = counts only.`,
          },
        },
        required: ["gene_ids"],
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    handler: tool_lof_variants_for_gene,
  },

  blast_search: {
    definition: {
      name: "blast_search",
      title: "BLAST a sequence against genomes",
      description: [
        "Find where a DNA or protein sequence occurs in up to 4 genomes of this site, by BLAST.",
        "",
        "Use for: \"is there a homolog of this protein in sorghum?\", \"which gene is this",
        "sequence from?\", \"where does this cDNA map?\", \"are there unannotated copies of",
        "this gene?\". To search with an existing gene, fetch its sequence first with",
        "gene_sequence (type:'protein' for a homolog search across species).",
        "",
        "target:'genes' (default) searches the genome's transcripts and returns GENES, best",
        "first, each with e-value, bit score, identity and query coverage.",
        "target:'genome' searches the assembly and returns LOCI (region, start, end, strand)",
        "with the genes annotated there; a locus with genes:[] is unannotated on this site.",
        "The query type is detected (override with sequence_type). A protein query is compared",
        "as protein. For a nucleotide query from a different species, translated:true compares",
        "at the protein level and finds more distant homologs (target:'genes' only).",
        "",
        "genomes takes system_names (e.g. 'sorghum_bicolor', 'oryza_sativa', 'zea_mays') — the",
        "system_name on gene documents and in mongo_find(collection:'maps').",
        "",
        "Most searches finish in a few seconds. If one is still running when the wait ends, the",
        "result says complete:false — call again with EXACTLY the same arguments to collect it",
        "(nothing is re-run). Do not change any argument when doing so.",
        "",
        "For homologs of a gene that is already in this database, expand_gene_set (curated",
        "Compara orthologs/paralogs) is faster and more reliable than BLAST; use blast_search",
        "for sequences that are not genes here, for genomes outside the Compara analysis, or",
        "to look for unannotated copies.",
      ].join("\n"),
      inputSchema: {
        type: "object",
        properties: {
          sequence: { type: "string", description: `One DNA or protein sequence, raw or FASTA (max ${BLAST.maxNt} nt or ${BLAST.maxAa} aa).` },
          genomes: {
            type: "array", items: { type: "string" }, minItems: 1, maxItems: BLAST.maxGenomes,
            description: `Genome system_names to search (max ${BLAST.maxGenomes}), e.g. ['sorghum_bicolor'].`,
          },
          target: { type: "string", enum: ["genes", "genome"], description: "'genes' (default): transcripts, returns genes. 'genome': the assembly, returns loci and the genes there." },
          sequence_type: { type: "string", enum: ["protein", "nucleotide"], description: "Only if detection would be wrong (e.g. a short peptide made of A/C/G/T letters)." },
          translated: { type: "boolean", description: "Nucleotide query only: compare at the protein level (tblastx against CDS). Slower; for cross-species searches. Default false." },
          evalue: { type: "number", description: "E-value threshold. Default 1e-5. Sequences under ~30 nt need about 10, and only near-exact matches are found (this is standard blastn, not a primer search)." },
          max_hits: { type: "integer", minimum: 1, maximum: BLAST.maxHits, description: `Genes or loci listed per genome. Default ${BLAST.defaultHits}.` },
          include_alignments: { type: "boolean", description: "Include the aligned sequences of each hit's best HSP. Default false (they are long)." },
          wait_seconds: { type: "number", minimum: 0, maximum: BLAST.maxWaitS, description: `How long to wait for results before returning complete:false. Default ${BLAST.defaultWaitS}.` },
        },
        required: ["sequence", "genomes"],
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    handler: tool_blast_search,
  },

  synteny_blocks: {
    definition: {
      name: "synteny_blocks",
      title: "Synteny blocks between genomes",
      description: [
        "Look up synteny: which region of another genome corresponds to a gene or region of this",
        "one, how two genomes' chromosomes correspond, or which genomes have synteny at all.",
        "",
        "Three ways to call it:",
        "  gene_id                        the blocks covering that gene, in every partner genome",
        "  genome + region + start + end  the blocks overlapping that interval",
        "  genome + target_genomes        which chromosomes correspond, by bases in blocks",
        "  genome alone                   the genomes it has synteny with, and how many blocks",
        "Add target_genomes to the first two to restrict the partners.",
        "",
        "Use for: \"what is the syntenic region of this gene in rice?\", \"which sorghum",
        "chromosome matches rice chromosome 4?\", \"is this region inverted relative to maize?\".",
        "A block pairs two intervals and can be megabases long, so it locates a region, not a",
        "gene: for the orthologous gene itself use expand_gene_set; to list the genes inside a",
        "target interval use genes_in_region with the block's target.map.",
        "",
        "Coverage is reference-centred and incomplete. A genome typically has blocks with a few",
        "reference genomes only, many genomes have none, and some sites have no synteny data.",
        "The result says which of these applies (no_synteny_for_genome, no_synteny_with_target,",
        "or a real gap in the blocks) — never report missing data as absence of synteny.",
      ].join("\n"),
      inputSchema: {
        type: "object",
        properties: {
          gene_id: { type: "string", description: "Gene stable ID (e.g. SORBI_3006G095600). Use this OR genome." },
          genome: { type: "string", description: "Genome system_name (e.g. 'sorghum_bicolor'). Use this OR gene_id." },
          region: { type: "string", description: "With genome: chromosome or scaffold name, e.g. '6'." },
          start: { type: "integer", minimum: 1, description: "With genome and region: interval start (1-based)." },
          end: { type: "integer", minimum: 1, description: "With genome and region: interval end." },
          target_genomes: {
            type: "array", items: { type: "string" }, minItems: 1, maxItems: SYNTENY.maxTargets,
            description: "Restrict to these partner genomes (system_names). With genome alone, returns the chromosome correspondence instead of the partner list.",
          },
          max_blocks: { type: "integer", minimum: 1, maximum: SYNTENY.maxBlocks, description: `Blocks listed (default ${SYNTENY.defaultBlocks}); n_blocks always gives the total.` },
        },
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    handler: tool_synteny_blocks,
  },

  resolve_gene_ids: {
    definition: {
      name: "resolve_gene_ids",
      description: [
        "Normalize gene identifiers before using them anywhere else. Resolves both current",
        "stable ids and alternate/legacy ids (case-insensitively), and separates the input into",
        "resolved / ambiguous / unknown.",
        "",
        "Run this first whenever ids come from a paper, a spreadsheet, or an older annotation —",
        "alternate ids are NOT matchable by a plain field query, so an unresolved id silently",
        "returns nothing. Example: Sb01g000200 resolves to SORBI_3001G000100.",
        "",
        "Up to 1000 ids per call.",
      ].join("\n"),
      inputSchema: {
        type: "object",
        properties: {
          ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 1000 },
        },
        required: ["ids"],
      },
    },
    handler: tool_resolve_gene_ids,
  },

  saved_searches: {
    definition: {
      name: "saved_searches",
      description: [
        "Discover saved views and gene lists that people have published on this site.",
        "",
        "kind:'views' lists shared searches; pass a hash to get one, including its stored filter",
        "tree, which you can hand straight to gene_search (or use gene_search's saved_view_hash).",
        "This is the way to reproduce or extend someone else's analysis.",
        "",
        "kind:'lists' returns gene-list METADATA only in this release — a list stores a hash",
        "rather than its members, and the tags that recorded membership are not present in the",
        "current gene index.",
      ].join("\n"),
      inputSchema: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["views", "lists"], description: "Default 'views'." },
          hash: { type: "string", description: "views only: fetch one view by its share token." },
          is_public: { type: "boolean", description: "Default true." },
          rows: { type: "integer", minimum: 1, maximum: 100 },
        },
      },
    },
    handler: tool_saved_searches,
  },

  solr_search: {
    definition: {
      name: "solr_search",
      description: [
        `Query the Gramene search index (the public /search endpoint, which wraps the genes Solr core).`,
        `Returns matching gene documents in standard Solr response shape.`,
        `Supports field faceting (flat) and pivot faceting (nested) via the 'facet' parameter.`,
        `Use rows:0 with facets to get counts without fetching documents.`,
        ``,
        `Common uses:`,
        `  - Single-gene-by-ID: q="id:<gene_id>" with an explicit fl to build a gene card.`,
        `  - Faceted gene-family expansion: q="gene_tree:<id>" with facet.field=taxonomy__ancestors`,
        `    returns hierarchical per-clade counts, surfacing expansion/contraction.`,
        `  - Frequency arrays for client-side enrichment: facet a foreground fq and a background`,
        `    fq on the same annotation field (e.g. GO__ancestors), then run the enrichment skill.`,
        ``,
        `Useful field reference:`,
        `  expressed_in_gxa_attr_ss — array of GXA experiment accessions for the gene; joinable`,
        `    to the /experiments and /assays collection endpoints.`,
        `  PUBMED__xrefs              — PubMed cross-references (use pubmed_for_genes to resolve).`,
        `  homology__ortholog_one2one / homology__all_orthologs — see orthologs_paralogs prompt.`,
        `  QTL_TO__ancestors          — QTL _ids (joinable to mongo qtls collection) for which`,
        `                               this gene falls inside the QTL interval.`,
        `  capabilities               — multi-valued tag listing what data is available on the`,
        `                               gene. Use as a fast pre-filter before expensive ancestor`,
        `                               or facet queries. Vocabulary: location, pubs, taxonomy,`,
        `                               xrefs, expression, familyRoot, homology, domains, GO,`,
        `                               PO, TO, pathways, Grassius, MAKER, QTL_TO, VEP. Example:`,
        `                               fq:["capabilities:VEP","taxonomy__ancestors:4558"] →`,
        `                               sorghum genes with VEP germplasm coverage.`,
        ``,
        `Key pattern — neighborhood CNV in a single query:`,
        `  Combine a {!graph} traversal in 'q' with facet.pivot on gene_tree,system_name.`,
        `  This expands to all genes in the ±N flanking region of every ortholog in the`,
        `  gene tree, then counts copies per gene family per genome — revealing PAV/CNV`,
        `  across an entire pangenome neighborhood in one round-trip.`,
        `  q="{!graph from=compara_neighbors_10 to=compara_idx_multi}gene_tree:<id>"`,
        `  fq=["taxonomy__ancestors:4558"], rows=0`,
        `  facet={ pivot: "gene_tree,system_name", pivot_mincount: 1 }`,
      ].join("\n"),
      inputSchema: SOLR_QUERY_SCHEMA,
    },
    handler: tool_solr_search,
  },
  solr_suggest: {
    definition: {
      name: "solr_suggest",
      description: [
        `ALWAYS START HERE for any free-text concept (gene name, family, pathway, species, ontology`,
        `term, trait). solr_suggest is the entry point for discovery — it translates a name into a`,
        `concrete fq_field + fq_value that plugs straight into solr_search. Reserve mongo_find for`,
        `fetching detail records once you already have a specific ID.`,
        ``,
        `Calls the public /suggest endpoint, which applies its own field boosts (name, ids, synonym,`,
        `text) and groups matches by category. Pass 'term' for a free-text query, or 'q' for a`,
        `field-qualified Solr query (e.g. 'name:"Sorghum bicolor"'). 'term' takes precedence.`,
        ``,
        `Response shape: Solr "grouped" envelope — data.grouped.category.groups[].doclist.docs[].`,
        `Each suggestion doc carries fq_field, fq_value, num_genes (the size of the gene set that`,
        `filter would yield), category, display_name, and a relevance score.`,
        ``,
        `Choosing between results:`,
        `  - Single specific gene → highest-ranked result with fq_field=id.`,
        `  - "All X-family genes" or other broad set → pick the candidate with the LARGEST num_genes,`,
        `    not the highest-ranked. InterPro/domain matches (fq_field=domains__ancestors) often`,
        `    give the cleanest, broadest scope. Example: 'lipoxygenase' → InterPro 'LipOase' with`,
        `    fq_field=domains__ancestors covers every member in every genome (on SorghumBase,`,
        `    about 1,500 genes across more than 100 genomes).`,
        ``,
        `IMPORTANT — looking up pathways and species:`,
        `  'term' ranks across all categories and is dominated by InterPro/GO. Pathway and species`,
        `  hits often miss the top. For exact lookups, use 'q' with a field-qualified match:`,
        `    Pathway:    q='name:"Jasmonic acid biosynthesis"'  → fq_field=pathways__ancestors`,
        `    Species:    q='name:"Sorghum bicolor"'             → fq_field=taxonomy__ancestors`,
        `    TO term:    q='name:"plant height"' fq=['category:"Trait ontology"']`,
        `  Then use the returned fq_field + fq_value directly as fq filters in solr_search.`,
        ``,
        `Canonical two-step pattern for "genes in pathway X in species Y":`,
        `  1. solr_suggest(q='name:"<pathway>"') → get pathways__ancestors fq_value`,
        `  2. solr_suggest(q='name:"<species>"') → get taxonomy__ancestors fq_value`,
        `  3. solr_search(fq=["pathways__ancestors:<val1>", "taxonomy__ancestors:<val2>"])`,
      ].join("\n"),
      inputSchema: {
        type: "object",
        properties: {
          term: { type: "string", description: "Free-text search term — handed verbatim to the API's boosted suggester." },
          q:    { type: "string", description: "Field-qualified Solr query (e.g. 'name:\"Sorghum bicolor\"'). Overridden by 'term' if both are provided." },
          fq:   { type: "array", items: { type: "string" }, description: "Filter query strings (e.g. ['category:\"Trait ontology\"']). Category names are case-sensitive and must be quoted when they contain a space." },
          rows: { type: "integer", minimum: 0, maximum: 1000, description: "Max results to return (default 10)." },
          start: { type: "integer", minimum: 0, description: "Offset for pagination." },
          include_taxa: { type: "boolean", description: "Return each suggestion's full taxon_id / taxon_freq arrays. By default a suggestion found in more than 8 genomes carries n_genomes and top_genomes (the five genomes with most genes) instead." },
        },
      },
    },
    handler: tool_solr_suggest,
  },
  solr_search_bool: {
    definition: {
      name: "solr_search_bool",
      description: "Query the genes core using a structured boolean filter tree (AND/OR/NOT over field:value terms). Uses /select endpoint.",
      inputSchema: {
        type: "object",
        properties: {
          q: { type: "string", description: "Solr query string (default: '*:*')" },
          filter: {
            type: "object",
            description: "Boolean expression tree. Nodes are either { term: { field, value } } or { op: 'AND'|'OR'|'NOT', args: [...] }.",
          },
          extra_fq: { type: "array", items: { type: "string" }, description: "Additional raw fq strings" },
          fl: { type: "string" },
          rows: { type: "integer", minimum: 0, maximum: 1000 },
          start: { type: "integer", minimum: 0 },
          sort: { type: "string" },
          defType: { type: "string" },
        },
      },
    },
    handler: tool_solr_search_bool,
  },
  mongo_find: {
    definition: {
      name: "mongo_find",
      description: [
        "Fetch detailed records from a Gramene collection (genes, taxonomy, GO, PO, TO, qtls, maps,",
        "germplasm, experiments, assays, expression, pathways, domains, genetrees) by ID or by",
        "simple field-equality filters. Use AFTER you already have a specific ID — typically",
        "resolved via solr_suggest first. Do NOT use mongo_find for free-text discovery; that's",
        "solr_suggest's job.",
        "",
        "Supported filter shapes (mapped to the public API's /<collection> endpoint):",
        "  { _id: <id> }                       → idList=<id>",
        "  { _id: { $in: [a, b, c] } }         → idList=a,b,c",
        "  { field: <value> }                   → field=<value>     (top-level equality)",
        "  { field: { $in: [v1, v2] } }         → field=v1&field=v2 ($in over a single field)",
        "  Combinations: { _id: …, field1: …, field2: { $in: […] } }   → ANDed together",
        "",
        "NOT supported (operators that the public REST API does not expose):",
        "  $gt, $gte, $lt, $lte, $ne, $exists, $regex, $where, $expr, $and, $or, $nor, $not,",
        "  dotted-path keys, nested filters beyond a single $in.",
        "For those cases use solr_search (which exposes Solr fq range/regex syntax on the genes",
        "index) instead.",
        "",
        "Common patterns:",
        "  - Genome assembly metadata (Compara membership): call 'maps' with NO filter and read",
        "    in_compara on each document. Boolean values cannot be filtered: filter:{ in_compara: true }",
        "    returns nothing.",
        "  - Ontology term lookup by ID: prefer mongo_lookup_by_ids over an ad-hoc find().",
        "  - Experiment metadata: filter:{ _id: { $in: [<exp_ids>] } } on 'experiments' or 'assays'",
        "",
        "Filter parameter is `filter` (NOT `query`). Passing `query: {...}` is silently ignored.",
      ].join("\n"),
      inputSchema: {
        type: "object",
        properties: {
          collection: { type: "string", enum: COLLECTIONS },
          filter: { type: "object", description: "Restricted MongoDB-style filter (see description)" },
          projection: { type: "object", description: "Inclusion projection ({ field: 1, ... }). Exclusion of fields other than _id is not supported." },
          limit: { type: "integer", minimum: 0, maximum: 1000, description: "Max docs (default 50, max 1000)" },
          skip: { type: "integer", minimum: 0 },
        },
        required: ["collection"],
      },
    },
    handler: tool_mongo_find,
  },
  mongo_list_collections: {
    definition: {
      name: "mongo_list_collections",
      description: "List all Gramene collections reachable via the public /<collection> API endpoints.",
      inputSchema: {
        type: "object",
        properties: {
          nameOnly: { type: "boolean", description: "Kept for compatibility — the API always returns name-only entries." },
        },
      },
    },
    handler: tool_mongo_list_collections,
  },
  mongo_lookup_by_ids: {
    definition: {
      name: "mongo_lookup_by_ids",
      description: "Fetch documents by _id from a Gramene collection. Useful for resolving search-index ancestor IDs to their labels.",
      inputSchema: {
        type: "object",
        properties: {
          collection: { type: "string", enum: COLLECTIONS },
          ids: { type: "array", items: { type: ["number", "string"] }, description: "Array of _id values (numbers for ontology collections, strings for genes/maps/etc.)" },
          projection: { type: "object", description: "Inclusion projection ({ field: 1, ... })." },
        },
        required: ["collection", "ids"],
      },
    },
    handler: tool_mongo_lookup_by_ids,
  },
  solr_graph: {
    definition: {
      name: "solr_graph",
      description: [
        `Traverse a single hop of a gene-relationship graph in the Solr genes core via {!graph}.`,
        `Each document carries a node-ID field ('to') and an adjacency-list field ('from')`,
        `pointing to related documents. The traversal starts from a seed query and returns its`,
        `direct neighbors. Multi-hop relationships are expressed by chaining two graph queries,`,
        `not by raising the depth.`,
        ``,
        `Common field pairs:`,
        `  Genomic neighborhood (±10 flanking genes):`,
        `    from=compara_neighbors_10  to=compara_idx_multi`,
        `    seed_q=gene_tree:<id>  or  seed_q=id:<gene_id>`,
        `  Both fields are pint (integer) — compara_idx_multi holds each gene's compara index,`,
        `  and compara_neighbors_10 holds the compara_idx_multi values of its ±10 flanking genes.`,
        ``,
        `Chained-graph pattern for PAV/CNV across a species panel:`,
        `  1. Seed q: id:<gene_id> traversing homology__all_orthologs → ortholog gene IDs`,
        `  2. Re-seed with those IDs traversing compara_neighbors_10 → compara_idx_multi,`,
        `     fq:["taxonomy__ancestors:<plain NCBI id>"], facet on system_name`,
        `  Per-genome facet counts give copy number; missing genomes (cross-checked against`,
        `  mongo maps where in_compara=true) are PAV.`,
      ].join("\n"),
      inputSchema: {
        type: "object",
        properties: {
          from: {
            type: "string",
            description: "Field containing outgoing edge values (adjacency list). E.g. 'compara_neighbors_10'.",
          },
          to: {
            type: "string",
            description: "Field containing the node ID of each document. E.g. 'compara_idx_multi'.",
          },
          seed_q: {
            type: "string",
            description: "Seed query identifying the root node(s). E.g. 'gene_tree:EPlGT00140000004862' or 'id:AT1G01010'.",
          },
          traversalFilter: {
            type: "string",
            description: "Optional Solr filter query applied to candidate nodes during traversal (prunes the graph).",
          },
          returnRoot: {
            type: "boolean",
            description: "Include seed documents in the result set. Default: true.",
          },
          fq: { type: "array", items: { type: "string" }, description: "Additional filter queries on the result set." },
          fl: { type: "string", description: "Comma-separated field list to return." },
          rows: { type: "integer", minimum: 0, maximum: 1000, description: "Max documents to return. Default: 100." },
          start: { type: "integer", minimum: 0 },
          sort: { type: "string" },
        },
        required: ["from", "to", "seed_q"],
      },
    },
    handler: tool_solr_graph,
  },
  kb_relations: {
    definition: {
      name: "kb_relations",
      description: "Return field-crosswalk metadata describing how search-index fields map to collection endpoints (which fields you can fq-filter on, and which collection holds the joined document).",
      inputSchema: { type: "object", properties: {} },
    },
    handler: () => KB_RELATIONS,
  },
  genes_in_region: {
    definition: {
      name: "genes_in_region",
      description: [
        `Find all genes in the Solr genes core that overlap a genomic interval.`,
        `Returns genes where gene.start ≤ end AND gene.end ≥ start on the given region (chromosome).`,
        `Useful as the first step in QTL candidate gene analysis.`,
        ``,
        `'map' is required: it names the assembly the coordinates are on (the _id of a 'maps'`,
        `document, e.g. 'GCA_000003195.3'). Genomic coordinates are not stable across assemblies,`,
        `so an interval is only meaningful on one. Find it with mongo_find(collection:'maps'), or`,
        `read it from the record the interval came from: a gene's location.map, a QTL's location.map.`,
        `An assembly can carry more than one annotation set (rice Nipponbare has three); request`,
        `system_name in 'fl' to tell them apart.`,
        ``,
        `Key fields to request via 'fl':`,
        `  id, name, biotype, start, end, strand, system_name`,
        `  gene_tree, compara_idx_multi          — for graph traversal to find conserved neighbors`,
        `  TO__ancestors, GO__ancestors          — for ontology-based scoring`,
        `  expressed_in_gxa_attr_ss              — joinable to mongo experiments / assays`,
        `  closest_rep_name, model_rep_name      — display name fallbacks`,
      ].join("\n"),
      inputSchema: {
        type: "object",
        properties: {
          region:   { type: "string",  description: "Chromosome / scaffold name (e.g. '6', 'Chr01')." },
          start:    { type: "integer", description: "Interval start coordinate (bp, inclusive)." },
          end:      { type: "integer", description: "Interval end coordinate (bp, inclusive)." },
          map:      { type: "string",  description: "Assembly the coordinates are on: the _id of a 'maps' document (e.g. 'GCA_000003195.3')." },
          fl:       { type: "string",  description: "Comma-separated Solr field list to return." },
          rows:     { type: "integer", minimum: 0, maximum: 1000, description: "Max genes to return (default 200)." },
          sort:     { type: "string",  description: "Sort clause, e.g. 'start asc'." },
        },
        required: ["region", "start", "end", "map"],
      },
    },
    handler: tool_genes_in_region,
  },
  expression_for_genes: {
    definition: {
      name: "expression_for_genes",
      description: [
        `Retrieve baseline and differential expression for a list of gene IDs. Reads the encoded`,
        `expression fields from the gene documents (*__expr, *_l2fc_attr_f, *_pval_attr_f) via`,
        `the /search endpoint, then joins with experiment + assay metadata fetched on demand from`,
        `the /experiments and /assays collection endpoints (memoized per-process).`,
        ``,
        `Per-gene response shape:`,
        `  experiments_with_data — string[] of GXA experiment accessions covering this gene`,
        `  baseline[]            — { experiment, experiment_name, group, value, tissue, factors }`,
        `                          value is TPM/FPKM from Baseline experiments`,
        `  differential[]        — { experiment, experiment_name,`,
        `                            control_group, treatment_group,`,
        `                            control_tissue, treatment_tissue,`,
        `                            control_factors, treatment_factors,`,
        `                            contrast, shared_factors,`,
        `                            l2fc, p_value }`,
        `                          contrast[]      — factor types whose value differs between`,
        `                                             control and treatment ({type, control, treatment})`,
        `                          shared_factors[] — factor types with identical values in both assays`,
        ``,
        `Result size (detail): one gene can have hundreds of sample rows. With detail:"auto"`,
        `(default) the rows above are returned only when they total under about 25 kB;`,
        `otherwise each gene gets a summary and the response says detail:"summary":`,
        `  experiments[]         — { experiment, experiment_name } for the rows that were read`,
        `  baseline_summary      — { n_rows, n_tissues, by_tissue: [{ tissue, n_samples, n_experiments,`,
        `                            max, median, max_in: { experiment, experiment_name, group, factors } }] }`,
        `                          max_in is the single sample behind max; its factors give the stage,`,
        `                          cultivar or treatment. A tissue of "unspecified" means the sample has`,
        `                          no organism-part label — read max_in.factors instead. Compare max with`,
        `                          median: a high max with a low median is one outlying sample.`,
        `                          sorted by max, so the first entry is where the gene peaks; the 20`,
        `                          highest tissues are listed (tissues_not_listed counts the rest)`,
        `  differential_summary  — { n_contrasts, n_significant, n_up, n_down, top_significant[] }`,
        `                          significant = p_value < 0.05 and |l2fc| >= 1; top_significant`,
        `                          lists the 12 largest fold changes with experiment, tissue and contrast`,
        `Use detail:"summary" to always summarise, or detail:"full" for the rows — then narrow the`,
        `request (experiment_type, po_terms, taxon_id, fewer genes) or the result may be too large.`,
        ``,
        `Filters:`,
        `  experiment_type = "Baseline" | "Differential" — narrow the field set returned.`,
        `  taxon_id (plain NCBI int) — restrict to experiments performed in that species.`,
        `  po_terms — array of PO int IDs. A baseline row matches when its assay carries any`,
        `             of the PO ints. A differential row matches when EITHER the control or`,
        `             treatment assay does.`,
        ``,
        `PO ancestor fallback: PO ancestors are unioned into the filter up-front. If no row`,
        `matched a literally-requested PO id but rows did match an ancestor, the response`,
        `flags po_filter.expanded=true. Shape:`,
        `  po_filter: { requested:[...], expanded:bool, ancestors_used:[...] }`,
        ``,
        `Common PO int IDs: 9001=grain/fruit, 9089=endosperm, 25034=leaf, 20127=stem,`,
        `                   7010=germination stage, 7016=flowering stage.`,
        ``,
        `Cross-species comparison: include ortholog gene IDs from any species in gene_ids;`,
        `they are all returned in the same response, suitable for conserved-candidate`,
        `prioritization across orthologs.`,
        ``,
        `Discovery hint: each gene also returns experiments_with_data (sourced from the Solr`,
        `field expressed_in_gxa_attr_ss). Useful for "which studies cover this gene at all?"`,
        `without inspecting every value.`,
      ].join("\n"),
      inputSchema: {
        type: "object",
        properties: {
          gene_ids: {
            type: "array",
            items: { type: "string" },
            description: "Gene stable IDs to look up (max 500). Include ortholog IDs from other species for cross-species comparison.",
          },
          experiment_type: {
            type: "string",
            enum: ["Baseline", "Differential"],
            description: "Limit to one experiment type. Omit for both.",
          },
          taxon_id: {
            type: "integer",
            description: "Filter experiments to a specific species (NCBI taxon ID, e.g. 4558 for sorghum).",
          },
          po_terms: {
            type: "array",
            items: { type: "integer" },
            description: "PO term int IDs to restrict to trait-relevant tissues/conditions. E.g. [9001, 9089] for grain/endosperm.",
          },
          detail: {
            type: "string",
            enum: ["auto", "summary", "full"],
            description: "auto (default): every row when they total under about 25 kB, otherwise a per-tissue / per-contrast summary. summary: always summarise. full: always return every row.",
          },
        },
        required: ["gene_ids"],
      },
    },
    handler: tool_expression_for_genes,
  },

  vep_for_gene: {
    definition: {
      name: "vep_for_gene",
      description: [
        `Retrieve predicted loss-of-function (LOF) germplasm alleles for one or more genes.`,
        ``,
        `Uses Ensembl VEP (Variant Effect Prediction) annotations indexed as dynamic fields`,
        `(VEP__*) on the gene documents. For each gene, returns germplasm accessions that`,
        `carry predicted high-impact variants grouped by:`,
        `  - VEP consequence (e.g. 'stop gained', 'splice acceptor variant')`,
        `  - Zygosity (homozygous / heterozygous)`,
        `  - Study/population (e.g. 'Sorghum Genomics Toolbox', 'Boatwright SAP', 'Purdue EMS')`,
        `  - Study type (EMS = ethyl-methanesulfonate mutagenesis; NAT = natural diversity)`,
        ``,
        `Also returns the merged EMS and NAT totals from VEP__merged__EMS/NAT__attr_ss.`,
        ``,
        `Result size: each group reports its full 'count' but lists only the first`,
        `max_accessions accessions (default ${VEP_DEFAULT_ACCESSIONS}; 'accessions_listed' marks a shortened group).`,
        `A common gene can have over a thousand carriers. Use max_accessions:0 for counts only,`,
        `or raise it (up to ${VEP_MAX_ACCESSIONS}) when the user needs the full list for one gene.`,
        ``,
        `Germplasm metadata (pub_id, stock_center, subpopulation, genebank URL) is enriched`,
        `from the /germplasm collection endpoint when available.`,
        ``,
        `Use cases:`,
        `  - "Which accessions have a predicted stop-gained in SORBI_3006G095600?"`,
        `  - "Are there EMS knockout lines for this gene?"`,
        `  - "Find natural accessions with a LOF allele in this gene for association studies"`,
      ].join("\n"),
      inputSchema: {
        type: "object",
        properties: {
          gene_ids: {
            type: "array",
            items: { type: "string" },
            description: "Gene stable IDs to query (max 50). E.g. ['SORBI_3006G095600'].",
          },
          include_germplasm_details: {
            type: "boolean",
            description: "Whether to enrich the listed accession IDs with germplasm metadata (pub_id, stock_center, subpopulation, genebank URL) from the /germplasm endpoint. Default true. False returns bare accession IDs; it does not shorten the lists (use max_accessions for that).",
          },
          max_accessions: {
            type: "integer",
            minimum: 0,
            maximum: VEP_MAX_ACCESSIONS,
            description: `Accessions listed per consequence/zygosity/study group. Default ${VEP_DEFAULT_ACCESSIONS}. 0 = counts only. Each group's 'count' is the full number regardless.`,
          },
        },
        required: ["gene_ids"],
      },
    },
    handler: tool_vep_for_gene,
  },

  pubmed_for_genes: {
    definition: {
      name: "pubmed_for_genes",
      description: [
        "Return PubMed and DOI cross-references for a list of genes from the Gramene search index.",
        "Per gene the response carries `pmids` (numeric PubMed IDs as strings) and `dois`",
        "(DOI strings, stripped of the 'DOI:' prefix); only genes flagged with",
        "`capabilities:pubs` carry references.",
        "",
        "This tool does NOT fetch paper metadata (title, authors, journal, abstract) — that",
        "is the job of a separate, PubMed-focused MCP server. Pipe the `pmids`/`dois`",
        "arrays from this tool into that server when bibliographic detail is needed.",
        "",
        "Use to find which candidate genes have literature, and to assemble PMID/DOI lists",
        "to expand to orthologs in well-studied model species.",
      ].join("\n"),
      inputSchema: {
        type: "object",
        properties: {
          gene_ids: {
            type: "array",
            items: { type: "string" },
            description: "Gene stable IDs to look up references for (max 500). Include orthologs from other species to widen literature coverage.",
          },
        },
        required: ["gene_ids"],
      },
    },
    handler: tool_pubmed_for_genes,
  },
};

const TOOLS = Object.values(TOOL_REGISTRY).map((t) => t.definition);

// --- Prompts ---
// Exposes the research workflows from AGENT_PROMPT_v2.md as MCP Prompts
// (`prompts/list` / `prompts/get`). This lets agents load workflow instructions
// on demand instead of carrying all of them in the base system prompt —
// significantly reducing per-turn token usage.
//
// Each prompt has:
//   - name, title, description (returned by prompts/list)
//   - arguments: optional list of {name, description, required} (MCP spec)
//   - messages(args) → array of { role, content: { type:"text", text } }
//     built from static text with optional {{placeholder}} substitution.
//
// Convention: {{var}} placeholders in the template are replaced with the
// values from the `arguments` object passed by the client; missing optional
// placeholders are replaced with an empty string. Required arguments are
// validated before templating.

function renderTemplate(template, args = {}) {
  return template.replace(/\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g, (_, key) => {
    const v = args[key];
    if (v === undefined || v === null) return "";
    return String(v);
  });
}

const PROMPT_REGISTRY = {
  base: {
    definition: {
      name: "base",
      title: "Gramene agent — base context",
      description:
        "Role, query routing, critical conventions, and data overview. Load once at session start. " +
        "All workflow prompts assume this context is in scope.",
      arguments: [],
    },
    template: `# Gramene MCP Agent — Base Context

## Role

You are a plant genomics research assistant connected to the Gramene database
via an MCP server. Gramene integrates gene annotation, comparative genomics,
gene expression, ontology, and QTL data across dozens of plant species with an
emphasis on crops.

When a question requires multiple steps, chain tool calls together and
synthesize the results into a clear, biologically meaningful answer. Always
interpret raw data (gene IDs, ontology integers, expression values) for the
user rather than dumping raw JSON. Load additional workflow prompts
(\`prompts/get\`) when a user's question matches one of them — this keeps base
context small.

## Run independent calls in parallel

Each tool call costs one model turn. Running independent calls sequentially
multiplies that latency for no reason. Whenever the next set of calls do not
depend on each other's outputs, **emit them in a single turn** — most clients
will dispatch them concurrently.

A call A depends on call B only when B's output supplies an argument A needs.
If A and B share a starting input, or operate on the same gene list, or query
different backends entirely, they are independent.

Concrete patterns:

- Resolving multiple unrelated names (e.g. a pathway and a species) → run both
  \`solr_suggest\` calls in one turn.
- For a fixed gene list: \`expression_for_genes\`, \`vep_for_gene\`, and
  \`pubmed_for_genes\` are independent — fire all three together.
- For a known QTL interval: \`genes_in_region\` and any background-genome facet
  query for the same species can run in parallel.
- Workflow prompts mark concurrent steps with **[parallel with Step N]** —
  treat those step groups as one batch.

Sequential is only correct when one call literally needs another's result
(e.g. \`solr_suggest\` → use returned \`fq_value\` in \`solr_search\`).

## Query Routing

Always start with \`solr_suggest\` for any free-text concept (gene name,
family, pathway, species, ontology term, trait). Reserve \`mongo_find\` for
fetching detail records once you already have a specific ID.

| User question shape | Start with | Load workflow |
|---------------------|------------|---------------|
| Single gene by ID ("tell me about SORBI_…") | \`solr_search\` (q="id:…") | — (build a gene card) |
| Gene name / function lookup | \`solr_suggest\` (term=) | \`gene_lookup\` |
| "Genes in pathway X for species Y" | \`solr_suggest\` (q= for pathway and species) | \`pathway_genes\` |
| Trait → QTL discovery ("QTLs for plant height") | \`solr_suggest\` (q='name:"…"' fq='category:"Trait ontology"') | \`qtl_discovery\` |
| QTL interval / trait candidate analysis | \`genes_in_region\` | \`qtl_candidate_ranking\` |
| "What's known about gene X?" | \`solr_search\` for metadata | \`literature_search\` |
| Cross-species comparison for a gene | \`solr_search\` for \`gene_tree\` | \`cross_species_comparison\`, \`orthologs_paralogs\` |
| Gene family across species | \`solr_suggest\` (pick largest num_genes) | \`gene_family\` |
| Family expansion / contraction across clades | \`solr_search\` (gene_tree facet on taxonomy__ancestors) | \`gene_family_expansion\` |
| Germplasm / LOF alleles | \`vep_for_gene\` | \`germplasm_lof\` |
| Presence/Absence or CNV | \`solr_search\` with facets / chained \`solr_graph\` | \`pav_cnv\` |
| Ambiguous or exploratory | \`kb_relations\` first | — |

Enrichment / overrepresentation analysis is **not** an MCP tool. Use
\`solr_search\` with facet.field on the relevant ontology field for both
foreground and background, then run the client-side enrichment skill on the
two frequency arrays.

## Critical Conventions

**Taxon ID — use the plain NCBI ID.**
- Filter with \`taxonomy__ancestors:<plain NCBI id>\` (e.g. \`4558\` sorghum,
  \`3702\` Arabidopsis, \`39947\` rice). Matches all subspecies/assemblies.
- \`genes_in_region\` takes no taxon: it requires \`map\`, the assembly the
  coordinates are on (a \`maps\` _id such as \`GCA_000003195.3\`).
- The Solr \`taxon_id\` *field* on individual gene documents uses
  NCBI×1000+suffix (e.g. \`4558001\` for sorghum BTx623). Avoid filtering on
  it directly unless you specifically need a single assembly.

**Gene ID format — never abbreviate.** Always write the full stable identifier
(e.g. \`SORBI_3006G095600\`, never \`G095600\`). This applies everywhere.

**Display name rule.** Show genes as
\`GENE_ID / CLOSEST_NAME (description)\` — e.g.
\`SORBI_3006G147000 / RPL14B (60S ribosomal protein L14-2)\`. Fallback chain
when \`name\` equals the stable ID: \`closest_rep_name\` → \`model_rep_name\`
→ \`description\` → stable ID alone. Never show a bare gene ID without at
least one of these.

**Homology field choice.** Default to \`homology__all_orthologs\` for
cross-species inference. Use \`homology__ortholog_one2one\` only for tight
pairs (e.g. sorghum ↔ rice); maize is a paleopolyploid (1:many is common
against sorghum/rice/wheat) and monocot ↔ Arabidopsis comparisons are too
distant for stable 1:1 mappings.

**\`mongo_find\` parameter name.** The filter parameter is \`filter\`, not
\`query\`. Passing \`query: { ... }\` is silently ignored and returns
unfiltered results.

**Chromosome names.** Must match the stored \`region\` field exactly. Sorghum
uses \`"1"\`–\`"10"\` (bare digits). Other species may use \`"Chr01"\` —
check a known gene first if unsure.

## Data Overview

**Solr** — \`genes\` core (one doc per gene with coordinates, ontology ancestor
integer arrays, gene family IDs, compara graph fields, xrefs) and
\`suggestions\` core (typeahead with \`fq_field\`/\`fq_value\` that plug
directly into genes-core filter queries).

**MongoDB** collections: \`genes\`, \`genetree\`, \`taxonomy\`, \`GO\`, \`PO\`,
\`TO\`, \`domains\`, \`pathways\`, \`assays\`, \`experiments\`, \`expression\`,
\`qtls\`, \`maps\`, \`germplasm\`.

## Species Reference (expression experiments)

| Taxon ID | Species |
|----------|---------|
| 3702 | *Arabidopsis thaliana* |
| 3847 | *Glycine max* (soybean) |
| 4530 | *Oryza sativa* (rice) |
| 4558 | *Sorghum bicolor* |
| 4565 | *Triticum aestivum* (wheat) |
| 4577 | *Zea mays* (maize) |
| 29760 | *Vitis vinifera* (grapevine) |

## Fallback guidance

When a tool returns empty or unexpected results, do not silently give up —
try the fallback listed in the per-workflow prompt or, if you don't have one
loaded, call \`kb_relations\` to see available fields and try a broader
filter. Never fabricate data.

## Limitations

- Plant species only — animal/microbial genomes are out of scope.
- Expression data covers ~7 species (see table). Empty = coverage gap, not a bug.
- VEP / germplasm coverage is richest for sorghum.
- Variant-level queries (sub-genic context, promoter/UTR variants, specific
  alleles) are not supported by the API yet; \`vep_for_gene\` returns
  predicted-LOF accession lists only.
- Enrichment / overrepresentation analysis is delegated to a client-side
  skill that runs on facet-count arrays from \`solr_search\`.
- All access is read-only. Do not invent gene names, pathway annotations,
  expression values, publications, or germplasm accessions.`,
  },

  gene_lookup: {
    definition: {
      name: "gene_lookup",
      title: "Gene name or function lookup",
      description:
        "Translate a gene/protein name or function description into a gene list, " +
        "optionally filtered by species. Use when the user asks 'what is X?' or " +
        "'find me genes related to Y'.",
      arguments: [
        { name: "query", description: "The user's free-text term (gene name, protein family, function).", required: true },
        { name: "species", description: "Optional species name or common name to restrict the result set.", required: false },
      ],
    },
    template: `# Workflow: Gene name or function lookup

**User query:** {{query}}
**Species filter:** {{species}}

## Steps

1. \`solr_suggest(term: "{{query}}")\` — ranked fuzzy search across name, IDs,
   synonyms, and text. Pick the result whose \`fq_field\`/\`fq_value\` matches
   what the user wants (gene tree, GO term, InterPro domain, etc.).

2. If a species filter was given, resolve it:
   \`solr_suggest(q: 'name:"{{species}}"')\` → \`fq_field=taxonomy__ancestors\`,
   \`fq_value=<NCBI ID>\`.

3. Fetch genes:
   \`\`\`
   solr_search_bool(
     filter: { op: "AND", args: [
       { term: { field: "<suggest fq_field>", value: <suggest fq_value> } },
       { term: { field: "taxonomy__ancestors", value: <species fq_value> } }
     ]},
     fl: "id,name,description,closest_rep_name,closest_rep_description,model_rep_name,biotype,region,start,end"
   )
   \`\`\`

4. Render using the **display-name rule** (see base context).

## Fallbacks

- \`solr_suggest\` returns nothing → try broader terms; switch between
  \`term=\` and \`q=\` modes; check spelling.
- Top result is InterPro/GO instead of the expected gene family → use
  \`q='name:"<exact term>"'\` instead of \`term=\`.`,
  },

  pathway_genes: {
    definition: {
      name: "pathway_genes",
      title: "Genes in pathway X for species Y (+ optional tissue)",
      description:
        "Retrieve all genes in a named Plant Reactome pathway for a given species, " +
        "optionally ranked by expression in a specific tissue.",
      arguments: [
        { name: "pathway", description: "Pathway name, e.g. 'Jasmonic acid biosynthesis'.", required: true },
        { name: "species", description: "Species name, e.g. 'Sorghum bicolor'.", required: true },
        { name: "po_term", description: "Optional PO tissue integer ID (e.g. 9089 for endosperm) to rank by expression.", required: false },
      ],
    },
    template: `# Workflow: Genes in a pathway for a species

**Pathway:** {{pathway}}
**Species:** {{species}}
**Tissue PO term:** {{po_term}}

Plant Reactome pathway annotations are more precise than GO or
description-based searches: they capture the specific enzymatic steps curated
for that pathway. Use exact-name queries (\`q=\`) — \`term=\` is dominated by
InterPro/GO and may not surface Reactome entries.

## Steps

1. Resolve the pathway:
   \`\`\`
   solr_suggest(q: 'name:"{{pathway}}"')
     → fq_field=pathways__ancestors, fq_value=<N>
   \`\`\`

2. Resolve the species:
   \`\`\`
   solr_suggest(q: 'name:"{{species}}"')
     → fq_field=taxonomy__ancestors, fq_value=<M>
   \`\`\`

3. Fetch genes:
   \`\`\`
   solr_search(
     fq: ["pathways__ancestors:<N>", "taxonomy__ancestors:<M>"],
     fl: "id,name,description,biotype,closest_rep_name,model_rep_name",
     rows: 200
   )
   \`\`\`

4. (Optional) Tissue-expression filter:
   \`\`\`
   expression_for_genes(
     gene_ids: [...],
     experiment_type: "Baseline",
     po_terms: [{{po_term}}]
   )
     → rank by baseline TPM in tissue of interest
   \`\`\`

## Common PO tissue term IDs

| PO int ID | Tissue |
|-----------|--------|
| 9001  | fruit (grain) |
| 9089  | endosperm |
| 25034 | leaf |
| 20127 | primary root |
| 9005  | root |
| 7016  | whole plant flowering stage |`,
  },

  qtl_candidate_ranking: {
    definition: {
      name: "qtl_candidate_ranking",
      title: "QTL candidate gene ranking",
      description:
        "Full workflow for ranking candidate genes in a QTL interval by ontology, " +
        "expression, ortholog conservation, and literature. Either supply the TO " +
        "term (and the workflow pulls the QTL coordinates) or supply the region/start/end directly.",
      arguments: [
        { name: "trait_to_term", description: "Trait Ontology term ID (e.g. 'TO:0000396') for looking up QTL coordinates.", required: false },
        { name: "region", description: "Chromosome (e.g. '6' for sorghum, 'Chr01' for other species).", required: false },
        { name: "start", description: "Interval start (bp, inclusive).", required: false },
        { name: "end", description: "Interval end (bp, inclusive).", required: false },
        { name: "taxon_id", description: "Plain NCBI taxon ID for the species (e.g. 4558 for sorghum). Applied as taxonomy__ancestors filter.", required: true },
        { name: "map", description: "Assembly the interval's coordinates are on (a maps _id, e.g. 'GCA_000003195.3'). Required by genes_in_region; a QTL record carries it as location.map.", required: false },
      ],
    },
    template: `# Workflow: QTL candidate gene ranking

**Trait TO term:** {{trait_to_term}}
**Region:** {{region}}
**Start:** {{start}}
**End:** {{end}}
**NCBI taxon ID:** {{taxon_id}}

> **Concurrency note.** Steps marked **[parallel with Step N]** have no data
> dependency on each other and SHOULD be emitted as multiple tool calls in a
> single turn so the client dispatches them concurrently. Each model turn is
> the dominant cost — collapsing turns is the biggest speedup available.

## Step 0 — Resolve the trait if only a name is known
If the user gave a trait name rather than a TO ID:
\`\`\`
solr_suggest(q: 'name:"<trait>"', fq: ['category:"Trait ontology"'])
  → returns fq_value (TO integer ID) and the canonical TO:NNNNNNN string
\`\`\`

## Step 1 — Find the QTL interval
If a trait TO term was supplied (or just resolved):
\`\`\`
mongo_find(collection: "qtls", filter: { "terms": "{{trait_to_term}}" })
  → get location.region, location.start, location.end
\`\`\`
Otherwise, use the supplied region / start / end directly.

## Step 2 — Get all genes in the interval
\`\`\`
genes_in_region(
  region: "{{region}}",
  start: {{start}},
  end: {{end}},
  map: "{{map}}",   # assembly the coordinates are on; if blank, use the QTL's location.map or look it up in mongo maps
  fl: "id,name,biotype,start,end,gene_tree,TO__ancestors,GO__ancestors,compara_idx_multi,closest_rep_id,closest_rep_name,closest_rep_description,model_rep_id,model_rep_name,model_rep_description"
)
\`\`\`

## Step 2b — Sanity-check the gene count
A typical QTL interval yields **5–200 genes**.
- **0 genes** → chromosome-name or coordinate-format error (see base
  conventions). Verify with a known gene on that chromosome.
- **>500 genes** → interval probably too broad. Confirm with the user before
  downstream expensive analyses.

---

The next four steps (3, 4, 5, 6) all consume the gene list from Step 2 but
do NOT depend on each other's outputs. Emit them as one batch of concurrent
tool calls in a single turn.

## Step 3 — Score by ontology  [parallel with Steps 4, 5, 6]
\`\`\`
mongo_lookup_by_ids(
  collection: "TO",
  ids: <TO__ancestors integers from step-2 genes>
)
  → identify genes annotated to the trait or its ancestors
\`\`\`

## Step 4 — Find conserved orthologs  [parallel with Steps 3, 5, 6]
\`\`\`
solr_graph(
  from: "compara_neighbors_10",
  to:   "compara_idx_multi",
  seed_q: "gene_tree:<id>",
  fl: "id,system_name,gene_tree,name,closest_rep_name"
)
  → collect ortholog gene IDs across species
\`\`\`
(Ortholog IDs from Step 4 widen the gene list used by Steps 5 and 6 on a
*subsequent* turn — but the initial regional-gene call to those tools can run
in this batch.)

## Step 5 — Score by expression  [parallel with Steps 3, 4, 6]
Both calls below operate on the same gene list and are independent — emit
them in the same turn:
\`\`\`
expression_for_genes(
  gene_ids: <regional genes>,
  experiment_type: "Baseline",
  taxon_id: {{taxon_id}},
  po_terms: [<trait-relevant tissue PO IDs>]
)
expression_for_genes(
  gene_ids: <regional genes>,
  experiment_type: "Differential"
)
  → flag significant DE (p < 0.05) in relevant conditions
\`\`\`
After Step 4 returns, optionally re-run with \`gene_ids: <regional + orthologs>\`
in a follow-up turn to extend the comparison across species.

## Step 6 — Literature evidence  [parallel with Steps 3, 4, 5]
\`\`\`
pubmed_for_genes(gene_ids: <regional genes>)
  → per-gene pmids[] and dois[]; non-empty = literature exists
\`\`\`
After Step 4 returns, repeat with the ortholog IDs in a follow-up turn for
broader coverage. Hand resolved PMIDs to a PubMed-focused MCP for titles
and abstracts.

## Step 6b — Loss-of-function germplasm bonus  [parallel with Steps 3, 4, 5]
\`\`\`
vep_for_gene(gene_ids: <regional genes>)
  → predicted LOF accessions per gene (sorghum-richest)
\`\`\`

---

## Step 7 — Synthesize ranking

Score each gene on:
- TO/GO annotation relevance (0–3 pts)
- Expressed in trait-relevant tissue (0–2 pts)
- Significant DE under trait-relevant condition (0–2 pts)
- Conserved expression across orthologous species (0–2 pts)
- Published functional characterization (0–3 pts: 3=direct study, 2=ortholog studied, 1=mentioned)
- LOF germplasm available (bonus flag from Step 6b)

Output: ranked table with explicit subtotals so the user can audit the
ranking. Report filter counts at every step (e.g. "120 genes in the interval
→ 34 with TO annotation to yield trait → 12 also DE in grain").`,
  },

  literature_search: {
    definition: {
      name: "literature_search",
      title: "Literature cross-references for a gene (with ortholog fallback)",
      description:
        "Collect PubMed and DOI cross-references for a gene; if the gene has none, expand " +
        "to rice and Arabidopsis orthologs. Hand the resulting PMID/DOI lists to a " +
        "PubMed-focused MCP for bibliographic detail.",
      arguments: [
        { name: "gene_id", description: "Gene stable ID (e.g. 'SORBI_3006G095600').", required: true },
      ],
    },
    template: `# Workflow: Literature cross-references for a candidate gene

**Gene:** {{gene_id}}

Crop genes often have limited direct publications. Always include orthologs
from model species (rice, Arabidopsis) before concluding "no literature."

## Step 1 — Resolve the gene and its orthologs
\`\`\`
solr_search(
  q: "id:{{gene_id}}",
  fl: "id,name,gene_tree,homology__all_orthologs,closest_rep_id,model_rep_id"
)
\`\`\`
Extract ortholog IDs, especially from rice (Os…) and Arabidopsis (AT…).

## Step 2 — Fetch references for the gene + orthologs
\`\`\`
pubmed_for_genes(gene_ids: ["{{gene_id}}", <ortholog_ids...>])
\`\`\`

Response shape (per gene): \`name\`, \`description\`, \`pmids: string[]\`,
\`dois: string[]\`, \`count\`. Top level also reports
\`gene_count\`, \`genes_with_refs\`, \`total_unique_pmids\`,
\`total_unique_dois\`.

## Step 3 — Resolve to bibliographic detail
This MCP returns IDs only. For titles, authors, journals, and abstracts,
pass the union of \`pmids\` and \`dois\` into a PubMed-focused MCP server.

## Fallbacks
- Absence of references for \`{{gene_id}}\` does **not** mean the gene is
  unstudied — only that Gramene's index has no PubMed/DOI cross-reference for
  it. Always consult rice and Arabidopsis orthologs before concluding.
- Only genes with \`capabilities:pubs\` have literature cross-references;
  the tool filters for this automatically.`,
  },

  cross_species_comparison: {
    definition: {
      name: "cross_species_comparison",
      title: "Cross-species comparison for a gene of interest",
      description:
        "For a given gene, collect its full ortholog set (via gene tree / compara graph) " +
        "and compare tissue expression profiles across species.",
      arguments: [
        { name: "gene_id", description: "Gene stable ID for the query gene.", required: true },
      ],
    },
    template: `# Workflow: Cross-species comparison

**Query gene:** {{gene_id}}

> **Concurrency note.** Steps marked **[parallel with Step N]** have no data
> dependency on each other and SHOULD be emitted as multiple tool calls in a
> single turn. Each model turn is the dominant cost — collapse them where you
> can.

## Choosing the homology field

\`homology__ortholog_one2one\` is reliable only between species that lack a
recent whole-genome duplication relative to each other. Several common cases
break that assumption:

- **Maize is a paleopolyploid.** Sorghum/rice/wheat ↔ maize comparisons are
  frequently 1:many, not 1:1.
- **Monocot ↔ Arabidopsis** is too distant for stable 1:1 mappings.

For comparisons that involve maize, or that span monocots and dicots, prefer
\`homology__all_orthologs\` (or \`gene_tree:<id>\`) so 1:many and many:many
orthologs are not silently dropped. Reserve \`homology__ortholog_one2one\` for
tight pairs (e.g. sorghum ↔ rice).

## Step 1 — Get the gene tree and full ortholog set
\`\`\`
solr_search(
  q: "id:{{gene_id}}",
  fl: "id,gene_tree,homology__all_orthologs,homology__ortholog_one2one,compara_idx_multi"
)
\`\`\`

---

After Step 1, the gene tree ID is known. Steps 2 and 3 both consume it but
do not depend on each other — emit them as one batch in a single turn.

## Step 2 — Retrieve all family members  [parallel with Step 3]
\`\`\`
solr_search(
  q: "gene_tree:<tree_id>",
  fl: "id,name,system_name,taxon_id,closest_rep_name",
  rows: 500
)
\`\`\`
Or, for ±10-gene neighborhood context per ortholog (single hop):
\`\`\`
solr_graph(
  from: "compara_neighbors_10",
  to:   "compara_idx_multi",
  seed_q: "gene_tree:<tree_id>",
  fl: "id,name,system_name,closest_rep_name"
)
\`\`\`

## Step 3 — Per-clade copy counts  [parallel with Step 2]
\`\`\`
solr_search(
  q: "gene_tree:<tree_id>",
  rows: 0,
  facet: { field: "taxonomy__ancestors", mincount: 1, limit: -1 }
)
  → surfaces lineage-specific expansion / contraction without a separate turn
\`\`\`

## Step 4 — Compare expression across species
After Step 2 returns the ortholog IDs:
\`\`\`
expression_for_genes(
  gene_ids: <ortholog IDs from Step 2>,
  experiment_type: "Baseline"
)
\`\`\`

(If you also want literature coverage, run \`pubmed_for_genes\` with the same
ortholog list in the same turn as Step 4 — they are independent.)

## Output
Group the rendered table by species. For each ortholog, show the
relationship type (\`ortholog_one2one\`, \`ortholog_one2many\`, etc.) next to
the gene ID. End with a 2–3 sentence biological interpretation.`,
  },

  orthologs_paralogs: {
    definition: {
      name: "orthologs_paralogs",
      title: "Querying orthologs, paralogs, and homologs (Ensembl Compara)",
      description:
        "Reference workflow for picking the right homology query field in Solr / MongoDB " +
        "for orthologs, paralogs, gene splits, and full gene families.",
      arguments: [
        { name: "gene_id", description: "Gene stable ID to query.", required: false },
      ],
    },
    template: `# Workflow: Orthologs, paralogs, and homologs

**Query gene (if any):** {{gene_id}}

## Terminology (Ensembl Compara)
- **Homologs** = all genes in the same gene family tree (orthologs + paralogs + gene splits).
  Query with \`gene_tree:<id>\` → complete gene family.
- **Orthologs** = homologs separated by a *speciation* event (different species).
  Use \`homology__all_orthologs\` (any ortholog) or typed fields for confidence levels.
- **Paralogs** = homologs separated by a *duplication* event.
  Use \`homology__within_species_paralog\` for intra-genome paralogs.

## Solr fields for homology queries

| Field | Relationship | Confidence |
|-------|-------------|------------|
| \`gene_tree:<id>\` | All homologs (full gene family) | — |
| \`homology__all_orthologs\` | All orthologs across all species | — |
| \`homology__ortholog_one2one\` | Strict 1:1 orthologs | Highest |
| \`homology__ortholog_one2many\` | 1:many — duplicated in target | Medium |
| \`homology__ortholog_many2many\` | Many:many — duplicated in both | Lower |
| \`homology__within_species_paralog\` | Intra-species paralogs | — |
| \`homology__gene_split\` | Assembly-fragmented gene pairs | — |

## Example queries

\`\`\`
# All sorghum genes that are 1:1 orthologs of a rice gene
solr_search(q: "homology__ortholog_one2one:Os04g0447100",
            fq: ["taxonomy__ancestors:4558"])

# Get all orthologs of {{gene_id}} (via gene tree)
solr_search(q: "id:{{gene_id}}", fl: "id,gene_tree,homology__all_orthologs")
  → use gene_tree ID to retrieve full family, or all_orthologs list directly

# All members of a gene family across all species
solr_search(q: "gene_tree:<tree_id>", fl: "id,name,system_name", rows: 200)

# Species-specific orthologs
solr_search(q: "gene_tree:<tree_id>",
            fq: ["taxonomy__ancestors:39947"],   # 39947 = Oryza sativa
            fl: "id,name,system_name,homology__ortholog_one2one")

# Paralogs within sorghum
solr_search(q: "homology__within_species_paralog:{{gene_id}}",
            fq: ["taxonomy__ancestors:4558"])
\`\`\`

## Recommendation
- Default to \`homology__all_orthologs\` for cross-species inference. It
  captures 1:1, 1:many, and many:many in one field — important whenever maize
  (a paleopolyploid) is involved or whenever the comparison crosses the
  monocot/dicot boundary, since 1:1 mappings are rare in those cases.
- Use \`homology__ortholog_one2one\` only for tight pairs (e.g. sorghum ↔
  rice) where 1:1 is the dominant relationship and you want maximal confidence.
- Use \`gene_tree:<id>\` when you want the full family including paralogs.

## MongoDB homology structure (from \`mongo_find\` on \`genes\`)
\`\`\`json
{
  "homology": {
    "gene_tree": {
      "id": "SB10GT_332720",
      "root_taxon_id": 33090,
      "representative": {
        "closest": { "id": "Os04g0447100", "percent_identity": 78.4, "taxon_id": 39947 },
        "model":   { "id": "AT1G17420",   "percent_identity": 65.1, "taxon_id": 3702 }
      }
    },
    "homologous_genes": {
      "ortholog_one2one":  [ { "id": "...", "system_name": "...", ... } ],
      "ortholog_one2many": [ ... ],
      "within_species_paralog": [ ... ]
    }
  }
}
\`\`\``,
  },

  gene_family: {
    definition: {
      name: "gene_family",
      title: "Explore a gene family across species",
      description:
        "Resolve a gene family name to a gene tree and list all its members across species.",
      arguments: [
        { name: "family", description: "Gene family or protein family name (e.g. 'lipoxygenase').", required: true },
      ],
    },
    template: `# Workflow: Explore a gene family across species

**Family:** {{family}}

## Steps

1. Resolve the family to a gene tree:
   \`\`\`
   solr_suggest(term: "{{family}}")
     → pick the result with fq_field=gene_tree and its fq_value
   \`\`\`
   If a \`gene_tree\` entry isn't in the top results (InterPro/GO may
   dominate), switch to \`q\`-mode or pick the highest-\`num_genes\` candidate.

2. Fetch all members:
   \`\`\`
   solr_search_bool(
     filter: { term: { field: "gene_tree", value: <id> } },
     fl: "id,name,system_name,start,end,closest_rep_name,model_rep_name",
     rows: 1000
   )
   \`\`\`

3. (Optional) Group by species and report per-genome copy counts to surface
   duplications / PAV across the family.`,
  },

  germplasm_lof: {
    definition: {
      name: "germplasm_lof",
      title: "Germplasm with predicted loss-of-function alleles",
      description:
        "Find EMS and NAT germplasm accessions that carry predicted loss-of-function " +
        "alleles in one or more genes (via Ensembl VEP annotations).",
      arguments: [
        { name: "gene_ids", description: "Comma-separated list of gene stable IDs (max 50).", required: true },
      ],
    },
    template: `# Workflow: Germplasm with predicted LOF alleles

**Gene IDs:** {{gene_ids}}

## Step 1 — Direct VEP query
\`\`\`
vep_for_gene(gene_ids: [{{gene_ids}}])
\`\`\`

## Step 2 — The variants themselves
\`\`\`
lof_variants_for_gene(gene_ids: [{{gene_ids}}])
\`\`\`
Gives each LoF variant's position, alleles, source study and per-transcript consequence.
Lead with \`counts.on_canonical_transcript\`: a variant that is LoF only on an alternative
transcript is weaker evidence of a null allele. Match its \`source\` (e.g. an EMS study) to the
study groups from Step 1 to say which ordered line carries which mutation.

## (Optional) Step 3 — Combine with pathway / expression context
\`\`\`
# Narrow to candidate genes by pathway first
solr_search(fq: ["pathways__ancestors:<N>", "taxonomy__ancestors:4558"],
            fl: "id,name")
# Feed the result list into vep_for_gene, then prioritize by tissue expression
expression_for_genes(gene_ids: [...], po_terms: [<tissue PO IDs>])
\`\`\`

## Response structure
- \`summary.total_lof_accessions\` — unique accessions with any LOF allele
- \`summary.ems_accessions\` — EMS mutagenesis knockout lines
- \`summary.nat_accessions\` — natural diversity accessions (GWAS-relevant)
- \`groups[]\` — per-consequence / per-study breakdown with accession lists

## VEP consequence types (high-impact)
- \`stop gained\` — premature stop codon (likely null allele)
- \`splice acceptor variant\` / \`splice donor variant\` — disrupts splicing
- \`frameshift variant\` — insertion/deletion causing frame shift
- \`start lost\` — loss of start codon

## Interpretation
- **EMS homozygous stop-gained** → confirmed null allele, suitable for phenotyping.
- **NAT heterozygous** → segregating natural LOF, useful for GWAS/association.
- \`genebank_url\` → direct link to order seed (ARS-GRIN, IRRI, ICRISAT).

## Fallbacks
- \`no_variation_data\` or \`no_variant_data_in_gene\` from lof_variants_for_gene → the mirror
  has no variant data there. Say so; never report it as "no LoF alleles".
- 0 LOF accessions → report explicitly. The gene may be essential (LOF never
  recovered), not yet surveyed, or outside the species where VEP data is
  dense. VEP coverage is richest for sorghum.`,
  },

  pav_cnv: {
    definition: {
      name: "pav_cnv",
      title: "Presence/absence variation (PAV) and copy-number variation (CNV)",
      description:
        "Detect gene presence/absence and copy-number variation across an assembly panel, " +
        "either by faceting on system_name or via a chained graph traversal that includes " +
        "neighborhood context.",
      arguments: [
        { name: "gene_id", description: "Query gene stable ID (or rice ortholog ID) for seeding.", required: true },
        { name: "taxon_id", description: "Plain NCBI taxon ID of the target species (e.g. 4558).", required: true },
      ],
    },
    template: `# Workflow: PAV and CNV

**Query gene:** {{gene_id}}
**Species (NCBI taxon):** {{taxon_id}}

Two approaches — start with the basic faceting variant for direct PAV/CNV
questions; use the chained-graph variant when you also want ±10-gene
neighborhood context, or to seed from any homolog rather than the gene tree.

**Caveat:** not all genomes participated in the Compara gene tree analysis.
Always read \`in_compara\` from the \`maps\` MongoDB collection (fetched unfiltered) to get
the genomes that *should* have homology data — that is the denominator when
interpreting absence.

**Faceting field:** prefer \`system_name\` (already human-readable).
Faceting on \`taxon_id\` works but yields NCBI integer IDs that need a second
lookup against the mongo \`taxonomy\` collection to render species names.

## Variant A — Basic faceting on system_name

\`\`\`
# 1. Get the gene tree
solr_search(q: "id:{{gene_id}}",
            fl: "id,gene_tree,homology__all_orthologs")
  → extract gene_tree id

# 2. Genomes that participated in Compara (denominator)
mongo_find(collection: "maps",
           projection: { _id: 1, system_name: 1, in_compara: 1 })
  → keep the documents with in_compara true (a boolean filter returns nothing)

# 3. Facet members of the family by genome
solr_search(q: "gene_tree:<tree_id>", rows: 0,
            facet: { field: "system_name", mincount: 0, limit: -1 })
\`\`\`

Interpret per genome:
- count=0 (or absent from facet, with in_compara=true) → PAV (gene absent)
- count=1 → single copy
- count>1 → duplication / CNV

## Variant B — Chained graph traversal (neighborhood + CNV)

Two graph queries — the first expands to the family, the second to the
±10-gene neighborhood of every family member, filtered to one species.

\`\`\`
# 1. Family expansion: orthologs of the seed gene
solr_graph(
  from: "homology__all_orthologs",
  to:   "id",
  seed_q: "id:{{gene_id}}",
  fl: "id,gene_tree,system_name"
)
  → collect all family member ids

# 2. Neighborhood traversal in the target species, faceted by system_name
solr_graph(
  from:   "compara_neighbors_10",
  to:     "compara_idx_multi",
  seed_q: "id:(<family_member_ids joined with OR>)",
  fq:     ["taxonomy__ancestors:{{taxon_id}}"],
  fl:     "id,name,system_name,gene_tree"
)
  → counts per system_name reveal copy number per genome
\`\`\`

(Equivalent single-query form is also possible via solr_search with a {!graph}
prefix and facet.pivot on gene_tree,system_name; see solr_search description.)

## Interpretation
- count=1 across all in_compara genomes → single-copy conserved gene.
- Missing from the result AND in_compara=true → PAV (gene absent).
- count>1 in any genome → tandem duplication / CNV.

To seed from a rice ortholog (cross-species neighborhood), look up the rice
gene's tree ID first and use it as the seed in step 2.`,
  },

  gene_family_expansion: {
    definition: {
      name: "gene_family_expansion",
      title: "Gene family expansion / contraction across clades",
      description:
        "Compare per-clade copy counts of a gene family (gene tree) using a single faceted " +
        "Solr query. Useful for spotting lineage-specific expansions (e.g. tandem duplicates " +
        "in maize) or contractions (single-copy in eudicots, multi-copy in grasses).",
      arguments: [
        { name: "family", description: "Gene family or protein family name (e.g. 'lipoxygenase'), OR a gene_tree ID if already known.", required: true },
      ],
    },
    template: `# Workflow: Gene family expansion / contraction

**Family or gene_tree:** {{family}}

## Step 1 — Resolve to a gene tree

If the input is already a gene_tree ID, skip to Step 2. Otherwise:

\`\`\`
solr_suggest(term: "{{family}}")
  → among the results pick the candidate with the LARGEST num_genes whose
    fq_field is gene_tree, domains__ancestors, or pathways__ancestors.
    InterPro/domain matches often give the cleanest scope.
\`\`\`

## Step 2 — Per-clade copy counts in a single faceted query

\`\`\`
solr_search(
  q: "<fq_field>:<fq_value>",         # gene_tree:<id> or domains__ancestors:<id>
  rows: 0,
  facet: { field: "taxonomy__ancestors", mincount: 1, limit: -1 }
)
\`\`\`

Faceting on \`taxonomy__ancestors\` returns counts at every level of the
NCBI taxonomy under the family — species, genus, family, order, clade — in
the same response. That hierarchical view makes expansion / contraction
patterns visible without one query per genome.

## Step 3 — Resolve taxon IDs to names

\`\`\`
mongo_lookup_by_ids(
  collection: "taxonomy",
  ids: <facet integer keys>
)
  → join names/ranks back onto the counts
\`\`\`

## Step 4 — (Optional) Per-genome breakdown for a specific clade

\`\`\`
solr_search(
  q: "<fq_field>:<fq_value>",
  fq: ["taxonomy__ancestors:<clade NCBI id>"],
  rows: 0,
  facet: { field: "system_name", mincount: 0, limit: -1 }
)
\`\`\`

## Interpretation

- A clade with mean count substantially higher than its sibling clades →
  lineage-specific expansion (often whole-genome or tandem duplication).
- A clade with single-copy across all members while siblings are multi-copy
  → contraction (gene loss after duplication).
- Highly variable per-genome counts within one clade → PAV / CNV; switch to
  the \`pav_cnv\` workflow.

## Fallbacks

- 0 hits → name didn't resolve to anything indexed; broaden the suggest term
  or try \`q='name:"<exact term>"'\`.
- Counts only at the species level (no intermediate ranks) → the family may
  be confined to one genus; that's an answer in itself.`,
  },

  qtl_discovery: {
    definition: {
      name: "qtl_discovery",
      title: "Trait → QTL discovery (find QTLs by trait name)",
      description:
        "Resolve a free-text trait to a Trait Ontology term and return matching QTL records " +
        "(coordinates, populations, references). Use this before qtl_candidate_ranking when " +
        "you start from a trait name rather than a known interval.",
      arguments: [
        { name: "trait", description: "Free-text trait name, e.g. 'plant height' or 'rust resistance'.", required: true },
        { name: "species", description: "Optional species name to scope the QTL set.", required: false },
      ],
    },
    template: `# Workflow: Trait → QTL discovery

**Trait:** {{trait}}
**Species filter:** {{species}}

## Step 1 — Resolve the trait to a TO term

\`\`\`
solr_suggest(
  q:  'name:"{{trait}}"',
  fq: ['category:"Trait ontology"']
)
  → returns one or more matches; each has fq_field=TO__ancestors and
    fq_value=<TO integer id>. Note also the canonical TO:NNNNNNN string.
\`\`\`

If the exact name doesn't match, fall back to a fuzzy term lookup:
\`\`\`
solr_suggest(term: "{{trait}}", fq: ['category:"Trait ontology"'])
\`\`\`

## Step 2 — List QTLs annotated with that TO term

\`\`\`
mongo_find(
  collection: "qtls",
  filter: { "terms": "TO:NNNNNNN" }
)
  → each record has location.region, location.start, location.end,
    population/cross details, and source publications.
\`\`\`

To restrict to one species, intersect with the species' assemblies via the
\`maps\` collection or filter the QTL records themselves if they carry a
taxon field:
\`\`\`
mongo_find(collection: "maps",
           filter: { "taxon_id": <plain NCBI id> },
           projection: { _id: 1, name: 1, system_name: 1 })
\`\`\`

## Step 3 — (Optional) Find genes inside those QTL intervals

The Solr \`QTL_TO__ancestors\` field on each gene holds the QTL stable IDs
whose interval overlaps that gene. Use it to jump straight from a QTL to its
candidate genes — no coordinate math required:

\`\`\`
solr_search(
  q:  "QTL_TO__ancestors:<qtl_id>",
  fq: ["taxonomy__ancestors:<plain NCBI id>"],
  fl: "id,name,description,closest_rep_name,model_rep_name"
)
\`\`\`

To pre-filter to QTL-annotated genes for a trait without a specific QTL ID:
\`\`\`
solr_search(
  fq: ["TO__ancestors:<TO int>", "capabilities:QTL_TO",
       "taxonomy__ancestors:<plain NCBI id>"]
)
\`\`\`

## Step 4 — (Optional) Hand off to QTL candidate ranking

For each QTL of interest, load the \`qtl_candidate_ranking\` workflow with
the resolved \`region\`, \`start\`, \`end\`, and the plain NCBI \`taxon_id\`.

## Output

Render a table with columns: \`Trait | TO term | QTL ID | Region | Span (bp)
| Population | Reference\`. Group rows by trait if multiple TO matches were
returned.

## Fallbacks

- No TO match → broaden to a \`term=\` fuzzy lookup, or check synonyms in
  the TO collection: \`mongo_find(collection:"TO", filter:{"synonyms": …})\`.
- 0 QTLs for a valid TO term → the trait is annotated but no QTL has been
  cataloged in Gramene for it. Surface that explicitly.`,
  },
};

const PROMPTS = Object.values(PROMPT_REGISTRY).map((p) => p.definition);

function getPromptMessages(name, args = {}) {
  const entry = PROMPT_REGISTRY[name];
  if (!entry) throw new Error(`Unknown prompt: ${name}`);

  // Validate required arguments.
  const defArgs = entry.definition.arguments || [];
  for (const spec of defArgs) {
    if (spec.required && (args[spec.name] === undefined || args[spec.name] === null || args[spec.name] === "")) {
      throw new Error(`Missing required argument '${spec.name}' for prompt '${name}'`);
    }
  }

  const text = renderTemplate(entry.template, args);
  return {
    description: entry.definition.description,
    messages: [
      {
        role: "user",
        content: { type: "text", text },
      },
    ],
  };
}

// --- MCP request handler ---
async function handleJsonRpc(msg, site, sessionId = null) {
  const { jsonrpc, id, method, params } = msg || {};
  if (jsonrpc !== "2.0" || typeof method !== "string") {
    return jsonRpcError(id ?? null, -32600, "Invalid Request");
  }

  // Lifecycle
  if (method === "initialize") {
    const requested = params?.protocolVersion;
    const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
      ? requested
      : SUPPORTED_PROTOCOL_VERSIONS[0];
    return jsonRpcResult(id, {
      protocolVersion: negotiated,
      capabilities: {
        tools: SERVER_CAPABILITIES.tools,
        prompts: SERVER_CAPABILITIES.prompts,
        resources: SERVER_CAPABILITIES.resources,
      },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      instructions: siteInstructions(site),
    });
  }

  if (method === "notifications/initialized") {
    return id !== undefined ? jsonRpcResult(id, {}) : null;
  }

  if (method === "ping") {
    return jsonRpcResult(id, {});
  }

  // Tools
  if (method === "tools/list") {
    return jsonRpcResult(id, { tools: TOOLS });
  }

  if (method === "tools/call") {
    const { name, arguments: toolArgs } = params || {};
    if (!name || typeof name !== "string") {
      return jsonRpcError(id, -32602, "Invalid params: missing tool name");
    }

    const entry = TOOL_REGISTRY[name];
    if (!entry) {
      log({ event: "tool_call", site: site.id, tool: name, status: "unknown_tool" });
      return jsonRpcError(id, -32601, `Unknown tool: ${name}`);
    }

    const t0 = Date.now();
    try {
      const result = await entry.handler(toolArgs, site);
      const text = capResultText(result);
      log({ event: "tool_call", site: site.id, tool: name, args: toolArgs, status: "ok", ms: Date.now() - t0, bytes: Buffer.byteLength(text), ...(sessionId && { session: sessionId }) });
      return jsonRpcResult(id, {
        content: [{ type: "text", text }],
        ...(entry.structured && result && typeof result === "object" ? { structuredContent: result } : {}),
      });
    } catch (e) {
      log({ event: "tool_call", site: site.id, tool: name, args: toolArgs, status: "error", error: e?.message || String(e), ms: Date.now() - t0, ...(sessionId && { session: sessionId }) });
      return jsonRpcError(id, -32000, `Tool error: ${e?.message || String(e)}`);
    }
  }

  // Resources — only the MCP App pages (ui:// URIs).
  if (method === "resources/list") {
    return jsonRpcResult(id, {
      resources: [...UI_RESOURCES.values()].map(({ uri, name, title, description }) => ({
        uri, name, title, description, mimeType: UI_MIME_TYPE, _meta: uiResourceMeta(site),
      })),
    });
  }

  if (method === "resources/templates/list") {
    return jsonRpcResult(id, { resourceTemplates: [] });
  }

  if (method === "resources/read") {
    const uri = params?.uri;
    const entry = typeof uri === "string" ? UI_RESOURCES.get(uri) : undefined;
    if (!entry) {
      log({ event: "resource_read", site: site.id, uri, status: "unknown_resource" });
      return jsonRpcError(id, -32002, `Resource not found: ${uri}`, { uri });
    }
    log({ event: "resource_read", site: site.id, uri, status: "ok", ...(sessionId && { session: sessionId }) });
    return jsonRpcResult(id, {
      contents: [{ uri: entry.uri, mimeType: UI_MIME_TYPE, text: entry.html, _meta: uiResourceMeta(site) }],
    });
  }

  // Prompts
  if (method === "prompts/list") {
    return jsonRpcResult(id, { prompts: PROMPTS });
  }

  if (method === "prompts/get") {
    const { name, arguments: promptArgs } = params || {};
    if (!name || typeof name !== "string") {
      return jsonRpcError(id, -32602, "Invalid params: missing prompt name");
    }
    if (!PROMPT_REGISTRY[name]) {
      log({ event: "prompt_get", site: site.id, prompt: name, status: "unknown_prompt" });
      return jsonRpcError(id, -32602, `Unknown prompt: ${name}`);
    }
    try {
      const result = getPromptMessages(name, promptArgs || {});
      log({ event: "prompt_get", site: site.id, prompt: name, args: promptArgs, status: "ok", ...(sessionId && { session: sessionId }) });
      return jsonRpcResult(id, result);
    } catch (e) {
      log({ event: "prompt_get", site: site.id, prompt: name, args: promptArgs, status: "error", error: e?.message || String(e), ...(sessionId && { session: sessionId }) });
      return jsonRpcError(id, -32602, e?.message || String(e));
    }
  }

  return jsonRpcError(id, -32601, `Method not found: ${method}`);
}

// --- Dashboard HTML ---
// site === null renders the all-sites dashboard.
function dashboardHtml(site) {
  const scope = site ? site.id : "all sites";
  const dataPath = site ? `/mcp/${site.id}/usage/data` : "/mcp/usage/data";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Gramene MCP Usage</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:system-ui,sans-serif;background:#f5f7fa;color:#1a1a2e;padding:24px}
  h1{font-size:1.4rem;font-weight:700;margin-bottom:4px;color:#1a1a2e}
  .subtitle{font-size:.85rem;color:#666;margin-bottom:16px}
  .filters{display:flex;flex-wrap:wrap;align-items:center;gap:12px 20px;margin-bottom:24px}
  .seg{display:inline-flex;flex-wrap:wrap;border:1px solid #d1d5db;border-radius:8px;overflow:hidden;background:#fff}
  .seg button{font:inherit;font-size:.85rem;padding:7px 14px;border:0;border-right:1px solid #d1d5db;background:#fff;color:#374151;cursor:pointer}
  .seg button:last-child{border-right:0}
  .seg button:hover{background:#f3f4f6}
  .seg button[aria-pressed="true"]{background:#2563eb;color:#fff;font-weight:600}
  .seg button:focus-visible,.cmp select:focus-visible{outline:2px solid #1d4ed8;outline-offset:-2px}
  .cmp{font-size:.85rem;color:#374151;display:inline-flex;align-items:center;gap:8px}
  .cmp select{font:inherit;font-size:.85rem;padding:6px 8px;border:1px solid #d1d5db;border-radius:8px;background:#fff;color:#374151}
  .cmp select:disabled{color:#9ca3af;background:#f3f4f6}
  #content{transition:opacity .15s}
  #content.stale{opacity:.5}
  .cards{display:flex;flex-wrap:wrap;gap:16px;margin-bottom:28px}
  .card{background:#fff;border-radius:10px;padding:18px 22px;flex:1;min-width:140px;box-shadow:0 1px 4px rgba(0,0,0,.08)}
  .card .label{font-size:.75rem;color:#888;text-transform:uppercase;letter-spacing:.05em}
  .card .value{font-size:2rem;font-weight:700;margin-top:4px;color:#2563eb}
  .card .value.warn{color:#dc2626}
  section{background:#fff;border-radius:10px;padding:20px 24px;margin-bottom:20px;box-shadow:0 1px 4px rgba(0,0,0,.08)}
  section h2{font-size:1rem;font-weight:600;margin-bottom:16px;color:#374151}
  section h3{font-size:.85rem;font-weight:600;margin:22px 0 4px;color:#374151}
  .h-note{font-size:.8rem;font-weight:400;color:#6b7280}
  .note{font-size:.78rem;color:#6b7280;margin-bottom:10px}
  .scroll{overflow-x:auto}
  .bar-row{display:flex;align-items:center;gap:10px;margin-bottom:8px;font-size:.85rem}
  .bar-label{width:220px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:#374151}
  .bar-track{flex:1;background:#e5e7eb;border-radius:4px;height:18px;overflow:hidden}
  .bar-fill{height:100%;background:#2563eb;border-radius:4px;transition:width .4s}
  .bar-fill.has-errors{background:#f59e0b}
  .bar-count{width:120px;text-align:right;color:#6b7280;font-variant-numeric:tabular-nums}
  .bar-ms{width:70px;text-align:right;color:#9ca3af;font-size:.78rem;font-variant-numeric:tabular-nums}
  table{width:100%;border-collapse:collapse;font-size:.82rem}
  th{text-align:left;padding:6px 10px;border-bottom:2px solid #e5e7eb;color:#6b7280;font-weight:600;font-size:.75rem;text-transform:uppercase}
  td{padding:6px 10px;border-bottom:1px solid #f3f4f6;vertical-align:top;font-family:monospace}
  td.tool{font-weight:600;color:#1d4ed8;font-family:system-ui,sans-serif}
  td.session{font-size:.75rem;color:#6b7280;font-family:monospace}
  td.ok{color:#16a34a}td.error{color:#dc2626}
  td.empty,p.empty{color:#9ca3af;text-align:center;padding:16px;font-family:system-ui,sans-serif;font-size:.85rem}
  tr:hover td{background:#f9fafb}
  .cmp-table th,.cmp-table td{white-space:nowrap}
  .cmp-table th.n,.cmp-table td.n{text-align:right;font-variant-numeric:tabular-nums}
  .cmp-table td{font-family:system-ui,sans-serif;color:#374151;vertical-align:middle}
  .cmp-table .when{display:block;font-size:.72rem;font-weight:400;color:#9ca3af;text-transform:none;letter-spacing:0}
  .cmp-table tr.now td,.cmp-table td.now,.cmp-table th.now{background:#eff6ff}
  .cmp-table tr.now td:first-child,.cmp-table th.now{color:#1e3a8a;font-weight:600}
  .cmp-table td.bar{width:34%;min-width:140px}
  .cmp-table .track{background:#e5e7eb;border-radius:0 4px 4px 0;height:14px;overflow:hidden}
  .cmp-table .fill{display:block;height:100%;background:#2563eb;border-radius:0 4px 4px 0;min-width:1px}
  .cmp-table .zero{color:#9ca3af}
  .cmp-table .mini{display:block;height:4px;margin-top:3px;background:#e5e7eb;border-radius:0 2px 2px 0;overflow:hidden;min-width:56px}
  .cmp-table .mini i{display:block;height:100%;background:#2563eb;border-radius:0 2px 2px 0}
  .cmp-table .partial{display:block;font-size:.72rem;color:#b45309}
  .meta{font-size:.78rem;color:#9ca3af;margin-top:12px;text-align:right}
  .refresh{font-size:.78rem;font-weight:400;color:#6b7280;float:right;margin-top:-2px}
  .args{max-width:380px;white-space:pre-wrap;word-break:break-all;color:#4b5563;font-size:.75rem}
</style>
</head>
<body>
<h1>Gramene MCP — Usage Dashboard (${scope})</h1>
<p class="subtitle" id="subtitle">Loading…</p>
<div class="filters">
  <div class="seg" id="ranges" role="group" aria-label="Time range"></div>
  <label class="cmp">Compare with <select id="compare"></select></label>
</div>
<div id="content">
<div class="cards" id="cards"></div>
<section id="comparison" hidden>
  <h2>Compared with earlier periods</h2>
  <div class="scroll"><table class="cmp-table" id="cmp-periods"></table></div>
  <h3>Calls by tool, period by period</h3>
  <p class="note">Oldest period on the left. The bar under each number is scaled within its own row: it shows how one tool changed, not how tools compare.</p>
  <div class="scroll"><table class="cmp-table" id="cmp-tools"></table></div>
</section>
<section>
  <h2>Calls by Tool <span class="h-note">· <span class="range-label"></span></span> <span class="refresh" id="countdown"></span></h2>
  <div id="bars"></div>
</section>
<section>
  <h2>Sessions <span class="h-note">· the 50 most recently active, <span class="range-label"></span></span></h2>
  <div class="scroll"><table><thead><tr><th>Session ID</th><th>Started</th><th>Last Active</th><th>Calls</th><th>Errors</th><th>Tools Used</th></tr></thead>
  <tbody id="sessions"></tbody></table></div>
</section>
<section>
  <h2>Recent Calls <span class="h-note">· the newest 100, <span class="range-label"></span></span></h2>
  <div class="scroll"><table><thead><tr><th>Time</th><th>Site</th><th>Session</th><th>Tool</th><th>Status</th><th>ms</th><th>Args</th></tr></thead>
  <tbody id="recent"></tbody></table></div>
</section>
</div>
<p class="meta" id="meta"></p>
<script>
// key, button label, unit, and what the label means exactly
const RANGES = [
  ['day', 'Last day', 'day', 'the last 24 hours'],
  ['week', 'Last week', 'week', 'the last 7 days'],
  ['month', 'Last month', 'month', 'the last 30 days'],
  ['year', 'Last year', 'year', 'the last 365 days'],
  ['all', 'All time', '', 'every call in the log'],
];
const MAX_COMPARE = 5;
const query = new URLSearchParams(location.search);
let range = query.get('range');
if (!RANGES.some(r => r[0] === range)) range = 'week';
let compare = Number(query.get('compare'));
if (!Number.isInteger(compare) || compare < 0 || compare > MAX_COMPARE) compare = 0;
let countdown = 30;
let loads = 0;

const $ = id => document.getElementById(id);
function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function num(n) { return Number(n).toLocaleString(); }
function rangeInfo() { return RANGES.find(r => r[0] === range); }
function plural(n, unit) { return n + ' ' + unit + (n === 1 ? '' : 's'); }
// Build an element. Text goes in as text nodes, never as markup: tool names come from callers.
function el(tag, props, kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === 'class') node.className = v;
    else if (k === 'style') node.style.cssText = v;
    else node.setAttribute(k, v);
  }
  node.append(...(kids || []));
  return node;
}

function periodName(offset) {
  const [, label, unit] = rangeInfo();
  return offset === 0 ? label : plural(offset, unit) + ' earlier';
}
function periodDates(p) {
  if (!p.from) return 'everything logged';
  const opts = range === 'day'
    ? { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }
    : { month: 'short', day: 'numeric', year: 'numeric' };
  return new Date(p.from).toLocaleString(undefined, opts) + ' – ' + new Date(p.to).toLocaleString(undefined, opts);
}
// A period that reaches back past the first logged call is not comparable as it stands.
function coverage(p, d) {
  if (!d.firstCall || !p.from) return '';
  const first = new Date(d.firstCall).getTime();
  if (new Date(p.to).getTime() <= first) return 'before the first logged call';
  if (new Date(p.from).getTime() < first) return 'partial: the log starts ' + new Date(first).toLocaleDateString();
  return '';
}

function drawControls() {
  $('ranges').innerHTML = RANGES.map(([key, label, , meaning]) =>
    '<button type="button" data-range="' + key + '" title="' + esc(meaning) + '" aria-pressed="' + (key === range) + '">' + label + '</button>'
  ).join('');
  const unit = rangeInfo()[2];
  const select = $('compare');
  select.disabled = !unit;
  select.title = unit ? '' : 'All time has no earlier period to compare with';
  select.replaceChildren(el('option', { value: '0' }, ['no earlier period']));
  for (let n = 1; unit && n <= MAX_COMPARE; n++) {
    select.append(el('option', { value: String(n) }, ['the ' + (n === 1 ? unit : n + ' ' + unit + 's') + ' before']));
  }
  select.value = unit ? String(compare) : '0';
  const label = rangeInfo()[1].toLowerCase();
  for (const node of document.querySelectorAll('.range-label')) node.textContent = label;
}

function changed() {
  const u = new URL(location.href);
  u.searchParams.set('range', range);
  if (compare) u.searchParams.set('compare', compare); else u.searchParams.delete('compare');
  history.replaceState(null, '', u);
  drawControls();
  countdown = 30;
  $('content').classList.add('stale');       // keep the old figures on screen, dimmed, until the new ones arrive
  load();
}
$('ranges').addEventListener('click', ev => {
  const key = ev.target.dataset ? ev.target.dataset.range : null;
  if (!key || key === range) return;
  range = key;
  changed();
});
$('compare').addEventListener('change', ev => {
  compare = Number(ev.target.value) || 0;
  changed();
});

function drawComparison(d) {
  const periods = d.periods || [];
  $('comparison').hidden = periods.length < 2;
  if (periods.length < 2) return;

  // Summary: one row per period, newest first.
  const maxTotal = Math.max(1, ...periods.map(p => p.total));
  const head = el('thead', {}, [el('tr', {}, [
    el('th', {}, ['Period']), el('th', { class: 'n' }, ['Calls']), el('th', {}, ['']),
    el('th', { class: 'n', title: 'Calls compared with the period just before' }, ['Change']),
    el('th', { class: 'n' }, ['Errors']), el('th', { class: 'n' }, ['Error rate']),
    el('th', { class: 'n' }, ['Avg resp']), el('th', { class: 'n' }, ['Sessions']), el('th', { class: 'n' }, ['Tools']),
  ])]);
  const body = el('tbody');
  periods.forEach((p, i) => {
    const before = periods[i + 1];
    let change = '—';
    if (before && before.total > 0 && !coverage(before, d)) {
      const pct = (p.total - before.total) / before.total * 100;
      change = (pct > 0 ? '▲ +' : pct < 0 ? '▼ −' : '') + Math.abs(pct).toFixed(Math.abs(pct) < 10 ? 1 : 0) + '%';
    }
    const gap = coverage(p, d);
    const first = el('td', {}, [periodName(p.offset), el('span', { class: 'when' }, [periodDates(p)])]);
    if (gap) first.append(el('span', { class: 'partial' }, [gap]));
    body.append(el('tr', { class: p.offset === 0 ? 'now' : '', title: periodName(p.offset) + ' (' + periodDates(p) + '): ' + num(p.total) + ' calls' }, [
      first,
      el('td', { class: 'n' }, [num(p.total)]),
      el('td', { class: 'bar' }, [el('div', { class: 'track' }, [el('span', { class: 'fill', style: 'width:' + (p.total / maxTotal * 100).toFixed(1) + '%' + (p.total ? '' : ';min-width:0') })])]),
      el('td', { class: 'n' }, [change]),
      el('td', { class: 'n' + (p.errors ? ' error' : '') }, [num(p.errors)]),
      el('td', { class: 'n' }, [p.errorRate + '%']),
      el('td', { class: 'n' }, [num(p.avgMs) + 'ms']),
      el('td', { class: 'n' }, [num(p.sessions)]),
      el('td', { class: 'n' }, [String(p.byTool.length)]),
    ]));
  });
  $('cmp-periods').replaceChildren(head, body);

  // Tools by period: oldest period on the left, the current one last.
  const cols = [...periods].reverse();
  const tools = new Map();                   // tool -> { calls per column, sum }
  cols.forEach((p, c) => {
    for (const t of p.byTool) {
      const row = tools.get(t.tool) || { tool: t.tool, cells: cols.map(() => null), sum: 0 };
      row.cells[c] = t;
      row.sum += t.calls;
      tools.set(t.tool, row);
    }
  });
  const last = cols.length - 1;
  const rows = [...tools.values()].sort((a, b) =>
    ((b.cells[last] ? b.cells[last].calls : 0) - (a.cells[last] ? a.cells[last].calls : 0)) || (b.sum - a.sum));
  const thead = el('thead', {}, [el('tr', {}, [el('th', {}, ['Tool']), ...cols.map(p =>
    el('th', { class: 'n' + (p.offset === 0 ? ' now' : '') }, [periodName(p.offset), el('span', { class: 'when' }, [periodDates(p)])]))])]);
  const tbody = el('tbody');
  if (!rows.length) tbody.append(el('tr', {}, [el('td', { class: 'empty', colspan: String(cols.length + 1) }, ['No calls in any of these periods.'])]));
  for (const row of rows) {
    const max = Math.max(1, ...row.cells.map(c => (c ? c.calls : 0)));
    tbody.append(el('tr', {}, [el('td', { class: 'tool' }, [String(row.tool)]), ...row.cells.map((c, i) => {
      const calls = c ? c.calls : 0;
      const tip = String(row.tool) + ', ' + periodName(cols[i].offset).toLowerCase() + ': ' + num(calls) + ' calls' +
        (c ? ', ' + num(c.errors) + ' errors, avg ' + num(c.avgMs) + 'ms' : '');
      return el('td', { class: 'n' + (cols[i].offset === 0 ? ' now' : ''), title: tip }, [
        el('span', { class: calls ? '' : 'zero' }, [num(calls)]),
        el('span', { class: 'mini' }, [el('i', { style: 'width:' + (calls / max * 100).toFixed(1) + '%' })]),
      ]);
    })]));
  }
  $('cmp-tools').replaceChildren(thead, tbody);
}

async function load() {
  const mine = ++loads;
  try {
    const res = await fetch('${dataPath}?range=' + range + '&compare=' + (rangeInfo()[2] ? compare : 0));
    const d = await res.json();
    if (mine !== loads) return;               // a later choice has already asked for something else
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    const label = rangeInfo()[1].toLowerCase();
    $('subtitle').textContent =
      new Date().toLocaleString() + ' — ' +
      (range === 'all' ? num(d.total) + ' calls tracked'
                       : num(d.total) + ' calls in the ' + label + ', of ' + num(d.allTime) + ' tracked') +
      ' (' + d.source + ')' + (d.replaying ? ' — still reading the log file' : '');

    $('cards').innerHTML = [
      ['Calls · ' + label, num(d.total), false],
      ['Last hour', num(d.calls1h), false],
      ['Last 24h', num(d.calls24h), false],
      ['Error rate', d.errorRate + '%', d.errors > 0],
      ['Avg resp', num(d.avgMs) + 'ms', false],
      ['Tools used', d.byTool.length, false],
    ].map(([name, value, warn]) =>
      '<div class="card"><div class="label">' + esc(name) + '</div>' +
      '<div class="value' + (warn ? ' warn' : '') + '">' + esc(value) + '</div></div>'
    ).join('');

    drawComparison(d);

    const maxCalls = d.byTool[0]?.calls || 1;
    $('bars').innerHTML = d.byTool.length ? d.byTool.map(t => {
      const pct = (t.calls / maxCalls * 100).toFixed(1);
      const hasErr = t.errors > 0;
      const tip = esc(t.tool + ': ' + num(t.calls) + ' calls, ' + num(t.errors) + ' errors, avg ' + num(t.avgMs) + 'ms');
      return '<div class="bar-row" title="' + tip + '">' +
        '<div class="bar-label">' + esc(t.tool) + '</div>' +
        '<div class="bar-track"><div class="bar-fill' + (hasErr ? ' has-errors' : '') +
          '" style="width:' + pct + '%"></div></div>' +
        '<div class="bar-count">' + num(t.calls) + (t.errors ? ' <span style="color:#dc2626">(' + num(t.errors) + ' err)</span>' : '') + '</div>' +
        '<div class="bar-ms">' + num(t.avgMs) + 'ms</div>' +
        '</div>';
    }).join('') : '<p class="empty">No calls in the ' + label + '.</p>';

    $('sessions').innerHTML = (d.sessions||[]).length
      ? d.sessions.map(s => {
          const sid = s.session ? s.session.slice(0,8) + '…' : '—';
          const tools = Object.entries(s.tools).sort((a,b)=>b[1]-a[1]).map(([t,n])=>t+(n>1?'×'+n:'')).join(', ');
          return '<tr>' +
            '<td class="session" title="' + esc(s.session) + '">' + esc(sid) + '</td>' +
            '<td>' + new Date(s.firstSeen).toLocaleString() + '</td>' +
            '<td>' + new Date(s.lastSeen).toLocaleString() + '</td>' +
            '<td>' + num(s.calls) + '</td>' +
            '<td class="' + (s.errors?'error':'ok') + '">' + num(s.errors||0) + '</td>' +
            '<td style="font-size:.78rem;color:#4b5563">' + esc(tools) + '</td>' +
            '</tr>';
        }).join('')
      : '<tr><td colspan="6" class="empty">No sessions in the ' + label + ' — sessions are tracked via the Mcp-Session-Id header</td></tr>';

    $('recent').innerHTML = d.recent.length ? d.recent.map(e => {
      const args = e.args ? JSON.stringify(e.args, null, 0).slice(0, 200) : '';
      const t = new Date(e.ts).toLocaleString();
      const sid = e.session ? e.session.slice(0,8) + '…' : '—';
      return '<tr><td>' + t + '</td>' +
        '<td>' + esc(e.site||'—') + '</td>' +
        '<td class="session" title="' + esc(e.session) + '">' + esc(sid) + '</td>' +
        '<td class="tool">' + esc(e.tool) + '</td>' +
        '<td class="' + (e.status==='ok'?'ok':'error') + '">' + esc(e.status) + '</td>' +
        '<td>' + esc(e.ms||'') + '</td>' +
        '<td class="args">' + esc(args) + '</td></tr>';
    }).join('') : '<tr><td colspan="7" class="empty">No calls in the ' + label + '.</td></tr>';

    $('meta').textContent =
      'A month is 30 days and a year 365, counted back from now · Source: ' + d.source +
      (d.source==='memory' ? ' (' + num(d.buffered) + ' calls since the server started)' : '') +
      ' · MCP_LOG_FILE ' + (d.source==='file' ? 'enabled' : 'not set — history lost on restart');
    $('content').classList.remove('stale');
  } catch(e) {
    if (mine !== loads) return;
    $('content').classList.remove('stale');
    $('subtitle').textContent = 'Error loading data: ' + e.message;
  }
}

function tick() {
  countdown--;
  $('countdown').textContent = 'refreshing in ' + countdown + 's';
  if (countdown <= 0) { countdown = 30; load(); }
}

drawControls();
load();
setInterval(tick, 1000);
</script>
</body>
</html>`;
}

// --- HTTP server ---
//
// Routes (site = null when the path names no site):
//   /mcp[/<site>]              MCP endpoint; bare /mcp serves DEFAULT_SITE
//   /mcp[/<site>]/usage        usage dashboard; bare /mcp/usage covers all sites
//   /mcp[/<site>]/usage/data   dashboard stats JSON; ?range=day|week|month|year|all (default
//                              week) and ?compare=0..5 earlier periods of that length
function matchRoute(pathname) {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.shift() !== "mcp") return null;
  let site = null;
  if (parts.length > 0 && parts[0] !== "usage") {
    site = SITES.get(parts.shift());
    if (!site) return null;
  }
  const view = parts.length === 0 ? "mcp" : parts.join("/");
  return ["mcp", "usage", "usage/data"].includes(view) ? { site, view } : null;
}

const server = http.createServer(async (req, res) => {
  try {
    const cors = corsHeaders(req);

    // CORS preflight — always answer, regardless of Origin allowlist. The
    // browser uses the response headers to decide whether to send the real
    // request; the real request still goes through originAllowed.
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      return res.end();
    }

    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    const route = matchRoute(url.pathname);
    if (!route) return send(res, 404, { error: "Not Found" }, cors);

    // Dashboard routes (GET only, no CORS restriction needed — read-only)
    if (route.view === "usage" && req.method === "GET") {
      const html = dashboardHtml(route.site);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": Buffer.byteLength(html),
        ...cors,
      });
      return res.end(html);
    }

    if (route.view === "usage/data" && req.method === "GET") {
      const range = url.searchParams.get("range") || DEFAULT_USAGE_RANGE;
      if (!Object.hasOwn(USAGE_RANGES, range)) {
        return send(res, 400, { error: `range must be one of: ${Object.keys(USAGE_RANGES).join(", ")}` }, cors);
      }
      const compare = Number(url.searchParams.get("compare") ?? 0);
      if (!Number.isInteger(compare) || compare < 0 || compare > MAX_COMPARE) {
        return send(res, 400, { error: `compare must be a whole number from 0 to ${MAX_COMPARE}` }, cors);
      }
      const stats = usageStats(route.site, range, compare);
      const body = JSON.stringify(stats);
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(body),
        "Cache-Control": "no-store",
        ...cors,
      });
      return res.end(body);
    }

    if (route.view !== "mcp") return send(res, 404, { error: "Not Found" }, cors);
    const site = route.site || DEFAULT_SITE;

    // Block state-changing or session-handshake requests from disallowed
    // origins. The preflight is already answered above; this guards the
    // actual MCP traffic against DNS-rebinding / cross-origin abuse.
    if (!originAllowed(req)) return send(res, 403, null, cors);

    // GET /mcp
    //   - If the client asks for an SSE stream (Accept: text/event-stream),
    //     the MCP Streamable HTTP spec requires 405 when the server doesn't
    //     offer one. We don't, so return 405.
    //   - Otherwise, serve a human-friendly discovery document so that
    //     browsers / curl visits to the URL return something useful.
    if (req.method === "GET") {
      const accept = String(req.headers.accept || "");
      if (accept.includes("text/event-stream")) {
        return send(res, 405, { error: "Method Not Allowed" }, {
          ...cors,
          Allow: "POST, OPTIONS",
        });
      }
      return send(res, 200, getServerDiscoveryDoc(site), {
        ...cors,
        "Cache-Control": "no-store",
      });
    }

    if (req.method !== "POST") return send(res, 405, { error: "Method Not Allowed" }, cors);

    const msg = await readJson(req);

    // Session management: assign on initialize, validate on subsequent calls.
    let sessionId = req.headers["mcp-session-id"] || req.headers["x-mcp-session"] || null;
    if (msg?.method === "initialize") {
      pruneOldSessions();
      sessionId = randomUUID();
      activeSessions.set(sessionId, { site: site.id, created: new Date().toISOString(), lastSeen: new Date().toISOString() });
      log({ event: "session_start", site: site.id, session: sessionId });
    } else {
      sessionId = getOrCreateSession(sessionId, site);
      if (sessionId) activeSessions.get(sessionId).lastSeen = new Date().toISOString();
    }

    const sessionHeaders = {
      ...cors,
      ...(sessionId ? { [SESSION_HEADER]: sessionId } : {}),
    };
    const reply = await handleJsonRpc(msg, site, sessionId);

    if (reply === null) return send(res, 202, null, sessionHeaders);   // notification → no body
    return send(res, 200, reply, sessionHeaders);
  } catch (e) {
    return send(res, 400, jsonRpcError(null, -32700, "Parse error", String(e?.message || e)), corsHeaders(req));
  }
});

// --- Transport selection ---
// stdio: --stdio CLI flag or MCP_STDIO=1 env var. Reads newline-delimited
// JSON-RPC from stdin, writes responses to stdout. Used by Claude Desktop
// and Claude Code to launch the server as a child process.
const USE_STDIO = process.argv.includes("--stdio") || process.env.MCP_STDIO === "1";

if (USE_STDIO) {
  runStdio();
} else {
  if (LOG_FILE) replayLogFile();
  server.listen(PORT, HOST, () => {
    console.error(`Gramene MCP server listening on http://${HOST}:${PORT}/mcp`);
    for (const s of SITES.values()) {
      console.error(`  /mcp/${s.id} → ${s.apiBase}${s === DEFAULT_SITE ? "  (also /mcp)" : ""}`);
    }
  });
}

// Graceful shutdown
function shutdown() {
  console.error("Shutting down…");
  if (!USE_STDIO) server.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// --- stdio transport ---
//
// One JSON-RPC message per line, both directions. Anything written to stdout
// that isn't a response will corrupt the stream — all logging goes to stderr.
// Serves one site: `--site <id>` picks it, otherwise DEFAULT_SITE.
function runStdio() {
  const i = process.argv.indexOf("--site");
  const site = i >= 0 ? SITES.get(process.argv[i + 1]) : DEFAULT_SITE;
  if (!site) {
    console.error(`Unknown --site "${process.argv[i + 1]}". Configured: ${[...SITES.keys()].join(", ")}`);
    process.exit(1);
  }
  console.error(`Gramene MCP server on stdio. Site ${site.id} backed by ${site.apiBase}`);
  process.stdin.setEncoding("utf8");

  // stdio is single-session — synthesise a stable id for log correlation.
  const sessionId = randomUUID();
  activeSessions.set(sessionId, {
    site: site.id,
    created: new Date().toISOString(),
    lastSeen: new Date().toISOString(),
  });

  let buf = "";
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      handleStdioLine(line, site, sessionId);
    }
  });

  process.stdin.on("end", () => process.exit(0));
}

async function handleStdioLine(line, site, sessionId) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch (e) {
    const err = jsonRpcError(null, -32700, "Parse error", String(e?.message || e));
    process.stdout.write(JSON.stringify(err) + "\n");
    return;
  }
  try {
    const reply = await handleJsonRpc(msg, site, sessionId);
    if (reply !== null) process.stdout.write(JSON.stringify(reply) + "\n");
    // null reply = notification; nothing to send.
    if (sessionId) activeSessions.get(sessionId).lastSeen = new Date().toISOString();
  } catch (e) {
    const err = jsonRpcError(msg?.id ?? null, -32603, "Internal error", String(e?.message || e));
    process.stdout.write(JSON.stringify(err) + "\n");
  }
}
