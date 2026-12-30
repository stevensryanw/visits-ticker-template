import { describe, expect, it } from "vitest";
import { buildSummary, changePct, windows } from "../src/summary";

const NOW = Date.parse("2026-12-29T14:03:20Z");

describe("changePct", () => {
  it.each([
    [1124, 1000, 12.4],
    [500, 1000, -50],
    [5, 0, null],
    [0, 0, 0],
  ])("%i after %i is %s", (current, previous, expected) => {
    expect(changePct(current, previous)).toBe(expected);
  });
});

describe("windows", () => {
  it("gives seven back-to-back days ending on a 5 minute mark", () => {
    const w = windows(NOW);
    expect(w).toHaveLength(7);
    expect(w[6]).toEqual({ start: "2026-12-28T14:00:00.000Z", end: "2026-12-29T14:00:00.000Z" });
    for (let i = 0; i < 6; i++) expect(w[i]!.end).toBe(w[i + 1]!.start);
  });
});

describe("buildSummary", () => {
  it("puts the total first, then the busiest sites", () => {
    const s = buildSummary([
      { name: "small.com", days: [0, 0, 0, 0, 0, 10, 5], ai: [0, 0, 0, 0, 0, 0, 0] },
      { name: "big.com", days: [1, 1, 1, 1, 1, 90, 95], ai: [0, 0, 0, 0, 0, 0, 0] },
    ], NOW, "UTC");
    expect(s.sites.map((x) => x.name)).toEqual(["ALL SITES", "big.com", "small.com"]);
    expect(s.sites[0]!.days).toEqual([1, 1, 1, 1, 1, 100, 100]);
    expect(s.sites[0]!.v24).toBe(100);
    expect(s.sites[0]!.changePct).toBe(0);
    expect(s.labels).toEqual(["Wed", "Thu", "Fri", "Sat", "Sun", "Mon", "Tue"]);
    expect(s.localHour).toBe(14);
    expect(s.fetchedAt).toBe(Math.floor(NOW / 1000));
    expect(s.stale).toBe(false);
  });

  it("uses the chosen time zone for the hour and day names", () => {
    const s = buildSummary([], Date.parse("2026-12-29T04:30:00Z"), "America/Bogota");
    expect(s.localHour).toBe(23);
    expect(s.labels[6]).toBe("Mon");
  });

  it("reports midnight as hour 0", () => {
    expect(buildSummary([], Date.parse("2026-12-29T00:10:00Z"), "UTC").localHour).toBe(0);
  });

  it("shows 31 sites at most but totals all of them", () => {
    const zones = Array.from({ length: 40 }, (_, i) => ({ name: `s${i}.com`, days: [0, 0, 0, 0, 0, 0, i + 1], ai: [0, 0, 0, 0, 0, 0, 0] }));
    const s = buildSummary(zones, NOW, "UTC");
    expect(s.sites).toHaveLength(32);
    expect(s.sites[0]!.v24).toBe(820);
    expect(s.sites[1]!.name).toBe("s39.com");
  });
});
