import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { signUpAndConnect, type TestUser } from "./auth";
import { callTool, rpc, SLOW, useToken } from "./mcp";

/** The company (org_id) inside a user's access token. */
function orgIdOf(user: TestUser): string {
  const payload = user.token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload)).org_id;
}

describe("each user sees only their own notes", () => {
  let ayesha: TestUser;
  let bilal: TestUser;
  let noteId: string;

  beforeAll(async () => {
    ayesha = await signUpAndConnect("Ayesha");
    bilal = await signUpAndConnect("Bilal");
    useToken(ayesha.token);
    const created = await callTool("create_note", {
      title: "Ayesha's supplier price",
      body: "Rice is 4,200 a bag from next week.",
      category: "supplier",
    });
    noteId = created.result.structuredContent.id as string;
  }, SLOW);

  it("stores the note under the owner's company and user", async () => {
    const key = `org:${orgIdOf(ayesha)}:user:${ayesha.userId}:note:${noteId}`;
    expect(await env.NOTES.get(key)).not.toBeNull();
    // Nothing is left at the old, unscoped step 03 key.
    expect(await env.NOTES.get(`note:${noteId}`)).toBeNull();
  });

  it("does not let another user read, list, attach or delete it, even with its ID", async () => {
    useToken(bilal.token);

    const read = await callTool("get_note", { id: noteId });
    expect(read.result.isError).toBe(true);
    expect(read.result.content[0]!.text).toContain("No note has the ID");

    const listed = await callTool("list_notes", {});
    expect((listed.result.structuredContent.notes as { id: string }[]).map((n) => n.id)).not.toContain(noteId);

    const resources = await rpc<{ resources: { uri: string }[] }>("resources/list");
    expect(resources.result.resources.map((r) => r.uri)).not.toContain(`note://${noteId}`);
    const attached = await rpc("resources/read", { uri: `note://${noteId}` });
    expect(attached.error).toBeDefined();

    const deleted = await callTool("delete_note", { id: noteId });
    expect(deleted.result.isError).toBe(true);

    // Ayesha still has her note.
    useToken(ayesha.token);
    const stillThere = await callTool("get_note", { id: noteId });
    expect(stillThere.result.structuredContent.title).toBe("Ayesha's supplier price");
  }, SLOW);
});

describe("list_company_members is admin-only", () => {
  it("lists the company for its owner", async () => {
    const owner = await signUpAndConnect("Owner Omar");
    useToken(owner.token);
    const reply = await callTool("list_company_members", {});
    expect(reply.result.isError).toBeFalsy();
    expect(reply.result.structuredContent).toMatchObject({
      total: 1,
      members: [{ name: "Owner Omar", role: "owner" }],
    });
  }, SLOW);

  it("refuses a member with a 403-style error, on the very next call after a demotion", async () => {
    const user = await signUpAndConnect("Member Maryam");
    useToken(user.token);
    // Demoted to member after connecting: the role is read on every request,
    // so the same token now gets the member's answer.
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?").bind(user.userId).run();

    const reply = await callTool("list_company_members", {});
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]!.text).toMatch(/^Forbidden \(403\)/);
    expect(reply.result.structuredContent).toBeUndefined();
  }, SLOW);
});
