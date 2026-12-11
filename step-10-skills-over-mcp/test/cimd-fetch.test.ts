import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource } from "../src/auth/cimd-fetch";

// Our fetcher for Client ID Metadata Documents must never follow a redirect
// (a client could bounce us to an address it doesn't own), but must pass a
// 304 Not Modified through, because cimd() revalidates a cached document with
// If-None-Match and treats 304 as "still valid".

const DOC_URL = "https://client.example/oauth/client.json";

afterEach(() => vi.restoreAllMocks());

/** Stubs the runtime's fetch with one canned response and records the calls. */
function stubFetch(response: Response) {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
}

describe("fetchClientMetadataResource", () => {
  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses to follow a ${status} redirect`, async () => {
      const fetchSpy = stubFetch(
        new Response(null, { status, headers: { location: "https://somewhere-else.example/evil.json" } }),
      );

      const response = await fetchClientMetadataResource(DOC_URL);

      // Handed back as-is: cimd() turns any non-200 into invalid_client.
      expect(response.status).toBe(status);
      // Exactly one request, to the client's own URL, with redirects off.
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0]!;
      expect(String(url)).toBe(DOC_URL);
      expect(init?.redirect).toBe("manual");
    });
  }

  it("lets a 304 Not Modified through, keeping the If-None-Match header", async () => {
    const fetchSpy = stubFetch(new Response(null, { status: 304, headers: { etag: '"v1"' } }));

    const response = await fetchClientMetadataResource(DOC_URL, { headers: { "if-none-match": '"v1"' } });

    expect(response.status).toBe(304);
    const [, init] = fetchSpy.mock.calls[0]!;
    expect(new Headers(init?.headers).get("if-none-match")).toBe('"v1"');
    expect(init?.redirect).toBe("manual");
  });

  it("returns a 200 document unchanged", async () => {
    stubFetch(Response.json({ client_id: DOC_URL, client_name: "Example" }));
    const response = await fetchClientMetadataResource(DOC_URL);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ client_name: "Example" });
  });

  it("gives up on a server that never answers", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    const controller = new AbortController();
    const pending = fetchClientMetadataResource(DOC_URL, { signal: controller.signal });
    controller.abort(new Error("caller gave up"));
    await expect(pending).rejects.toThrow("caller gave up");
  });
});
