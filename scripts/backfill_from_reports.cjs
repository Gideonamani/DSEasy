/**
 * Backfill missing trading days into Firestore from the daily report JSON
 * published in the thamini-hisa-dse-reports repo
 * (`DSE Extractions/DSE_Market_Report_<date>.json`). Issue #229.
 *
 * For each date it writes what the dailyClosing scraper would have written:
 *   - dailyClosing/{date} and dailyClosing/{date}/stocks/{symbol}
 *   - trends/{symbol} (symbol only) and trends/{symbol}/dailyClosingHistory/{date}
 *   - config/app.availableDates += [date]
 * with every stock tagged `source: "report"`. The mapping lives in
 * functions/src/utils/reportBackfill.ts (unit-tested); this file only reads
 * and writes Firestore. `prevClose` is the previous trading day's stored close,
 * chained through consecutive backfilled days.
 *
 * Setup (once): the script uses the compiled functions code, so build it first
 *   npm --prefix functions ci && npm --prefix functions run build
 * and have serviceAccountKey.json in the repo root, like the other scripts.
 *
 * Run (a dry run unless --apply is given):
 *   node scripts/backfill_from_reports.cjs --missing
 *   node scripts/backfill_from_reports.cjs --dates=2026-11-30,2026-12-01
 *   node scripts/backfill_from_reports.cjs --missing --apply
 *
 * Options:
 *   --missing               every report date not in config/app.availableDates
 *   --dates=D1,D2           exactly these dates (YYYY-MM-DD)
 *   --reports-dir=PATH      folder of DSE_Market_Report_*.json
 *                           (default: $REPORTS_DIR, else ../thamini-hisa-dse-reports/DSE Extractions)
 *   --apply                 actually write; without it nothing is written
 *   --allow-new-symbols     write symbols that have no trends/{symbol} doc yet
 *
 * Safety: an existing dailyClosing/{date} is never overwritten. With --apply,
 * nothing at all is written if any date has no rows, doesn't add up to the
 * report's own turnover totals (the reports are PDF extractions), contains an
 * unrecognised symbol (unless --allow-new-symbols), or follows a day that has a
 * report but is neither stored nor part of the run (its prevClose would be
 * wrong; backfill the days together with --dates=... or --missing).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const admin = require('firebase-admin');

const DEFAULT_REPORTS_DIR = path.join(
  __dirname,
  '../../thamini-hisa-dse-reports/DSE Extractions',
);
const LIB_DIR = path.join(__dirname, '../functions/lib/utils');
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const REPORT_FILE_RE = /^DSE_Market_Report_(\d{4}-\d{2}-\d{2})\.json$/;
const MAX_BATCH_OPS = 500;

function parseArgs(argv) {
  const opts = {
    missing: false,
    dates: [],
    apply: false,
    allowNewSymbols: false,
    reportsDir: process.env.REPORTS_DIR || DEFAULT_REPORTS_DIR,
  };

  for (const arg of argv) {
    if (arg === '--missing') opts.missing = true;
    else if (arg === '--apply') opts.apply = true;
    else if (arg === '--allow-new-symbols') opts.allowNewSymbols = true;
    else if (arg.startsWith('--dates=')) {
      opts.dates = arg
        .slice('--dates='.length)
        .split(',')
        .map((d) => d.trim())
        .filter(Boolean);
    } else if (arg.startsWith('--reports-dir=')) {
      opts.reportsDir = arg.slice('--reports-dir='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (opts.missing === (opts.dates.length > 0)) {
    throw new Error('Pass exactly one of --missing or --dates=YYYY-MM-DD[,YYYY-MM-DD...]');
  }
  for (const date of opts.dates) {
    if (!DATE_RE.test(date)) throw new Error(`Not a YYYY-MM-DD date: ${date}`);
  }
  return opts;
}

/** The compiled, unit-tested mapping code plus the scraper's symbol resolver. */
function loadLib() {
  try {
    return {
      planBackfill: require(path.join(LIB_DIR, 'reportBackfill.js')).planBackfill,
      resolveSymbol: require(path.join(LIB_DIR, 'helpers.js')).resolveSymbol,
    };
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND') {
      throw new Error(
        'Compiled functions code not found. Build it first:\n' +
          '  npm --prefix functions ci && npm --prefix functions run build\n' +
          `(${error.message.split('\n')[0]})`,
      );
    }
    throw error;
  }
}

