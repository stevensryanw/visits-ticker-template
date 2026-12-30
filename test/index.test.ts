import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { Saved, Summary } from "../src/summary";

const NOW = Date.parse("2026-12-29T14:03:20Z");
let cloudflareCalls = 0;
let asked: string[] = [];
let background: Promise<unknown>[] = [];
const ctx = { waitUntil: (work: Promise<unknown>) => void background.push(work), passThroughOnException() {} } as unknown as ExecutionContext;
let failFrom = Infinity;
let zoneCount = 1;

const ask = (path: string, headers: Record<string, string> = {}, over: Partial<Env> = {}, method = "GET") =>
  worker.fetch(new Request(`https://ticker.test${path}`, { method, headers }), { ...env, ...over } as Env, ctx);
const get = (key: string | null = "test-key", method = "GET", over: Partial<Env> = {}) =>
  ask("/", key === null ? {} : { Authorization: `Bearer ${key}` }, over, method);
const newest = (query: string, daysBefore = 0) =>
  query.includes(`datetime_lt: "${new Date(Math.floor(Date.now() / 300_000) * 300_000 - daysBefore * 86_400_000).toISOString()}"`);
const KEY = { Authorization: "Bearer test-key" };
const saved = (ageSeconds: number): Saved => ({
  at: NOW - ageSeconds * 1000, zones: [{ name: "old.com", days: [0, 0, 0, 0, 0, 1, 2], ai: [0, 0, 0, 0, 0, 0, 4] }, { name: "busy.com", days: [0, 0, 0, 0, 0, 5, 9], ai: [0, 0, 0, 0, 0, 2, 1] }],
});
const names = async (response: Response) => (await response.json<Summary>()).sites.map((s) => [s.name, s.v24]);
const save = (ageSeconds: number) => env.CACHE.put("latest", JSON.stringify(saved(ageSeconds)));

