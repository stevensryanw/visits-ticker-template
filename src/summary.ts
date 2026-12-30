export const DAY_MS = 86_400_000;
const STEP_MS = 300_000;
const DAYS = 7;
export const MAX_ENTRIES = 32;

/** Visits and AI crawler requests per 24 hour window, oldest first, always 7 long. */
export type ZoneVisits = { name: string; days: number[]; ai: number[] };
/** What is kept between requests: every site, before choosing. */
export type Saved = { at: number; zones: ZoneVisits[] };
export type Trend = { v24: number; changePct: number | null; days: number[] };
export type Site = Trend & { name: string; ai: Trend };
export type Summary = {
  fetchedAt: number;
  stale: boolean;
  localHour: number;
  labels: string[];
  sites: Site[];
};

export function changePct(current: number, previous: number): number | null {
  if (previous === 0) return current === 0 ? 0 : null;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

export type Window = { start: string; end: string };

export function windows(nowMs: number): Window[] {
  const last = Math.floor(nowMs / STEP_MS) * STEP_MS;
  return Array.from({ length: DAYS }, (_, i) => {
    const end = last - (DAYS - 1 - i) * DAY_MS;
    return { start: new Date(end - DAY_MS).toISOString(), end: new Date(end).toISOString() };
  });
}

function trend(days: number[]): Trend {
  const v24 = days[DAYS - 1] ?? 0;
  return { v24, changePct: changePct(v24, days[DAYS - 2] ?? 0), days };
}

const toSite = ({ name, days, ai }: ZoneVisits): Site => ({ name, ...trend(days), ai: trend(ai) });

const busiestFirst = (zones: ZoneVisits[]) => zones.map(toSite).sort((a, b) => b.v24 - a.v24 || a.name.localeCompare(b.name));

export const listSites = (zones: ZoneVisits[]) => busiestFirst(zones).map(({ name, v24 }) => ({ name, v24 }));

/** `list` is comma-separated, percent-encoded names. Without one, every site counts. */
export function chosenZones<T extends { name: string }>(zones: T[], list: string | null): T[] {
  if (!list) return zones;
  const wanted = new Set(
    list.split(",").map((name) => {
      try {
        return decodeURIComponent(name.trim()).toLowerCase();
      } catch {
        return "";
      }
    }),
  );
  return zones.filter((z) => wanted.has(z.name.toLowerCase()));
}

export const localHour = (nowMs: number, timeZone: string) =>
  Number(new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone }).format(nowMs));

export function buildSummary(zones: ZoneVisits[], nowMs: number, timeZone: string): Summary {
  const total = (kind: "days" | "ai") => Array.from({ length: DAYS }, (_, i) => zones.reduce((sum, z) => sum + (z[kind][i] ?? 0), 0));
  const busiest = busiestFirst(zones).slice(0, MAX_ENTRIES - 1);
  const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone });
  return {
    fetchedAt: Math.floor(nowMs / 1000),
    stale: false,
    localHour: localHour(nowMs, timeZone),
    labels: windows(nowMs).map((w) => weekday.format(new Date(w.end))),
    sites: [toSite({ name: "ALL SITES", days: total("days"), ai: total("ai") }), ...busiest],
  };
}
