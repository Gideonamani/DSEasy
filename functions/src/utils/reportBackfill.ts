import { StockData } from "../types";
import {
  DseEquityQuote,
  ResolvedQuote,
  dedupeResolvedQuotes,
  isValidFirestoreDocId,
  quoteToStockData,
} from "./dseMarketPage";

/**
 * Backfill of `dailyClosing` from the daily report JSON published in the
 * `thamini-hisa-dse-reports` repo (`DSE Extractions/DSE_Market_Report_<date>.json`),
 * for days the scraper missed (issue #229).
 *
 * Everything here is pure (no Firestore, no network) so it can be unit-tested;
 * `scripts/backfill_from_reports.cjs` does the reading and writing. Rows are
 * mapped onto the scraper's `DseEquityQuote` and run through the same
 * `quoteToStockData`, so a backfilled document has exactly the shape the
 * scraper stores, tagged `source: "report"`.
 *
 * Differences from a scraped row, all deliberate:
 *  - `prevClose` isn't in the report; it is the previous trading day's stored
 *    close (falling back to the day's `open` for a symbol with no history).
 *  - `high`/`low` are 0 in the report for stocks that didn't trade; the page
 *    shows the close, so we do too.
 *  - ETFs get real deal counts and order-book volumes (the page left them null).
 *  - `mcap` comes in TZS billions to 2 dp, so it is rounded to ~5m TZS.
 */

/** One row of `equity_prices` / `etf_prices` in a daily report JSON. */
export interface ReportPriceRow {
  counter: string;
  open: number;
  close: number;
  high: number;
  low: number;
  turnover_tzs: number;
  deals: number;
  volume: number;
  market_cap_bln_tzs: number;
  outstanding_bids: number;
  outstanding_offers: number;
}

export interface DseDailyReport {
  date: string;
  summary?: {
    equity?: { turnover_million_tzs?: number };
    etf?: { turnover_million_tzs?: number };
  };
  equity_prices: ReportPriceRow[];
  etf_prices: ReportPriceRow[];
}

/**
 * Counters the report prints differently from the DSE site, applied before the
 * scraper's own `resolveSymbol`. The ZAN TIMIZA ETF is just "ETF" there
 * (verified against stored data: identical open/close/volume/turnover/mcap).
 */
const REPORT_SYMBOL_ALIASES: { [counter: string]: string } = {
  ETF: "ZAN-ETF",
};

/** Max |sum of rows - report summary| in TZS millions (summary is 2 dp). */
const TURNOVER_TOLERANCE_MILLION = 0.02;

export interface BackfillDay {
  date: string;
  /** Stored documents for the day, ready to write. */
  stocks: StockData[];
  /** The trading day `prevClose` was taken from, if any. */
  previousDate?: string;
  /** Stored symbols whose `prevClose` had no previous-day close (used `open`). */
  prevCloseFallback: string[];
  /** Rows dropped because another row resolves to the same stored symbol. */
  dropped: string[];
  /** Rows skipped (bad symbol, non-numeric field, non-positive close). */
  skipped: string[];
  /** Stored symbols with no existing `trends/{symbol}` doc. */
  unrecognizedSymbols: string[];
  /** Why the day's rows don't add up to the report's own totals; empty = OK. */
  reconciliationProblems: string[];
}

const isNum = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

const NUMERIC_FIELDS = [
  "open",
  "close",
  "high",
  "low",
  "turnover_tzs",
  "deals",
  "volume",
  "market_cap_bln_tzs",
  "outstanding_bids",
  "outstanding_offers",
] as const;

/** The report's counter as the scraper would see it, before `resolveSymbol`. */
export function reportRawSymbol(counter: string): string {
  const trimmed = counter.trim();
  return REPORT_SYMBOL_ALIASES[trimmed] ?? trimmed;
}

/** The latest date in `knownDates` strictly before `date` (all `YYYY-MM-DD`). */
export function previousTradingDate(
  date: string,
  knownDates: Iterable<string>,
): string | undefined {
  let best: string | undefined;
  for (const known of knownDates) {
    if (known < date && (best === undefined || known > best)) best = known;
  }
  return best;
}

/**
 * Check a report's rows against the report's own turnover totals. The reports
 * are extracted from PDFs, so a misread digit would otherwise be written to
 * Firestore as-is. Returns one message per problem (empty when they agree).
 */
export function reconcileReportTurnover(report: DseDailyReport): string[] {
  const problems: string[] = [];

  const check = (
    label: string,
    rows: ReportPriceRow[],
    reported: number | undefined,
  ) => {
    if (!isNum(reported)) {
      problems.push(`${label}: report has no turnover total to reconcile against`);
      return;
    }
    const sum =
      rows.reduce((acc, row) => acc + (isNum(row.turnover_tzs) ? row.turnover_tzs : 0), 0) /
      1e6;
    if (Math.abs(sum - reported) > TURNOVER_TOLERANCE_MILLION) {
      problems.push(
        `${label}: rows sum to ${sum.toFixed(2)}m TZS but the report says ${reported.toFixed(2)}m`,
      );
    }
  };

  check("equity", report.equity_prices, report.summary?.equity?.turnover_million_tzs);
  check("etf", report.etf_prices, report.summary?.etf?.turnover_million_tzs);
  return problems;
}

