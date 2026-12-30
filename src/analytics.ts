import { windows, type ZoneVisits } from "./summary";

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
type Window = { sum: { visits: number } }[];
type Requests = { count: number }[];
type GraphReply = {
  data: { viewer: { accounts: { zones: ({ zoneTag: string } & Record<`w${number}`, Window> & Record<`a${number}`, Requests>)[] }[] } } | null;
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

function visitsQuery(nowMs: number): string {
  const days = windows(nowMs).flatMap(({ start, end }, i) => {
    const when = `datetime_geq: "${start}", datetime_lt: "${end}", requestSource: "eyeball"`;
    return [
      `w${i}: httpRequestsAdaptiveGroups(limit: 1, filter: {${when}}) { sum { visits } }`,
      `a${i}: httpRequestsAdaptiveGroups(limit: 1, filter: {${when}, ${IS_AI}}) { count }`,
    ];
  });
  // A list of zones has to sit inside the account that owns them.
  return `query Visits($account: string!, $zones: [string!]!) {
    viewer { accounts(filter: {accountTag: $account}) { zones(filter: {zoneTag_in: $zones}) { zoneTag ${days.join("\n")} } } }
  }`;
}

function batches(zones: Zone[]): Zone[][] {
  const byAccount = Map.groupBy(zones, (z) => z.accountId);
  return [...byAccount.values()].flatMap((group) =>
    Array.from({ length: Math.ceil(group.length / ZONES_PER_QUERY) }, (_, i) =>
      group.slice(i * ZONES_PER_QUERY, (i + 1) * ZONES_PER_QUERY),
    ),
  );
}

/** Throws unless every zone was answered, so that a total is never too low. */
export async function fetchVisits(token: string, zones: Zone[], nowMs: number): Promise<ZoneVisits[]> {
  const query = visitsQuery(nowMs);
  const answers = await Promise.all(
    batches(zones).map(async (batch) => {
      const response = await fetch(`${API}/graphql`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ query, variables: { account: batch[0]!.accountId, zones: batch.map((z) => z.id) } }),
      });
      if (!response.ok) throw new Error(`Reading visits failed: ${response.status}`);
      const body = await response.json<GraphReply>();
      if (body.errors?.length) throw new Error(`Reading visits failed: ${body.errors[0]!.message}`);
      const found = new Map(body.data?.viewer.accounts[0]?.zones.map((z) => [z.zoneTag, z]));
      return batch.map((zone) => {
        const answer = found.get(zone.id);
        if (!answer) throw new Error(`No answer for ${zone.name}`);
        const perDay = (count: (day: number) => number | undefined) => Array.from({ length: 7 }, (_, i) => count(i) ?? 0);
        return {
          name: zone.name,
          days: perDay((i) => answer[`w${i}`]?.[0]?.sum.visits),
          ai: perDay((i) => answer[`a${i}`]?.[0]?.count),
        };
      });
    }),
  );
  return answers.flat();
}
