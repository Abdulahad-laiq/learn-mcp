import { describe, expect, it } from "vitest";
import { rpc, SLOW } from "./mcp";

interface PromptList {
  prompts: { name: string; title?: string; arguments?: { name: string; required?: boolean }[] }[];
}
interface GetPrompt {
  description?: string;
  messages: { role: string; content: { type: string; text: string } }[];
}

describe("summarize_notes prompt", () => {
  it("is listed with one optional tag argument", async () => {
    const reply = await rpc<PromptList>("prompts/list");
    const prompt = reply.result.prompts.find((p) => p.name === "summarize_notes");
    expect(prompt).toBeDefined();
    expect(prompt!.arguments).toEqual([expect.objectContaining({ name: "tag" })]);
    expect(prompt!.arguments![0]!.required).not.toBe(true);
  }, SLOW);

  it("without a tag, asks for all notes and points the model at the tools and resources", async () => {
    const reply = await rpc<GetPrompt>("prompts/get", { name: "summarize_notes", arguments: {} });
    expect(reply.result.messages).toHaveLength(1);
    const { role, content } = reply.result.messages[0]!;
    expect(role).toBe("user");
    expect(content.text).toContain("all my notes");
    for (const name of ["list_notes", "get_note", "note://"]) expect(content.text).toContain(name);
  }, SLOW);

  it("with a tag, limits the summary to that category", async () => {
    const reply = await rpc<GetPrompt>("prompts/get", { name: "summarize_notes", arguments: { tag: "supplier" } });
    expect(reply.result.messages[0]!.content.text).toContain('category is "supplier"');
  }, SLOW);

  it("rejects an unknown tag with -32602 and lists the valid ones", async () => {
    const reply = await rpc("prompts/get", { name: "summarize_notes", arguments: { tag: "invoice" } });
    expect(reply.error?.code).toBe(-32602);
    expect(reply.error?.message).toContain("customer, order, supplier, general");
  }, SLOW);
});
