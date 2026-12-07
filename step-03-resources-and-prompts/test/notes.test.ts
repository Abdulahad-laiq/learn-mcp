import { describe, expect, it } from "vitest";
import { callTool, SLOW } from "./mcp";

describe("notes tools", () => {
  it("creates a note, reads it back, lists it and deletes it", async () => {
    const created = await callTool("create_note", {
      title: "Call Ali Traders",
      body: "Ask about the late invoice for order 1042.",
      category: "customer",
    });
    const id = created.result.structuredContent.id as string;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);

    const fetched = await callTool("get_note", { id });
    expect(fetched.result.structuredContent).toMatchObject({
      id,
      title: "Call Ali Traders",
      body: "Ask about the late invoice for order 1042.",
      category: "customer",
    });

    const listed = await callTool("list_notes", {});
    const notes = listed.result.structuredContent.notes as { id: string }[];
    expect(notes.map((n) => n.id)).toContain(id);

    const deleted = await callTool("delete_note", { id });
    expect(deleted.result.structuredContent).toEqual({ id, title: "Call Ali Traders", deleted: true });

    const gone = await callTool("get_note", { id });
    expect(gone.result.isError).toBe(true);
    expect(gone.result.content[0]!.text).toContain("list_notes");
  }, SLOW);

  it("defaults the category to general", async () => {
    const created = await callTool("create_note", { title: "Stock count", body: "Friday at 5 pm." });
    expect(created.result.structuredContent.category).toBe("general");
  }, SLOW);

  it("pages through notes with the cursor", async () => {
    for (let i = 0; i < 3; i++) {
      await callTool("create_note", { title: `Paged note ${i}`, body: "x" });
    }
    const first = await callTool("list_notes", { limit: 2 });
    expect((first.result.structuredContent.notes as unknown[]).length).toBe(2);
    const cursor = first.result.structuredContent.nextCursor;
    expect(typeof cursor).toBe("string");

    const second = await callTool("list_notes", { limit: 2, cursor });
    expect((second.result.structuredContent.notes as unknown[]).length).toBeGreaterThan(0);
  }, SLOW);

  it("rejects input that breaks the schema with a message that says how to fix it", async () => {
    const badCategory = await callTool("create_note", { title: "x", body: "y", category: "invoice" });
    expect(badCategory.result.isError).toBe(true);
    expect(badCategory.result.content[0]!.text).toContain("customer, order, supplier, general");

    const noTitle = await callTool("create_note", { body: "y" });
    expect(noTitle.result.isError).toBe(true);
    expect(noTitle.result.content[0]!.text).toContain("title: is required");

    const badId = await callTool("delete_note", { id: "not-a-uuid" });
    expect(badId.result.isError).toBe(true);
    expect(badId.result.content[0]!.text).toContain("Get one from list_notes");

    const tooMany = await callTool("list_notes", { limit: 500 });
    expect(tooMany.result.isError).toBe(true);
    expect(tooMany.result.content[0]!.text).toContain("at most 50");
  }, SLOW);

  it("returns a recoverable error when deleting a note that does not exist", async () => {
    const reply = await callTool("delete_note", { id: crypto.randomUUID() });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]!.text).toContain("list_notes");
  }, SLOW);

  it("answers 20 concurrent create_note calls, each with its own note", async () => {
    // Fired all at once, so they overlap inside the same isolate. Each reply
    // must hold exactly the note its own request created.
    const titles = Array.from({ length: 20 }, (_, i) => `Concurrent ${i + 1}`);
    const replies = await Promise.all(titles.map((title) => callTool("create_note", { title, body: title })));
    for (const [i, reply] of replies.entries()) {
      expect(reply.result.structuredContent).toMatchObject({ title: titles[i], body: titles[i] });
    }
    const ids = new Set(replies.map((r) => r.result.structuredContent.id));
    expect(ids.size).toBe(20);
  }, SLOW);
});
