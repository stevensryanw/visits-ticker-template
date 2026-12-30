import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchVisits, listZones, type Zone } from "../src/analytics";

const NOW = Date.parse("2026-12-29T14:03:20Z");
const zone = (i: number, accountId = "acc"): Zone => ({ id: `z${i}`, name: `s${i}.com`, accountId });
type Call = { url: string; headers: Headers; body: { query: string; variables: Record<string, unknown> } | null };

function mockFetch(reply: (call: Call) => unknown, status = 200) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const text = await request.text();
    const call = { url: request.url, headers: request.headers, body: text ? JSON.parse(text) : null };
    calls.push(call);
    return Response.json(reply(call), { status });
  });
  return calls;
}
const graph = (zones: unknown[]) => ({ data: { viewer: { accounts: [{ zones }] } }, errors: null });
const quiet = (id: string) => ({ zoneTag: id, w0: [], w1: [], w2: [], w3: [], w4: [], w5: [], w6: [] });

afterEach(() => vi.unstubAllGlobals());

describe("listZones", () => {
  it("combines every page of active zones", async () => {
    const calls = mockFetch(({ url }) => {
      const page = Number(new URL(url).searchParams.get("page"));
      return {
        success: true,
        result: [{ id: `z${page}`, name: `s${page}.com`, account: { id: "acc" } }],
        result_info: { total_pages: 2 },
      };
    });
    expect(await listZones("tok")).toEqual([zone(1), zone(2)]);
    expect(calls).toHaveLength(2);
    expect(new URL(calls[0]!.url).searchParams.get("status")).toBe("active");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer tok");
  });

  it("throws when Cloudflare refuses the token", async () => {
    mockFetch(() => ({ success: false, result: null }), 403);
    await expect(listZones("tok")).rejects.toThrow("403");
  });
});

describe("fetchVisits", () => {
  const answerAll = ({ body }: Call) => graph((body!.variables.zones as string[]).map(quiet));

  it("asks for at most 10 zones at a time", async () => {
    const calls = mockFetch(answerAll);
    const zones = Array.from({ length: 12 }, (_, i) => zone(i));
    expect(await fetchVisits("tok", zones, NOW)).toHaveLength(12);
    expect(calls.map((c) => (c.body!.variables.zones as string[]).length)).toEqual([10, 2]);
  });

  it("asks for each account separately", async () => {
    const calls = mockFetch(answerAll);
    await fetchVisits("tok", [zone(1, "a"), zone(2, "b"), zone(3, "a")], NOW);
    expect(calls.map((c) => [c.body!.variables.account, c.body!.variables.zones])).toEqual([["a", ["z1", "z3"]], ["b", ["z2"]]]);
  });

  it("puts each window's visits in order, and zero where there were none", async () => {
    const calls = mockFetch(() => graph([{ ...quiet("z1"), w5: [{ sum: { visits: 7 } }], w6: [{ sum: { visits: 9 } }], a4: [{ count: 2 }], a6: [{ count: 8 }] }]));
    expect(await fetchVisits("tok", [zone(1)], NOW)).toEqual([{ name: "s1.com", days: [0, 0, 0, 0, 0, 7, 9], ai: [0, 0, 0, 0, 2, 0, 8] }]);
    expect(calls[0]!.body!.query).toContain('datetime_lt: "2026-12-29T14:00:00.000Z"');
    expect(calls[0]!.body!.query).toContain('requestSource: "eyeball"');
    const ai = calls[0]!.body!.query.split("\n").find((line) => line.includes("a6:"))!;
    expect(ai).toContain('datetime_geq: "2026-12-28T14:00:00.000Z", datetime_lt: "2026-12-29T14:00:00.000Z"');
    for (const bot of ["GPTBot", "ClaudeBot", "PerplexityBot", "meta-externalagent"]) expect(ai).toContain(`{userAgent_like: "%${bot}%"}`);
    expect(ai).not.toMatch(/googlebot|bingbot/i);
  });

  it("throws on any query error, even with some data", async () => {
    mockFetch(() => ({ ...graph([quiet("z1")]), errors: [{ message: "over budget" }] }));
    await expect(fetchVisits("tok", [zone(1)], NOW)).rejects.toThrow("over budget");
  });

  it("throws when a requested zone is missing", async () => {
    mockFetch(() => graph([quiet("z1")]));
    await expect(fetchVisits("tok", [zone(1), zone(2)], NOW)).rejects.toThrow("s2.com");
  });

  it("makes no call without zones", async () => {
    const calls = mockFetch(answerAll);
    expect(await fetchVisits("tok", [], NOW)).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});
