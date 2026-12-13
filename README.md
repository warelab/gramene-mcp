# gramene-mcp

An [MCP](https://modelcontextprotocol.io/) server that connects Claude and other AI agents to the [Gramene](https://www.gramene.org/) plant genomics database via its public REST API at [data.gramene.org](https://data.gramene.org). It exposes a suite of tools covering gene search, comparative genomics, expression, loss-of-function germplasm, ontology enrichment, and literature discovery.

## Requirements

- **Node.js** v18 or later (ES modules + native `fetch`)

No local infrastructure (Solr, MongoDB, Docker) is needed — every tool call goes to the public Gramene REST API.

## Installation

```bash
git clone https://github.com/warelab/gramene-mcp.git
cd gramene-mcp
npm install
```

## Configuration

| Variable | Default | Description |
|---|---|---|
| `MCP_HOST` | `127.0.0.1` | Interface to listen on |
| `MCP_PORT` | `8787` | Port to listen on |
| `MCP_ALLOWED_ORIGINS` | _(localhost only)_ | Comma-separated CORS origins; set to `*` to allow all |
| `MCP_LOG` | `true` | Write JSON request logs to stderr |
| `MCP_LOG_FILE` | _(none)_ | Optional path for a persistent log file; replayed at startup to fill the usage dashboard. Without it the dashboard covers the calls made since the server started |
| `GRAMENE_SITES` | _(none)_ | Serve several sites from one process: comma-separated `id=apiBase` pairs, or a JSON array of `{id, apiBase, description}`. See [Multiple sites](#multiple-sites). Takes precedence over `GRAMENE_API_BASE`. |
| `GRAMENE_API_BASE` | `https://data.gramene.org/v69` | Single-site shorthand: Gramene REST API base URL. The site id is the URL's last path segment (e.g. `v69`). |

### Multiple sites

One server process can front several Gramene releases or species-focused stacks. Each site gets its own MCP endpoint, its own reference-data cache, and its own usage dashboard:

```bash
GRAMENE_SITES="v69=https://data.gramene.org/v69,sorghum_v11=https://data.sorghumbase.org/sorghum_v11,oryza_v9=https://data.gramene.org/oryza_v9" npm start
```

To tell MCP clients what each site contains, use the JSON form and give each site a `description`:

```bash
GRAMENE_SITES='[{"id":"v69","apiBase":"https://data.gramene.org/v69","description":"Gramene release 69: 233 plant and algal genomes."}]' npm start
```

On `initialize`, each site sends MCP `instructions` naming its site id, API base and description. Every site exposes the same tool names, so this is how a client connected to several sites tells them apart. [ecosystem.config.cjs](ecosystem.config.cjs) has a full example.

| Path | Serves |
|---|---|
| `/mcp/<id>` | MCP endpoint for that site (e.g. `/mcp/sorghum_v11`) |
| `/mcp/<id>/usage` | Usage dashboard for that site |
| `/mcp` | Alias for the **first** site listed |
| `/mcp/usage` | Usage dashboard across all sites |

Each dashboard covers the last week by default. Its buttons switch to the last day, month (30 days), year (365 days) or all time, and "Compare with" sets up to five earlier periods of the same length beside the current one; `?range=day|week|month|year|all` and `?compare=0..5` do the same on the page and on its JSON at `/usage/data`.

Site ids may contain letters, digits, `_`, `.` and `-`; `usage` is reserved. `GET /mcp/<id>` returns a discovery document listing every configured site.

To publish the sites under a public host (e.g. `https://data.gramene.org/mcp/v69`), reverse-proxy the `/mcp/` prefix to the server unchanged. For nginx:

```nginx
location /mcp/ {
    proxy_pass http://squam.cshl.edu:11065;   # no trailing slash: keeps the /mcp/ prefix
    proxy_http_version 1.1;
    proxy_buffering off;
}
```

In stdio mode the server serves one site: pass `--site <id>` to choose it (default: the first site).

## Starting the server

```bash
# Default — talks to data.gramene.org/v69
npm start

# Development mode (auto-reloads on file changes)
npm run dev

# Point at a different release or species-focused stack
GRAMENE_API_BASE=https://data.gramene.org/v70 npm start
```

The server listens for MCP JSON-RPC requests at `POST http://<MCP_HOST>:<MCP_PORT>/mcp/<site-id>`; bare `/mcp` serves the first configured site.

## Connecting to MCP clients

The server speaks two transports:

- **stdio** — the client launches `node server.mjs --stdio` as a child process and communicates over stdin/stdout. No port, no CORS, no HTTP server. Easiest for single-user setups on the same machine.
- **HTTP** — [MCP 2025-03-26 Streamable HTTP](https://modelcontextprotocol.io/specification/2025-03-26/basic/transports#streamable-http) at `POST /mcp`. Needed when the server runs on a different machine, when multiple clients share one instance, or when the client only supports HTTP.

The same `server.mjs` handles both — pass `--stdio` (or set `MCP_STDIO=1`) to switch into stdio mode.

### Claude (claude.ai and Claude Desktop)

**Remote — custom connectors.** Add each site as its own connector under **Settings → Connectors → Add custom connector**, leaving the OAuth fields empty:

| Connector | URL |
|---|---|
| Gramene v70 | `https://data.gramene.org/mcp/v70` |
| Gramene v69 | `https://data.gramene.org/mcp/v69` |
| SorghumBase v11 | `https://data.gramene.org/mcp/sorghum_v11` |
| Gramene Oryza v9 | `https://data.gramene.org/mcp/oryza_v9` |
| Gramene Maize v6 | `https://data.gramene.org/mcp/maize_v6` |
| Gramene Grapevine v5 | `https://data.gramene.org/mcp/grapevine_v5` |

Claude reaches connectors from Anthropic's cloud, so the URL must be publicly reachable over HTTPS; a `127.0.0.1` or firewalled address won't work. Connectors belong to your Claude account, so one added on claude.ai also appears in Claude Desktop. On Team and Enterprise plans an organization owner may need to add them. All sites expose the same tool names, so name connectors clearly and enable only the site a chat needs.

**Local — stdio (Claude Desktop only).** Edit `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`). This file configures local servers only; remote URLs belong in Connectors. Add one entry per site:

```json
{
  "mcpServers": {
    "gramene-oryza-v9": {
      "command": "node",
      "args": ["/absolute/path/to/gramene-mcp/server.mjs", "--stdio"],
      "env": { "GRAMENE_API_BASE": "https://data.gramene.org/oryza_v9" }
    }
  }
}
```

Restart Claude Desktop after saving.

### Claude Code

**HTTP** (one server per site):

```bash
claude mcp add --transport http gramene-v69 https://data.gramene.org/mcp/v69
```

**stdio:**

```bash
claude mcp add gramene-oryza-v9 -e GRAMENE_API_BASE=https://data.gramene.org/oryza_v9 -- node /absolute/path/to/gramene-mcp/server.mjs --stdio
```

### VS Code (GitHub Copilot)

Create or edit `.vscode/mcp.json` in your workspace (or add to user settings under `mcp.servers` for a global entry):

```json
{
  "servers": {
    "gramene": {
      "type": "http",
      "url": "http://127.0.0.1:8787/mcp"
    }
  }
}
```

Open the Chat view, select **Agent** mode, and the gramene tools will appear in the tools picker.

### Cursor

Create or edit `~/.cursor/mcp.json` (global) or `.cursor/mcp.json` in your project root:

```json
{
  "mcpServers": {
    "gramene": {
      "url": "http://127.0.0.1:8787/mcp"
    }
  }
}
```

Open **Cursor Settings → MCP** to verify the server is listed and active.

### Zed

Open your Zed `settings.json` (`zed: open settings`) and add a `context_servers` entry:

```json
{
  "context_servers": {
    "gramene": {
      "url": "http://127.0.0.1:8787/mcp"
    }
  }
}
```

Zed supports the MCP HTTP transport natively. If your server requires authentication, add a `headers` map:

```json
{
  "context_servers": {
    "gramene": {
      "url": "http://127.0.0.1:8787/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

### OpenAI Codex

Edit `~/.codex/config.toml` (global) or `.codex/config.toml` in a trusted project:

```toml
[mcp_servers.gramene]
url = "http://127.0.0.1:8787/mcp"
```

Or add it from the CLI:

```bash
codex mcp add gramene --url http://127.0.0.1:8787/mcp
```

Both the Codex CLI and the Codex IDE extension share this config file, so you only need to set it up once.

### Continue.dev

Add to `.continue/config.yaml` (or the JSON equivalent) in your project or home directory:

```yaml
mcpServers:
  - name: gramene
    transport:
      type: http
      url: http://127.0.0.1:8787/mcp
```

See the [Continue MCP docs](https://docs.continue.dev/customize/model-context-protocol) for authentication options and tool filtering.

### Any MCP-compliant client

Each site's endpoint is:

```
POST http://<host>:<port>/mcp/<site-id>
Content-Type: application/json
```

Bare `/mcp` serves the first configured site.

It accepts standard MCP JSON-RPC 2.0 messages (`initialize`, `tools/list`, `tools/call`, `prompts/list`, `prompts/get`). Sessions are tracked via the `Mcp-Session-Id` header returned on `initialize` — echo it back on subsequent requests if your client supports session continuity.

If the server is on a remote host, make sure `MCP_ALLOWED_ORIGINS` is set to allow your client's origin, or set it to `*` for unrestricted access.

## Tools

The server exposes 19 tools. They map onto two API endpoint families: `/search` and `/suggest` (Solr-backed) and `/<collection>` (MongoDB-backed).

| Tool | Description |
|---|---|
| `gene_search` | **Start here for filter-style searches.** Runs the same filter tree the web UI uses, so a shared saved view can be executed verbatim. Absorbs expression attributes (categorical *and* numeric), MAKER model quality, faceting/stats and BED export as parameters |
| `gene_tree_view` | **MCP App.** Shows the user an interactive [tbrowse](https://github.com/warelab/tbrowse) gene-tree viewer for a gene's family (see [Gene tree viewer](#gene-tree-viewer-mcp-app)). Takes `gene_id` or `tree_id`; returns only a short summary to the model |
| `variant_genes` | rsID → the genes it falls in, summarized per genome. rsIDs are projected across the pan-genome, so one rsID fans out to hundreds of genes; this returns counts plus a sample rather than the raw documents. `severity` selects all / protein-altering / protein-truncating |
| `expand_gene_set` | Expand seed genes to orthologs, a single ortholog class, paralogs, their whole Compara tree, or a genomic/compara neighbourhood window |
| `gene_sequence` | Genomic/CDS/cDNA/protein sequence for genes, or any interval, from the Ensembl REST mirror. Species is inferred from the index; regions are validated against the assembly |
| `blast_search` | BLAST a DNA or protein sequence against up to 4 genomes of the site, through the [gramene-blast](https://github.com/warelab/gramene-blast) service (`GRAMENE_BLAST_BASE`, default `http://localhost:2502`). `target:'genes'` returns genes (transcript hits collapsed through the index); `target:'genome'` returns loci with the genes annotated there. Protein queries run as tblastn against CDS so every hit maps to a gene. Database names come from `maps.assembly_default`. Resumable without state: a search that outlives the wait is collected by calling again with the same arguments |
| `synteny_blocks` | Synteny blocks from the site's `synteny` collection (loaded from its compara database, since the Ensembl REST API cannot return them). `gene_id` or `genome`+`region`+`start`+`end` returns the blocks overlapping a locus, with the partner interval and orientation; `genome`+`target_genomes` returns how the two genomes' chromosomes correspond; `genome` alone lists the genomes it has synteny with. Coverage is reference-centred and incomplete, so the result separates "no synteny computed for this genome", "none against this target" and a real gap in the blocks |
| `resolve_gene_ids` | Normalize identifiers before anything else — resolves current *and* legacy/alternate ids, and separates resolved / ambiguous / unknown |
| `saved_searches` | Discover published saved views and gene lists; a view's filter tree feeds straight back into `gene_search` |
| `solr_search` | Full Solr query against `/search` — field lists, filters, facets, sorting, pagination. Use for single-gene cards (`q="id:…"`) and to produce facet-count arrays consumed by the client-side enrichment skill |
| `solr_suggest` | Calls `/suggest`. Entry point for free-text concepts (gene name, family, pathway, species, ontology, trait) → `fq_field`/`fq_value`. Always start here before `mongo_find`. Returns the Solr grouped envelope (`grouped.category.groups[].doclist.docs[]`). |
| `solr_search_bool` | Structured AND/OR/NOT boolean queries compiled into `/search` `fq` clauses |
| `solr_graph` | Single-hop `{!graph}` traversal via `/search` (e.g. genomic neighbourhoods through `compara_neighbors_10`). Multi-hop relationships are expressed by chaining two queries |
| `genes_in_region` | Find all genes overlapping a chromosomal interval. Requires `map`, the assembly the coordinates are on |
| `expression_for_genes` | Baseline (TPM/FPKM) and differential (log₂FC) expression by tissue and condition. Joins gene expression fields with `/experiments` and `/assays`. |
| `vep_for_gene` | Germplasm accessions carrying predicted loss-of-function alleles (Ensembl VEP), grouped by consequence, zygosity, and study. Joins with `/germplasm`. |
| `lof_variants_for_gene` | The predicted loss-of-function *variants* in a gene (stop-gained, frameshift, splice, start/stop lost), with position, alleles, source study and per-transcript VEP consequence, from the Ensembl REST mirror. Separates LoF on the canonical transcript from LoF on alternative transcripts only, repairs and de-duplicates EVA insertions that VEP would otherwise drop, and reports missing data as missing (`no_variation_data`, `no_variant_data_in_gene`) rather than as "no LoF". Pairs with `vep_for_gene`, which names the germplasm that carries them |
| `pubmed_for_genes` | PubMed and DOI cross-references for a set of genes (returns IDs only — pipe to a PubMed-focused MCP for bibliographic detail) |
| `mongo_find` | Detail lookup by ID against `/<collection>`. Supports `{_id: x}`, `{_id: {$in: […]}}`, and top-level field-equality filters with optional `$in`. Operators like `$gt`/`$lt`/`$regex`/`$where` are NOT supported by the public API — use `solr_search` for those. |
| `mongo_lookup_by_ids` | Batch-resolve numeric ontology term IDs (or string IDs in other collections) to documents |
| `mongo_list_collections` | List the fixed set of collections served by the API |
| `kb_relations` | Return the search-index ↔ collections field crosswalk (schema documentation) |

**Enrichment / overrepresentation analysis is intentionally not an MCP tool.**
Build foreground and background facet-count arrays via `solr_search` (with
`facet.field` on `GO__ancestors`, `PO__ancestors`, `TO__ancestors`,
`pathways__ancestors`, or `domains__ancestors`) and pass them to a
client-side enrichment skill that operates on (ontology, foreground array,
background array).

## Gene tree viewer (MCP App)

`gene_tree_view` is an [MCP App](https://github.com/modelcontextprotocol/ext-apps): its tool definition carries `_meta.ui.resourceUri = "ui://gramene-mcp/tbrowse.html"`, and a host that supports the `io.modelcontextprotocol/ui` extension (Claude, Claude Desktop, VS Code, …) fetches that resource with `resources/read` and renders it in a sandboxed iframe beside the tool result. Other hosts just get the text summary.

The page is the [tbrowse](https://github.com/warelab/tbrowse) viewer with the tree, labels, MSA, neighbourhood and gene-structure zones. How the pieces fit:

- The tool resolves `gene_id` to its tree and returns `{site, apiBase, treeId, treeField, geneId, geneCount, genomes}` as both text and `structuredContent`. No tree data passes through the conversation.
- The page receives that result from the host, then loads the tree and its companion data directly from the site's REST API with tbrowse-core's `grameneGeneTreeSource` (the loader gramene-search's Homology panel uses).
- `resources/read` declares the site's API origin in `_meta.ui.csp.connectDomains`, so the sandbox allows exactly that origin. Each site (`/mcp/<id>`) gets its own.
- In the viewer, a leaf's tooltip has an "Ask about this gene" button that sends a message to the conversation, and the toolbar has a full-screen toggle when the host offers that display mode.

The page source is in `apps/tbrowse/` (React + tbrowse + `@modelcontextprotocol/ext-apps`, bundled by Vite into one HTML file). The built file, `ui/tbrowse.html`, is committed, so the server still runs with no install. Rebuild it after changing the app or to pick up a new tbrowse release:

```bash
npm run build:ui
```

The server reads the file once at startup, so restart it after a rebuild. If the file is missing, `gene_tree_view` stays available but is not linked to a UI. `MCP_UI_TBROWSE_HTML` overrides the path.

## Workflow prompts

The server also exposes workflow prompts that Claude loads on demand to guide multi-step research tasks:

- **base** — Role definition, query routing, species reference table, and critical conventions
- **gene_lookup** — Search by gene/protein name or molecular function
- **pathway_genes** — List genes in a Plant Reactome pathway for a given species
- **qtl_discovery** — Resolve a free-text trait to a TO term and list matching QTLs
- **qtl_candidate_ranking** — Full pipeline for ranking candidate genes within a QTL interval
- **cross_species_comparison** — Compare a gene across orthologs in multiple species
- **orthologs_paralogs** — Field reference for ortholog / paralog / homolog queries
- **gene_family** — Explore a gene family across species
- **gene_family_expansion** — Per-clade copy counts via `gene_tree` × `taxonomy__ancestors` faceting
- **germplasm_lof** — Find EMS and natural-diversity knockout lines for target genes
- **pav_cnv** — Analyse presence/absence and copy-number variation via facets or chained graph traversal
- **literature_search** — Collect PubMed/DOI cross-references for a gene (and its orthologs) to hand off to a PubMed-focused MCP

## Data model

The public REST API exposes two endpoint families:

**`/search`** (Solr-backed gene documents) — one document per gene, across 30+ plant species. Key field groups:

- Gene identity: `id`, `name`, `description`, `biotype`, `taxon_id`, `region`, `start`, `end`, `strand`
- Species filtering: `taxonomy__ancestors` (plain NCBI taxon IDs at every rank — preferred)
- Ontology ancestors: `GO__ancestors`, `PO__ancestors`, `TO__ancestors`, `pathways__ancestors`, `domains__ancestors`
- Comparative genomics: `gene_tree`, `homology__all_orthologs`, `homology__ortholog_one2one`/`one2many`/`many2many`, `homology__within_species_paralog`, `compara_neighbors_N`, `compara_idx_multi` (PAV/CNV)
- Expression linkage: `expressed_in_gxa_attr_ss` (joins to the `/experiments` and `/assays` collection endpoints)
- Loss-of-function: `VEP__{consequence}__{zygosity}__{species}__{study}__attr_ss`, `VEP__merged__EMS/NAT__attr_ss`
- Literature: `PUBMED__xrefs`

**`/<collection>`** (annotation documents) — used for enrichment and metadata lookups:

| Collection | Contents |
|---|---|
| `genes` | Gene-level metadata |
| `genetrees` | Gene family / homology trees |
| `taxonomy` | NCBI taxonomy nodes |
| `GO`, `PO`, `TO` | Ontology term documents |
| `domains`, `pathways` | InterPro domains and Plant Reactome pathways |
| `assays`, `experiments`, `expression` | Expression study metadata and values |
| `qtls` | QTL records with Trait Ontology annotations |
| `germplasm` | Accession metadata: `pub_id`, `stock_center`, `subpopulation`, genebank URL |
| `maps` | Genome assembly metadata (`in_compara` flag) |

The collection endpoints accept `idList`, `q` (text search), and top-level field-equality filters. They do **not** support range, regex, or `$where`-style operators — use `solr_search` for those.

## Development

```bash
# Auto-reload on file changes
npm run dev

# Run the integration test suite (hits data.gramene.org)
npm test
```

The default test runner targets a server you start separately on `http://127.0.0.1:8787/mcp`; override with `MCP_URL` if you want to point at a different instance.

## Conventions

A few quirks to be aware of when using the tools directly:

- **Gene IDs** must be full stable IDs (e.g. `SORBI_3006G095600`), never abbreviated.
- **Taxon IDs** — filter with `taxonomy__ancestors:<plain NCBI id>` (e.g. `4558` for sorghum). The `taxon_id` *field* on individual gene documents uses `NCBI×1000+suffix` (e.g. `4558001`); avoid filtering on it directly. The `genes_in_region` `taxon_id` parameter takes the plain NCBI ID and applies it as `taxonomy__ancestors`.
- **`solr_graph`** is single-hop by design; depth is hard-coded server-side. Multi-hop relationships are expressed by chaining two graph queries (e.g. orthologs → neighbors).
- **Discovery vs detail.** Always start free-text discovery with `solr_suggest`. Reserve `mongo_find` for fetching detail records once you have a specific ID.
- **Homology field choice.** Default to `homology__all_orthologs`. Use `homology__ortholog_one2one` only for tight pairs (e.g. sorghum ↔ rice); maize is a paleopolyploid, and monocot ↔ Arabidopsis is too distant for stable 1:1 mappings.
- **Species suggestions** work best with an exact-name query (`q: 'name:"Sorghum bicolor"'`) rather than a fuzzy `term:` lookup. The same applies to pathway and Trait Ontology lookups (`fq: ['category:Trait Ontology']`).
- **Expression data** is richest for sorghum; VEP loss-of-function data covers sorghum, maize, and several rice genomes.
