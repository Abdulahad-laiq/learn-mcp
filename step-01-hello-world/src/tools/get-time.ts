import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const GetTimeInput = z.object({
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe(
      "An IANA timezone name such as \"Asia/Karachi\", \"Europe/London\" or \"America/New_York\". " +
        "Leave it out to get the time in UTC.",
    ),
});

const GetTimeOutput = z.object({
  timezone: z.string().describe("The IANA timezone the time is shown in."),
  iso: z.string().describe("The current instant as an ISO 8601 timestamp in UTC."),
  localTime: z.string().describe("The current date and time in that timezone, written for people."),
});

// Intl throws a RangeError for a timezone it doesn't know, so we check first
// and return an error the model can recover from instead of a crash.
function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

export function registerGetTime(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Get the current date and time, optionally in a given IANA timezone. Use this when the user asks what time " +
        "or date it is, anywhere in the world. Convert a city or country to its IANA timezone first " +
        "(for example Lahore is \"Asia/Karachi\").",
      inputSchema: GetTimeInput,
      outputSchema: GetTimeOutput,
      annotations: {
        // Read-only, so destructiveHint and idempotentHint don't apply (the
        // spec only reads them when readOnlyHint is false). It calls nothing
        // outside the server, so it isn't open-world.
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      if (!isValidTimezone(zone)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${zone}" is not a valid IANA timezone. Try a name like "Asia/Karachi" or "Europe/London", or leave timezone out for UTC.`,
            },
          ],
        };
      }

      const now = new Date();
      const localTime = new Intl.DateTimeFormat("en-GB", {
        timeZone: zone,
        dateStyle: "full",
        timeStyle: "long",
      }).format(now);
      const output = { timezone: zone, iso: now.toISOString(), localTime };

      return {
        content: [{ type: "text", text: `It is ${localTime} (${zone}).` }],
        structuredContent: output,
      };
    },
  );
}