/** date -> file path for every DSE_Market_Report_<date>.json in `dir`. */
function findReportFiles(dir) {
  if (!fs.existsSync(dir)) {
    throw new Error(`Reports folder not found: ${dir}\nPass --reports-dir=PATH or set REPORTS_DIR.`);
  }
  const files = new Map();
  for (const name of fs.readdirSync(dir)) {
    const match = REPORT_FILE_RE.exec(name);
    if (match) files.set(match[1], path.join(dir, name));
  }
  return files;
}

function readReport(file, date) {
  const report = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (report.date !== date) {
    // Writing under the wrong date would silently corrupt the history.
    throw new Error(`${path.basename(file)} says it is for ${report.date}, not ${date}`);
  }
  return report;
}

/** Everything the script reads from and writes to Firestore. */
function firestoreStore(db) {
  const { FieldValue } = admin.firestore;

  return {
    async availableDates() {
      const snap = await db.collection('config').doc('app').get();
      return (snap.data() || {}).availableDates || [];
    },

    async knownSymbols() {
      const snap = await db.collection('trends').select().get();
      return new Set(snap.docs.map((d) => d.id));
    },

    async dayExists(date) {
      return (await db.collection('dailyClosing').doc(date).get()).exists;
    },

    /** symbol -> stored close for an existing day. */
    async closes(date) {
      const snap = await db
        .collection('dailyClosing')
        .doc(date)
        .collection('stocks')
        .select('close')
        .get();
      const closes = new Map();
      for (const doc of snap.docs) {
        const close = doc.get('close');
        if (typeof close === 'number') closes.set(doc.id, close);
      }
      return closes;
    },

    async writeDay(day) {
      const dailyRef = db.collection('dailyClosing').doc(day.date);
      const ops = 1 + day.stocks.length * 3;
      if (ops > MAX_BATCH_OPS) {
        throw new Error(`${day.date}: ${ops} writes exceeds one batch (${MAX_BATCH_OPS})`);
      }

      const batch = db.batch();
      batch.set(dailyRef, {
        date: day.date,
        importedAt: FieldValue.serverTimestamp(),
        stockCount: day.stocks.length,
      });
      for (const stock of day.stocks) {
        batch.set(dailyRef.collection('stocks').doc(stock.symbol), stock);

        const trendsRef = db.collection('trends').doc(stock.symbol);
        batch.set(trendsRef, { symbol: stock.symbol }, { merge: true });
        batch.set(trendsRef.collection('dailyClosingHistory').doc(day.date), {
          date: day.date,
          ...stock,
        });
      }
      await batch.commit();

      // Only after the day is fully written, so a failure can be re-run.
      await db
        .collection('config')
        .doc('app')
        .set({ availableDates: FieldValue.arrayUnion(day.date) }, { merge: true });
    },
  };
}

function describeDay(day, opts, unplannedGaps) {
  const lines = [];
  const totalTurnover = day.stocks.reduce((sum, s) => sum + s.turnover, 0) / 1e6;
  lines.push(
    `${day.date}  ${day.stocks.length} stocks, turnover ${totalTurnover.toFixed(2)}m TZS, ` +
      `prevClose from ${day.previousDate || 'nothing (no earlier day)'}`,
  );

  const blockers = [];
  if (day.stocks.length === 0) blockers.push('no stocks to write');
  blockers.push(...day.reconciliationProblems.map((p) => `does not reconcile - ${p}`));
  if (unplannedGaps.length > 0) {
    blockers.push(
      `${unplannedGaps.join(', ')} ${unplannedGaps.length > 1 ? 'have' : 'has'} a report but ` +
        `${unplannedGaps.length > 1 ? 'are' : 'is'} not stored or part of this run, so prevClose ` +
        `would wrongly come from ${day.previousDate}; include ${unplannedGaps.length > 1 ? 'them' : 'it'} in --dates or use --missing`,
    );
  }
  if (day.unrecognizedSymbols.length > 0 && !opts.allowNewSymbols) {
    blockers.push(
      `unrecognised symbols (no trends doc; use --allow-new-symbols if they are real): ${day.unrecognizedSymbols.join(', ')}`,
    );
  }

  if (day.unrecognizedSymbols.length > 0 && opts.allowNewSymbols) {
    lines.push(`  new symbols: ${day.unrecognizedSymbols.join(', ')}`);
  }
  if (day.prevCloseFallback.length > 0) {
    lines.push(`  prevClose fell back to open for: ${day.prevCloseFallback.join(', ')}`);
  }
  if (day.dropped.length > 0) lines.push(`  dropped duplicate rows: ${day.dropped.join(', ')}`);
  if (day.skipped.length > 0) lines.push(`  skipped rows: ${day.skipped.join(', ')}`);
  for (const blocker of blockers) lines.push(`  BLOCKER: ${blocker}`);

  return { lines, blockers };
}

