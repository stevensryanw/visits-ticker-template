import { fetchVisits, listZones, type Zone } from "./analytics";
import { changePct, chosenZones, DAY_MS, localHour, MAX_ENTRIES } from "./summary";

export const HISTORY_KEY = "history";
const KEEP_DAYS = 90;
const LOAD_DAYS = 30; // Cloudflare keeps at least 31, so older days are only here if they were saved in time
const SETTLE_MS = 3_600_000; // a finished day's numbers can still arrive for a while
// Leaves most of Cloudflare's 300 queries per 5 minutes to the display. Each site takes 2 for a day.
const QUERIES_PER_RUN = 120;
const FIRST_DAYS = 14; // enough for a week and the one before it
const FIRST_QUERIES = 280;
const REQUESTS_PER_RUN = 40; // the free plan allows 50, and saving may count

/** Visits and AI requests per site for each finished UTC day. */
export type History = {
  days: Record<string, Record<string, [number, number]>>;
  checked?: string; // nothing was missing up to this day
  oldest?: string; // Cloudflare has nothing before this day
};

const VIEWS = { week: { total: 7, graph: 30 }, month: { total: 30, graph: 90 } };
export type View = keyof typeof VIEWS;
export const isView = (name: string): name is View => Object.hasOwn(VIEWS, name);

export type LongTrend = { total: number; changePct: number | null; enough: boolean; days: number[] };
export type LongSummary = {
  view: View;
  fetchedAt: number;
  stale: boolean;
  localHour: number;
  have: number; // days in the graph so far
  want: number;
  labels: string[];
  sites: (LongTrend & { name: string; ai: LongTrend })[];
};

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const before = (day: string, count: number) => dayOf(Date.parse(day) - count * DAY_MS);

/** Saves finished days, newest first. Each run loads only some of what is missing. Null if it failed. */
export async function updateHistory(env: Env, now: number): Promise<History | null> {
  try {
    const history = (await env.CACHE.get<History>(HISTORY_KEY, "json")) ?? { days: {} };
    const last = dayOf(now - SETTLE_MS - DAY_MS);
    if (history.checked === last) return history;
    if (await loadMissing(env.CF_API_TOKEN, history, last)) history.checked = last;
    for (const day of Object.keys(history.days)) if (day <= before(last, KEEP_DAYS)) delete history.days[day];
    await env.CACHE.put(HISTORY_KEY, JSON.stringify(history));
    return history;
  } catch (error) {
    console.error("Updating history failed:", error instanceof Error ? error.message : "");
    return null;
  }
}

