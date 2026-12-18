import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import { localStateDir } from "./scripts/local-state.ts";

// How cf builds the Worker: Cloudflare's Vite plugin reads cloudflare.config.ts
// for the Worker and its bindings. The widgets are built separately, first
// (npm run build:widgets, see scripts/build-widgets.ts), and the Worker imports
// the finished HTML files as text.
export default defineConfig({
  plugins: [
    cloudflare({
      // Local data for npm run dev; see scripts/local-state.ts for why it can move.
      persistState: localStateDir() ? { path: localStateDir()! } : true,
    }),
  ],
  // npm run dev serves the Worker here. Port 8787, as under Wrangler, so
  // BETTER_AUTH_URL in .dev.vars and the MCP Inspector URL stay the same.
  server: { port: 8787, strictPort: true },
  resolve: {
    alias: {
      // Better Auth imports "zod/v4" while the MCP SDK and our code import
      // "zod". Without this, the bundle holds two copies of Zod and the Worker
      // stops at startup with "ZodLazy is not a constructor". One copy for
      // everyone. (It was `alias` in wrangler.jsonc before step 09.)
      "zod/v4": "zod",
    },
  },
});
