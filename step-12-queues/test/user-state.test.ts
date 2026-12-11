import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DRAFT_TTL_MS, WINDOW_MS, WRITE_LIMIT, type Draft } from "../src/state/user-state";
import { tenantObjectName } from "../src/tenant";

// Step 11: the UserState Durable Object on its own, without /mcp. Each test
// uses fresh names, so the objects start empty.

let n = 0;
/** A fresh (company, user) pair and its object, named exactly as the server names it. */
function fresh(user = `user${++n}`, org = `org${n}`) {
  const name = tenantObjectName({ orgId: org, userId: user });
  return { name, stub: exports.UserState.getByName(name) };
}

describe("naming", () => {
  it("names the object org:<orgId>:user:<userId> from the verified IDs", () => {
    expect(tenantObjectName({ orgId: "org_1", userId: "u_9" })).toBe("org:org_1:user:u_9");
    // A part with ":" could forge another name, so it is refused.
    expect(() => tenantObjectName({ orgId: "org_1:user:u_9", userId: "x" })).toThrow();
  });

  it("gives the same user ID in two companies two separate objects", async () => {
    const inA = fresh("same-user", "company-a");
    const inB = fresh("same-user", "company-b");
    expect(inA.name).not.toBe(inB.name);
    await inA.stub.updateDraft({ customer: "Alpha Customer", lines: [{ product: "Black Tea 500g", quantity: 3 }] });
    const b = await inB.stub.viewDraft();
    expect(b.customer).toBeNull();
    expect(b.lines).toEqual([]);
    // And A's rate limit is not B's: using up A's leaves B untouched.
    for (let i = 0; i < WRITE_LIMIT; i++) await inA.stub.takeWriteSlot();
    expect((await inA.stub.takeWriteSlot()).ok).toBe(false);
    expect(await inB.stub.takeWriteSlot()).toEqual({ ok: true, remaining: WRITE_LIMIT - 1 });
  });
});

describe("rate limit", () => {
  it(`lets exactly ${WRITE_LIMIT} of 30 truly simultaneous calls through`, async () => {
    const { stub } = fresh();
    // All 30 start before any finishes. The object runs them one at a time,
    // and takeWriteSlot never awaits, so no two can read the same count.
    const slots = await Promise.all(Array.from({ length: 30 }, () => stub.takeWriteSlot()));
    expect(slots.filter((s) => s.ok)).toHaveLength(WRITE_LIMIT);
    const refused = slots.filter((s) => !s.ok) as { retryAfterMs: number }[];
    expect(refused).toHaveLength(30 - WRITE_LIMIT);
    for (const r of refused) {
      expect(r.retryAfterMs).toBeGreaterThan(0);
      expect(r.retryAfterMs).toBeLessThanOrEqual(WINDOW_MS);
    }
  });

  it("frees a slot once the oldest call is a minute old (a sliding window)", async () => {
    const { stub } = fresh();
    for (let i = 0; i < WRITE_LIMIT; i++) await stub.takeWriteSlot();
    expect((await stub.takeWriteSlot()).ok).toBe(false);
    // Move the oldest call back past the window, as if a minute had passed for it.
    await runInDurableObject(stub, (_obj, state) => {
      const calls = state.storage.kv.get<number[]>("write-calls")!;
      calls[0] = Date.now() - WINDOW_MS - 1;
      state.storage.kv.put("write-calls", calls);
    });
    expect((await stub.takeWriteSlot()).ok).toBe(true);
    expect((await stub.takeWriteSlot()).ok).toBe(false);
  });
});

