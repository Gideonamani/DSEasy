import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  DseDailyReport,
  ReportPriceRow,
  buildBackfillDay,
  planBackfill,
  previousTradingDate,
  reconcileReportTurnover,
  reportRawSymbol,
} from "./reportBackfill";
// Only dependency-free modules here: root CI runs `npm ci` without
// functions/node_modules, so importing ./helpers (axios) would not resolve.
import { SYMBOL_MAPPINGS } from "../constants";

// Real data for 2026-11-27 (see the fixture's own `_comment`): the daily report
// JSON rows, the closes stored for 2026-11-26, and the documents the scraper
// actually wrote for 2026-11-27.
const fixture = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL("./__fixtures__/report-backfill-2026-11-27.json", import.meta.url),
    ),
    "utf8",
  ),
) as {
  report: DseDailyReport;
  previousCloses: Record<string, number>;
  stored: Record<string, Record<string, number | string>>;
};

// What `resolveSymbol` does when no `trends` doc matches loosely: the explicit
// mapping, else the symbol as-is.
const resolve = (raw: string) => SYMBOL_MAPPINGS[raw] ?? raw;

const row = (
  counter: string,
  overrides: Partial<ReportPriceRow> = {},
): ReportPriceRow => ({
  counter,
  open: 100,
  close: 110,
  high: 115,
  low: 95,
  turnover_tzs: 1_000_000,
  deals: 10,
  volume: 9_000,
  market_cap_bln_tzs: 50,
  outstanding_bids: 500,
  outstanding_offers: 400,
  ...overrides,
});

const report = (
  date: string,
  equities: ReportPriceRow[],
  etfs: ReportPriceRow[] = [],
): DseDailyReport => ({
  date,
  summary: {
    equity: {
      turnover_million_tzs: equities.reduce((s, r) => s + r.turnover_tzs, 0) / 1e6,
    },
    etf: {
      turnover_million_tzs: etfs.reduce((s, r) => s + r.turnover_tzs, 0) / 1e6,
    },
  },
  equity_prices: equities,
  etf_prices: etfs,
});

const closes = (entries: Record<string, number>) =>
  new Map(Object.entries(entries));

describe("buildBackfillDay on real 2026-11-27 data", () => {
  const day = buildBackfillDay(fixture.report, {
    resolve,
    previousCloses: closes(fixture.previousCloses),
    previousDate: "2026-11-26",
    knownSymbols: new Set(Object.keys(fixture.stored)),
  });
  const bySymbol = new Map(day.stocks.map((s) => [s.symbol, s]));

  it("produces exactly the symbols the scraper stored that day", () => {
    expect(day.stocks.map((s) => s.symbol).sort()).toEqual(
      Object.keys(fixture.stored).sort(),
    );
    expect(day.skipped).toEqual([]);
    expect(day.dropped).toEqual([]);
    expect(day.unrecognizedSymbols).toEqual([]);
    expect(day.prevCloseFallback).toEqual([]);
    expect(day.reconciliationProblems).toEqual([]);
  });

  it("reproduces the scraper's price, change and turnover fields exactly", () => {
    const exact = [
      "open",
      "prevClose",
      "close",
      "high",
      "low",
      "changeValue",
      "turnover",
      "volume",
      "highLowSpread",
      "turnoverPercent",
      "changePerVol",
    ] as const;

    for (const [symbol, stored] of Object.entries(fixture.stored)) {
      const backfilled = bySymbol.get(symbol);
      for (const field of exact) {
        expect(backfilled?.[field], `${symbol}.${field}`).toBeCloseTo(
          stored[field] as number,
          9,
        );
      }
      // The display string too, e.g. "▼ -0.36" (not a number, so not above).
      expect(backfilled?.change, `${symbol}.change`).toBe(stored.change);
    }
  });

  it("keeps market cap within the rounding of the report's 2 dp billions", () => {
    for (const [symbol, stored] of Object.entries(fixture.stored)) {
      const mcap = bySymbol.get(symbol)?.mcap as number;
      expect(Math.abs(mcap - (stored.mcap as number)), symbol).toBeLessThanOrEqual(
        5_000_000,
      );
    }
  });

  it("tags every row source: report", () => {
    expect(day.stocks.every((s) => s.source === "report")).toBe(true);
  });

  it("maps the report's ETF counters onto the stored symbols", () => {
    expect(bySymbol.has("ZAN-ETF")).toBe(true); // the report calls it just "ETF"
    expect(bySymbol.has("IEACLC ETF")).toBe(true); // "IEACLC-ETF"
    expect(bySymbol.has("VERTEX ETF")).toBe(true); // "VERTEX-ETF"
  });

  it("uses the high/low = close the page shows for stocks that did not trade", () => {
    // The report has high = low = 0 for EABL; the scraper stored the close.
    const eabl = bySymbol.get("EABL");
    expect(eabl?.high).toBe(fixture.stored.EABL.high);
    expect(eabl?.low).toBe(fixture.stored.EABL.low);
    expect(eabl?.high).toBe(eabl?.close);
  });

  it("keeps the real deals and order-book volumes the page left null for ETFs", () => {
    expect(bySymbol.get("ZAN-ETF")).toMatchObject({
      deals: 82,
      outstandingBid: 5030,
      outstandingOffer: 2080479,
    });
    // The scraper stored 0 for all three.
    expect(fixture.stored["ZAN-ETF"].deals).toBe(0);
  });
});

