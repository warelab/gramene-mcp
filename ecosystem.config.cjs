module.exports = {
  apps: [
    {
      name: "gramene-mcp",
      script: "server.mjs",
      cwd: __dirname,
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      max_restarts: 10,
      env: {
        // Each site is served at /mcp/<id>. The first entry also answers the
        // bare /mcp path, so existing clients stay on sorghum_v11. Descriptions
        // are sent to MCP clients so they can tell the sites apart.
        GRAMENE_SITES: JSON.stringify([
          {
            id: "sorghum_v11",
            apiBase: "https://data.sorghumbase.org/sorghum_v11",
            description:
              "SorghumBase release 11: a sorghum pan-genome resource with 120 Sorghum genomes " +
              "plus reference outgroups (maize, rice, Arabidopsis, grape, poplar, Selaginella, " +
              "Chlamydomonas, Drosophila).",
          },
          {
            id: "v70",
            apiBase: "https://data.gramene.org/v70",
            description:
              "Gramene release 70: comparative genomics across 267 plant and algal genomes, " +
              "including pan-genome sets for barley (77 genomes), oats (33), rice (26) and " +
              "wheat (24).",
          },
          {
            id: "v69",
            apiBase: "https://data.gramene.org/v69",
            description:
              "Gramene release 69: comparative genomics across 233 plant and algal genomes, " +
              "including pan-genome sets for barley (77 genomes), rice (26) and wheat (24).",
          },
          {
            id: "oryza_v9",
            apiBase: "https://data.gramene.org/oryza_v9",
            description:
              "Gramene Oryza release 9: a rice pan-genome resource with 28 Oryza genomes " +
              "plus outgroups (Leersia, maize, sorghum, Arabidopsis, grape, Selaginella, " +
              "Chlamydomonas, Drosophila).",
          },
          {
            id: "maize_v6",
            apiBase: "https://data.gramene.org/maize_v6",
            description:
              "Gramene Maize release 6: a maize pan-genome resource with 56 Zea genomes " +
              "plus outgroups (sorghum, rice, Arabidopsis, grape, Selaginella, " +
              "Chlamydomonas, Drosophila).",
          },
          {
            id: "grapevine_v5",
            apiBase: "https://data.gramene.org/grapevine_v5",
            description:
              "Gramene Grapevine release 5: a grapevine pan-genome resource with 30 Vitis genomes " +
              "plus outgroups (Arabidopsis, tomato, rice, sorghum, Selaginella, " +
              "Chlamydomonas, Drosophila).",
          },
        ]),
        MCP_HOST: "squam.cshl.edu",
        MCP_PORT: "11065",
        // gramene-blast (the Ensembl browsers' BLAST backend) runs on this host; blast_search
        // calls it directly. It has no public route.
        GRAMENE_BLAST_BASE: "http://localhost:2502",
        MCP_ALLOWED_ORIGINS: "http://localhost:3000,http://127.0.0.1:3000",
        // Every tool call is appended here, and the usage dashboards (/mcp[/<site>]/usage) are
        // rebuilt from it at startup. Without it, usage history is lost on every restart.
        MCP_LOG_FILE: "/scratch/olson/logs/gramene-mcp.log",
      },
    },
  ],
};
