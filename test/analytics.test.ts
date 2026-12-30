import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchVisits, listZones, type Zone } from "../src/analytics";
import { windows } from "../src/summary";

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
const quiet = (id: string) => ({ zoneTag: id, w: [], a: [] });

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

  const sizes = (calls: Call[]) => calls.map((c) => (c.body!.variables.zones as string[]).length);

  it("asks for one day of at most 10 zones at a time", async () => {
    const calls = mockFetch(answerAll);
    const zones = Array.from({ length: 12 }, (_, i) => zone(i));
    expect(await fetchVisits("tok", zones, windows(NOW))).toHaveLength(12);
    expect(sizes(calls).sort()).toEqual([...Array(7).fill(10), ...Array(7).fill(2)]);
    for (const { body } of calls) expect(body!.query.match(/httpRequestsAdaptiveGroups/g)).toHaveLength(2);
  });

  it("asks for each account separately", async () => {
    const calls = mockFetch(answerAll);
    await fetchVisits("tok", [zone(1, "a"), zone(2, "b"), zone(3, "a")], windows(NOW));
    const asked = new Set(calls.map((c) => JSON.stringify([c.body!.variables.account, c.body!.variables.zones])));
    expect(asked).toEqual(new Set(['["a",["z1","z3"]]', '["b",["z2"]]']));
  });

  it("puts each window's visits in order, and zero where there were none", async () => {
    const days: Record<string, object> = {
      "2026-12-27T14:00:00.000Z": { a: [{ count: 2 }] },
      "2026-12-28T14:00:00.000Z": { w: [{ sum: { visits: 7 } }] },
      "2026-12-29T14:00:00.000Z": { w: [{ sum: { visits: 9 } }], a: [{ count: 8 }] },
    };
    const calls = mockFetch(({ body }) => graph([{ ...quiet("z1"), ...days[/datetime_lt: "([^"]+)"/.exec(body!.query)![1]!] }]));
    expect(await fetchVisits("tok", [zone(1)], windows(NOW))).toEqual([{ name: "s1.com", days: [0, 0, 0, 0, 0, 7, 9], ai: [0, 0, 0, 0, 2, 0, 8] }]);
    const { query } = calls.find((c) => c.body!.query.includes('datetime_lt: "2026-12-29T14:00:00.000Z"'))!.body!;
    expect(query).toContain('requestSource: "eyeball"');
    const ai = query.split("\n").find((line) => line.includes("a: "))!;
    expect(ai).toContain('datetime_geq: "2026-12-28T14:00:00.000Z", datetime_lt: "2026-12-29T14:00:00.000Z"');
    for (const bot of ["GPTBot", "ClaudeBot", "PerplexityBot", "meta-externalagent"]) expect(ai).toContain(`{userAgent_like: "%${bot}%"}`);
    expect(ai).not.toMatch(/googlebot|bingbot/i);
  });

  it.each([[200], [429]])("asks for fewer zones when Cloudflare says it is too much (status %i)", async (status) => {
    const tooMuch = "In combination, your request queries too many nodes, zones and accounts. Refer to this page";
    const calls: number[] = [];
    vi.stubGlobal("fetch", async (_: string, init: RequestInit) => {
      const zones = JSON.parse(init.body as string).variables.zones as string[];
      calls.push(zones.length);
      if (zones.length > 5) return Response.json({ data: null, errors: [{ message: tooMuch }] }, { status });
      return Response.json(graph(zones.map(quiet)));
    });
    expect(await fetchVisits("tok", Array.from({ length: 10 }, (_, i) => zone(i)), windows(NOW))).toHaveLength(10);
    expect(calls).toEqual([10, ...Array(14).fill(5)]);
  });

  it("throws on any query error, even with some data", async () => {
    mockFetch(() => ({ ...graph([quiet("z1")]), errors: [{ message: "over budget" }] }));
    await expect(fetchVisits("tok", [zone(1)], windows(NOW))).rejects.toThrow("over budget");
  });

  it("throws when a requested zone is missing", async () => {
    mockFetch(() => graph([quiet("z1")]));
    await expect(fetchVisits("tok", [zone(1), zone(2)], windows(NOW))).rejects.toThrow("s2.com");
  });

  it("makes no call without zones", async () => {
    const calls = mockFetch(answerAll);
    expect(await fetchVisits("tok", [], windows(NOW))).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});
