import { fetchVisits, listZones, type Zone } from "./analytics";
import { changePct, chosenZones, DAY_MS, localHour, MAX_ENTRIES } from "./summary";

export const HISTORY_KEY = "history";
const KEEP_DAYS = 90;
const LOAD_DAYS = 30; // Cloudflare keeps at least 31, so older days are only here if they were saved in time
const SETTLE_MS = 3_600_000; // a finished day's numbers can still arrive for a while
// Leaves most of Cloudflare's 300 queries per 5 minutes to the display. Each site takes 2 for a day.
const QUERIES_PER_RUN = 120;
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

/** Saves finished days, newest first. Each run loads only some of what is missing. */
export async function updateHistory(env: Env, now: number): Promise<void> {
  try {
    const history = (await env.CACHE.get<History>(HISTORY_KEY, "json")) ?? { days: {} };
    const last = dayOf(now - SETTLE_MS - DAY_MS);
    if (history.checked === last) return;
    if (await loadMissing(env.CF_API_TOKEN, history, last)) history.checked = last;
    for (const day of Object.keys(history.days)) if (day <= before(last, KEEP_DAYS)) delete history.days[day];
    await env.CACHE.put(HISTORY_KEY, JSON.stringify(history));
  } catch (error) {
    console.error("Updating history failed:", error instanceof Error ? error.message : "");
  }
}

/** True once nothing is missing. */
async function loadMissing(token: string, history: History, last: string): Promise<boolean> {
  const zones = await listZones(token);
  const mostQueries = Math.min(QUERIES_PER_RUN, 290 - 14 * Math.min(20, zones.length)); // the display may use 14 for each of 20 sites
  const unreadable = new Set<string>();
  let queries = 0;
  let requests = 0;

  const load = async (day: string, some: Zone[]) => {
    const start = Date.parse(day);
    const found = await fetchVisits(token, some, [{ start: new Date(start).toISOString(), end: new Date(start + DAY_MS).toISOString() }]);
    history.days[day] = { ...history.days[day], ...Object.fromEntries(found.map((z) => [z.name, [z.days[0]!, z.ai[0]!] as [number, number]])) };
  };

  for (let i = 0; i < LOAD_DAYS; i++) {
    const day = before(last, i);
    if (history.oldest && day < history.oldest) break;
    const missing = zones.filter(({ name }) => !unreadable.has(name) && !history.days[day]?.[name]);
    if (!missing.length) continue;
    const accounts = Map.groupBy(missing, (zone) => zone.accountId);
    const needed = [...accounts.values()].reduce((sum, some) => sum + Math.ceil(some.length / 10), 0);
    if (requests && (queries + 2 * missing.length > mostQueries || requests + needed > REQUESTS_PER_RUN)) return false;
    queries += 2 * missing.length;
    requests += needed;
    try {
      await load(day, missing);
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
      const results = await Promise.allSettled(missing.map((zone) => load(day, [zone])));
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
