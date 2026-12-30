import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildHistory, HISTORY_KEY, updateHistory, type History } from "../src/history";
import worker from "../src/index";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-30T04:30:00Z");
const date = (daysAgo: number, now = NOW) => new Date(now - daysAgo * DAY).toISOString().slice(0, 10);
/** `count` days ending yesterday. The nth day ago has n visits and 1 AI request for a.com, unless told otherwise. */
const history = (count: number, day = (n: number): Record<string, [number, number]> => ({ "a.com": [n, 1] })): History => ({
  days: Object.fromEntries(Array.from({ length: count }, (_, i) => [date(i + 1), day(i + 1)])),
});

let asked: { day: string; zones: string[] }[] = [];
let names: string[] = [];
let accounts: (name: string) => string = () => "acc";
let requests = 0;
let refuse: (day: string, zones: string[]) => string | null = () => null;
const daysAsked = () => [...new Set(asked.map((a) => a.day))].sort().reverse();
const load = () => env.CACHE.get<History>(HISTORY_KEY, "json");

beforeEach(async () => {
  asked = [];
  names = ["a.com", "b.com"];
  refuse = () => null;
  accounts = () => "acc";
  requests = 0;
  await env.CACHE.delete(HISTORY_KEY);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    requests++;
    const request = new Request(input, init);
    if (request.method === "GET")
      return Response.json({ success: true, result: names.map((name) => ({ id: name, name, account: { id: accounts(name) } })), result_info: { total_pages: 1 } });
    const { query, variables } = (await request.json()) as { query: string; variables: { zones: string[] } };
    const [, start, end] = /datetime_geq: "([^"]+)", datetime_lt: "([^"]+)"/.exec(query)!;
    expect(start).toMatch(/T00:00:00.000Z$/);
    expect(Date.parse(end!) - Date.parse(start!)).toBe(DAY);
    const day = start!.slice(0, 10);
    const message = refuse(day, variables.zones);
    if (message) return Response.json({ data: null, errors: [{ message }] });
    asked.push({ day, zones: variables.zones });
    const zones = variables.zones.map((zoneTag) => ({ zoneTag, w: [{ sum: { visits: Number(day.slice(8)) } }], a: [{ count: 2 }] }));
    return Response.json({ data: { viewer: { accounts: [{ zones }] } }, errors: null });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("updateHistory", () => {
  it("loads whole UTC days: the newest 14 at once, then a few at a time", async () => {
    await updateHistory(env, NOW);
    expect(daysAsked()).toEqual(Array.from({ length: 30 }, (_, i) => date(i + 1)));
    expect((await load())!.days["2026-12-29"]).toEqual({ "a.com": [29, 2], "b.com": [29, 2] });

    await env.CACHE.delete(HISTORY_KEY);
    asked = [];
    names = Array.from({ length: 9 }, (_, i) => `s${i}.com`);
    await updateHistory(env, NOW);
    expect(daysAsked()).toEqual(Array.from({ length: 14 }, (_, i) => date(i + 1)));
    await updateHistory(env, NOW + 900_000);
    expect(daysAsked()).toEqual(Array.from({ length: 20 }, (_, i) => date(i + 1))); // 9 sites take 18 of the 120 queries allowed
  });

  it("asks nothing more until the next day is over", async () => {
    await updateHistory(env, NOW);
    asked = [];
    await updateHistory(env, NOW + 900_000);
    await updateHistory(env, Date.parse("2026-12-31T00:45:00Z"));
    expect(asked).toEqual([]);
    await updateHistory(env, Date.parse("2026-12-31T01:00:00Z"));
    expect(asked.map((a) => a.day)).toEqual(["2026-12-30"]);
  });

  it("keeps 90 days, long after Cloudflare has forgotten them", async () => {
    await env.CACHE.put(HISTORY_KEY, JSON.stringify(history(95)));
    names = ["a.com"];
    await updateHistory(env, NOW + DAY);
    const days = Object.keys((await load())!.days).sort();
    expect(days).toHaveLength(90);
    expect(days.at(-1)).toBe("2026-12-30");
    expect((await load())!.days[date(80)]).toEqual({ "a.com": [80, 1] });
  });

  it("fills in only what a new site is missing", async () => {
    await env.CACHE.put(HISTORY_KEY, JSON.stringify(history(40)));
    await updateHistory(env, NOW);
    expect(asked).toHaveLength(30);
    expect(asked.every(({ zones }) => zones.join() === "b.com")).toBe(true);
    expect((await load())!.days["2026-12-29"]).toEqual({ "a.com": [1, 1], "b.com": [29, 2] });
  });

  it("stops asking for days that Cloudflare no longer has", async () => {
    refuse = (day) => (day < "2026-12-20" ? "cannot request data older than 864000s" : null);
    await updateHistory(env, NOW);
    expect(Object.keys((await load())!.days)).toHaveLength(10);
    refuse = () => null;
    asked = [];
    await updateHistory(env, NOW + 900_000);
    expect(asked).toEqual([]);
  });

  it("keeps what it has when Cloudflare fails, and tries again", async () => {
    refuse = (day) => (day === "2026-12-27" ? "rate limiter budget depleted" : null);
    await updateHistory(env, NOW);
    expect(Object.keys((await load())!.days).sort()).toEqual(["2026-12-28", "2026-12-29"]);
    refuse = () => null;
    await updateHistory(env, NOW + 900_000);
    expect(Object.keys((await load())!.days)).toHaveLength(30);
  });

  it("stays under 50 requests a run when sites are in several accounts", async () => {
    accounts = (name) => name;
    await updateHistory(env, NOW);
    expect(requests).toBeLessThanOrEqual(41);
    requests = 0;
    await updateHistory(env, NOW + 900_000);
    expect(requests).toBeLessThanOrEqual(41);
    expect(Object.keys((await load())!.days)).toHaveLength(30);
  });

  it("leaves room for the display when there are many sites", async () => {
    names = Array.from({ length: 20 }, (_, i) => `s${i}.com`);
    await updateHistory(env, NOW);
    expect(daysAsked()).toHaveLength(7);
    asked = [];
    await updateHistory(env, NOW + 900_000);
    expect(daysAsked()).toHaveLength(1);
  });

  it("saves the other sites when one can't be read, and keeps trying that one", async () => {
    refuse = (_, zones) => (zones.includes("b.com") ? "not authorized for that zone" : null);
    await updateHistory(env, NOW);
    await updateHistory(env, NOW + 900_000);
    expect(Object.keys((await load())!.days)).toHaveLength(30);
    expect((await load())!.days["2026-12-29"]).toEqual({ "a.com": [29, 2] });
    refuse = () => null;
    await updateHistory(env, NOW + 1_800_000);
    expect((await load())!.days["2026-12-29"]).toEqual({ "a.com": [29, 2], "b.com": [29, 2] });
  });

  it("never replaces saved history that it could not read", async () => {
    const put = vi.fn();
    const CACHE = { get: async () => { throw new Error("down"); }, put } as unknown as KVNamespace;
    await updateHistory({ ...env, CACHE } as Env, NOW);
    expect(put).not.toHaveBeenCalled();
  });

  it("runs on the schedule", async () => {
    await worker.scheduled({ scheduledTime: NOW, cron: "", noRetry() {} } as ScheduledController, env as Env);
    expect(Object.keys((await load())!.days)).toHaveLength(30);
  });
});

describe("buildHistory", () => {
  it("compares 7 days with the 7 before, over a 30 day graph", () => {
    const s = buildHistory(history(90), "week", null, NOW, "UTC")!;
    expect(s).toMatchObject({ view: "week", have: 30, want: 30, stale: false, localHour: 4, fetchedAt: NOW / 1000 });
    const [total, site] = s.sites;
    expect([total!.name, site!.name]).toEqual(["ALL SITES", "a.com"]);
    expect(total).toMatchObject({ total: 28, enough: true, changePct: -63.6, ai: { total: 7, changePct: 0 } }); // 1..7 after 8..14
    expect(total!.days).toEqual(Array.from({ length: 30 }, (_, i) => 30 - i));
    expect(s.labels).toHaveLength(5);
    expect([s.labels[0], s.labels[4]]).toEqual(["Nov 30", "Dec 29"]);
  });

  it("shows a growing 90 day graph, and no change until there are 60 days", () => {
    const early = buildHistory(history(30), "month", null, NOW, "UTC")!;
    expect(early).toMatchObject({ have: 30, want: 90 });
    expect(early.sites[0]).toMatchObject({ total: 465, enough: false, changePct: null });
    expect(buildHistory(history(59), "month", null, NOW, "UTC")!.sites[0]!.enough).toBe(false);
    const later = buildHistory(history(60), "month", null, NOW, "UTC")!;
    expect(later).toMatchObject({ have: 60, want: 90 });
    expect(later.sites[0]).toMatchObject({ enough: true, changePct: -65.9 });
    expect(buildHistory(history(90), "month", null, NOW, "UTC")!.have).toBe(90);
  });

  it("counts the chosen sites only, busiest first", () => {
    const h = history(20, () => ({ "a.com": [1, 0], "b.com": [5, 2], "c.com": [9, 9] }));
    const s = buildHistory(h, "week", "a.com,b.com", NOW, "UTC")!;
    expect(s.sites.map((x: { name: string; total: number }) => [x.name, x.total])).toEqual([["ALL SITES", 42], ["b.com", 35], ["a.com", 7]]);
  });

  it("counts a new site's earlier days as zero, and forgets sites that left", () => {
    const h = history(20, (n): Record<string, [number, number]> => (n <= 3 ? { "a.com": [1, 0], "new.com": [2, 0] } : { "a.com": [1, 0], "gone.com": [50, 0] }));
    const s = buildHistory(h, "week", null, NOW, "UTC")!;
    expect(s.sites.map((x: { name: string }) => x.name)).toEqual(["ALL SITES", "a.com", "new.com"]);
    expect(s.sites[2]).toMatchObject({ total: 6, changePct: null, enough: true });
  });

  it("uses only an unbroken run of days", () => {
    const h = history(40);
    delete h.days[date(11)];
    expect(buildHistory(h, "week", null, NOW, "UTC")!.have).toBe(10);
  });

  it("says when the days have stopped arriving", () => {
    expect(buildHistory(history(20), "week", null, NOW + DAY, "UTC")!.stale).toBe(false);
    expect(buildHistory(history(20), "week", null, NOW + 2 * DAY, "UTC")!.stale).toBe(true);
  });

  it("copes with one day, and none", () => {
    const s = buildHistory(history(1), "week", null, NOW, "UTC")!;
    expect(s).toMatchObject({ have: 1, labels: ["Dec 29"] });
    expect(buildHistory(null, "week", null, NOW, "UTC")).toBeNull();
    expect(buildHistory({ days: {} }, "week", null, NOW, "UTC")).toBeNull();
  });
});

describe("the views", () => {
  const ask = (path: string, headers = { Authorization: "Bearer test-key" }) =>
    worker.fetch(new Request(`https://ticker.test${path}`, { headers }), env as Env, createExecutionContext());

  it("answers from saved days, without asking Cloudflare", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    await env.CACHE.put(HISTORY_KEY, JSON.stringify(history(30)));
    const response = await ask("/?view=month");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ view: "month", have: 30, sites: [{ name: "ALL SITES" }, { name: "a.com" }] });
    expect(asked).toEqual([]);
  });

  it("starts loading as soon as a view is opened, and answers with it", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    names = Array.from({ length: 9 }, (_, i) => `s${i}.com`);
    const response = await ask("/?view=week");
    expect(response.status).toBe(200);
    const body = await response.json<{ have: number; sites: { enough: boolean }[] }>();
    expect(body.have).toBe(14);
    expect(body.sites[0]!.enough).toBe(true);
    expect(Object.keys((await load())!.days)).toHaveLength(14);
  });

  it("needs the key, a real view and some history", async () => {
    refuse = () => "rate limiter budget depleted";
    expect((await ask("/?view=week", { Authorization: "Bearer wrong" })).status).toBe(401);
    expect((await ask("/?view=year")).status).toBe(400);
    expect(requests).toBe(0);
    const empty = await ask("/?view=week");
    expect(empty.status).toBe(503);
    expect(await empty.json()).toEqual({ error: "Still collecting history" });
  });
});
