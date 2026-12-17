// Builds each React widget into ONE self-contained HTML file in widgets/dist/:
// React, the MCP Apps client (@modelcontextprotocol/ext-apps) and the CSS are
// all inlined. The host shows a widget in a sandboxed frame that blocks
// scripts from other sites, so a widget that loads anything from a CDN
// renders blank (book lesson 20.6). The Worker imports these files as text
// and serves them as ui:// resources (src/widgets/resources.ts).
//
//   npm run build:widgets
//
// dev, test and deploy run it first, so the served HTML is never stale.

import react from "@vitejs/plugin-react";
import { readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "widgets") + "/";
const outDir = join(root, "dist") + "/";

// One widget per *.html file in widgets/ (table.html, chart.html, ...).
const pages = readdirSync(root).filter((name) => name.endsWith(".html") && statSync(root + name).isFile());

let first = true;
for (const page of pages) {
  await build({
    root,
    configFile: false,
    logLevel: "warn",
    plugins: [react(), viteSingleFile()],
    build: {
      outDir,
      // Empty the folder once, before the first widget, then add to it.
      emptyOutDir: first,
      rollupOptions: { input: root + page },
      // The payload budget: a widget that grows past this is worth a look.
      chunkSizeWarningLimit: 600,
    },
  });
  first = false;
  const kb = Math.round(statSync(outDir + page).size / 1024);
  console.log(`Built widgets/dist/${page} (${kb} KB)`);
}