describe("draft", () => {
  it("sets quantities (not adds), removes a line with 0, and keeps the customer", async () => {
    const { stub } = fresh();
    await stub.updateDraft({ customer: "Gulberg Superstore", lines: [{ product: "Black Tea 500g", quantity: 2 }] });
    await stub.updateDraft({ lines: [{ product: "black tea 500g", quantity: 5 }, { product: "Green Tea 250g", quantity: 1 }] });
    let draft = await stub.viewDraft();
    expect(draft.customer).toBe("Gulberg Superstore");
    // One line per product, whatever the capitals (add_to_draft always sends the
    // catalog's spelling; the object keeps the latest one it was given).
    expect(draft.lines).toEqual([
      { product: "black tea 500g", quantity: 5 },
      { product: "Green Tea 250g", quantity: 1 },
    ]);
    await stub.updateDraft({ lines: [{ product: "Green Tea 250g", quantity: 0 }] });
    draft = await stub.viewDraft();
    expect(draft.lines).toEqual([{ product: "black tea 500g", quantity: 5 }]);
  });

  it("locks the draft while it is submitted, so a second submit or an edit is refused", async () => {
    const { stub } = fresh();
    await stub.updateDraft({ customer: "Gulberg Superstore", lines: [{ product: "Black Tea 500g", quantity: 2 }] });
    const [first, second] = await Promise.all([stub.beginSubmit(), stub.beginSubmit()]);
    expect([first.ok, second.ok].sort()).toEqual([false, true]);
    const winner = (first.ok ? first : second) as { token: string };
    expect((await stub.updateDraft({ lines: [{ product: "X", quantity: 1 }] })).ok).toBe(false);
    expect((await stub.clearDraft()).ok).toBe(false);
    // A stale token (from some other submit) can't clear it.
    await stub.finishSubmit("not-the-token", "SO-1");
    expect((await stub.viewDraft()).lines).toHaveLength(1);
    // The real one clears it and remembers the order.
    await stub.finishSubmit(winner.token, "SO-2001");
    const after = await stub.viewDraft();
    expect(after.lines).toEqual([]);
    expect(after.lastSubmitted?.orderNo).toBe("SO-2001");
    expect(await stub.beginSubmit()).toMatchObject({ ok: false, reason: "empty" });
  });

  it("keeps the draft unchanged when the submit is aborted", async () => {
    const { stub } = fresh();
    await stub.updateDraft({ customer: "Gulberg Superstore", lines: [{ product: "Black Tea 500g", quantity: 2 }] });
    const start = (await stub.beginSubmit()) as { token: string };
    await stub.abortSubmit(start.token);
    const draft = await stub.viewDraft();
    expect(draft.submitting).toBe(false);
    expect(draft.lines).toHaveLength(1);
  });

  it("won't submit a draft without a customer", async () => {
    const { stub } = fresh();
    await stub.updateDraft({ lines: [{ product: "Black Tea 500g", quantity: 2 }] });
    expect(await stub.beginSubmit()).toMatchObject({ ok: false, reason: "no_customer" });
  });
});

describe("alarm", () => {
  it("is set for 24 hours after the draft's last change", async () => {
    const { stub } = fresh();
    await stub.updateDraft({ customer: "Gulberg Superstore", lines: [] });
    const { alarm, updatedAt } = await runInDurableObject(stub, async (_obj, state) => ({
      alarm: await state.storage.getAlarm(),
      updatedAt: state.storage.kv.get<Draft>("draft")!.updatedAt,
    }));
    expect(alarm).toBe(updatedAt + DRAFT_TTL_MS);
  });

  it("clears a draft left untouched for 24 hours", async () => {
    const { stub } = fresh();
    await stub.updateDraft({ customer: "Gulberg Superstore", lines: [{ product: "Black Tea 500g", quantity: 2 }] });
    // Pretend the last change was 25 hours ago, then let the alarm run now.
    await runInDurableObject(stub, async (_obj, state) => {
      const draft = state.storage.kv.get<Draft>("draft")!;
      state.storage.kv.put("draft", { ...draft, updatedAt: Date.now() - DRAFT_TTL_MS - 60 * 60 * 1000 });
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await stub.viewDraft()).lines).toEqual([]);
  });

  it("keeps a draft changed since, and sets the alarm again from the new time", async () => {
    const { stub } = fresh();
    await stub.updateDraft({ customer: "Gulberg Superstore", lines: [{ product: "Black Tea 500g", quantity: 2 }] });
    await runInDurableObject(stub, (_obj, state) => state.storage.setAlarm(Date.now() + 60_000));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await stub.viewDraft()).lines).toHaveLength(1);
    const alarm = await runInDurableObject(stub, (_obj, state) => state.storage.getAlarm());
    expect(alarm).toBeGreaterThan(Date.now() + DRAFT_TTL_MS - 60_000);
  });
});