/**
 * Map one report day to stored `StockData`, mirroring the scraper's pipeline:
 * resolve symbols, drop invalid ones, de-duplicate rows that resolve to one
 * symbol, total the day's turnover, then drop non-positive closes.
 *
 * @param resolve raw counter -> stored symbol (the scraper's `resolveSymbol`
 *   bound to the known `trends` symbols).
 * @param previousCloses stored symbol -> close on the previous trading day.
 */
export function buildBackfillDay(
  report: DseDailyReport,
  options: {
    resolve: (rawSymbol: string) => string;
    previousCloses: ReadonlyMap<string, number>;
    previousDate?: string;
    knownSymbols?: ReadonlySet<string>;
  },
): BackfillDay {
  const { resolve, previousCloses, previousDate, knownSymbols } = options;
  const skipped: string[] = [];
  const items: ResolvedQuote[] = [];
  const openByQuote = new Map<DseEquityQuote, number>();
  const fellBack = new Set<DseEquityQuote>();

  const rows: Array<{ row: ReportPriceRow; market: "main" | "etf" }> = [
    ...report.equity_prices.map((row) => ({ row, market: "main" as const })),
    ...report.etf_prices.map((row) => ({ row, market: "etf" as const })),
  ];

  for (const { row, market } of rows) {
    const counter = typeof row.counter === "string" ? row.counter : "";
    const raw = reportRawSymbol(counter);
    const symbol = raw ? resolve(raw) : "";

    if (
      !symbol ||
      !isValidFirestoreDocId(symbol) ||
      NUMERIC_FIELDS.some((field) => !isNum(row[field]))
    ) {
      skipped.push(counter || "(no counter)");
      continue;
    }

    const previous = previousCloses.get(symbol);
    const hasPrevious = isNum(previous) && previous > 0;
    const prevClose = hasPrevious ? previous : row.open > 0 ? row.open : row.close;

    const quote: DseEquityQuote = {
      symbol: raw,
      name: counter.trim(),
      last: row.close,
      prevClose,
      pct: null,
      value: row.turnover_tzs,
      volume: row.volume,
      trades: row.deals,
      bidVol: row.outstanding_bids,
      askVol: row.outstanding_offers,
      // Untraded stocks have high/low 0 in the report; the page shows the close.
      high: row.high > 0 ? row.high : row.close,
      low: row.low > 0 ? row.low : row.close,
      mcap: Math.round(row.market_cap_bln_tzs * 1e9),
      market,
    };

    openByQuote.set(quote, row.open > 0 ? row.open : prevClose);
    if (!hasPrevious) fellBack.add(quote);
    items.push({ symbol, quote });
  }

  const { kept, dropped } = dedupeResolvedQuotes(items);
  const dayTotalTurnover = kept.reduce((sum, { quote }) => sum + quote.value, 0);

  const stocks: StockData[] = [];
  const prevCloseFallback: string[] = [];

  for (const { symbol, quote } of kept) {
    if (!(quote.last > 0)) {
      skipped.push(quote.name);
      continue;
    }
    stocks.push(
      quoteToStockData(
        quote,
        symbol,
        openByQuote.get(quote) ?? quote.prevClose,
        dayTotalTurnover,
        "report",
      ),
    );
    if (fellBack.has(quote)) prevCloseFallback.push(symbol);
  }

  return {
    date: report.date,
    stocks,
    previousDate,
    prevCloseFallback,
    dropped: dropped.map((d) => `${d.quote.name} -> ${d.symbol}`),
    skipped,
    unrecognizedSymbols: knownSymbols
      ? stocks.map((s) => s.symbol).filter((symbol) => !knownSymbols.has(symbol))
      : [],
    reconciliationProblems: reconcileReportTurnover(report),
  };
}

/**
 * Plan a backfill for every report in `reports`, oldest first, chaining
 * `prevClose`: a day's previous trading day is the latest date already known
 * (stored, or planned earlier in this run), so consecutive missing days
 * (e.g. Nov 9 and 10) take each other's closes.
 *
 * @param availableDates `config/app.availableDates` (the stored trading days).
 * @param loadCloses stored symbol -> close for an already-stored date.
 */
export async function planBackfill(args: {
  reports: ReadonlyMap<string, DseDailyReport>;
  availableDates: Iterable<string>;
  knownSymbols: ReadonlySet<string>;
  resolve: (rawSymbol: string) => string;
  loadCloses: (date: string) => Promise<Map<string, number>>;
}): Promise<BackfillDay[]> {
  const { reports, knownSymbols, resolve, loadCloses } = args;
  const knownDates = new Set(args.availableDates);
  const closesByDate = new Map<string, Map<string, number>>();
  const days: BackfillDay[] = [];

  for (const date of [...reports.keys()].sort()) {
    const report = reports.get(date) as DseDailyReport;
    const previousDate = previousTradingDate(date, knownDates);

    let previousCloses = new Map<string, number>();
    if (previousDate) {
      const cached = closesByDate.get(previousDate);
      previousCloses = cached ?? (await loadCloses(previousDate));
      closesByDate.set(previousDate, previousCloses);
    }

    const day = buildBackfillDay(report, {
      resolve,
      previousCloses,
      previousDate,
      knownSymbols,
    });
    days.push(day);

    closesByDate.set(date, new Map(day.stocks.map((s) => [s.symbol, s.close])));
    knownDates.add(date);
  }

  return days;
}