describe("buildBackfillDay edge cases", () => {
  const build = (
    rep: DseDailyReport,
    previous: Record<string, number> = {},
    knownSymbols?: ReadonlySet<string>,
  ) =>
    buildBackfillDay(rep, {
      resolve,
      previousCloses: closes(previous),
      knownSymbols,
    });

  it("takes prevClose from the previous day and open from the report", () => {
    const [stock] = build(
      report("2026-12-01", [row("CRDB", { open: 2800, close: 2750 })]),
      { CRDB: 2760 },
    ).stocks;
    expect(stock).toMatchObject({ open: 2800, prevClose: 2760, close: 2750 });
    expect(stock.changeValue).toBe(-0.36);
    expect(stock.change).toBe("▼ -0.36");
  });

  it("falls back to open for a symbol with no previous close, and says so", () => {
    const day = build(report("2026-12-01", [row("NEWCO", { open: 200 })]), {
      CRDB: 2760,
    });
    expect(day.stocks[0].prevClose).toBe(200);
    expect(day.prevCloseFallback).toEqual(["NEWCO"]);
  });

  it("flags symbols with no existing trends doc", () => {
    const day = build(
      report("2026-12-01", [row("CRDB"), row("NEWCO")]),
      {},
      new Set(["CRDB"]),
    );
    expect(day.unrecognizedSymbols).toEqual(["NEWCO"]);
  });

  it("skips rows with an invalid symbol, a missing number or a zero close", () => {
    const missingVolume = row("NMB") as unknown as Record<string, unknown>;
    delete missingVolume.volume;

    const day = build(
      report("2026-12-01", [
        row("CRDB"),
        row("NBC-2022/27.T1"),
        missingVolume as unknown as ReportPriceRow,
        row("DSE", { close: 0 }),
        row(""),
      ]),
    );

    expect(day.stocks.map((s) => s.symbol)).toEqual(["CRDB"]);
    // Bad rows first; the non-positive-close gate runs after de-duplication,
    // as in the scraper, so that row is listed last.
    expect(day.skipped).toEqual(["NBC-2022/27.T1", "NMB", "(no counter)", "DSE"]);
  });

  it("keeps the busier of two rows that resolve to one symbol", () => {
    const day = build(
      report("2026-12-01", [], [
        row("ZAN TIMIZA ETF", { turnover_tzs: 5_000_000 }),
        row("ZAN-ETF", { turnover_tzs: 0, volume: 0 }),
      ]),
    );
    expect(day.stocks).toHaveLength(1);
    expect(day.stocks[0].turnover).toBe(5_000_000);
    expect(day.dropped).toEqual(["ZAN-ETF -> ZAN-ETF"]);
  });

  it("computes turnoverPercent against the day's total", () => {
    const stocks = build(
      report("2026-12-01", [
        row("CRDB", { turnover_tzs: 3_000_000 }),
        row("NMB", { turnover_tzs: 1_000_000 }),
      ]),
    ).stocks;
    expect(stocks.map((s) => s.turnoverPercent)).toEqual([75, 25]);
  });
});