beforeEach(async () => {
  cloudflareCalls = 0;
  asked = [];
  background = [];
  failFrom = Infinity;
  zoneCount = 1;
  await env.CACHE.delete("latest");
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (++cloudflareCalls >= failFrom) return new Response("down", { status: 502 });
    const request = new Request(input, init);
    if (request.method === "GET") {
      const result = Array.from({ length: zoneCount }, (_, i) => ({ id: `z${i}`, name: `s${i}.com`, account: { id: "a" } }));
      return Response.json({ success: true, result, result_info: { total_pages: 1 } });
    }
    const { query, variables } = (await request.json()) as { query: string; variables: { zones: string[] } };
    if (newest(query)) asked.push(...variables.zones);
    const zones = variables.zones.map((zoneTag) => ({ zoneTag, w: newest(query) ? [{ sum: { visits: 5 } }] : [], a: newest(query) ? [{ count: 3 }] : newest(query, 1) ? [{ count: 4 }] : [] }));
    return Response.json({ data: { viewer: { accounts: [{ zones }] } }, errors: null });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("access", () => {
  it.each([[null], ["wrong"], [""]])("refuses key %s without calling Cloudflare", async (key) => {
    expect((await get(key)).status).toBe(401);
    expect(cloudflareCalls).toBe(0);
  });

  it("refuses everyone when no device key is set", async () => {
    expect((await get("", "GET", { DEVICE_KEY: "" })).status).toBe(401);
    expect((await get("undefined", "GET", { DEVICE_KEY: undefined })).status).toBe(401);
  });

  it("allows only GET", async () => {
    expect((await get("test-key", "POST")).status).toBe(405);
  });
});

describe("proof", () => {
  const nonce = "0123456789abcdef0123456789abcdef";
  const hello = (host: string, headers: Record<string, string>, over: Partial<Env> = {}) =>
    worker.fetch(new Request(`https://${host}/hello`, { headers }), { ...env, ...over } as Env, ctx);
  const expected = async (host: string) => {
    const bytes = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", bytes.encode("test-key"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = await crypto.subtle.sign("HMAC", key, bytes.encode(`visits-ticker:${host}:${nonce}`));
    return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("");
  };

  it("shows it knows the key, for its own address only, before the display sends it", async () => {
    const response = await hello("ticker.test", { "X-Nonce": nonce });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(await expected("ticker.test"));
    expect(await (await hello("other.test", { "X-Nonce": nonce })).text()).toBe(await expected("other.test"));
    expect(cloudflareCalls).toBe(0);
  });

  it("answers nothing else without a key", async () => {
    for (const bad of ["", "short", "g".repeat(32), "a".repeat(65)]) expect((await hello("ticker.test", { "X-Nonce": bad })).status).toBe(401);
    expect((await hello("ticker.test", {})).status).toBe(401);
    expect((await hello("ticker.test", { "X-Nonce": nonce }, { DEVICE_KEY: "" })).status).toBe(401);
  });
});

describe("numbers", () => {
  it("returns fresh numbers and saves them", async () => {
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json<Summary>();
    expect(body.sites.map((s) => [s.name, s.v24])).toEqual([["ALL SITES", 5], ["s0.com", 5]]);
    expect(await env.CACHE.get("latest", "json")).toEqual({ at: NOW, zones: [{ name: "s0.com", days: [0, 0, 0, 0, 0, 0, 5], ai: [0, 0, 0, 0, 0, 4, 3] }] });
  });

  it("reuses numbers 299 seconds old", async () => {
    await save(299);
    const body = await (await get()).json<Summary>();
    expect(body).toMatchObject({ fetchedAt: NOW / 1000 - 299, stale: false });
    expect(body.sites.map((s) => s.name)).toEqual(["ALL SITES", "busy.com", "old.com"]);
    expect(cloudflareCalls).toBe(0);
  });

  it("fetches again at 300 seconds", async () => {
    await save(300);
    expect((await (await get()).json<Summary>()).fetchedAt).toBe(NOW / 1000);
    expect((await env.CACHE.get<Saved>("latest", "json"))!.at).toBe(NOW);
  });

  it("refreshes 20 sites at a time, to stay inside Cloudflare's query limit, and keeps the rest", async () => {
    zoneCount = 45;
    const all = Array.from({ length: 45 }, (_, i) => `z${i}`);
    for (const [round, total] of [20, 40, 45].entries()) {
      vi.setSystemTime(NOW + round * 300_000);
      asked = [];
      expect((await (await get()).json<Summary>()).sites[0]!.v24).toBe(total * 5);
      expect(asked).toHaveLength(20);
      if (round < 2) expect(asked).toEqual(all.slice(round * 20, round * 20 + 20));
    }
    expect(asked).toEqual([...all.slice(40), ...all.slice(0, 15)]);
  });

  it("forgets sites that left the account", async () => {
    await save(900);
    expect(await names(await get())).toEqual([["ALL SITES", 5], ["s0.com", 5]]);
  });

  it("finishes saving even if the display stops waiting", async () => {
    void get();
    await vi.waitFor(() => expect(background).toHaveLength(1));
    await background[0];
    expect(await env.CACHE.get("latest", "json")).toMatchObject({ zones: [{ name: "s0.com" }] });
  });

  it.each([["the site list", 1, 1], ["one batch of sites", 3, 12]])("keeps old numbers when %s fails", async (_, from, zones) => {
    failFrom = from;
    zoneCount = zones;
    await save(900);
    const response = await get();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ fetchedAt: NOW / 1000 - 900, stale: true, sites: [{ name: "ALL SITES", v24: 11 }, {}, {}] });
    expect(await env.CACHE.get("latest", "json")).toEqual(saved(900));
  });

  it("says unavailable when it has nothing saved", async () => {
    failFrom = 1;
    const response = await get();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Listing sites failed: 502" });
  });

  it("still answers when reading the saved numbers fails", async () => {
    const CACHE = { get: async () => { throw new Error("down"); }, put: async () => {} } as unknown as KVNamespace;
    expect((await get("test-key", "GET", { CACHE })).status).toBe(200);
  });

  it("still answers when saving fails", async () => {
    const CACHE = { get: async () => null, put: async () => { throw new Error("quota"); } } as unknown as KVNamespace;
    expect((await get("test-key", "GET", { CACHE })).status).toBe(200);
  });
});

