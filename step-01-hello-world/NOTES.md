# Step 01: Hello World notes

**Live MCP URL:** https://learn-mcp-step-01.nafees-banquet123.workers.dev/mcp

A minimal remote MCP server on Cloudflare Workers, with two read-only tools:

- `greet` takes a required `name` and returns a greeting.
- `get_time` takes an optional IANA `timezone` (UTC if left out) and returns the current time.

`src/index.ts` creates the handler once with `createMcpHandler(createServer)`. For every request, the handler calls `createServer()` in `src/server.ts`, which builds a fresh `McpServer` and registers the tools. Nothing about a request is kept in module scope.

## Where to run the commands

Windows Smart App Control blocks `workerd`, the local Workers runtime, on this PC. So run every npm and wrangler command in WSL (Ubuntu, Node 22 through nvm), in the same folder on D:. GitHub Desktop keeps working on Windows.

```bash
wsl -d Ubuntu --cd /mnt/d/Learning/GIAIC/Hackathon_1/learn-mcp/step-01-hello-world
npm ci              # first time only, installs the Linux packages
```

## Run it locally

```bash
npm run dev -- --ip 127.0.0.1
```

The server answers at `http://127.0.0.1:8787/mcp`. To inspect it, run this in Windows PowerShell (use `npx.cmd`, because PowerShell blocks `npx.ps1`):

```powershell
npx.cmd @modelcontextprotocol/inspector@2.18.0
```

In the Inspector, set **Transport** to **Streamable HTTP** and **URL** to `http://127.0.0.1:8787/mcp`, then click **Connect**, open **Tools** and click **List Tools**.

## Test it

```bash
npm run typecheck   # wrangler types, then tsc for src/ and test/
npm test            # Vitest in the Workers runtime
```

`test/stateless.test.ts` sends 20 concurrent `greet` calls with different names and checks that each reply has its own id and exactly its own greeting.

## Deploy it

```bash
npx wrangler login  # once; approve in the browser
npm run deploy      # wrangler deploy
```

The Worker is `learn-mcp-step-01`. Clients connect to the URL at the top of this file, with `/mcp` on the end.

## Practice questions

Practice: I answered all ten practice questions on my own, then checked them against the answers and read the explanations for the ones I got wrong.

## Reflection

- **What I learned:** I learned how to develop own mcp server. Explore the use of wrangler for direct conversation to cloudflare through command line.
- **What was hard and how I got past it:** Initially the start of the project is difficult to understand from where to start.
- **What I will learn next on my own:** I should explore transport port more in near future.