/** Returns the process exit code. */
async function run({ db, argv, log = console.log }) {
  const opts = parseArgs(argv);
  const { planBackfill, resolveSymbol } = loadLib();
  const store = firestoreStore(db);

  const reportFiles = findReportFiles(opts.reportsDir);
  const available = await store.availableDates();
  const availableSet = new Set(available);

  let candidates;
  if (opts.missing) {
    candidates = [...reportFiles.keys()].filter((d) => !availableSet.has(d));
  } else {
    for (const date of opts.dates) {
      if (!reportFiles.has(date)) {
        throw new Error(`No DSE_Market_Report_${date}.json in ${opts.reportsDir}`);
      }
    }
    candidates = opts.dates;
  }

  const targets = [];
  const stored = new Set(availableSet);
  for (const date of [...new Set(candidates)].sort()) {
    if (await store.dayExists(date)) {
      log(`skip ${date}: dailyClosing/${date} already exists (never overwritten)`);
      stored.add(date);
    } else {
      targets.push(date);
    }
  }
  if (targets.length === 0) {
    log('Nothing to backfill.');
    return 0;
  }

  const reports = new Map(targets.map((d) => [d, readReport(reportFiles.get(d), d)]));
  const knownSymbols = await store.knownSymbols();

  const days = await planBackfill({
    reports,
    availableDates: available,
    knownSymbols,
    resolve: (raw) => resolveSymbol(raw, knownSymbols),
    loadCloses: (date) => store.closes(date),
  });

  log(`${opts.apply ? 'APPLY' : 'DRY RUN'}: ${days.length} day(s) from ${opts.reportsDir}\n`);
  const targetSet = new Set(targets);
  let blocked = false;
  for (const day of days) {
    // Report days between the previous stored day and this one that we are not
    // writing: the real previous trading day would be one of them.
    const unplannedGaps = day.previousDate
      ? [...reportFiles.keys()]
          .filter((d) => d > day.previousDate && d < day.date && !stored.has(d) && !targetSet.has(d))
          .sort()
      : [];
    const { lines, blockers } = describeDay(day, opts, unplannedGaps);
    lines.forEach((line) => log(line));
    if (blockers.length > 0) blocked = true;
  }

  if (!opts.apply) {
    log(
      blocked
        ? '\nNothing written. Fix the BLOCKERs above before running with --apply.'
        : '\nNothing written. Re-run with --apply to write these days.',
    );
    return 0;
  }
  if (blocked) {
    log('\nNothing written: fix the BLOCKERs above first.');
    return 1;
  }

  for (const day of days) {
    await store.writeDay(day);
    log(`wrote ${day.date}: ${day.stocks.length} stocks`);
  }
  log(`\nDone. Backfilled ${days.length} day(s).`);
  return 0;
}

module.exports = { run, parseArgs };

if (require.main === module) {
  (async () => {
    let serviceAccount;
    try {
      serviceAccount = require('../serviceAccountKey.json');
    } catch {
      console.error('serviceAccountKey.json not found in the repo root.');
      process.exit(1);
    }
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    process.exit(await run({ db: admin.firestore(), argv: process.argv.slice(2) }));
  })().catch((error) => {
    console.error(error.message || error);
    process.exit(1);
  });
}
