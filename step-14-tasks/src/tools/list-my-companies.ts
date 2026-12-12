import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listMyCompanies } from "../auth/company-admin";
import { getTenant, ROLES } from "../tenant";
import { withStorageErrors } from "./errors";

const ListMyCompaniesInput = z.object({});

const ListMyCompaniesOutput = z.object({
  companies: z
    .array(
      z.object({
        name: z.string(),
        role: z.enum(ROLES).describe("Your role there: owner, admin or member."),
        current: z.boolean().describe("True for the company this connection works in."),
      }),
    )
    .describe("Every company you belong to, the one you joined first first."),
  how_to_switch: z.string().describe("How to work in a different company: reconnect and pick it."),
});

const HOW_TO_SWITCH =
  "This connection works in one company for its whole life, and no tool can change that. " +
  "To work in another company, disconnect this server in Claude or ChatGPT, connect it again, and choose that company when asked.";

export function registerListMyCompanies(server: McpServer): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List every company the user belongs to, with their role in each, and mark the one this connection works in. " +
        "Use it when the user asks which companies they can use, or asks to switch company. There is no tool that " +
        "switches: tell the user to disconnect and reconnect the server and pick the other company.",
      inputSchema: ListMyCompaniesInput,
      outputSchema: ListMyCompaniesOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      const caller = getTenant(ctx);
      return withStorageErrors("list_my_companies", "It only reads, so it is safe to try again.", async () => {
        const companies = await listMyCompanies(caller);
        const lines = companies.map((c) => `- ${c.name} (${c.role})${c.current ? " ← this connection" : ""}`);
        return {
          content: [{ type: "text", text: `You belong to ${companies.length} company(ies):\n${lines.join("\n")}\n\n${HOW_TO_SWITCH}` }],
          structuredContent: { companies, how_to_switch: HOW_TO_SWITCH },
        };
      });
    },
  );
}