/** True once nothing is missing. */
async function loadMissing(token: string, history: History, last: string): Promise<boolean> {
  const zones = await listZones(token);
  const mostQueries = Math.min(QUERIES_PER_RUN, 290 - 14 * Math.min(20, zones.length)); // the display may use 14 for each of 20 sites
  const unreadable = new Set<string>();
  let queries = 0;
  let requests = 0;

  const load = async (days: string[], some: Zone[]) => {
    const times = days.map(Date.parse).map((start) => ({ start: new Date(start).toISOString(), end: new Date(start + DAY_MS).toISOString() }));
    const found = await fetchVisits(token, some, times);
    days.forEach((day, i) => {
      history.days[day] = { ...history.days[day], ...Object.fromEntries(found.map((z) => [z.name, [z.days[i]!, z.ai[i]!] as [number, number]])) };
    });
  };
  const requestsFor = (some: Zone[]) => [...Map.groupBy(some, (zone) => zone.accountId).values()].reduce((sum, own) => sum + Math.ceil(own.length / 10), 0);

  // The first time, someone may be waiting, so the newest days are loaded side by side.
  if (zones.length && !Object.keys(history.days).length) {
    const count = Math.max(1, Math.min(FIRST_DAYS, Math.floor(FIRST_QUERIES / (2 * zones.length)), Math.floor(REQUESTS_PER_RUN / requestsFor(zones))));
    queries = 2 * zones.length * count;
    requests = requestsFor(zones) * count;
    try {
      await load(Array.from({ length: count }, (_, i) => before(last, i)), zones);
    } catch (error) {
      console.error("Loading the first days failed:", error instanceof Error ? error.message : "");
      queries = 0; // one at a time below, which shows which day or site is the problem
    }
  }

  for (let i = 0; i < LOAD_DAYS; i++) {
    const day = before(last, i);
    if (history.oldest && day < history.oldest) break;
    const missing = zones.filter(({ name }) => !unreadable.has(name) && !history.days[day]?.[name]);
    if (!missing.length) continue;
    const needed = requestsFor(missing);
    if (requests && (queries + 2 * missing.length > mostQueries || requests + needed > REQUESTS_PER_RUN)) return false;
    queries += 2 * missing.length;
    requests += needed;
    try {
      await load([day], missing);
    } catch (error) {
      const problem = error instanceof Error ? error.message : "";
      console.error(`Loading ${day} failed:`, problem);
      if (problem.includes("older than")) {
        history.oldest = before(day, -1);
        break;
      }
      if (/rate limit|429/i.test(problem) || missing.length < 2 || requests + missing.length > REQUESTS_PER_RUN) {
        if (missing.length > 1) return false;
        unreadable.add(missing[0]!.name);
        continue;
      }
      // One site may be the problem, so ask for each by itself.
      queries += 2 * missing.length;
      requests += missing.length;
      const results = await Promise.allSettled(missing.map((zone) => load([day], [zone])));
      if (results.every(({ status }) => status === "rejected")) return false;
      results.forEach(({ status }, n) => status === "rejected" && unreadable.add(missing[n]!.name));
    }
  }
  return !unreadable.size;
}

/** `days` is every saved day, oldest first. */
function longTrend(days: number[], total: number, graph: number): LongTrend {
  const sum = (from: number, to?: number) => days.slice(from, to).reduce((a, b) => a + b, 0);
  const enough = days.length >= 2 * total;
  const current = sum(-total);
  return { total: current, changePct: enough ? changePct(current, sum(-2 * total, -total)) : null, enough, days: days.slice(-graph) };
}

/** Null until there is at least one day. */
export function buildHistory(history: History | null, view: View, list: string | null, nowMs: number, timeZone: string): LongSummary | null {
  const newest = Object.keys(history?.days ?? {}).sort().at(-1);
  if (!history || !newest) return null;
  const run: string[] = []; // unbroken, so that a gap can't be taken for quiet days
  for (let day = newest; history.days[day] && run.length < KEEP_DAYS; day = before(day, 1)) run.unshift(day);

  const { total, graph } = VIEWS[view];
  const chosen = chosenZones(Object.keys(history.days[newest]!).map((name) => ({ name })), list);
  // A site that was added later had nothing before that.
  const counts = (name: string, kind: 0 | 1) => run.map((day) => history.days[day]![name]?.[kind] ?? 0);
  const entry = (name: string, visits: number[], ai: number[]) => ({ name, ...longTrend(visits, total, graph), ai: longTrend(ai, total, graph) });
  const all = chosen.map(({ name }) => ({ name, visits: counts(name, 0), ai: counts(name, 1) }));
  const add = (kind: "visits" | "ai") => run.map((_, i) => all.reduce((sum, site) => sum + site[kind][i]!, 0));
  const sites = all.map((s) => entry(s.name, s.visits, s.ai)).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));

  const shown = run.slice(-graph);
  const labels = Math.min(5, shown.length);
  const short = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  return {
    view,
    fetchedAt: Math.floor(nowMs / 1000),
    stale: newest < dayOf(nowMs - 2 * DAY_MS),
    localHour: localHour(nowMs, timeZone),
    have: shown.length,
    want: graph,
    labels: Array.from({ length: labels }, (_, i) => short.format(Date.parse(shown[Math.round((i * (shown.length - 1)) / Math.max(1, labels - 1))]!))),
    sites: [entry("ALL SITES", add("visits"), add("ai")), ...sites.slice(0, MAX_ENTRIES - 1)],
  };
}
