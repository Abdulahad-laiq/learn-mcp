import { McpServer, type ServerNotifier } from "@modelcontextprotocol/server";
import { registerSummarizeNotes } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/notes";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListNotes } from "./tools/list-notes";

/**
 * The factory the handler calls on every request. It builds a brand-new
 * McpServer and registers the tools, resources and prompt, so no two requests
 * ever share a server or anything that was set while answering one of them. The notes themselves
 * live in Workers KV (see notes-store.ts), never in this server object.
 *
 * `notify` is the handler's notifier, passed in rather than imported, so the
 * tools that change the list of notes can say so without knowing about the
 * handler.
 */
export function createServer(notify: ServerNotifier): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "1.0.0",
  });

  registerListNotes(server);
  registerGetNote(server);
  registerCreateNote(server, notify);
  registerDeleteNote(server, notify);
  registerListCompanyMembers(server);

  registerNoteResources(server);

  registerSummarizeNotes(server);

  return server;
}