describe("chosen sites", () => {
  it("totals and lists only the chosen ones", async () => {
    await save(10);
    expect(await names(await ask("/", { ...KEY, "X-Sites": "old.com" }))).toEqual([["ALL SITES", 2], ["old.com", 2]]);
    expect(await names(await ask("/", { ...KEY, "X-Sites": " OLD.com , busy.com,gone.com" }))).toEqual([["ALL SITES", 11], ["busy.com", 9], ["old.com", 2]]);
    expect(cloudflareCalls).toBe(0);
  });

  it("counts AI requests for the chosen ones only", async () => {
    await save(10);
    const ai = async (sites?: string) =>
      (await (await ask("/", { ...KEY, ...(sites && { "X-Sites": sites }) })).json<Summary>()).sites[0]!.ai;
    expect(await ai()).toEqual({ v24: 5, changePct: 150, days: [0, 0, 0, 0, 0, 2, 5] });
    expect(await ai("busy.com")).toEqual({ v24: 1, changePct: -50, days: [0, 0, 0, 0, 0, 2, 1] });
  });

  it("never falls back to every site when the chosen ones are gone", async () => {
    await save(10);
    expect(await names(await ask("/", { ...KEY, "X-Sites": "gone.com" }))).toEqual([["ALL SITES", 0]]);
  });

  it("understands encoded names and survives broken ones", async () => {
    await env.CACHE.put("latest", JSON.stringify({ at: NOW, zones: [{ name: "caf\u00e9.com", days: [0, 0, 0, 0, 0, 0, 3], ai: [0, 0, 0, 0, 0, 0, 0] }] }));
    expect(await names(await ask("/", { ...KEY, "X-Sites": "caf%C3%A9.com" }))).toEqual([["ALL SITES", 3], ["caf\u00e9.com", 3]]);
    expect((await ask("/", { ...KEY, "X-Sites": "%E0%A4%A" })).status).toBe(200);
  });

  it("chooses from every site, even past the 31 that are shown", async () => {
    const zones = Array.from({ length: 40 }, (_, i) => ({ name: `s${i}.com`, days: [0, 0, 0, 0, 0, 0, i + 1], ai: [0, 0, 0, 0, 0, 0, 0] }));
    await env.CACHE.put("latest", JSON.stringify({ at: NOW, zones }));
    expect(await names(await ask("/", { ...KEY, "X-Sites": "s0.com" }))).toEqual([["ALL SITES", 1], ["s0.com", 1]]);
    const list = await (await ask("/sites", KEY)).json<{ sites: { name: string; v24: number }[] }>();
    expect(list.sites).toHaveLength(40);
    expect(list.sites[0]).toEqual({ name: "s39.com", v24: 40 });
  });
});

describe("time zone", () => {
  const hour = async (headers: Record<string, string>) => {
    await save(10);
    const response = await ask("/", { ...KEY, ...headers });
    expect(response.status).toBe(200);
    return (await response.json<Summary>()).localHour;
  };

  it("uses the one chosen on the display", async () => {
    expect(await hour({ "X-Time-Zone": "Asia/Tokyo" })).toBe(23);
  });

  it("falls back to UTC without one, or with a wrong one", async () => {
    expect(await hour({})).toBe(14);
    expect(await hour({ "X-Time-Zone": "Mars/Base" })).toBe(14);
  });
});

describe("other pages", () => {
  it("lists sites only with the key", async () => {
    expect((await ask("/sites")).status).toBe(401);
    expect(cloudflareCalls).toBe(0);
  });

  it("does not know other paths", async () => {
    expect((await ask("/favicon.ico", KEY)).status).toBe(404);
  });

  it("tells a person with a browser what to do, without any numbers", async () => {
    await save(10);
    const response = await ask("/", { Accept: "text/html,*/*" });
    expect(response.status).toBe(401);
    expect(response.headers.get("content-type")).toContain("text/html");
    const page = await response.text();
    expect(page).toContain("Copy this page's address");
    expect(page).not.toContain("busy.com");
  });
});
