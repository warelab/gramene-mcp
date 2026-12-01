/**
 * Integration tests for the gramene-mcp server.
 *
 * Usage:
 *   npm start              (in one terminal)
 *   npm test               (in another)
 *
 * Override the server URL:
 *   MCP_URL=http://127.0.0.1:8787/mcp npm test
 *
 * The tests assume the server is configured to talk to data.gramene.org/v69
 * (the default). Some assertions reference identifiers known to be present in
 * that release.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

const BASE = process.env.MCP_URL || "http://127.0.0.1:8787/mcp";

// Identifiers known to exist in the data.gramene.org/v69 release.
const REAL = {
  geneTree:  "EPlGT00940000164729",
  geneId:    "SORBI_3006G095600",
  graphFrom: "compara_neighbors_10",
  graphTo:   "compara_idx_multi",
};

let nextId = 1;

async function rpc(method, params = {}) {
  const id = nextId++;
  const res = await fetch(BASE, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  assert.equal(res.status, 200, `HTTP ${res.status} for ${method}`);
  const body = await res.json();
  assert.equal(body.jsonrpc, "2.0");
  assert.equal(body.id, id);
  return body;
}

function toolResult(body) {
  assert.ok(!body.error, `RPC error: ${JSON.stringify(body.error)}`);
  const text = body.result?.content?.[0]?.text;
  assert.ok(text, "Expected text content in result");
  return JSON.parse(text);
}

// ─── Protocol ────────────────────────────────────────────────────────

describe("MCP protocol", () => {
  it("initialize", async () => {
    const res = await rpc("initialize");
    assert.ok(!res.error);
    // Server picks the first supported protocol version on initialize.
    assert.ok(res.result.protocolVersion, "Expected protocolVersion in initialize result");
    assert.equal(res.result.serverInfo.name, "gramene-mcp");
    assert.equal(typeof res.result.instructions, "string", "Expected site instructions");
    // Capabilities advertise both tools and prompts.
    assert.ok(res.result.capabilities?.tools, "Expected tools capability");
    assert.ok(res.result.capabilities?.prompts, "Expected prompts capability");
  });

  it("ping", async () => {
    const res = await rpc("ping");
    assert.ok(!res.error);
  });

  it("tools/list returns all tools", async () => {
    const res = await rpc("tools/list");
    const names = res.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "blast_search",
      "expand_gene_set",
      "expression_for_genes",
      "gene_search",
      "gene_sequence",
      "gene_tree_view",
      "genes_in_region",
      "kb_relations",
      "lof_variants_for_gene",
      "mongo_find",
      "mongo_list_collections",
      "mongo_lookup_by_ids",
      "pubmed_for_genes",
      "resolve_gene_ids",
      "saved_searches",
      "solr_graph",
      "solr_search",
      "solr_search_bool",
      "solr_suggest",
      "synteny_blocks",
      "variant_genes",
      "vep_for_gene",
    ]);
  });

  it("unknown method → -32601 error", async () => {
    const res = await rpc("bogus/method");
    assert.ok(res.error);
    assert.equal(res.error.code, -32601);
  });

  it("unknown tool → -32601 error", async () => {
    const res = await rpc("tools/call", { name: "nonexistent", arguments: {} });
    assert.ok(res.error);
    assert.equal(res.error.code, -32601);
  });
});

// ─── MCP App: gene_tree_view + ui:// resource ────────────────────────
// These need ui/tbrowse.html (npm run build:ui); it is committed, so a fresh
// checkout has it.

describe("gene_tree_view MCP App", () => {
  const UI_URI = "ui://gramene-mcp/tbrowse.html";
  const UI_MIME = "text/html;profile=mcp-app";

  it("initialize advertises resources", async () => {
    const res = await rpc("initialize");
    assert.ok(res.result.capabilities?.resources, "Expected resources capability");
  });

  it("the tool links to the UI resource", async () => {
    const res = await rpc("tools/list");
    const tool = res.result.tools.find((t) => t.name === "gene_tree_view");
    assert.equal(tool?._meta?.ui?.resourceUri, UI_URI);
  });

  it("resources/list names the page", async () => {
    const res = await rpc("resources/list");
    const entry = res.result.resources.find((r) => r.uri === UI_URI);
    assert.ok(entry, "Expected the tbrowse page in resources/list");
    assert.equal(entry.mimeType, UI_MIME);
  });

  it("resources/read returns self-contained HTML and opens only the API origin", async () => {
    const res = await rpc("resources/read", { uri: UI_URI });
    const [item] = res.result.contents;
    assert.equal(item.uri, UI_URI);
    assert.equal(item.mimeType, UI_MIME);
    assert.match(item.text, /^<!doctype html>/i);
    // Everything is inlined: no script or stylesheet may point off-page.
    assert.doesNotMatch(item.text, /<script[^>]+src=/i);
    assert.doesNotMatch(item.text, /<link[^>]+rel="stylesheet"/i);
    const domains = item._meta?.ui?.csp?.connectDomains;
    assert.ok(Array.isArray(domains) && domains.length === 1, "Expected one connect domain");
    assert.match(domains[0], /^https?:\/\/[^/]+$/);
  });

  it("resources/read of an unknown uri → -32002", async () => {
    const res = await rpc("resources/read", { uri: "ui://gramene-mcp/nope.html" });
    assert.equal(res.error?.code, -32002);
  });

  it("gene_id resolves to its tree, as text and structuredContent", async () => {
    const res = await rpc("tools/call", { name: "gene_tree_view", arguments: { gene_id: REAL.geneId } });
    const data = toolResult(res);
    assert.equal(data.geneId, REAL.geneId);
    assert.equal(data.treeId, REAL.geneTree);
    assert.match(data.apiBase, /^https?:\/\//);
    assert.ok(data.geneCount > 1, "Expected the tree to hold several genes");
    assert.deepEqual(res.result.structuredContent, data);
  });

  it("tree_id alone works", async () => {
    const res = await rpc("tools/call", { name: "gene_tree_view", arguments: { tree_id: REAL.geneTree } });
    const data = toolResult(res);
    assert.equal(data.treeId, REAL.geneTree);
    assert.equal(data.geneId, undefined);
  });

  it("no arguments → tool error", async () => {
    const res = await rpc("tools/call", { name: "gene_tree_view", arguments: {} });
    assert.ok(res.error, "Expected an error without gene_id or tree_id");
  });
});

// ─── Facets, stats and suggestions that the API only half-forwards ───
// The Gramene API passes facet.field, json.facet and stats.field to Solr and
// drops the rest, so the server rewrites facet options into those three.

describe("facet and stats translation", () => {
  it("flat facet honours limit:-1 and mincount", async () => {
    const all = toolResult(await rpc("tools/call", { name: "solr_search", arguments: {
      q: "*:*", rows: 0, facet: { field: "system_name", limit: -1, mincount: 1 } } }));
    const flat = all.facet_counts.facet_fields.system_name;
    assert.ok(flat.length / 2 > 100, `Expected more than Solr's default 100 values, got ${flat.length / 2}`);
    assert.ok(flat.every((v, i) => i % 2 === 0 || v > 0), "mincount:1 must drop zero counts");
  });

  it("pivot facet returns facet_pivot", async () => {
    const res = toolResult(await rpc("tools/call", { name: "solr_search", arguments: {
      q: `gene_tree:${REAL.geneTree}`, rows: 0, facet: { pivot: "gene_tree,system_name" } } }));
    const [top] = res.facet_counts.facet_pivot["gene_tree,system_name"];
    assert.equal(top.field, "gene_tree");
    assert.equal(top.value, REAL.geneTree);
    assert.ok(top.pivot.length > 1 && top.pivot[0].field === "system_name");
  });

  it("range facet returns facet_ranges", async () => {
    const res = toolResult(await rpc("tools/call", { name: "solr_search", arguments: {
      q: `gene_tree:${REAL.geneTree}`, rows: 0,
      facet: { range: { field: "start", start: 0, end: 100000000, gap: 50000000, other: "after" } } } }));
    const r = res.facet_counts.facet_ranges.start;
    assert.deepEqual(r.counts.filter((_, i) => i % 2 === 0), [0, 50000000]);
    assert.equal(typeof r.after, "number");
  });

  it("stats percentiles come back with the default statistics", async () => {
    const res = toolResult(await rpc("tools/call", { name: "solr_search", arguments: {
      q: `gene_tree:${REAL.geneTree}`, rows: 0, stats: { field: "start", percentiles: "25,50,75" } } }));
    const st = res.stats.stats_fields.start;
    assert.equal(st.percentiles.length, 6);
    assert.equal(typeof st.mean, "number");
  });

  it("a top-level OR in q finds both genes", async () => {
    const ids = [REAL.geneId, "AT1G17420"];
    for (const q of [`id:${ids[0]} OR id:${ids[1]}`, `id:(${ids[0]} OR ${ids[1]})`]) {
      const res = toolResult(await rpc("tools/call", { name: "solr_search", arguments: { q, fl: "id", rows: 5 } }));
      assert.deepEqual(res.response.docs.map((d) => d.id).sort(), [...ids].sort(), q);
    }
  });

  it("expand_gene_set accepts several seeds and counts them in the result", async () => {
    const one = toolResult(await rpc("tools/call", { name: "expand_gene_set", arguments: {
      gene_ids: [REAL.geneId], mode: "orthologs", rows: 0 } }));
    const two = toolResult(await rpc("tools/call", { name: "expand_gene_set", arguments: {
      gene_ids: [REAL.geneId, "AT5G10140"], mode: "orthologs", rows: 0 } }));
    assert.ok(one.n_genes > 1, "Expected orthologs for one seed");
    assert.ok(two.n_genes > one.n_genes, "A second seed from another family must add genes");
    const off = toolResult(await rpc("tools/call", { name: "expand_gene_set", arguments: {
      gene_ids: [REAL.geneId], mode: "orthologs", rows: 0, facet_by_genome: false } }));
    assert.equal(off.n_genomes, undefined);
    assert.equal(off.n_genes, one.n_genes);
  });

  it("expand_gene_set lists every genome, zeros included", async () => {
    const res = toolResult(await rpc("tools/call", { name: "expand_gene_set", arguments: {
      gene_ids: [REAL.geneId], mode: "orthologs", rows: 0 } }));
    assert.ok(res.by_genome.length > 100, `Expected every genome, got ${res.by_genome.length}`);
    assert.equal(res.n_genomes, res.by_genome.filter((g) => g.n_genes > 0).length);
  });

  it("solr_suggest replaces long genome lists with a summary", async () => {
    const slim = toolResult(await rpc("tools/call", { name: "solr_suggest", arguments: { term: "lipoxygenase" } }));
    const docs = slim.grouped.category.groups.flatMap((g) => g.doclist.docs);
    assert.ok(docs.every((d) => !Array.isArray(d.taxon_id) || d.taxon_id.length <= 8));
    assert.ok(docs.some((d) => d.n_genomes > 8 && d.top_genomes.length === 5));
    const full = toolResult(await rpc("tools/call", { name: "solr_suggest", arguments: { term: "lipoxygenase", include_taxa: true } }));
    assert.ok(full.grouped.category.groups.flatMap((g) => g.doclist.docs).some((d) => d.taxon_id?.length > 8));
  });
});

// ─── HTTP edge cases ─────────────────────────────────────────────────

describe("HTTP edge cases", () => {
  it("GET /mcp → discovery document", async () => {
    const res = await fetch(BASE, { method: "GET" });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") || "", /application\/json/);
    const doc = await res.json();
    assert.equal(doc.status, "ok");
    assert.equal(doc.server?.name, "gramene-mcp");
    assert.ok(doc.server?.version, "Expected server.version");
    assert.equal(doc.server?.transport, "http");
    assert.ok(Array.isArray(doc.protocolVersions) && doc.protocolVersions.length > 0,
      "Expected at least one supported protocolVersion");
    assert.equal(typeof doc.capabilities?.tools, "boolean");
    assert.equal(typeof doc.capabilities?.prompts, "boolean");
    assert.equal(doc.auth?.mode, "none");
  });

  it("POST /wrong-path → 404", async () => {
    // 405 ("Method Not Allowed") implies the resource exists but doesn't accept
    // the method. An unknown path correctly returns 404 ("Not Found").
    const url = BASE.replace("/mcp", "/wrong");
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(res.status, 404);
  });

  it("unknown site → 404", async () => {
    const res = await fetch(new URL("/mcp/no_such_site", BASE), { method: "GET" });
    assert.equal(res.status, 404);
  });

  it("empty body → 400", async () => {
    const res = await fetch(BASE, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "",
    });
    assert.equal(res.status, 400);
  });
});

// ─── Multi-site routing ──────────────────────────────────────────────

describe("Multi-site routing", () => {
  async function discovery() {
    const res = await fetch(new URL("/mcp", BASE), { method: "GET" });
    assert.equal(res.status, 200);
    return res.json();
  }

  it("discovery document lists every configured site", async () => {
    const doc = await discovery();
    assert.ok(Array.isArray(doc.sites) && doc.sites.length > 0, "Expected sites[]");
    for (const s of doc.sites) {
      assert.ok(s.id && s.apiBase, "site needs id and apiBase");
      assert.equal(s.mcp, `/mcp/${s.id}`);
    }
    // Bare /mcp is an alias for the first site.
    assert.equal(doc.site.id, doc.sites[0].id);
  });

  it("each site endpoint answers initialize and reports itself", async () => {
    const doc = await discovery();
    for (const s of doc.sites) {
      const url = new URL(s.mcp, BASE);
      const init = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      assert.equal(init.status, 200, `initialize on ${s.mcp}`);
      assert.ok(init.headers.get("mcp-session-id"), `session id from ${s.mcp}`);
      const { result } = await init.json();
      assert.ok(result.instructions.includes(`"${s.id}"`), `instructions should name ${s.id}`);
      assert.ok(result.instructions.includes(s.apiBase), `instructions should name ${s.apiBase}`);
      if (s.description) assert.ok(result.instructions.includes(s.description), "instructions should include description");
      const siteDoc = await fetch(url).then((r) => r.json());
      assert.equal(siteDoc.site.id, s.id);
      assert.equal(siteDoc.site.apiBase, s.apiBase);
    }
  });

  it("a session from one site is not honored on another", async (t) => {
    const doc = await discovery();
    if (doc.sites.length < 2) return t.skip("needs at least two configured sites");
    const [a, b] = doc.sites.map((s) => new URL(s.mcp, BASE));
    const init = await fetch(a, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    const sid = init.headers.get("mcp-session-id");
    const res = await fetch(b, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Mcp-Session-Id": sid },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("mcp-session-id"), null);
  });
});

// ─── kb_relations ────────────────────────────────────────────────────

describe("kb_relations", () => {
  it("returns relationship metadata with expected structure", async () => {
    const res = await rpc("tools/call", { name: "kb_relations", arguments: {} });
    const data = toolResult(res);
    // search-index side
    assert.ok(data.search_index?.genes?.fields?.taxonomy__ancestors, "Expected taxonomy__ancestors field");
    assert.ok(data.search_index?.genes?.fields?.compara_idx_multi,   "Expected compara_idx_multi field");
    assert.ok(data.search_index?.genes?.fields?.["compara_neighbors_*"], "Expected compara_neighbors_* dynamic field");
    assert.ok(data.search_index?.genes?.fields?.gene_tree,           "Expected gene_tree field");
    // collections side
    assert.ok(data.collections?.taxonomy, "Expected taxonomy collection metadata");
  });
});

// ─── MongoDB tools ───────────────────────────────────────────────────

describe("mongo_list_collections", () => {
  it("returns the fixed set of API-served collections", async () => {
    const res = await rpc("tools/call", {
      name: "mongo_list_collections",
      arguments: { nameOnly: true },
    });
    const data = toolResult(res);
    assert.ok(data.count > 0, "Expected at least one collection");
    assert.ok(Array.isArray(data.collections), "Expected collections array");
    const names = data.collections.map((c) => c.name);
    assert.ok(names.includes("taxonomy"), "Expected taxonomy collection in list");
    assert.ok(names.includes("genes"),    "Expected genes collection in list");
  });
});

describe("mongo_find", () => {
  it("returns documents with expected shape from taxonomy", async () => {
    const res = await rpc("tools/call", {
      name: "mongo_find",
      arguments: { collection: "taxonomy", limit: 3 },
    });
    const data = toolResult(res);
    assert.ok(data.count > 0, "Expected taxonomy documents");
    const doc = data.docs[0];
    assert.ok("_id" in doc, "Expected _id field");
    assert.ok("name" in doc, "Expected name field");
  });

  it("filter by known NCBI taxonomy ID returns the right species", async () => {
    // 3702 = Arabidopsis thaliana in NCBI taxonomy — present in any Gramene dataset
    const res = await rpc("tools/call", {
      name: "mongo_find",
      arguments: { collection: "taxonomy", filter: { _id: 3702 } },
    });
    const data = toolResult(res);
    assert.equal(data.count, 1);
    assert.match(data.docs[0].name, /arabidopsis/i);
  });

  it("$in filter on _id batches multiple IDs", async () => {
    const res = await rpc("tools/call", {
      name: "mongo_find",
      arguments: { collection: "taxonomy", filter: { _id: { $in: [3702, 4577] } } },
    });
    const data = toolResult(res);
    assert.equal(data.count, 2);
    const names = data.docs.map((d) => d.name.toLowerCase()).join("|");
    assert.match(names, /arabidopsis/);
    assert.match(names, /zea/);
  });

  it("projection (inclusion) limits returned fields", async () => {
    // The API's `fl` always omits _id when an inclusion list is set.
    const res = await rpc("tools/call", {
      name: "mongo_find",
      arguments: { collection: "taxonomy", limit: 1, projection: { name: 1 } },
    });
    const data = toolResult(res);
    const doc = data.docs[0];
    assert.ok("name" in doc, "Expected name field");
    assert.ok(!("_id" in doc), "Expected _id to be excluded by the API's fl behavior");
  });

  it("rejects $where operator", async () => {
    const res = await rpc("tools/call", {
      name: "mongo_find",
      arguments: { collection: "taxonomy", filter: { $where: "true" } },
    });
    const isError = res.error
      || res.result?.content?.[0]?.text?.includes("not supported");
    assert.ok(isError, "Expected $where to be rejected");
  });

  it("rejects $gt/$lt operators that the public API can't express", async () => {
    const res = await rpc("tools/call", {
      name: "mongo_find",
      arguments: { collection: "taxonomy", filter: { _id: { $gt: 3000 } } },
    });
    const isError = res.error
      || res.result?.content?.[0]?.text?.includes("not supported");
    assert.ok(isError, "Expected $gt to be rejected");
  });
});

describe("mongo_lookup_by_ids", () => {
  it("fetches known taxonomy entries by numeric _id", async () => {
    // 3702 = A. thaliana, 4577 = Zea mays — real NCBI IDs present in Gramene
    const res = await rpc("tools/call", {
      name: "mongo_lookup_by_ids",
      arguments: { collection: "taxonomy", ids: [3702, 4577] },
    });
    const data = toolResult(res);
    assert.equal(data.count, 2, "Expected both IDs to be found");
    const names = data.docs.map((d) => d.name);
    assert.ok(names.some((n) => /arabidopsis/i.test(n)), "Expected Arabidopsis");
    assert.ok(names.some((n) => /zea/i.test(n)), "Expected Zea mays");
  });

  it("returns empty for non-existent IDs", async () => {
    const res = await rpc("tools/call", {
      name: "mongo_lookup_by_ids",
      arguments: { collection: "taxonomy", ids: [999999999] },
    });
    const data = toolResult(res);
    assert.equal(data.count, 0);
  });
});

// ─── Solr tools ──────────────────────────────────────────────────────

describe("solr_search", () => {
  it("returns a valid Solr response envelope", async () => {
    const res = await rpc("tools/call", {
      name: "solr_search",
      arguments: { q: "*:*", rows: 3, fl: "id" },
    });
    const data = toolResult(res);
    assert.ok(data.responseHeader?.status === 0, "Expected Solr status 0");
    assert.ok(typeof data.response?.numFound === "number", "Expected numFound");
    assert.ok(data.response.numFound > 0, "Expected genes in index");
    assert.ok(Array.isArray(data.response.docs), "Expected docs array");
  });

  it("fq reduces result count compared to unfiltered", async () => {
    const [all, filtered] = await Promise.all([
      rpc("tools/call", { name: "solr_search", arguments: { q: "*:*", rows: 0 } }),
      rpc("tools/call", { name: "solr_search", arguments: { q: "*:*", rows: 0, fq: ["taxonomy__ancestors:3702"] } }),
    ]);
    const total    = toolResult(all).response.numFound;
    const athaliana = toolResult(filtered).response.numFound;
    assert.ok(total > 0,           "Expected genes in index");
    assert.ok(athaliana > 0,       "Expected Arabidopsis genes");
    assert.ok(athaliana < total,   "Filter should reduce result count");
  });

  it("missing q → tool error", async () => {
    const res = await rpc("tools/call", {
      name: "solr_search",
      arguments: { rows: 5 },
    });
    assert.ok(res.error, "Expected error when q is missing");
  });
});

describe("solr_suggest", () => {
  it("finds suggestions for a gene-family name using the term parameter", async () => {
    const res = await rpc("tools/call", {
      name: "solr_suggest",
      arguments: { term: "lipoxygenase", rows: 5 },
    });
    const data = toolResult(res);
    assert.ok(data.responseHeader?.status === 0, "Expected Solr status 0");
    // Response is the grouped envelope: grouped.category.{matches, groups[]}.
    assert.ok(data.grouped?.category, "Expected grouped.category envelope");
    assert.ok(data.grouped.category.matches > 0, "Expected matches > 0 for 'lipoxygenase'");
    const firstDoc = data.grouped.category.groups[0]?.doclist?.docs?.[0];
    assert.ok(firstDoc, "Expected at least one suggestion doc");
    assert.ok(firstDoc.fq_field, "Expected fq_field on suggestion doc");
    assert.ok(firstDoc.fq_value !== undefined, "Expected fq_value on suggestion doc");
  });

  it("raw q parameter is accepted as fallback (field-qualified query)", async () => {
    const res = await rpc("tools/call", {
      name: "solr_suggest",
      arguments: { q: 'name:"Sorghum bicolor"', rows: 3 },
    });
    const data = toolResult(res);
    assert.ok(data.responseHeader?.status === 0, "Expected Solr status 0");
  });

  it("missing both term and q → tool error", async () => {
    const res = await rpc("tools/call", {
      name: "solr_suggest",
      arguments: { rows: 5 },
    });
    assert.ok(res.error, "Expected error when neither term nor q is provided");
  });
});

describe("solr_search_bool", () => {
  it("with no filter returns all genes", async () => {
    const res = await rpc("tools/call", {
      name: "solr_search_bool",
      arguments: { rows: 0 },
    });
    const data = toolResult(res);
    assert.ok(data.response.numFound > 0, "Expected results with no filter");
  });

  it("single term filter works", async () => {
    const res = await rpc("tools/call", {
      name: "solr_search_bool",
      arguments: {
        filter: { term: { field: "taxonomy__ancestors", value: 3702 } },
        rows: 0,
      },
    });
    const data = toolResult(res);
    assert.ok(data.response.numFound > 0, "Expected Arabidopsis genes");
  });

  it("AND filter is more restrictive than either term alone", async () => {
    const [r1, r2, rAnd] = await Promise.all([
      rpc("tools/call", { name: "solr_search_bool", arguments: { filter: { term: { field: "taxonomy__ancestors", value: 3702 } }, rows: 0 } }),
      rpc("tools/call", { name: "solr_search_bool", arguments: { filter: { term: { field: "GO__ancestors", value: 5488 } }, rows: 0 } }),
      rpc("tools/call", { name: "solr_search_bool", arguments: {
        filter: { op: "AND", args: [
          { term: { field: "taxonomy__ancestors", value: 3702 } },
          { term: { field: "GO__ancestors", value: 5488 } },
        ]},
        rows: 0,
      }}),
    ]);
    const n1   = toolResult(r1).response.numFound;
    const n2   = toolResult(r2).response.numFound;
    const nAnd = toolResult(rAnd).response.numFound;
    assert.ok(nAnd <= n1, "AND result should be <= first term alone");
    assert.ok(nAnd <= n2, "AND result should be <= second term alone");
  });
});

// ─── solr_graph ──────────────────────────────────────────────────────

describe("solr_graph", () => {
  it("returns a valid Solr response envelope", async () => {
    const res = await rpc("tools/call", {
      name: "solr_graph",
      arguments: {
        from: REAL.graphFrom,
        to:   REAL.graphTo,
        seed_q: `gene_tree:${REAL.geneTree}`,
        maxDepth: 1,
        rows: 5,
        fl: "id",
      },
    });
    const data = toolResult(res);
    assert.ok(data.responseHeader?.status === 0, "Expected Solr status 0");
    assert.ok(typeof data.response?.numFound === "number", "Expected numFound");
  });

  it("finds genomic neighbors of a gene tree", async () => {
    const res = await rpc("tools/call", {
      name: "solr_graph",
      arguments: {
        from: REAL.graphFrom,
        to:   REAL.graphTo,
        seed_q: `gene_tree:${REAL.geneTree}`,
        maxDepth: 1,
        rows: 50,
        fl: "id,gene_id",
      },
    });
    const data = toolResult(res);
    assert.ok(data.response.numFound > 0, "Expected neighbor genes");
    assert.ok(Array.isArray(data.response.docs), "Expected docs array");
  });

  // The public API's default /search parser does not always honor `id:` seeds
  // inside a {!graph} local-params clause — fielded queries on single ids are
  // tokenised differently than in raw Solr. The graph-by-gene_tree path
  // (tested above) is the reliable shape on this backend.

  it("missing required fields → tool error", async () => {
    const res = await rpc("tools/call", {
      name: "solr_graph",
      arguments: { from: REAL.graphFrom }, // missing 'to' and 'seed_q'
    });
    assert.ok(res.error, "Expected RPC error for missing required fields");
    assert.ok(res.error.message.includes("requires"), `Got: ${res.error.message}`);
  });
});

// ─── genes_in_region ─────────────────────────────────────────────────

describe("genes_in_region", () => {
  // msd2 (SORBI_3006G095600) is on chr 6, ~46.57 Mb of sorghum BTx623 v3.
  const MSD2_REGION = { region: "6", start: 46500000, end: 46650000, map: "GCA_000003195.3" };

  it("returns a valid Solr response envelope", async () => {
    const res = await rpc("tools/call", {
      name: "genes_in_region",
      arguments: { ...MSD2_REGION, fl: "id,name,start,end", rows: 5 },
    });
    const data = toolResult(res);
    assert.ok(data.responseHeader?.status === 0, "Expected Solr status 0");
    assert.ok(typeof data.response?.numFound === "number", "Expected numFound");
    assert.ok(Array.isArray(data.response.docs), "Expected docs array");
  });

  it("finds the known msd2 gene within its own region", async () => {
    const res = await rpc("tools/call", {
      name: "genes_in_region",
      arguments: { ...MSD2_REGION, fl: "id", rows: 100 },
    });
    const data = toolResult(res);
    const ids = data.response.docs.map((d) => d.id);
    assert.ok(ids.includes(REAL.geneId), `Expected ${REAL.geneId} in region results`);
  });

  it("returns only genes on the named assembly", async () => {
    const res = await rpc("tools/call", {
      name: "genes_in_region",
      arguments: { ...MSD2_REGION, fl: "id,map", rows: 100 },
    });
    const docs = toolResult(res).response.docs;
    assert.ok(docs.length > 0, "Expected genes in the interval");
    assert.ok(docs.every((d) => d.map === MSD2_REGION.map), "Every gene must be on the requested map");
  });

  it("returns empty for a non-existent region", async () => {
    const res = await rpc("tools/call", {
      name: "genes_in_region",
      arguments: { region: "99", start: 1, end: 1000, map: MSD2_REGION.map },
    });
    const data = toolResult(res);
    assert.equal(data.response.numFound, 0);
  });

  it("missing map → tool error that says how to find one", async () => {
    const res = await rpc("tools/call", {
      name: "genes_in_region",
      arguments: { region: "6", start: 46500000, end: 46650000 },
    });
    assert.match(res.error?.message || "", /requires 'map'/);
  });

  it("missing required fields → tool error", async () => {
    const res = await rpc("tools/call", {
      name: "genes_in_region",
      arguments: { region: "6" }, // missing start and end
    });
    assert.ok(res.error, "Expected error for missing start/end");
  });
});

// ─── expression_for_genes ────────────────────────────────────────────

describe("expression_for_genes", () => {
  it("returns expression data for a known sorghum gene", async () => {
    const res = await rpc("tools/call", {
      name: "expression_for_genes",
      arguments: { detail: "full", gene_ids: [REAL.geneId] },
    });
    const data = toolResult(res);
    assert.equal(data.gene_count, 1, "Expected gene_count to reflect requested gene_ids");
    assert.ok(typeof data.experiment_count === "number", "Expected experiment_count");
    const gene = data.genes?.[REAL.geneId];
    assert.ok(gene, `Expected entry for ${REAL.geneId}`);
    assert.ok(Array.isArray(gene.baseline),               "Expected baseline array");
    assert.ok(Array.isArray(gene.differential),           "Expected differential array");
    assert.ok(Array.isArray(gene.experiments_with_data),  "Expected experiments_with_data array");
    assert.ok(gene.experiments_with_data.length > 0,      "Sorghum gene should have at least one expression experiment");
    assert.ok(gene.baseline.length + gene.differential.length > 0, "Sorghum gene should have expression rows");
  });

  it("baseline rows expose value, tissue, and factors", async () => {
    const res = await rpc("tools/call", {
      name: "expression_for_genes",
      arguments: { detail: "full", gene_ids: [REAL.geneId], experiment_type: "Baseline" },
    });
    const data = toolResult(res);
    const gene = data.genes?.[REAL.geneId];
    assert.ok(gene, "Expected gene data");
    assert.equal(gene.differential.length, 0, "Expected no differential entries under Baseline filter");
    assert.ok(gene.baseline.length > 0, "Expected at least one baseline row");
    const row = gene.baseline[0];
    assert.equal(typeof row.value, "number", "baseline value should be numeric");
    assert.ok(typeof row.experiment === "string" && row.experiment.startsWith("E-"), "experiment id should be reconstructed with dashes");
    assert.ok(/^g\d+$/.test(row.group), "group should be 'gN'");
    assert.ok("tissue" in row,  "row should expose tissue");
    assert.ok(Array.isArray(row.factors), "row should expose factors[]");
  });

  it("differential rows expose contrast structure with control + treatment factors", async () => {
    const res = await rpc("tools/call", {
      name: "expression_for_genes",
      arguments: { detail: "full", gene_ids: [REAL.geneId], experiment_type: "Differential" },
    });
    const data = toolResult(res);
    const gene = data.genes?.[REAL.geneId];
    assert.ok(gene, "Expected gene data");
    assert.equal(gene.baseline.length, 0, "Expected no baseline entries under Differential filter");
    if (gene.differential.length === 0) return; // nothing to assert if no DE rows
    const row = gene.differential[0];
    assert.ok(typeof row.l2fc === "number", "l2fc should be numeric");
    assert.ok(/^g\d+$/.test(row.control_group),   "control_group should be 'gN'");
    assert.ok(/^g\d+$/.test(row.treatment_group), "treatment_group should be 'gN'");
    assert.ok(Array.isArray(row.control_factors),   "control_factors should be an array");
    assert.ok(Array.isArray(row.treatment_factors), "treatment_factors should be an array");
    assert.ok(Array.isArray(row.contrast),          "contrast should be an array");
    assert.ok(Array.isArray(row.shared_factors),    "shared_factors should be an array");
    for (const c of row.contrast) {
      assert.ok("type" in c && "control" in c && "treatment" in c, "contrast entry should have type/control/treatment");
    }
  });

  it("taxon_id filter reduces experiment count", async () => {
    const [all, sorghum] = await Promise.all([
      rpc("tools/call", { name: "expression_for_genes", arguments: { detail: "full", detail: "full", gene_ids: [REAL.geneId] } }),
      rpc("tools/call", { name: "expression_for_genes", arguments: { detail: "full", detail: "full", gene_ids: [REAL.geneId], taxon_id: 4558 } }),
    ]);
    const nAll    = toolResult(all).experiment_count;
    const nSorghum = toolResult(sorghum).experiment_count;
    assert.ok(nAll > 0,          "Expected experiments without filter");
    assert.ok(nSorghum > 0,      "Expected sorghum experiments");
    assert.ok(nSorghum <= nAll,  "Taxon filter should not increase experiment count");
  });

  it("po_terms filter restricts to tissue-matched assays", async () => {
    // PO:0009001 (int_id 9001) = fruit/grain
    const [all, grain] = await Promise.all([
      rpc("tools/call", { name: "expression_for_genes", arguments: { detail: "full", detail: "full", gene_ids: [REAL.geneId], experiment_type: "Baseline" } }),
      rpc("tools/call", { name: "expression_for_genes", arguments: { detail: "full", detail: "full", gene_ids: [REAL.geneId], experiment_type: "Baseline", po_terms: [9001] } }),
    ]);
    const allBaseline   = toolResult(all).genes?.[REAL.geneId]?.baseline ?? [];
    const grainBaseline = toolResult(grain).genes?.[REAL.geneId]?.baseline ?? [];
    assert.ok(grainBaseline.length <= allBaseline.length, "PO filter should not increase baseline entries");
    const grainData = toolResult(grain);
    assert.ok(grainData.po_filter, "PO filter response should include po_filter metadata");
    assert.deepEqual(grainData.po_filter.requested, [9001]);
  });

  it("po ancestor fallback flips po_filter.expanded when only ancestors match", async () => {
    // PO:0005360 (aleurone layer) — too specific for direct assay annotations,
    // but its ancestors include endosperm (9089) which does match.
    const res = await rpc("tools/call", {
      name: "expression_for_genes",
      arguments: { detail: "full", gene_ids: [REAL.geneId], experiment_type: "Baseline", po_terms: [5360] },
    });
    const data = toolResult(res);
    assert.ok(data.po_filter, "Expected po_filter metadata");
    assert.deepEqual(data.po_filter.requested, [5360]);
    if ((data.genes[REAL.geneId]?.baseline?.length ?? 0) > 0) {
      assert.equal(data.po_filter.expanded, true, "Expected expanded:true when only ancestors matched");
      assert.ok(data.po_filter.ancestors_used.length > 0, "Expected ancestors_used to be non-empty");
    }
  });

  it("non-existent gene returns an empty entry, not a missing one", async () => {
    const res = await rpc("tools/call", {
      name: "expression_for_genes",
      arguments: { detail: "full", gene_ids: ["FAKE_GENE_DOES_NOT_EXIST_XYZ"] },
    });
    const data = toolResult(res);
    assert.equal(data.gene_count, 1, "gene_count counts requested ids, not Solr matches");
    const gene = data.genes["FAKE_GENE_DOES_NOT_EXIST_XYZ"];
    assert.ok(gene, "Expected an entry even for a non-existent gene");
    assert.equal(gene.baseline.length, 0);
    assert.equal(gene.differential.length, 0);
    assert.deepEqual(gene.experiments_with_data, []);
  });

  it("empty gene_ids → tool error", async () => {
    const res = await rpc("tools/call", {
      name: "expression_for_genes",
      arguments: { detail: "full", gene_ids: [] },
    });
    assert.ok(res.error || res.result?.isError, "Expected error for empty gene_ids");
  });
});

// ─── Facet counting ───────────────────────────────────────────────────

describe("solr_search — facets", () => {
  it("facet on system_name returns facet_counts", async () => {
    const res = await rpc("tools/call", {
      name: "solr_search",
      arguments: {
        q: `gene_tree:${REAL.geneTree}`,
        rows: 0,
        facet: { field: "system_name", mincount: 1, limit: -1 },
      },
    });
    const data = toolResult(res);
    const facetFields = data?.facet_counts?.facet_fields;
    assert.ok(facetFields, "Expected facet_counts.facet_fields in response");
    assert.ok(Array.isArray(facetFields.system_name), "Expected system_name facet array");
    assert.ok(facetFields.system_name.length > 0, "Expected at least one facet value");
  });

  it("facet counts alternate between label and count", async () => {
    // Solr returns facets as a flat [label, count, label, count, ...] array
    const res = await rpc("tools/call", {
      name: "solr_search",
      arguments: {
        q: `gene_tree:${REAL.geneTree}`,
        rows: 0,
        facet: { field: "system_name", mincount: 1, limit: -1 },
      },
    });
    const pairs = toolResult(res).facet_counts.facet_fields.system_name;
    // Even indices should be strings (genome names), odd indices should be numbers (counts)
    for (let i = 0; i < Math.min(pairs.length, 10); i++) {
      if (i % 2 === 0) assert.equal(typeof pairs[i], "string", `Expected string at index ${i}`);
      else             assert.equal(typeof pairs[i], "number", `Expected number at index ${i}`);
    }
  });

  it("rows:0 with facet returns no docs but has facet_counts", async () => {
    const res = await rpc("tools/call", {
      name: "solr_search",
      arguments: {
        q: `gene_tree:${REAL.geneTree}`,
        rows: 0,
        fl: "id",
        facet: { field: "system_name", mincount: 1, limit: 5 },
      },
    });
    const data = toolResult(res);
    assert.equal(data.response.docs.length, 0, "Expected 0 docs with rows:0");
    assert.ok(data.response.numFound > 0,    "Expected numFound > 0");
    assert.ok(data.facet_counts,             "Expected facet_counts present");
  });

  // Note: the public Gramene API doesn't honor facet.limit / facet.mincount /
  // facet.pivot / facet.range — only `facet.field` (and `json.facet` for nested
  // counts) pass through. The convenience options on the tool are no-ops here.

  it("PAV workflow — maps idList lookup returns the requested assembly", async () => {
    // The public API doesn't support filtering by boolean fields. Use idList
    // to fetch a known map document directly.
    const res = await rpc("tools/call", {
      name: "mongo_lookup_by_ids",
      arguments: { collection: "maps", ids: ["GCA_000003195.3"] },
    });
    const data = toolResult(res);
    assert.equal(data.count, 1, "Expected the requested map doc");
    assert.equal(data.docs[0]._id, "GCA_000003195.3");
    assert.equal(data.docs[0].system_name, "sorghum_bicolor");
  });
});

// Nested faceting via facet.pivot is not exposed by the public Gramene REST API.
// For nested counts, build a `json.facet` clause and pass it through solr_search.
// (No automated tests cover that here — verify by hand against your dataset.)


describe("expression_for_genes — summary mode", () => {
  it("detail:summary collapses rows by tissue and contrast", async () => {
    const data = toolResult(await rpc("tools/call", {
      name: "expression_for_genes", arguments: { gene_ids: [REAL.geneId], detail: "summary" } }));
    assert.equal(data.detail, "summary");
    const gene = data.genes[REAL.geneId];
    assert.equal(gene.baseline, undefined, "summary must not carry the row arrays");
    const tissues = gene.baseline_summary.by_tissue;
    assert.ok(tissues.length > 0, "Expected per-tissue rows");
    assert.ok(tissues.every((x, i) => i === 0 || tissues[i - 1].max >= x.max), "by_tissue must be sorted by max");
    assert.ok(tissues[0].max_in.experiment.startsWith("E-"));
    assert.ok(Array.isArray(tissues[0].max_in.factors), "max_in should carry the sample's factors");
    assert.ok(tissues.length <= 20);
    assert.equal(gene.baseline_summary.n_tissues, tissues.length + (gene.baseline_summary.tissues_not_listed ?? 0));
    assert.ok(gene.baseline_summary.n_rows >= tissues.reduce((n, x) => n + x.n_samples, 0));
    const d = gene.differential_summary;
    assert.equal(d.n_significant, d.n_up + d.n_down);
    assert.ok(d.top_significant.length <= 12);
  });

  it("detail:auto summarises a large result and stays small", async () => {
    const [auto, full] = await Promise.all([
      rpc("tools/call", { name: "expression_for_genes", arguments: { gene_ids: [REAL.geneId] } }),
      rpc("tools/call", { name: "expression_for_genes", arguments: { gene_ids: [REAL.geneId], detail: "full" } }),
    ]);
    const big = JSON.stringify(toolResult(full).genes).length > 25000;
    assert.equal(toolResult(auto).detail, big ? "summary" : "full");
    if (big) {
      assert.ok(auto.result.content[0].text.length < full.result.content[0].text.length / 2,
        "summary should be much smaller than the rows");
    }
  });

  it("rejects an unknown detail value", async () => {
    const res = await rpc("tools/call", {
      name: "expression_for_genes", arguments: { gene_ids: [REAL.geneId], detail: "everything" } });
    assert.ok(res.error, "Expected a tool error");
  });
});

// ─── vep_for_gene ─────────────────────────────────────────────────────

describe("vep_for_gene — tool registration", () => {
  it("vep_for_gene appears in tools/list", async () => {
    const res = await rpc("tools/list");
    const tools = res.result?.tools ?? [];
    const vepTool = tools.find((t) => t.name === "vep_for_gene");
    assert.ok(vepTool, "Expected vep_for_gene in tools/list");
    assert.ok(typeof vepTool.description === "string" && vepTool.description.length > 10,
      "Expected non-empty description");
  });

  it("vep_for_gene requires gene_ids param", async () => {
    const res = await rpc("tools/call", { name: "vep_for_gene", arguments: {} });
    // Should return an error (either tool-level or JSON-RPC)
    const hasError = res.error != null
      || res.result?.content?.[0]?.text?.includes("requires")
      || res.result?.isError === true;
    assert.ok(hasError, "Expected an error when gene_ids is missing");
  });
});

describe("vep_for_gene — shape", () => {
  it("returns the expected envelope for any queried gene", async () => {
    // VEP data presence is species-specific (sorghum, maize, several rice
    // genomes). The all-plants release on data.gramene.org may not carry VEP
    // annotations for any single gene in this dataset, so we only check the
    // structural envelope here. Run the test suite against a species-focused
    // stack to exercise the LOF assertions.
    const res = await rpc("tools/call", {
      name: "vep_for_gene",
      arguments: { gene_ids: [REAL.geneId] },
    });
    const data = toolResult(res);
    assert.ok(data, "Expected a result");
    assert.equal(data.gene_count, 1, "Expected gene_count to match request");
    const gene = data.genes[REAL.geneId];
    assert.ok(gene, `Expected entry for ${REAL.geneId}`);
    assert.ok(gene.summary, "Expected summary object");
    assert.ok(Array.isArray(gene.groups), "Expected groups array");
  });
});
describe("vep_for_gene — max_accessions", () => {
  it("max_accessions:0 keeps the counts and lists no accessions", async () => {
    const data = toolResult(await rpc("tools/call", {
      name: "vep_for_gene", arguments: { gene_ids: [REAL.geneId], max_accessions: 0 } }));
    for (const grp of data.genes[REAL.geneId].groups) {
      assert.equal(grp.accessions.length, 0);
      assert.ok(grp.count > 0);
      assert.equal(grp.accessions_listed, 0);
    }
  });

  it("the default lists at most 20 accessions per group but reports the full count", async () => {
    const data = toolResult(await rpc("tools/call", {
      name: "vep_for_gene", arguments: { gene_ids: [REAL.geneId], include_germplasm_details: false } }));
    const g = data.genes[REAL.geneId];
    for (const grp of g.groups) {
      assert.ok(grp.accessions.length <= 20);
      assert.equal(grp.accessions.length, Math.min(20, grp.count));
    }
    if (g.groups.length) {
      const listed = g.groups.reduce((n, grp) => n + grp.count, 0);
      assert.ok(listed >= g.summary.total_lof_accessions || g.summary.total_lof_accessions > 0);
    }
  });

  it("rejects a negative max_accessions", async () => {
    const res = await rpc("tools/call", {
      name: "vep_for_gene", arguments: { gene_ids: [REAL.geneId], max_accessions: -1 } });
    assert.ok(res.error, "Expected a tool error");
  });
});

// ─── pubmed_for_genes ────────────────────────────────────────────────

describe("pubmed_for_genes", () => {
  it("is registered", async () => {
    const res = await rpc("tools/list");
    const names = res.result.tools.map((t) => t.name);
    assert.ok(names.includes("pubmed_for_genes"), "pubmed_for_genes should be registered");
  });

  it("requires gene_ids", async () => {
    const res = await rpc("tools/call", {
      name: "pubmed_for_genes",
      arguments: {},
    });
    assert.ok(res.error || res.result?.isError, "Should error when gene_ids missing");
  });

  it("returns PMID xrefs for a gene with known publications", async () => {
    // SORBI_3006G095600 has PUBMED__xrefs: ["31597271"] (Gladman et al. 2019)
    const res = await rpc("tools/call", {
      name: "pubmed_for_genes",
      arguments: { gene_ids: ["SORBI_3006G095600"] },
    });
    const data = toolResult(res);
    assert.ok(data.gene_count >= 1, "Should find the gene");
    assert.ok(data.genes_with_refs >= 1, "Gene should have references");
    const gene = data.genes["SORBI_3006G095600"];
    assert.ok(gene, "Gene entry should exist");
    assert.ok(gene.count >= 1, "Should have at least 1 reference");
    assert.ok(Array.isArray(gene.pmids), "pmids should be an array");
    assert.ok(Array.isArray(gene.dois), "dois should be an array");
    assert.ok(gene.pmids.length + gene.dois.length === gene.count, "count should equal pmids + dois");
    assert.ok(gene.pmids.every((p) => /^\d+$/.test(p)), "pmids should be numeric strings");
    assert.ok(gene.dois.every((d) => !d.startsWith("DOI:")), "dois should be stripped of the 'DOI:' prefix");
  });

  it("returns empty references for a gene without publications", async () => {
    const res = await rpc("tools/call", {
      name: "pubmed_for_genes",
      arguments: { gene_ids: ["SORBI_3001G000100"] },
    });
    const data = toolResult(res);
    const gene = data.genes["SORBI_3001G000100"];
    assert.ok(gene, "Gene entry should exist even without references");
    assert.equal(gene.count, 0, "Should have 0 references");
    assert.deepEqual(gene.pmids, []);
    assert.deepEqual(gene.dois, []);
  });

  it("handles multiple genes in a single call", async () => {
    const res = await rpc("tools/call", {
      name: "pubmed_for_genes",
      arguments: {
        gene_ids: ["SORBI_3006G095600", "SORBI_3009G083300"],
      },
    });
    const data = toolResult(res);
    assert.equal(Object.keys(data.genes).length, 2, "Should return entries for both genes");
    assert.ok(data.total_unique_pmids + data.total_unique_dois >= 1, "Should have at least 1 reference total");
  });

  it("handles rice genes with DOI references", async () => {
    // Os01g0102400 has both PMID and DOI refs
    const res = await rpc("tools/call", {
      name: "pubmed_for_genes",
      arguments: { gene_ids: ["Os01g0102400"] },
    });
    const data = toolResult(res);
    const gene = data.genes["Os01g0102400"];
    assert.ok(gene, "Rice gene entry should exist");
    assert.ok(gene.count >= 1, "Should have at least 1 reference");
  });
});

// ─── Prompts ─────────────────────────────────────────────────────────

describe("prompts/list", () => {
  it("returns the full set of workflow prompts", async () => {
    const res = await rpc("prompts/list");
    assert.ok(!res.error);
    const names = res.result.prompts.map((p) => p.name).sort();
    assert.deepEqual(names, [
      "base",
      "cross_species_comparison",
      "gene_family",
      "gene_family_expansion",
      "gene_lookup",
      "germplasm_lof",
      "literature_search",
      "orthologs_paralogs",
      "pathway_genes",
      "pav_cnv",
      "qtl_candidate_ranking",
      "qtl_discovery",
    ]);
  });

  it("each prompt has name, title, description, and arguments", async () => {
    const res = await rpc("prompts/list");
    for (const p of res.result.prompts) {
      assert.ok(p.name, "prompt.name required");
      assert.ok(p.title, `prompt.title required (${p.name})`);
      assert.ok(p.description, `prompt.description required (${p.name})`);
      assert.ok(Array.isArray(p.arguments), `prompt.arguments must be array (${p.name})`);
    }
  });
});

describe("prompts/get", () => {
  it("returns the base prompt with a user message", async () => {
    const res = await rpc("prompts/get", { name: "base" });
    assert.ok(!res.error);
    assert.ok(res.result.description, "Expected description");
    assert.ok(Array.isArray(res.result.messages), "Expected messages array");
    assert.equal(res.result.messages.length, 1);
    const msg = res.result.messages[0];
    assert.equal(msg.role, "user");
    assert.equal(msg.content.type, "text");
    assert.ok(msg.content.text.includes("Gramene MCP Agent"), "Expected base prompt header");
    assert.ok(msg.content.text.includes("Critical Conventions"), "Expected conventions section");
  });

  it("interpolates required arguments into a workflow prompt", async () => {
    const res = await rpc("prompts/get", {
      name: "gene_lookup",
      arguments: { query: "lipoxygenase", species: "Sorghum bicolor" },
    });
    assert.ok(!res.error);
    const text = res.result.messages[0].content.text;
    assert.ok(text.includes("lipoxygenase"), "Expected 'query' interpolation");
    assert.ok(text.includes("Sorghum bicolor"), "Expected 'species' interpolation");
    // Placeholders should have been substituted — no leftover {{...}} markers.
    assert.ok(!/\{\{[a-z_]+\}\}/.test(text), "Expected no unresolved placeholders");
  });

  it("leaves optional arguments empty when not supplied", async () => {
    const res = await rpc("prompts/get", {
      name: "gene_lookup",
      arguments: { query: "drought tolerance" },
    });
    assert.ok(!res.error);
    const text = res.result.messages[0].content.text;
    assert.ok(text.includes("drought tolerance"));
    assert.ok(!/\{\{[a-z_]+\}\}/.test(text), "Expected no unresolved placeholders");
  });

  it("rejects an unknown prompt with -32602", async () => {
    const res = await rpc("prompts/get", { name: "nonexistent_workflow" });
    assert.ok(res.error);
    assert.equal(res.error.code, -32602);
  });

  it("rejects missing required arguments with -32602", async () => {
    // gene_lookup requires a 'query' argument.
    const res = await rpc("prompts/get", { name: "gene_lookup", arguments: {} });
    assert.ok(res.error);
    assert.equal(res.error.code, -32602);
    assert.ok(/query/i.test(res.error.message), "Error message should name the missing arg");
  });

  it("qtl_candidate_ranking interpolates region + coordinates", async () => {
    const res = await rpc("prompts/get", {
      name: "qtl_candidate_ranking",
      arguments: {
        region: "6",
        start: 52000000,
        end: 58000000,
        taxon_id: 4558,
      },
    });
    assert.ok(!res.error);
    const text = res.result.messages[0].content.text;
    assert.ok(text.includes('"6"'), "Expected region value");
    assert.ok(text.includes("52000000"), "Expected start coordinate");
    assert.ok(text.includes("4558"), "Expected taxon_id");
  });

  it("advertises arguments for every workflow that takes them", async () => {
    const list = await rpc("prompts/list");
    const withArgs = list.result.prompts.filter((p) => (p.arguments || []).length > 0);
    assert.ok(withArgs.length >= 8, "Expected most workflows to accept arguments");
    // Each declared argument must have a name and description.
    for (const p of withArgs) {
      for (const a of p.arguments) {
        assert.ok(a.name, `arg.name required (${p.name})`);
        assert.ok(a.description, `arg.description required (${p.name}.${a.name})`);
      }
    }
  });
});

// --- SorghumBase v11 tools -----------------------------------------------------
// These exercise sorghum-specific fields, so they are skipped against any other site.
// Fixture counts were measured against the v11 index; they are exact on purpose — a
// silent change in the index is exactly the kind of thing this suite should catch.
const SB11 = {
  gene:      "SORBI_3001G000200",   // minus strand, exons emit start>end in BED
  midGene:   "SORBI_3001G100000",   // gene_idx 1059, compara_idx 1028 — different spaces
  legacyId:  "Sb01g000200",         // resolves to SORBI_3001G000100
  rsidLarge: "rs872208282",         // 327 genes across 102 genomes
  map:       "GCA_000003195.3",
};

async function callTool(name, args) {
  return rpc("tools/call", { name, arguments: args });
}

// Probe once: these fixtures only exist in the sorghum v11 index.
let _sb11 = null;
async function sb11() {
  if (_sb11 === null) {
    try {
      const res = await callTool("gene_search", {
        filters: { fq_field: "id", fq_value: SB11.gene }, output: "count",
      });
      _sb11 = !res.error && JSON.parse(res.result.content[0].text).numFound === 1;
    } catch { _sb11 = false; }
  }
  return _sb11;
}

describe("SorghumBase v11 tools", () => {

  it("solr_suggest returns results for free text", async (t) => {
    if (!(await sb11())) return t.skip();
    // Regression pin: /suggest has no default field, so a bare term used to match
    // NOTHING. The tool now supplies the same boosts the web client sends.
    const out = toolResult(await callTool("solr_suggest", { term: "msd2", rows: 2 }));
    assert.ok(out.grouped.category.matches > 0, "free-text suggest returned no matches");
  });

  it("variant_genes summarizes the pan-genome fan-out", async (t) => {
    if (!(await sb11())) return t.skip();
    const out = toolResult(await callTool("variant_genes", { rsid: SB11.rsidLarge }));
    assert.equal(out.n_genes, 327);
    // 102, not 100: the per-genome facet used to stop at Solr's default limit.
    assert.equal(out.n_genomes, 102);
    assert.equal(out.by_genome.length, 102);
    assert.equal(out.by_genome.reduce((n, g) => n + g.n_genes, 0), out.n_genes);
    assert.ok(out.sample_genes.length <= 5);
  });

  it("variant_genes severity is a ladder (PTV ⊆ PAV ⊆ all)", async (t) => {
    if (!(await sb11())) return t.skip();
    const all = toolResult(await callTool("variant_genes", { rsid: SB11.rsidLarge, severity: "all", sample_size: 0 }));
    const pav = toolResult(await callTool("variant_genes", { rsid: SB11.rsidLarge, severity: "PAV", sample_size: 0 }));
    const ptv = toolResult(await callTool("variant_genes", { rsid: SB11.rsidLarge, severity: "PTV", sample_size: 0 }));
    assert.ok(ptv.n_genes <= pav.n_genes && pav.n_genes <= all.n_genes);
  });

  it("variant_genes rejects a non-rsID", async () => {
    const res = await callTool("variant_genes", { rsid: "notanrsid" });
    assert.ok(res.error, "expected a tool error");
  });

  it("expand_gene_set: inverted homology fields", async (t) => {
    if (!(await sb11())) return t.skip();
    const orth = toolResult(await callTool("expand_gene_set", { gene_ids: [SB11.gene], mode: "orthologs", rows: 0 }));
    assert.equal(orth.n_genes, 69);
    const para = toolResult(await callTool("expand_gene_set", { gene_ids: [SB11.gene], mode: "paralogs", rows: 0 }));
    assert.equal(para.n_genes, 14);
  });

  it("expand_gene_set: neighbourhood modes use DIFFERENT seed index spaces", async (t) => {
    if (!(await sb11())) return t.skip();
    const genomic = toolResult(await callTool("expand_gene_set", { gene_ids: [SB11.midGene], mode: "neighborhood", window: 10, rows: 0 }));
    const compara = toolResult(await callTool("expand_gene_set", { gene_ids: [SB11.midGene], mode: "compara_neighborhood", window: 10, rows: 0 }));
    assert.equal(genomic.seed_field, "gene_idx");
    assert.equal(compara.seed_field, "compara_idx");
    // The trap: seeding compara_neighbors_N with a gene_idx returns a plausible but
    // WRONG count (22 instead of 21). Both windows are 2*10+1.
    assert.notEqual(genomic.seeds[0].gene_idx, compara.seeds[0].compara_idx);
    assert.equal(genomic.n_genes, 21);
    assert.equal(compara.n_genes, 21);
  });

  it("gene_search escapes organ:level values", async (t) => {
    if (!(await sb11())) return t.skip();
    const out = toolResult(await callTool("gene_search", {
      filters: { fq_field: "expr_organ_level__attr_ss", fq_value: "leaf:high" }, output: "count",
    }));
    assert.match(out.query, /expr_organ_level__attr_ss:leaf\\:high/);
    assert.equal(out.numFound, 16638);
  });

  it("gene_search sorts children and honours negate", async (t) => {
    if (!(await sb11())) return t.skip();
    const out = toolResult(await callTool("gene_search", {
      filters: {
        operation: "AND",
        children: [
          { fq_field: "expr_specific_to__attr_ss", fq_value: "root" },
          { fq_field: "expr_class__attr_ss", fq_value: "tissue_specific", negate: true },
        ],
      },
      output: "count",
    }));
    // Sorted before joining, so NOT-prefixed clause sorts first regardless of input order.
    assert.match(out.query, /^\*:\* AND \(\(NOT expr_class__attr_ss:tissue_specific AND expr_specific_to__attr_ss:root\)\)$/);
  });

  it("gene_search rewrites containment intervals to overlap", async (t) => {
    if (!(await sb11())) return t.skip();
    // QTL suggestion docs store start:[S TO E] with no end clause, which drops every
    // gene spanning the boundary. SORBI_3001G000200 (11180-14899) spans this window.
    const out = toolResult(await callTool("gene_search", {
      filters: { fq_field: "location", fq_value: `(map:${SB11.map} AND region:1 AND start:[14000 TO 14100])` },
      output: "count",
    }));
    assert.match(out.query, /start:\[\* TO 14100\] AND end:\[14000 TO \*\]/);
    assert.equal(out.numFound, 1);
  });

  it("gene_search refuses both filters and saved_view_hash", async () => {
    const res = await callTool("gene_search", { filters: { fq_field: "id", fq_value: "x" }, saved_view_hash: "abc" });
    assert.ok(res.error);
  });

  it("gene_search BED output has valid coordinates", async (t) => {
    if (!(await sb11())) return t.skip();
    // Upstream emits chromStart > chromEnd on minus-strand features; we normalize.
    const out = toolResult(await callTool("gene_search", {
      filters: { fq_field: "id", fq_value: SB11.gene }, output: "bed", bed_feature: "exon",
    }));
    const bad = out.bed.split("\n").filter(Boolean).filter((l) => {
      const f = l.split("\t");
      return Number(f[1]) > Number(f[2]);
    });
    assert.equal(bad.length, 0, `invalid BED lines: ${bad.slice(0, 2).join(" | ")}`);
  });

  it("resolve_gene_ids resolves legacy identifiers", async (t) => {
    if (!(await sb11())) return t.skip();
    const out = toolResult(await callTool("resolve_gene_ids", {
      ids: [SB11.gene, SB11.legacyId, "BOGUS_ID_1"],
    }));
    assert.equal(out.counts.resolved, 2);
    assert.deepEqual(out.unknown, ["BOGUS_ID_1"]);
    assert.ok(out.resolved.some((r) => r.input === SB11.legacyId && r.id === "SORBI_3001G000100"));
  });

  it("gene_sequence returns protein and infers species", async (t) => {
    if (!(await sb11())) return t.skip();
    const out = toolResult(await callTool("gene_sequence", { gene_ids: [SB11.gene], type: "protein" }));
    assert.equal(out.n_sequences, 1);
    const s = out.sequences[0];
    assert.equal(s.query, SB11.gene);
    assert.equal(s.species, "sorghum_bicolor");
    assert.equal(s.molecule, "protein");
    assert.ok(s.seq.startsWith("MKKWGNSGQ"));
  });

  it("gene_sequence validates regions against the assembly", async (t) => {
    if (!(await sb11())) return t.skip();
    // sorghum_tx430nano is a contig assembly with no chromosome '1'.
    const res = await callTool("gene_sequence", {
      region: { species: "sorghum_tx430nano", region: "1", start: 1000, end: 2000 },
    });
    assert.ok(res.error);
    assert.match(res.error.message, /not a top-level region/);
  });

  it("saved_searches round-trips a view into gene_search", async (t) => {
    if (!(await sb11())) return t.skip();
    const list = toolResult(await callTool("saved_searches", { kind: "views" }));
    const withFilters = list.items.find((i) => i.has_filters);
    if (!withFilters) return t.skip();
    const out = toolResult(await callTool("gene_search", { saved_view_hash: withFilters.hash, output: "count" }));
    assert.equal(out.saved_view.hash, withFilters.hash);
    assert.ok(typeof out.numFound === "number");
  });

  it("gene lists report that membership is unavailable", async (t) => {
    if (!(await sb11())) return t.skip();
    const out = toolResult(await callTool("saved_searches", { kind: "lists" }));
    assert.ok(out.warning, "expected a warning that list membership cannot be resolved");
  });

  it("large results are capped but stay parseable", async (t) => {
    if (!(await sb11())) return t.skip();
    const res = await callTool("solr_search", { q: "*:*", rows: 1000, fl: "*" });
    const text = res.result.content[0].text;
    assert.ok(text.length <= 220000, `result was ${text.length} bytes`);
    const parsed = JSON.parse(text);
    assert.ok(parsed._truncated, "expected a _truncated note");
  });
});

// ─── lof_variants_for_gene ───────────────────────────────────────────
// Live data from the Ensembl mirror (data.gramene.org/pansite-ensembl-115) via the sorghum
// site. Expected values for MSD2 (SORBI_3006G095600) were derived by hand on 2026-12-01 from
// overlap + per-transcript VEP: 3 LoF on the canonical transcript (2 stop_gained, 1
// splice_acceptor, all EMS), 4 frameshifts on transcript .2 only, and 3 EVA insertions with
// malformed coordinates that duplicate SAP study variants and must be repaired and merged.

async function rpcAt(site, method, params = {}) {
  const res = await fetch(`${BASE.replace(/\/$/, "")}/${site}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
  assert.equal(res.status, 200, `HTTP ${res.status} for ${method} on ${site}`);
  return res.json();
}
const lof = (site, args) => rpcAt(site, "tools/call", { name: "lof_variants_for_gene", arguments: args });

describe("lof_variants_for_gene", () => {
  it("is listed, requires gene_ids, and is read-only", async () => {
    const tool = (await rpc("tools/list")).result.tools.find((t) => t.name === "lof_variants_for_gene");
    assert.ok(tool, "Expected lof_variants_for_gene in tools/list");
    assert.deepEqual(tool.inputSchema.required, ["gene_ids"]);
    assert.equal(tool.annotations?.readOnlyHint, true);
  });

  it("missing gene_ids and a malformed consequence name are errors", async () => {
    for (const args of [{}, { gene_ids: [REAL.geneId], consequences: ["Stop Gained"] }]) {
      const res = await lof("sorghum_v11", args);
      assert.ok(res.error || res.result?.isError, `Expected an error for ${JSON.stringify(args)}`);
    }
  });

  it("MSD2: canonical-transcript LoF separated from alternative-transcript-only", async () => {
    const data = toolResult(await lof("sorghum_v11", { gene_ids: [REAL.geneId] }));
    const g = data.genes[0];
    assert.equal(g.gene_id, REAL.geneId);
    assert.equal(g.species, "sorghum_bicolor");
    assert.equal(g.canonical_transcript, "SORBI_3006G095600.1", "trailing dot from the mirror must be stripped");
    assert.equal(g.counts.on_canonical_transcript, 3);
    assert.equal(g.counts.on_other_transcripts_only, 4);
    assert.equal(g.counts.variants, 7);
    assert.deepEqual(g.counts.by_consequence_on_canonical, { stop_gained: 2, splice_acceptor_variant: 1 });
    // canonical hits come first, and each really has a searched term on the canonical transcript
    const canon = g.variants.filter((v) => v.on_canonical_transcript);
    assert.deepEqual(g.variants.slice(0, 3).map((v) => v.id), canon.map((v) => v.id));
    for (const v of canon) {
      const t = v.consequences.find((c) => c.canonical);
      assert.ok(t && t.terms.some((x) => data.consequences_searched.includes(x)), `${v.id}: no searched term on canonical`);
    }
    assert.ok(!g.not_annotated, "every candidate should be annotated after insertion repair");
  });

  it("MSD2: malformed EVA insertions are repaired and merged into their study twins", async () => {
    const g = toolResult(await lof("sorghum_v11", { gene_ids: [REAL.geneId] })).genes[0];
    assert.equal(g.counts.duplicate_ids_merged, 3);
    const also = g.variants.flatMap((v) => v.also_ids || []);
    for (const rs of ["rs5437818934", "rs5437819023", "rs5437638778"]) {
      assert.ok(also.includes(rs), `${rs} should be merged as a duplicate, not listed or dropped`);
    }
    for (const v of g.variants.filter((x) => x.also_ids)) {
      assert.ok(v.id.startsWith("tmp_"), `the well-formed study record should lead the pair, got ${v.id}`);
    }
  });

  it("a gene with variants but no LoF reports how many variants it has", async () => {
    const g = toolResult(await lof("sorghum_v11", { gene_ids: ["SORBI_3006G095000"], max_variants: 0 })).genes[0];
    assert.equal(g.counts.variants, 0);
    assert.ok(g.counts.variants_of_any_kind_in_gene > 0, "expected the any-kind count when nothing matched");
    assert.ok(!g.no_variant_data_in_gene);
  });

  it("no data is reported as no data, never as 'no LoF'", async () => {
    // rice: a variation source is listed but no variants are served
    const rice = toolResult(await lof("oryza_v9", { gene_ids: ["Os01g0100100"] })).genes[0];
    assert.equal(rice.no_variant_data_in_gene, true);
    assert.equal(rice.counts.variants_of_any_kind_in_gene, 0);
    // maize: no variation db at all on the mirror
    const maize = toolResult(await lof("v70", { gene_ids: ["Zm00001eb000010"] }));
    assert.deepEqual(maize.no_variation_data, [{ gene_id: "Zm00001eb000010", species: "zea_mays" }]);
  });

  it("unknown ids are reported alongside real ones; max_variants:0 keeps the counts", async () => {
    const data = toolResult(await lof("sorghum_v11", { gene_ids: ["NOT_A_GENE_123", REAL.geneId], max_variants: 0 }));
    assert.deepEqual(data.not_in_index, ["NOT_A_GENE_123"]);
    assert.equal(data.genes[0].variants.length, 0);
    assert.equal(data.genes[0].counts.variants, 7);
  });
});

// ─── blast_search ────────────────────────────────────────────────────
// Needs the gramene-blast service behind the MCP under test (GRAMENE_BLAST_BASE). When it is
// not reachable the live tests skip themselves; argument validation is tested regardless.
// Expected values are for MSD2 (SORBI_3006G095600), a lipoxygenase on sorghum chr 6.

const blast = (site, args) => rpcAt(site, "tools/call", { name: "blast_search", arguments: args });
const errText = (res) => res.error?.message || res.result?.content?.[0]?.text || "";
let msd2Protein;
async function msd2() {
  if (!msd2Protein) {
    const d = toolResult(await rpcAt("sorghum_v11", "tools/call", { name: "gene_sequence", arguments: { gene_ids: [REAL.geneId], type: "protein" } }));
    msd2Protein = d.sequences[0].seq;
  }
  return msd2Protein;
}
// run a search; skip the test when the BLAST service is not there
async function search(t, site, args) {
  const res = await blast(site, args);
  if (/not reachable/.test(errText(res))) { t.skip("gramene-blast is not reachable from the MCP under test"); return null; }
  return toolResult(res);
}

describe("blast_search", () => {
  it("is listed with sequence and genomes required", async () => {
    const tool = (await rpc("tools/list")).result.tools.find((x) => x.name === "blast_search");
    assert.ok(tool, "Expected blast_search in tools/list");
    assert.deepEqual(tool.inputSchema.required, ["sequence", "genomes"]);
  });

  it("rejects bad input before anything is submitted", async () => {
    const cases = [
      [{ sequence: "ACGT", genomes: ["sorghum_bicolor"] }, /minimum is 12/],
      [{ sequence: ">a\nMKVLAAGIVGLL\n>b\nMKLLAAGIVGLL", genomes: ["sorghum_bicolor"] }, /one sequence per call/],
      [{ sequence: "MKVLAAGIVGLLLAQWRSSE", genomes: ["a", "b", "c", "d", "e"] }, /at most 4/],
      [{ sequence: "MKVLAAGIVGLLLAQWRSSE", genomes: ["sorghum_bicolor"], translated: true }, /nucleotide queries only/],
      [{ sequence: "ACGTACGTACGTACGTACGT", genomes: ["sorghum_bicolor"], translated: true, target: "genome" }, /too slow/],
      [{ sequence: "MKVLAAGIVGLLLAQWRSSE", genomes: ["sorghum"] }, /not a genome of this site.*did you mean/],
    ];
    for (const [args, want] of cases) {
      const res = await blast("sorghum_v11", args);
      assert.ok(res.error || res.result?.isError, `Expected an error for ${JSON.stringify(args)}`);
      assert.match(errText(res), want);
    }
  });

  it("a protein finds its own gene first, as tblastn against CDS, transcripts collapsed", async (t) => {
    const d = await search(t, "sorghum_v11", { sequence: await msd2(), genomes: ["sorghum_bicolor"] });
    if (!d) return;
    assert.equal(d.program, "tblastn");
    assert.equal(d.database, "cds.all");
    assert.equal(d.complete, true);
    const s = d.searches[0];
    assert.equal(s.assembly, "Sorghum_bicolor_NCBIv3");
    const top = s.hits[0];
    assert.equal(top.gene_id, REAL.geneId);
    assert.equal(top.identity_pct, 100);
    assert.equal(top.query_coverage_pct, 100);
    assert.deepEqual([...top.transcripts_hit].sort(), ["SORBI_3006G095600.1", "SORBI_3006G095600.2"]);
    assert.ok(s.hits.every((h) => h.gene_id), "every hit should map to a gene on this site");
    assert.equal(new Set(s.hits.map((h) => h.gene_id)).size, s.hits.length, "one entry per gene");
  });

  it("target:'genome' returns the gene's locus with the gene annotated there", async (t) => {
    const d = await search(t, "sorghum_v11", { sequence: await msd2(), genomes: ["sorghum_bicolor"], target: "genome", max_hits: 3, wait_seconds: 80 });
    if (!d) return;
    assert.equal(d.database, "dna.toplevel");
    const top = d.searches[0].loci[0];
    assert.equal(top.region, "6");
    assert.equal(top.strand, 1);
    assert.ok(top.start >= 46566240 && top.end <= 46571064, `locus ${top.start}-${top.end} should lie inside MSD2`);
    assert.ok(top.n_hsps > 1, "the exons should chain into one locus");
    assert.equal(top.query_coverage_pct, 100);
    assert.deepEqual(top.genes.map((g) => g.gene_id), [REAL.geneId]);
  });

  it("a directory holding several assemblies resolves through maps.assembly_default", async (t) => {
    const d = await search(t, "v70", { sequence: await msd2(), genomes: ["hordeum_vulgare"], max_hits: 2 });
    if (!d) return;
    const s = d.searches[0];
    assert.equal(s.assembly, "MorexV3_pseudomolecules_assembly");
    assert.equal(s.status, "FINISHED");
    assert.match(s.hits[0].gene_id, /^HORVU\.MOREX\.r3\./);
  });

  it("an unfinished search is resumed by an identical call, not resubmitted", async (t) => {
    // a fresh evalue makes this a job no earlier test ran
    const args = { sequence: await msd2(), genomes: ["sorghum_bicolor"], target: "genome", evalue: 0.00037, wait_seconds: 0 };
    const first = await search(t, "sorghum_v11", args);
    if (!first) return;
    const job = first.searches[0].job_id;
    assert.ok(job);
    if (!first.complete) assert.match(first.next, /EXACTLY the same arguments/);
    const again = toolResult(await blast("sorghum_v11", { ...args, wait_seconds: 80 }));
    assert.equal(again.searches[0].job_id, job, "same arguments must map to the same job");
    assert.equal(again.complete, true);
    assert.ok(again.searches[0].n_loci > 0);
  });

  it("a genome with no database on disk is an error entry beside real results", async (t) => {
    const d = await search(t, "v69", { sequence: await msd2(), genomes: ["oryza_sativa", "cajanus_cajan"], max_hits: 1 });
    if (!d) return;
    const [rice, cajanus] = d.searches;
    assert.equal(rice.status, "FINISHED");
    assert.equal(cajanus.status, "ERROR");
    assert.match(cajanus.error, /no cds\.all BLAST database on disk/);
    // v69's index has no transcript ids: said so, rather than blaming the database
    assert.match(rice.warning, /does not record transcript ids/);
  });
});

// ─── synteny_blocks ──────────────────────────────────────────────────
// Live data: the `synteny` collection of each site, loaded from its compara database
// (gramene-mongodb/synteny/load.js). Expected values are the sorghum site's as of 2026-12-01:
// MSD2 (SORBI_3006G095600, chr 6) lies in one block with rice chr 4 and in two with maize B73
// (chr 10 collinear, chr 2 inverted — maize's duplicated genome).

const synteny = (site, args) => rpcAt(site, "tools/call", { name: "synteny_blocks", arguments: args });

describe("synteny_blocks", () => {
  it("is listed and read-only", async () => {
    const tool = (await rpc("tools/list")).result.tools.find((x) => x.name === "synteny_blocks");
    assert.ok(tool, "Expected synteny_blocks in tools/list");
    assert.equal(tool.annotations?.readOnlyHint, true);
  });

  it("rejects ambiguous or incomplete arguments", async () => {
    const cases = [
      [{}, /exactly one of/],
      [{ gene_id: "X", genome: "sorghum_bicolor" }, /exactly one of/],
      [{ genome: "sorghum" }, /not a genome of this site.*did you mean/],
      [{ genome: "sorghum_bicolor", region: "6", start: 10 }, /start and end must be integers/],
      [{ genome: "sorghum_bicolor", target_genomes: ["nope"] }, /not genomes of this site: nope/],
      [{ gene_id: "NOT_A_GENE_123" }, /not in this site's index/],
    ];
    for (const [args, want] of cases) {
      const res = await synteny("sorghum_v11", args);
      assert.ok(res.error || res.result?.isError, `Expected an error for ${JSON.stringify(args)}`);
      assert.match(errText(res), want);
    }
  });

  it("a gene's blocks: partner interval and orientation, both maize copies", async () => {
    const d = toolResult(await synteny("sorghum_v11", { gene_id: REAL.geneId, target_genomes: ["oryza_sativa", "zea_maysb73"] }));
    assert.equal(d.mode, "blocks");
    assert.equal(d.genome, "sorghum_bicolor");
    assert.equal(d.region, "6");
    assert.deepEqual(d.target_genomes_found, ["oryza_sativa", "zea_maysb73"]);
    for (const b of d.blocks) {
      assert.equal(b.contains_query, true);
      assert.ok(b.query.start <= d.start && b.query.end >= d.end, "the block must cover the gene");
    }
    const rice = d.blocks.filter((b) => b.target_genome === "oryza_sativa");
    assert.equal(rice.length, 1);
    assert.equal(rice[0].target.region, "4");
    const maize = d.blocks.filter((b) => b.target_genome === "zea_maysb73");
    assert.deepEqual(maize.map((b) => `${b.target.region}:${b.orientation}`).sort(), ["10:collinear", "2:inverted"]);
  });

  it("a region gives the same blocks as the gene inside it", async () => {
    const byGene = toolResult(await synteny("sorghum_v11", { gene_id: REAL.geneId, target_genomes: ["oryza_sativa"] }));
    const byRegion = toolResult(await synteny("sorghum_v11", { genome: "sorghum_bicolor", region: "6", start: byGene.start, end: byGene.end, target_genomes: ["oryza_sativa"] }));
    assert.deepEqual(byRegion.blocks.map((b) => b.block), byGene.blocks.map((b) => b.block));
  });

  it("genome alone lists partners; with a target, the chromosome correspondence", async () => {
    const p = toolResult(await synteny("sorghum_v11", { genome: "sorghum_bicolor" }));
    assert.equal(p.mode, "partners");
    const rice = p.partners.find((x) => x.genome === "oryza_sativa");
    assert.ok(rice && rice.blocks > 100, "BTx623 should have blocks with rice");
    const c = toolResult(await synteny("sorghum_v11", { genome: "sorghum_bicolor", target_genomes: ["oryza_sativa"] }));
    assert.equal(c.mode, "correspondence");
    const t = c.targets[0];
    assert.equal(t.blocks, rice.blocks, "the pair total must agree with the partner count");
    const pair = (r, tr) => t.correspondence.find((x) => x.region === r && x.target_region === tr);
    for (const [sb, os] of [["3", "1"], ["4", "2"], ["10", "6"]]) assert.ok(pair(sb, os), `sorghum ${sb} ~ rice ${os} is a known correspondence`);
    for (const x of t.correspondence) assert.ok(x.collinear_blocks + x.inverted_blocks <= x.blocks);
    assert.ok(t.correspondence.some((x) => x.inverted_blocks > 0) && t.correspondence.some((x) => x.collinear_blocks > 0), "orientation must be recorded, not all one value");
  });

  it("tells missing data from a real gap", async () => {
    // a genome with no synteny computed at all
    const none = toolResult(await synteny("sorghum_v11", { genome: "sorghum_bicolort2tagi", region: "1", start: 1000000, end: 1100000 }));
    assert.equal(none.no_synteny_for_genome, true);
    assert.equal(none.n_blocks, 0);
    // two non-reference lines are not partners of each other; BTx623 is
    const part = toolResult(await synteny("sorghum_v11", { genome: "sorghum_353", region: "6", start: 40000000, end: 40100000, target_genomes: ["sorghum_leoti", "sorghum_bicolor"] }));
    assert.deepEqual(part.no_synteny_with_target, ["sorghum_leoti"]);
    assert.deepEqual(part.target_genomes_found, ["sorghum_bicolor"]);
    assert.ok(part.partners_available.includes("sorghum_bicolor"));
    // a partner exists but the interval is outside its blocks
    const gap = toolResult(await synteny("sorghum_v11", { genome: "sorghum_bicolor", region: "6", start: 1, end: 2000, target_genomes: ["oryza_sativa"] }));
    assert.equal(gap.n_blocks, 0);
    assert.ok(!gap.no_synteny_for_genome && !gap.no_synteny_with_target);
    assert.match(gap.notes[0], /real gap/);
  });

  it("a site without synteny data says so", async () => {
    const res = await synteny("oryza_v9", { genome: "oryza_sativa" });
    assert.ok(res.error || res.result?.isError);
    assert.match(errText(res), /has no synteny data/);
  });
});
