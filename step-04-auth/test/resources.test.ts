import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, mcpRequest, rpc, SLOW } from "./mcp";

interface ResourceList {
  resources: { uri: string; name: string; mimeType?: string }[];
}
interface TemplateList {
  resourceTemplates: { uriTemplate: string; name: string }[];
}
interface ReadResult {
  contents: { uri: string; mimeType?: string; text: string }[];
}

async function createNote(title: string): Promise<string> {
  const created = await callTool("create_note", { title, body: `Body of ${title}`, category: "order" });
  return created.result.structuredContent.id as string;
}

describe("notes as resources", () => {
  it("publishes the note://{id} template", async () => {
    const reply = await rpc<TemplateList>("resources/templates/list");
    expect(reply.result.resourceTemplates).toContainEqual(
      expect.objectContaining({ name: "note", uriTemplate: "note://{id}" }),
    );
  }, SLOW);

  it("lists a new note and reads its text", async () => {
    const id = await createNote("Reorder bolts");
    const uri = `note://${id}`;

    const listed = await rpc<ResourceList>("resources/list");
    expect(listed.result.resources).toContainEqual(
      expect.objectContaining({ uri, name: "Reorder bolts", mimeType: "text/markdown" }),
    );

    const read = await rpc<ReadResult>("resources/read", { uri });
    expect(read.result.contents).toHaveLength(1);
    expect(read.result.contents[0]).toMatchObject({ uri, mimeType: "text/markdown" });
    expect(read.result.contents[0]!.text).toContain("# Reorder bolts");
    expect(read.result.contents[0]!.text).toContain("Body of Reorder bolts");
  }, SLOW);

  it("answers an unknown or malformed note with -32602, not empty contents", async () => {
    for (const uri of [`note://${crypto.randomUUID()}`, "note://not-a-uuid"]) {
      const reply = await rpc("resources/read", { uri });
      expect(reply.error?.code).toBe(-32602);
      expect(reply.error?.message).toContain("list_notes");
    }
  }, SLOW);

  it("drops a deleted note from the list", async () => {
    const id = await createNote("Short-lived note");
    await callTool("delete_note", { id });
    const listed = await rpc<ResourceList>("resources/list");
    expect(listed.result.resources.map((r) => r.uri)).not.toContain(`note://${id}`);
  }, SLOW);

  it("accepts a subscriptions/listen stream for resource list changes", async () => {
    // This checks the stream opens and the server honours resourcesListChanged
    // (which it only does because resources declare listChanged). Seeing the
    // notification itself arrive is checked by hand with curl against
    // npm run dev (NOTES.md): the test runtime cannot read a stream that another
    // request writes to ("Cannot perform I/O on behalf of a different request"),
    // although wrangler dev and a deployed Worker can.
    const abort = new AbortController();
    const response = await exports.default.fetch("http://localhost/mcp", {
      ...mcpRequest("subscriptions/listen", { notifications: { resourcesListChanged: true } }),
      signal: abort.signal,
    });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();

    let text = "";
    while (!text.includes("\n\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += value;
    }
    const data = text.split("\n").find((l) => l.startsWith("data:"));
    const ack = JSON.parse(data!.slice("data:".length));
    expect(ack.method).toBe("notifications/subscriptions/acknowledged");
    expect(ack.params.notifications).toEqual({ resourcesListChanged: true });

    abort.abort();
    await reader.cancel().catch(() => {});
  }, SLOW);
});
