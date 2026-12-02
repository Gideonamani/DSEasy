# Backfilling missing trading days from the daily report JSON

## Context

The `scrapeDailyClosing` function reads one page (dse.co.tz/en/all-equities). When that page is
unavailable, stale or changes shape, the day is simply never written (Oct 29–30, Nov 9–10, Nov 30
and Dec 1, 2026). The daily report JSON in the `thamini-hisa-dse-reports` repo
(`DSE Extractions/DSE_Market_Report_<date>.json`) is an independent source for the same day, so
those days can be recovered after the fact with `scripts/backfill_from_reports.cjs`.

## Decisions

- **`source: "report"`** marks backfilled rows (`StockData.source` is `"api" | "scraper" | "report"`),
  so they can be told apart from scraped rows later. Tagging them `"scraper"` would be misleading.
- **Same shape as the scraper.** Rows go through the scraper's `quoteToStockData`,
  `dedupeResolvedQuotes` and `resolveSymbol`, so a backfilled document has exactly the fields a
  scraped one has. The mapping is in `functions/src/utils/reportBackfill.ts` and is tested against
  the documents the scraper really stored for 2026-11-27 (all price, change and turnover fields match).
- **`prevClose` is derived**, not read: the report has no previous close, so it is the previous
  trading day's stored close, chained through consecutive backfilled days. A symbol with no history
  falls back to the day's `open` and is listed in the dry-run output. The script refuses to run when a
  day with a report sits between the previous stored day and the target but is not part of the run,
  because `prevClose` (and so `change`) would be wrong.
- **Report values that differ from the scraped page, by design:**
  - `high`/`low` are `0` in the report for stocks that did not trade; the page shows the close, so
    we store the close.
  - ETFs get their real `deals`, `outstandingBid` and `outstandingOffer` (the page leaves them null,
    which the scraper stores as 0). Some equities also have a bid volume the page left null.
  - `mcap` comes in TZS billions to 2 dp, so it is only accurate to ~5m TZS.
  - The report calls the ZAN TIMIZA ETF just `ETF`; it is mapped to `ZAN-ETF`.
- **Reports are PDF extractions, so each day is reconciled** against the report's own equity and ETF
  turnover totals (tolerance 0.02m TZS). 274 of the 280 reports at the time of writing reconcile; the
  rest (e.g. 2025-05-19, off by 438m) are extraction errors, and `--apply` refuses them.
- **Write path is deliberate:** dry run unless `--apply`; never overwrite an existing
  `dailyClosing/{date}`; unrecognised symbols block unless `--allow-new-symbols`;
  `trends/{symbol}.lastUpdated` and `config/app.lastUpdated` are left alone (nothing in the app reads
  them), only `config/app.availableDates` gets the new date.
