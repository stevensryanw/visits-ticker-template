import type { Window, ZoneVisits } from "./summary";

const API = "https://api.cloudflare.com/client/v4";
const ZONES_PER_QUERY = 10; // Cloudflare's limit
const PAGE_SIZE = 50;

// From Cloudflare's AI Crawl Control bot reference, without the ordinary search engines. Crawlers name themselves,
// so a few could be pretending. Cloudflare's verified list needs its paid Bot Management.
const AI_BOTS = [
  "GPTBot", "ChatGPT-User", "OAI-SearchBot", "ClaudeBot", "Claude-SearchBot", "Claude-User", "PerplexityBot", "Perplexity-User",
  "Google-CloudVertexBot", "Bytespider", "CCBot", "meta-externalagent", "meta-externalfetcher", "FacebookBot", "Applebot",
  "Amazonbot", "DuckAssistBot", "MistralAI-User",
];
const IS_AI = `OR: [${AI_BOTS.map((bot) => `{userAgent_like: "%${bot}%"}`).join(", ")}]`;

export type Zone = { id: string; name: string; accountId: string };

type ZonesReply = {
  success: boolean;
  result: { id: string; name: string; account: { id: string } }[] | null;
  result_info?: { total_pages: number };
};
type Visits = { sum: { visits: number } }[];
type Requests = { count: number }[];
type GraphReply = {
  data: { viewer: { accounts: { zones: { zoneTag: string; w: Visits; a: Requests }[] }[] } } | null;
  errors: { message: string }[] | null;
};

export async function listZones(token: string): Promise<Zone[]> {
  const zones: Zone[] = [];
  for (let page = 1, pages = 1; page <= pages; page++) {
    const response = await fetch(`${API}/zones?status=active&per_page=${PAGE_SIZE}&page=${page}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) throw new Error(`Listing sites failed: ${response.status}`);
    const body = await response.json<ZonesReply>();
    if (!body.success || !body.result) throw new Error("Listing sites failed");
    zones.push(...body.result.map((z) => ({ id: z.id, name: z.name, accountId: z.account.id })));
    pages = body.result_info?.total_pages ?? 1;
  }
  return zones;
}

/** Visits and AI requests in one window. Cloudflare limits sites times numbers per request, so each day is asked separately. */
function dayQuery({ start, end }: Window): string {
  const when = `datetime_geq: "${start}", datetime_lt: "${end}", requestSource: "eyeball"`;
  // A list of zones has to sit inside the account that owns them.
  return `query Visits($account: string!, $zones: [string!]!) {
    viewer { accounts(filter: {accountTag: $account}) { zones(filter: {zoneTag_in: $zones}) { zoneTag
      w: httpRequestsAdaptiveGroups(limit: 1, filter: {${when}}) { sum { visits } }
      a: httpRequestsAdaptiveGroups(limit: 1, filter: {${when}, ${IS_AI}}) { count }
    } } }
  }`;
}

function batches(zones: Zone[], size: number): Zone[][] {
  const byAccount = Map.groupBy(zones, (z) => z.accountId);
  return [...byAccount.values()].flatMap((group) =>
    Array.from({ length: Math.ceil(group.length / size) }, (_, i) => group.slice(i * size, (i + 1) * size)),
  );
}

class TooMuch extends Error {}

type Day = { visits: number; ai: number };

/** Throws unless every zone was answered, so that a total is never too low. */
async function fetchDay(token: string, batch: Zone[], query: string): Promise<Day[]> {
  const response = await fetch(`${API}/graphql`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables: { account: batch[0]!.accountId, zones: batch.map((z) => z.id) } }),
  });
  const body = await response.json<GraphReply>().catch(() => null);
  const problem = body?.errors?.[0]?.message;
  if (problem?.includes("too many nodes")) throw new TooMuch(`Reading visits failed: ${problem}`);
  if (problem || !response.ok || !body) throw new Error(`Reading visits failed: ${problem ?? response.status}`);
  const found = new Map(body.data?.viewer.accounts[0]?.zones.map((z) => [z.zoneTag, z]));
  return batch.map((zone) => {
    const answer = found.get(zone.id);
    if (!answer) throw new Error(`No answer for ${zone.name}`);
    return { visits: answer.w[0]?.sum.visits ?? 0, ai: answer.a[0]?.count ?? 0 };
  });
}

/** Each site's numbers for each of `times`, in the same order. */
export async function fetchVisits(token: string, zones: Zone[], times: Window[]): Promise<ZoneVisits[]> {
  const queries = times.map(dayQuery);
  for (let size = ZONES_PER_QUERY; ; size = Math.floor(size / 2)) {
    const groups = batches(zones, size);
    if (!groups.length) return [];
    let first: Day[];
    try {
      first = await fetchDay(token, groups[0]!, queries[0]!);  // finds the size Cloudflare accepts
    } catch (error) {
      if (error instanceof TooMuch && size > 1) continue;
      throw error;
    }
    const answers = await Promise.all(
      groups.map(async (group, g) => {
        const days = await Promise.all(queries.map((query, d) => (g === 0 && d === 0 ? first : fetchDay(token, group, query))));
        return group.map(({ name }, z) => ({ name, days: days.map((day) => day[z]!.visits), ai: days.map((day) => day[z]!.ai) }));
      }),
    );
    return answers.flat();
  }
}