describe("reportRawSymbol", () => {
  it("renames the report's bare ETF counter and trims the rest", () => {
    expect(reportRawSymbol("ETF")).toBe("ZAN-ETF");
    expect(reportRawSymbol("  CRDB ")).toBe("CRDB");
    expect(reportRawSymbol("VERTEX-ETF")).toBe("VERTEX-ETF");
  });
});

describe("reconcileReportTurnover", () => {
  it("accepts a report whose rows add up to its own totals", () => {
    expect(reconcileReportTurnover(fixture.report)).toEqual([]);
  });

  it("flags a misread digit in a row", () => {
    const tampered: DseDailyReport = {
      ...fixture.report,
      equity_prices: fixture.report.equity_prices.map((r, i) =>
        i === 0 ? { ...r, turnover_tzs: r.turnover_tzs + 438_000_000 } : r,
      ),
    };
    const problems = reconcileReportTurnover(tampered);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^equity: rows sum to .*m TZS but the report says/);
  });

  it("flags a report with no totals to check against", () => {
    const problems = reconcileReportTurnover({
      ...fixture.report,
      summary: undefined,
    });
    expect(problems).toEqual([
      "equity: report has no turnover total to reconcile against",
      "etf: report has no turnover total to reconcile against",
    ]);
  });
});

describe("previousTradingDate", () => {
  const dates = ["2026-11-05", "2026-11-06", "2026-11-11", "2026-11-12"];

  it("returns the latest known date strictly before the given one", () => {
    expect(previousTradingDate("2026-11-09", dates)).toBe("2026-11-06");
    expect(previousTradingDate("2026-11-11", dates)).toBe("2026-11-06");
    expect(previousTradingDate("2026-12-01", dates)).toBe("2026-11-12");
  });

  it("returns undefined when nothing is earlier", () => {
    expect(previousTradingDate("2026-11-05", dates)).toBeUndefined();
    expect(previousTradingDate("2026-11-05", [])).toBeUndefined();
  });
});

describe("planBackfill", () => {
  const knownSymbols = new Set(["CRDB"]);
  const reports = (...items: DseDailyReport[]) =>
    new Map(items.map((r) => [r.date, r]));

  it("chains prevClose across consecutive missing days, oldest first", async () => {
    const loadCloses = vi.fn(async (date: string) =>
      date === "2026-11-06" ? closes({ CRDB: 2000 }) : closes({}),
    );

    // Inserted newest-first on purpose: planning must not depend on that.
    const days = await planBackfill({
      reports: reports(
        report("2026-11-10", [row("CRDB", { open: 2060, close: 2100 })]),
        report("2026-11-09", [row("CRDB", { open: 2010, close: 2050 })]),
      ),
      availableDates: ["2026-11-05", "2026-11-06", "2026-11-11"],
      knownSymbols,
      resolve,
      loadCloses,
    });

    expect(days.map((d) => d.date)).toEqual(["2026-11-09", "2026-11-10"]);
    expect(days.map((d) => d.previousDate)).toEqual(["2026-11-06", "2026-11-09"]);
    expect(days.map((d) => d.stocks[0].prevClose)).toEqual([2000, 2050]);
    // Nov 10 reuses Nov 9's planned closes instead of reading Firestore.
    expect(loadCloses).toHaveBeenCalledTimes(1);
    expect(loadCloses).toHaveBeenCalledWith("2026-11-06");
  });

  it("falls back to open when there is no earlier trading day at all", async () => {
    const loadCloses = vi.fn(async () => closes({}));
    const [day] = await planBackfill({
      reports: reports(report("2026-11-09", [row("CRDB", { open: 2010 })])),
      availableDates: [],
      knownSymbols,
      resolve,
      loadCloses,
    });
    expect(day.previousDate).toBeUndefined();
    expect(day.prevCloseFallback).toEqual(["CRDB"]);
    expect(loadCloses).not.toHaveBeenCalled();
  });

  it("carries each day's unrecognized symbols and reconciliation problems", async () => {
    const bad = report("2026-12-01", [row("NEWCO")]);
    bad.summary = { equity: { turnover_million_tzs: 999 }, etf: { turnover_million_tzs: 0 } };

    const [day] = await planBackfill({
      reports: reports(bad),
      availableDates: ["2026-11-30"],
      knownSymbols,
      resolve,
      loadCloses: async () => closes({}),
    });
    expect(day.unrecognizedSymbols).toEqual(["NEWCO"]);
    expect(day.reconciliationProblems).toHaveLength(1);
  });
});
