import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// One schema gives the TypeScript type, the runtime check and the JSON Schema.
const GreetInput = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe("The name of the person to greet, for example \"Ayesha\"."),
});

const GreetOutput = z.object({
  greeting: z.string().describe("The greeting text."),
});

export function registerGreet(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Say hello to a person by name. Use this when the user asks you to greet, welcome or say hello to someone. " +
        "Do not use it to tell the time; use get_time for that.",
      inputSchema: GreetInput,
      outputSchema: GreetOutput,
      annotations: {
        // Changes nothing and calls nothing outside the server.
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const output = { greeting: `Hello, ${name}! Welcome to Stockroom's MCP server.` };
      return {
        content: [{ type: "text", text: output.greeting }],
        structuredContent: output,
      };
    },
  );
}
