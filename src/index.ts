import { fetchVisits, listZones } from "./analytics";
import { buildHistory, HISTORY_KEY, isView, updateHistory, type History } from "./history";
import { buildSummary, chosenZones, listSites, windows, type Saved } from "./summary";

const CACHE_KEY = "latest";
const FRESH_MS = 300_000;
// Cloudflare allows 300 queries per 5 minutes, and each site takes 14. More sites take turns.
const SITES_PER_REFRESH = 20;

async function sameKey(given: string, wanted: string): Promise<boolean> {
  const encoder = new TextEncoder();
  // Hashing first gives both the same length, which timingSafeEqual needs.
  const [a, b] = await Promise.all([given, wanted].map((s) => crypto.subtle.digest("SHA-256", encoder.encode(s))));
  return crypto.subtle.timingSafeEqual(a!, b!);
}

/** Shows that this Worker knows the key, so the display can check before sending it. The address stops others passing it on. */
async function proof(key: string, host: string, nonce: string): Promise<string> {
  const encoder = new TextEncoder();
  const secret = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", secret, encoder.encode(`visits-ticker:${host}:${nonce}`));
  return Array.from(new Uint8Array(mac), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const reply = (body: object, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

const HELLO = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Visits ticker</title><body style="font:17px system-ui;max-width:28rem;margin:auto;padding:20px;color-scheme:light dark">
<h1>Your ticker's Worker is running</h1><p>Copy this page's address into the setup page on your ticker.</p></html>`;

/** The display sends the zone chosen on its setup page, for the day names and night dimming. */
function timeZone(request: Request): string {
  const zone = request.headers.get("X-Time-Zone") ?? "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return "UTC";
  }
}

function refuse(request: Request): Response {
  if (!request.headers.get("Accept")?.includes("text/html")) return reply({ error: "Wrong key" }, 401);
  return new Response(HELLO, { status: 401, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

/** Numbers up to 5 minutes old, or older ones marked stale, or what went wrong. */
async function visits(env: Env, ctx: ExecutionContext): Promise<{ saved: Saved; stale: boolean } | string> {
  const now = Date.now();
  const saved = await env.CACHE.get<Saved>(CACHE_KEY, "json").catch((error: unknown) => {
    console.error("Reading saved numbers failed", error instanceof Error ? error.message : "");
    return null;
  });
  if (saved && now - saved.at < FRESH_MS) return { saved, stale: false };

  const work = refresh(env, saved, now);
  ctx.waitUntil(work);  // so the numbers are there next time, even if the display stops waiting
  const fresh = await work;
  if (typeof fresh !== "string") return { saved: fresh, stale: false };
  return saved ? { saved, stale: true } : fresh;
}

async function refresh(env: Env, saved: Saved | null, now: number): Promise<Saved | string> {
  let fresh: Saved;
  try {
    const zones = await listZones(env.CF_API_TOKEN);
    // Saved sites are in the order they were updated, so new ones go first, then the oldest.
    const turn = new Map(saved?.zones.map(({ name }, i) => [name, i]));
    const due = [...zones].sort((a, b) => (turn.get(a.name) ?? -1) - (turn.get(b.name) ?? -1)).slice(0, SITES_PER_REFRESH);
    const updated = await fetchVisits(env.CF_API_TOKEN, due, windows(now));
    const waiting = new Set(zones.filter((zone) => !due.includes(zone)).map(({ name }) => name));
    fresh = { at: now, zones: [...(saved?.zones.filter(({ name }) => waiting.has(name)) ?? []), ...updated] };
  } catch (error) {
    const problem = error instanceof Error ? error.message : "Unknown error";
    console.error(problem);
    return problem;
  }
  try {
    await env.CACHE.put(CACHE_KEY, JSON.stringify(fresh));
  } catch (error) {
    console.error("Saving failed", error instanceof Error ? error.message : "");
  }
  return fresh;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname, host, searchParams } = new URL(request.url);
    const nonce = request.headers.get("X-Nonce") ?? "";
    if (pathname === "/hello" && request.method === "GET" && env.DEVICE_KEY && /^[0-9a-f]{32}$/.test(nonce))
      return new Response(await proof(env.DEVICE_KEY, host, nonce), { headers: { "Cache-Control": "no-store" } });
    const given = request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? "";
    if (!env.DEVICE_KEY || !(await sameKey(given, env.DEVICE_KEY))) return refuse(request);
    if (request.method !== "GET") return reply({ error: "Use GET" }, 405);
    if (pathname !== "/" && pathname !== "/sites") return reply({ error: "Not found" }, 404);

    const view = searchParams.get("view");
    if (pathname === "/" && view !== null) {
      if (!isView(view)) return reply({ error: "Unknown view" }, 400);
      let history = await env.CACHE.get<History>(HISTORY_KEY, "json").catch(() => null);
      if (!history) {
        // Don't make a new owner wait for the schedule. The display gives up after 15 seconds, but the work goes on.
        const loading = updateHistory(env, Date.now());
        ctx.waitUntil(loading);
        history = await Promise.race([loading, new Promise<null>((done) => setTimeout(done, 12_000, null))]);
      }
      const summary = buildHistory(history, view, request.headers.get("X-Sites"), Date.now(), timeZone(request));
      return summary ? reply(summary) : reply({ error: "Still collecting history" }, 503);
    }

    const found = await visits(env, ctx);
    if (typeof found === "string") return reply({ error: found }, 503);
    const { at, zones } = found.saved;
    if (pathname === "/sites") return reply({ sites: listSites(zones) });
    // The display sends its choice each time, so a change shows at once.
    const chosen = chosenZones(zones, request.headers.get("X-Sites"));
    return reply({ ...buildSummary(chosen, at, timeZone(request)), stale: found.stale });
  },

  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    await updateHistory(env, controller.scheduledTime);
  },
} satisfies ExportedHandler<Env>;
