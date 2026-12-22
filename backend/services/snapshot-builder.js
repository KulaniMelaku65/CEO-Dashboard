const { bc, isBcConfigured } = require('./bc-client');
const { buildProcurement } = require('./procurement-builder');
const { buildOverview: buildSafeeOverview } = require('./safee-budget');
const db = require('../db');

const _jobTitleUpsert = db.prepare(
  `INSERT INTO employee_job_titles (employee_no, job_title, updated_at)
   VALUES (?, ?, datetime('now'))
   ON CONFLICT(employee_no) DO UPDATE SET job_title = excluded.job_title, updated_at = excluded.updated_at`
);
const _jobTitleUpsertMany = db.transaction((rows) => {
  rows.forEach(([no, title]) => _jobTitleUpsert.run(no, title));
});

const SUPERSET_BASE = process.env.SUPERSET_BASE || 'http://213.55.97.58:8088';

// Module-level cache for BC structural data (account schedules + CoA). These change rarely,
// but they DO change (e.g. Finance edits SOFP-KFT rows in BC), so a genuine resync
// (buildSnapshot with bypassCache=true — the "Latest" button, cron) calls refreshBcStatic()
// to re-fetch them. Fast override-triggered rebuilds and ad-hoc page routes reuse the cache.
let _bcStaticCache = null;
async function getBcStatic() {
  if (_bcStaticCache) return _bcStaticCache;
  return refreshBcStatic();
}
// Re-fetch the structural data. If BC can't be reached and an earlier copy exists, keep
// that copy (stale schedule beats no schedule — same fallback spirit as the rest of the sync).
async function refreshBcStatic() {
  try {
    _bcStaticCache = await fetchBcStatic();
  } catch (e) {
    if (!_bcStaticCache) throw e;
    console.warn('  BC schedule/CoA refresh failed — reusing previously loaded copy:', e.message);
  }
  return _bcStaticCache;
}
async function fetchBcStatic() {
  const [mgtLines, bsLines, cfLines, coaEndTotals, coaPostingRows, taxAccounts] = await Promise.all([
    bc('KFT_MGT_RPT_Lines'),
    bc('KFT_Balance_Sheet_Lines').catch(() => []),
    // Direct-method Cash Flow Statement schedule (CF_SCHEDULE, now "CFS-REPORT") — Cashflow page.
    bc('KFT_Direct_CF_Lines').catch(() => []),
    bc('Chart_of_Accounts', "?$filter=Account_Type eq 'End-Total'").catch(() => []),
    // 1000-9999 covers both the P&L ranges (5000-9999) and the Balance Sheet ranges (1000-4999)
    bc('Chart_of_Accounts', "?$filter=Account_Type eq 'Posting' and No ge '1000' and No le '9999'").catch(() => []),
    // Tax Payables (326) posting accounts — VAT, WHT, Corporate Tax, Payroll Tax, and any
    // future tax type added under this subcategory — for the Tax page.
    bc('KFT_Chart_Of_Accounts', "?$filter=accountSubCategory eq '326 - Tax payables' and accountType eq 'Posting'").catch(() => [])
  ]);
  return { mgtLines, bsLines, cfLines, coaEndTotals, coaPostingRows, taxAccounts };
}

// Cache of per-query BC fetch results, distinct from the one-time static cache above.
// An override-triggered rebuild (department/budget-source reassignment — see
// routes/department-overrides.js and routes/budget-source-overrides.js) only relabels
// rows already in the last snapshot; it doesn't need a fresh ~minute-long round of BC
// OData calls just to get the same rows back. A genuine resync (the "Latest" button,
// cron) always passes bypassCache=true, which ignores AND refreshes these entries.
const _bcDynamicCache = new Map(); // `${service}::${query||''}` -> rows
function cachedBc(service, query, bypassCache) {
  const key = `${service}::${query || ''}`;
  if (!bypassCache && _bcDynamicCache.has(key)) return Promise.resolve(_bcDynamicCache.get(key));
  return bc(service, query).then(rows => { _bcDynamicCache.set(key, rows); return rows; });
}

// Same reasoning as _bcDynamicCache above, applied to Superset chart fetches — an
// override-triggered fast rebuild reuses the last chart payloads instead of re-hitting
// Superset for all 16 charts.
const _supersetCache = new Map();
async function cachedSuperset(chartId, bypassCache) {
  if (!bypassCache && _supersetCache.has(chartId)) return _supersetCache.get(chartId);
  const data = await fetchSuperset(chartId);
  _supersetCache.set(chartId, data);
  return data;
}

async function fetchSuperset(chartId, attempt = 0) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 45000);
    const r = await fetch(`${SUPERSET_BASE}/api/v1/chart/${chartId}/data/`, { signal: ctrl.signal });
    clearTimeout(t);
    if (!r.ok) return null;
    const j = await r.json();
    return j?.result?.[0]?.data || null;
  } catch {
    if (attempt === 0) {
      await new Promise(res => setTimeout(res, 3000));
      return fetchSuperset(chartId, 1);
    }
    return null;
  }
}

const CONFIG = {
  BUDGET_NAME:    process.env.BC_BUDGET_NAME    || '20.1',
  FY_START:       process.env.BC_FY_START       || '2026-01-01',
  PAYROLL_START:  process.env.BC_PAYROLL_START  || '2025-01-01',
  ranges: {
    revenue:          ['5000', '5999'],
    cosBpass:         ['6010', '6020'],
    cosProduct:       ['6050', '6059'],
    salaries:         ['8101', '8108'],
    opexA:            ['7000', '8100'],
    opexB:            ['8110', '9199'],
    depAmort:         ['9210', '9299'],
    finCosts:         ['9510', '9599'],
    bankCash:         ['2460', '2990'],
    debtShort:        ['3410', '3459'],
    debtLong:         ['3700', '3749'],
    wip:              ['1500', '1599'],
    disbursements:    ['6021', '6022'],
    nonCurrentAssets: ['1000', '1999'],
    currentAssets:    ['2000', '2995'],
    inventory:        ['2410', '2459'],
    currentLiab:      ['3005', '3599'],
    nonCurrentLiab:   ['3600', '3999'],
    totalLiabilities: ['3000', '3999'],
    equity:           ['4000', '4999']
  },
  DEBT_FACILITY: process.env.BC_DEBT_FACILITY ? Number(process.env.BC_DEBT_FACILITY) : null,
  CAPEX_BUDGET:  process.env.BC_CAPEX_BUDGET  ? Number(process.env.BC_CAPEX_BUDGET)  : null
};

const inRange = (a, [lo, hi]) => a >= lo && a <= hi;
const num = n => Number(n) || 0;
const toM = v => Math.round(v / 1e6 * 10) / 10;

function sumRange(rows, k, af = 'accountNo', amf = 'amount') {
  return rows
    .filter(x => inRange(String(x[af]), CONFIG.ranges[k]))
    .reduce((s, x) => s + num(x[amf]), 0);
}

// Direct Method Cash Flow Statement, from BC's own cash flow account schedule (CF_SCHEDULE)
// (KFT_Direct_CF_Lines) — standalone (not just inlined in buildSnapshot) so the
// Cashflow page's own Year/Month filter can call it on demand via /api/cashflow for
// any period, not just the current snapshot's YTD. Same resolveRow-style formula
// evaluation already used for M-MGT-RPT/Balance Sheet, except each leaf row's RowType
// decides how its account range is summed: "Net Change" (flow within the period, like
// a P&L line), "Beginning Balance" (cumulative balance strictly before the period
// starts), or "Balance at Date" (cumulative balance through the period's end — same
// convention the Balance Sheet page uses). Formula rows (CFO/CFI/CFF/C000/CA010/T001/
// T002/CHECK, plus IA004's Total Tangible Assets) are simple +/- chains of other
// RowNos, evaluated recursively. `glEntriesAll` must already cover every posting up to
// `periodEnd` (both Income Statement and Balance Sheet accounts) — the caller fetches
// it, since the main snapshot build and the on-demand route source it differently
// (the snapshot already has it in hand; the route fetches fresh, scoped to the
// requested period).
// BC schedule name + the RowNos of its summary rows. Finance has renamed this schedule
// before ("DIRECT CF" -> "CFS-REPORT" -> "CF-DIRECT"), so this is just the last name seen,
// not a hard requirement: KFT_Direct_CF_Lines only ever holds one cash flow schedule, so if
// this name isn't found but exactly one ScheduleName comes back, that one is used instead
// (see fallback below) and this constant is for diagnostics/display only.
const CF_SCHEDULE = 'CF-DIRECT';
async function buildDirectCashflow({ glEntriesAll, periodStart, periodEnd }) {
  const empty = { rows: [], asOf: periodEnd, periodStart, check: null };
  try {
    const { cfLines, coaEndTotals, coaPostingRows } = await getBcStatic();
    const seenSchedules = [...new Set((cfLines || []).map(r => r.ScheduleName))];
    let cfLinesSched = (cfLines || []).filter(r => r.ScheduleName === CF_SCHEDULE);
    if (!cfLinesSched.length && seenSchedules.length === 1) {
      // Finance renamed the schedule again — KFT_Direct_CF_Lines always holds exactly one
      // cash flow schedule, so whichever single name comes back IS it; use it rather than
      // going blank, and just log the drift so the constant above can be updated to match.
      console.warn(`  Cash Flow schedule is now named "${seenSchedules[0]}" in BC, not "${CF_SCHEDULE}" — using it anyway. Update CF_SCHEDULE in snapshot-builder.js to match.`);
      cfLinesSched = cfLines.filter(r => r.ScheduleName === seenSchedules[0]);
    } else if (!cfLinesSched.length) {
      console.warn(`  Cash Flow schedule "${CF_SCHEDULE}" not found in KFT_Direct_CF_Lines (schedules returned: ${seenSchedules.join(', ') || 'none'}) — was it renamed in BC?`);
    }
    const cfRowMap = {};
    cfLinesSched.forEach(r => { if (r.RowNo) cfRowMap[r.RowNo] = r; });

    const cfCoaPostingAccts = coaPostingRows.length > 0
      ? new Set(coaPostingRows.map(r => r.No.trim()))
      : new Set(glEntriesAll.map(e => String(e.accountNo)));
    const cfCoaRange = {};
    (coaEndTotals || []).forEach(r => {
      const m = (r.Totaling || '').match(/^(\d+)\.\.(\d+)$/);
      if (m) cfCoaRange[r.No.trim()] = [Number(m[1]), Number(m[2])];
    });

    const sortedAll = [...glEntriesAll].sort((a, b) => new Date(a.postingDate) - new Date(b.postingDate));
    const periodStartDt = new Date(periodStart + 'T00:00:00');
    const periodEndDt   = new Date(periodEnd + 'T23:59:59');

    // A leaf row's Totaling is a BC account filter: one or more "N" / "N..M" terms
    // joined by "|" (e.g. "5000..5099|2010..2013|9029"). A term that isn't valid BC
    // filter syntax is skipped with a warning rather than guessed at, so the
    // dashboard never silently invents a figure BC itself wouldn't produce.
    const warnedTerms = new Set();
    const parseRanges = (totaling, row) => {
      const ranges = [];
      for (const term of String(totaling || '').split('|')) {
        const t = term.trim();
        if (!t) continue;
        const m = t.match(/^(\d+)(?:\.\.(\d+))?$/);
        if (m) ranges.push([Number(m[1]), Number(m[2] || m[1])]);
        else if (!warnedTerms.has(t) && warnedTerms.add(t)) console.warn(`  ${CF_SCHEDULE} row ${row?.RowNo || row?.LineNo} "${row?.Description || ''}": ignoring unparseable account filter term "${t}" — fix the Totaling in BC`);
      }
      return ranges;
    };
    // A "Total Accounts" term is a CoA End-Total marker account (e.g. "2550") whose OWN
    // Totaling gives the real posting-account range — same convention findSubAccounts
    // uses for M-MGT-RPT further down this file.
    const resolveAcctRanges = (row) => {
      const ranges = parseRanges(row.Totaling, row);
      if (row.TotalingType !== 'Total Accounts') return ranges;
      return ranges.map(([lo, hi]) => {
        const r = lo === hi ? cfCoaRange[String(lo)] : null;
        return r ? [r[0], r[1] - 1] : [lo, hi];
      });
    };
    const inRanges = (n, ranges) => ranges.some(([lo, hi]) => n >= lo && n <= hi);
    const acctsInRanges = (ranges) => [...cfCoaPostingAccts].filter(a => inRanges(Number(a), ranges)).sort();

    const sumEntries = (ranges, pred) => sortedAll.reduce((s, e) => {
      return (inRanges(Number(e.accountNo), ranges) && pred(e)) ? s + num(e.amount) : s;
    }, 0);

    const leafValue = (row) => {
      const ranges = resolveAcctRanges(row);
      if (!ranges.length) return 0;
      if (row.RowType === 'Beginning Balance') return sumEntries(ranges, e => new Date(e.postingDate) < periodStartDt);
      if (row.RowType === 'Balance at Date')   return sumEntries(ranges, e => new Date(e.postingDate) <= periodEndDt);
      return sumEntries(ranges, e => { const d = new Date(e.postingDate); return d >= periodStartDt && d <= periodEndDt; }); // 'Net Change'
    };

    const evalCache = new Map();
    const evalRow = (rowNo, visited = new Set()) => {
      if (evalCache.has(rowNo)) return evalCache.get(rowNo);
      if (visited.has(rowNo)) return 0;
      const row = cfRowMap[rowNo];
      if (!row) return 0;
      let val;
      if (row.TotalingType === 'Formula') {
        const visit = new Set(visited); visit.add(rowNo);
        const tokens = row.Totaling.match(/[+-]?[A-Za-z0-9]+/g) || [];
        val = tokens.reduce((s, t) => {
          const neg = t.startsWith('-');
          return s + (neg ? -1 : 1) * evalRow(t.replace(/^[+-]/, ''), visit);
        }, 0);
      } else {
        val = leafValue(row);
      }
      evalCache.set(rowNo, val);
      return val;
    };

    // Accounts behind a Formula row, for the GL drilldown — only when the formula is a
    // plain sum (+ only) of Net Change rows (R100/R200/R300/R500), so its GL entries over
    // the period genuinely add up to the row. Rows mixing period types or subtracting
    // (R700 = Opening − Change, R900 CHECK) return null → not drillable.
    const formulaAccounts = (rowNo, visited = new Set()) => {
      const row = cfRowMap[rowNo];
      if (!row || visited.has(rowNo)) return null;
      if (row.TotalingType !== 'Formula') {
        if (row.RowType !== 'Net Change') return null;
        return new Set(acctsInRanges(resolveAcctRanges(row)));
      }
      const visit = new Set(visited); visit.add(rowNo);
      const tokens = row.Totaling.match(/[+-]?[A-Za-z0-9]+/g) || [];
      const out = new Set();
      for (const t of tokens) {
        if (t.startsWith('-')) return null;
        const sub = formulaAccounts(t.replace(/^\+/, ''), visit);
        if (!sub) return null;
        sub.forEach(a => out.add(a));
      }
      return out;
    };

    const rows = cfLinesSched
      .slice()
      .sort((a, b) => a.LineNo - b.LineNo)
      .map(r => {
        const isLeaf = r.TotalingType === 'Posting Accounts' || r.TotalingType === 'Total Accounts';
        const ranges = (isLeaf && r.Totaling) ? resolveAcctRanges(r) : null;
        const accounts = ranges ? acctsInRanges(ranges)
          : (r.TotalingType === 'Formula' && r.RowNo) ? [...(formulaAccounts(r.RowNo) || [])].sort() : [];
        // BC's "Show Opposite Sign" only flips how a row is DISPLAYED — formula rows are
        // evaluated on the raw (unflipped) values of the rows they reference (evalRow above),
        // exactly as BC's own account-schedule engine does. E.g. CF001 customer receipts
        // are raw credits (negative) and show as positive inflows in BC's report.
        const raw = r.RowNo ? evalRow(r.RowNo) : null;
        const value = raw != null && r.ShowOppositeSign ? -raw : raw;
        return {
          lineNo: r.LineNo,
          rowNo: r.RowNo || null,
          description: r.Description || '',
          indentation: r.Indentation || 0,
          bold: !!r.Bold,
          rowType: r.RowType,
          showOppositeSign: !!r.ShowOppositeSign,
          value: value != null ? toM(value) : null,
          accounts
        };
      });

    // Found by RowType/description rather than the hardcoded RowNo codes above — Finance has
    // renumbered this schedule's RowNos more than once (see CF_SCHEDULE comment), but "the
    // row that IS the beginning balance", "...the ending balance", and "the operating/
    // investing/financing/exchange-rate total" are schedule-shape facts BC enforces via
    // RowType, and plain-English activity names that don't change even when the codes do.
    // rowNo/value != null excludes section headers like "CASH FROM OPERATING EXPENSES",
    // which would otherwise match before the actual "Net cash from operating activities" total.
    const byDesc = (re) => rows.find(r => r.rowNo && r.value != null && re.test(r.description || ''));
    const openingRow  = rows.find(r => r.rowType === 'Beginning Balance');
    const endingRow   = rows.find(r => r.rowType === 'Balance at Date');
    const operatingRow = byDesc(/operating/i);
    const investingRow = byDesc(/investing/i);
    const financingRow = byDesc(/financing/i);
    const fxRow         = byDesc(/exchange/i);
    const netCashOperating = operatingRow?.value ?? null;
    const netCashInvesting = investingRow?.value ?? null;
    const netCashFinancing = financingRow?.value ?? null;
    const fxEffect          = fxRow?.value ?? null;
    // Computed here rather than read off a BC row: Finance has changed which row (if any)
    // holds this total, and what sign convention its own CHECK formula uses, more than once.
    // Summing the activity totals we already identified above is immune to both.
    const totalChange = [netCashOperating, netCashInvesting, netCashFinancing, fxEffect]
      .every(v => v == null) ? null
      : [netCashOperating, netCashInvesting, netCashFinancing, fxEffect].reduce((s, v) => s + (v || 0), 0);
    const openingCash = openingRow?.value ?? null;
    const actualEndingCash = endingRow?.value ?? null;
    const calculatedClosingCash = (openingCash != null && totalChange != null) ? openingCash + totalChange : null;
    // Should be ~0 — gap between the opening balance plus this period's computed activity
    // vs. BC's own actual ending cash balance for the same accounts.
    const check = (calculatedClosingCash != null && actualEndingCash != null) ? calculatedClosingCash - actualEndingCash : null;

    return {
      rows,
      asOf: periodEnd,
      periodStart,
      netCashOperating, netCashInvesting, netCashFinancing, fxEffect, totalChange,
      openingCash, calculatedClosingCash, actualEndingCash, check
    };
  } catch (e) {
    console.warn('  Direct Cash Flow schedule build failed:', e.message);
    return empty;
  }
}

// Bank-ledger-based Collections for an arbitrary period — the historical counterpart to
// the live snapshot's data.cashflow.flows.collections/monthlyCollections/collectionsByBank
// (built in buildSnapshot below from the same KFT_Bank_Ledger table, but only ever for the
// current fiscal year to date). Collections & Revenue's Year/Month filter calls this via
// routes/cashflow.js so a past period shows its own real collections instead of silently
// falling back to today's live figures. Deliberately a positive-amounts-only sum (money
// actually received into a bank account that period), same definition the live figure uses.
async function buildBankCollections({ periodStart, periodEnd }) {
  const empty = { flows: { collections: null }, monthlyCollections: { labels: [], data: [] }, collectionsByBank: [] };
  if (!isBcConfigured()) return empty;
  try {
    const [bank, glAccts] = await Promise.all([
      bc('KFT_Bank_Ledger', `?$filter=postingDate ge ${periodStart} and postingDate le ${periodEnd}`),
      bc('KFT_GL_Accounts').catch(() => [])
    ]);
    const glAccountNames = {};
    glAccts.forEach(a => { if (a.no && a.name) glAccountNames[a.no] = a.name; });

    // Calendar months actually spanned by the requested period (just one for a single-month
    // request, up to 12 for a full year) — not a fixed Jan-Dec 12, so a one-month request
    // returns a one-point series instead of 11 empty months padded around it.
    const monthKeys = [];
    for (let d = new Date(periodStart + 'T00:00:00'); d <= new Date(periodEnd + 'T00:00:00'); d.setMonth(d.getMonth() + 1)) {
      monthKeys.push(d.toISOString().slice(0, 7));
    }
    const byMonth = Object.fromEntries(monthKeys.map(k => [k, 0]));

    let collections = 0;
    const bankMap = {};
    bank.forEach(x => {
      const amt = num(x.amount);
      if (amt <= 0 || !x.postingDate) return;
      collections += amt;
      const mk = String(x.postingDate).slice(0, 7);
      if (byMonth[mk] != null) byMonth[mk] += amt;
      const b = x.bankAccountNo || 'Other';
      bankMap[b] = (bankMap[b] || 0) + amt;
    });

    const MONTH_NAMES_FULL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    return {
      flows: { collections: toM(collections) },
      monthlyCollections: {
        labels: monthKeys.map(k => `${MONTH_NAMES_FULL[Number(k.slice(5, 7)) - 1]} ${k.slice(0, 4)}`),
        data: monthKeys.map(k => toM(byMonth[k]))
      },
      collectionsByBank: Object.entries(bankMap)
        .map(([code, a]) => ({ bank: glAccountNames[code] || code, amount: toM(a) }))
        .sort((a, b) => b.amount - a.amount).slice(0, 6)
    };
  } catch (e) {
    console.warn('  Bank Collections build failed:', e.message);
    return empty;
  }
}

/** Build dashboard JSON for a given date (YYYY-MM-DD). Pass { bypassCache: false } to reuse
 *  the last fetch's BC rows instead of re-querying — see cachedBc() above. */
async function buildSnapshot(targetDate, { bypassCache = true } = {}) {
  // Coarse timing, left in permanently (negligible overhead) — used to confirm where an
  // override-triggered "fast" rebuild's remaining time actually goes. Profiled: with the
  // BC/Superset/Procurement cache warm, PAYROLL ≈ TOTAL (the payroll block's own in-process
  // row processing, not network I/O, is the bottleneck) — see its own marker below.
  console.time('[profile] TOTAL');
  const today = new Date().toISOString().slice(0, 10);
  const IS_HISTORICAL = targetDate !== today;

  const fy = IS_HISTORICAL
    ? `?$filter=postingDate ge ${CONFIG.FY_START} and postingDate le ${targetDate}`
    : `?$filter=postingDate ge ${CONFIG.FY_START}`;
  const budF = `?$filter=budgetName eq '${encodeURIComponent(CONFIG.BUDGET_NAME)}'`;

  const bcAvail = isBcConfigured();
  // A genuine resync must also pick up account-schedule edits made in BC (SOFP-KFT etc.),
  // not just new postings — otherwise schedule changes only appear after a server restart.
  if (bcAvail && bypassCache) await refreshBcStatic();

  let actuals = [], budgets = [], arAgingRows = [], apAgingRows = [];
  if (bcAvail) {
    actuals = await cachedBc('KFT_GL_Actuals', fy, bypassCache);
    budgets = await cachedBc('KFT_GL_Budget', budF, bypassCache);
    console.log(`  BC: actuals ${actuals.length} rows, budget ${budgets.length} rows`);
    if (actuals.length === 0) console.warn('  WARNING: 0 actual rows — check FY_START / postingDate filter.');
    if (budgets.length === 0) console.warn(`  WARNING: 0 budget rows — check BUDGET_NAME='${CONFIG.BUDGET_NAME}'.`);
    // Open AR/AP line items (one row per outstanding customer/vendor ledger entry) —
    // aging buckets are computed below from postingDate/dueDate, not stored on these
    // rows. Best-effort: older BC instances/companies without these two custom API
    // pages yet shouldn't break the rest of the snapshot.
    [arAgingRows, apAgingRows] = await Promise.all([
      cachedBc('KFT_AR_Aging', undefined, bypassCache).catch(() => []),
      cachedBc('KFT_AP_Aging', undefined, bypassCache).catch(() => [])
    ]);
  } else {
    console.warn('  BC not configured — skipping BC data, Superset-only snapshot');
  }

  // `budgets` above carries the FULL year's pre-entered monthly budget lines — KFT_GL_Budget
  // has no date filter, unlike `actuals`' `fy` filter (which has no upper bound either, but
  // naturally stops at "now" since postings for months that haven't happened don't exist
  // yet). That's needed as-is for the per-month budget arrays further down (so a future month
  // like December still shows its planned figure in the monthly chart), but every genuinely
  // "YTD" aggregate — the headline KPI cards and their line-item drilldowns below, both
  // labeled "Budget vs Actual — YTD through <date>" on the frontend — must stop at the same
  // month `actuals` does, or "YTD budget" silently becomes "full-year budget" and overstates
  // the budget side of every YTD comparison by however many months remain in the year.
  const ytdCutoff = new Date(targetDate + 'T23:59:59');
  const ytdBudgets = budgets.filter(x => x.budgetDate && new Date(x.budgetDate) <= ytdCutoff);

  const A = k => sumRange(actuals, k);
  const B = k => sumRange(ytdBudgets, k);

  const revA = -A('revenue'),  revB = B('revenue');
  const cosA =  A('cosBpass') + A('cosProduct'),  cosB = B('cosBpass') + B('cosProduct');
  const salA =  A('salaries'),    salB = B('salaries');
  const opA  =  A('opexA') + A('opexB'),  opB = B('opexA') + B('opexB');
  const daA  =  A('depAmort'),    daB = B('depAmort');
  const finA =  A('finCosts'),    finB = B('finCosts');

  const gpA = revA - cosA,  gpB = revB - cosB;
  const totOpexA = salA + opA,  totOpexB = salB + opB;
  const ebA = gpA - totOpexA,   ebB = gpB - totOpexB;
  const netA = ebA - daA - finA, netB = ebB - daB - finB;

  // Default hardcoded sets — overwritten below if M-MGT-RPT is reachable.
  // Note: 6019 is a ROW NUMBER reference in the Gross Profit formula, not a GL account.
  // MGT_OPEX excludes salaries (MGT_SAL) and office shared services (8341).
  // The sub-accounts here (e.g. 7011/7014) are posting accounts that roll into
  // Total CoA accounts (7099, 8199...) referenced by the schedule.
  let MGT_REV  = new Set(['5013','5014','5015','5016','5017','5018','5019','5020','5021','5022','5023','5024','5025','5026']);
  // Revenue broken out by M-MGT-RPT's own line items (one row per revenue stream —
  // BPASS by bank partner, Device Financing, Invoice Financing, etc.), for the
  // Revenue KPI's drilldown. Overwritten below with live Descriptions if reachable.
  let MGT_REV_LINES = [
    { account: '5015', description: 'BPASS - Enat' },
    { account: '5014', description: 'BPASS - Bunna' },
    { account: '5013', description: 'BPASS - CooP' },
    { account: '5025', description: 'Revenue from Partnerships' },
    { account: '5024', description: 'Smart Mobility' },
    { account: '5023', description: 'Capital Solution' },
    { account: '5022', description: 'Sharia Finance and Market Solution - Zamzam' },
    { account: '5021', description: 'Sharia Finance and Market Solution - CooP' },
    { account: '5020', description: 'AG Fin/Tech + Agent' },
    { account: '5019', description: 'Device Financing' },
    { account: '5018', description: 'Invoice Financing' },
    { account: '5017', description: 'BPASS - Amhara' },
    { account: '5026', description: 'BPASS - Zamzam' },
    { account: '5016', description: 'BPASS - Wegagen' }
  ];
  // Note: default was missing 6018 "Security-CoS" (present in the live schedule's 6019
  // formula) — included here now.
  let MGT_COS  = new Set(['6011','6013','6014','6015','6016','6018','6051','6052','6053','6054','6055','6056','6057','6058']);
  // Cost of Sales broken out by M-MGT-RPT's own line items, for the Cost of Sales KPI's
  // drilldown. Overwritten below with live Descriptions if reachable.
  let MGT_COS_LINES = [
    { account: '6011', description: 'Cost of Sales' },
    { account: '6057', description: 'Telecloud' },
    { account: '6016', description: 'Vehicle Rental-CoS' },
    { account: '6015', description: 'Per Diem Travel Allowance-CoS' },
    { account: '6014', description: 'Travel- CoS' },
    { account: '6013', description: 'Hotel and Accomodation-CoS' },
    { account: '6056', description: 'CISO' },
    { account: '6055', description: 'TECH' },
    { account: '6054', description: 'Smart Mobility' },
    { account: '6053', description: 'Capital Solutions' },
    { account: '6052', description: 'Sharia Compliant Financing Solutions' },
    { account: '6058', description: 'FMLS Project' },
    { account: '6018', description: 'Security-CoS' },
    { account: '6051', description: 'Financial and Market Linkage solutions' }
  ];
  let MGT_SAL  = new Set(['8101','8102','8103','8104','8105','8106']);
  // Salaries broken out by department — one schedule row per account, same pattern as
  // Revenue/Cost of Sales lines. Used for the "HR related Expenses" drilldown.
  let MGT_SAL_LINES = [
    { account: '8101', description: 'CEO Office' },
    { account: '8102', description: 'MSP' },
    { account: '8103', description: 'Finance' },
    { account: '8104', description: 'HR' },
    { account: '8105', description: 'Operations' },
    { account: '8106', description: 'Interns' }
  ];
  // OPEX broken into the same categories the M-MGT-RPT "Total OPEX" (30000) formula
  // itself defines — each term of that formula (Office Rent, Vehicle Rentals, Total
  // Insurance, Total Selling & Distribution, ...) becomes its own drilldown row, rather
  // than the flat 41-account MGT_OPEX set collapsing them all into one number. Populated
  // below once the live schedule is resolved; empty here since accounts still need
  // resolving via resolveRow (defined further down) to know which fall in which category.
  let MGT_OPEX_CATEGORIES = [];
  let MGT_OPEX = new Set([
    '7011','7014',                                    // → 7099 Selling & Distribution
    '8112',                                           // → 8199 Insurance
    '8201','8202','8204',                             // → 8219 Repair & Maintenance
    '8221','8222','8223',                             // → 8239 Travel & Accommodation
    '8241','8245',                                    // Office Rental, Vehicle Rentals
    '8261','8262','8263',                             // Consultancy, Audit, Legal
    '8301','8302',                                    // → 8319 Utilities
    '8321','8322','8323',                             // Telephone, Software, Tech Subscriptions
    '8342','8343','8344','8345','8348',               // Staff Cost items
    '8361',                                           // → 8379 Fuel
    '8401','8402','8403','8404','8405','8406',        // Other Staff Costs
    '9013','9016','9017','9025'                       // Parking, Stamp Duty, Penalties, Loading
  ]);
  // Financial Costs (schedule row 9598 "Total Other Financial Costs") — resolved below via
  // the CoA Total-Accounts account 9598 itself (resolveRow's 'Total Accounts' branch).
  // Empty here; falls back to the crude finCosts range (finA/finB) if unresolved.
  let MGT_FIN = new Set();
  // Depreciation (schedule row 9299 "Total Depreciation") — same "Total Accounts" pattern
  // as MGT_FIN, resolved below. Empty here; falls back to CONFIG.ranges.depAmort if unresolved.
  let MGT_DA = new Set();

  // FS-IFRS 18 equivalents — a second account schedule added alongside M-MGT-RPT for the
  // new IFRS 18 income-statement presentation (its Total OPEX folds in Office Shared
  // Services Fees and Depreciation, which M-MGT-RPT instead subtracts separately after
  // EBITDA; see "Financial Performance 2"). No hardcoded fallback here — unlike MGT_REV
  // etc. above, this schedule has no pre-existing dashboard depending on it, so if it
  // can't be resolved these just stay empty and budgetActualIfrs18 is skipped entirely
  // further down, rather than guessing at fallback account numbers.
  let MGT_REV_I18 = new Set(), MGT_REV_LINES_I18 = [];
  let MGT_COS_I18 = new Set(), MGT_COS_LINES_I18 = [];
  let MGT_SAL_I18 = new Set(), MGT_SAL_LINES_I18 = [];
  let MGT_OPEX_I18 = new Set(), MGT_OPEX_CATEGORIES_I18 = [];
  let MGT_FIN_I18 = new Set();

  // Balance Sheet account sets, resolved from the real SOFP-KFT schedule below.
  // Stay null (→ CONFIG.ranges fallback further down) if the schedule can't be reached.
  let BS_FIXED = null, BS_CURRENT = null, BS_LIAB = null, BS_EQUITY = null;
  // Current vs Non-Current Liabilities, straight from the schedule's own F0054/F0036 rows
  // (SOFP-KFT splits these explicitly, unlike the old M-BALANCE where Long Term Liabilities
  // was a dead stub) — see where these are populated below for why intersecting BS_LIAB
  // with CONFIG.ranges.currentLiab/nonCurrentLiab is no longer the right approach.
  let BS_CURRENT_LIAB = null, BS_NONCURRENT_LIAB = null;
  // Equity's own sub-rows (Paid up Capital, Legal Reserves, Other Reserves, Retained
  // Earnings), kept separate from the flattened BS_EQUITY set above — see where this is
  // populated below for why the Equity section display needs these instead of the usual
  // per-account-subcategory grouping every other Balance Sheet section uses.
  let BS_EQUITY_ROWS = null;

  if (bcAvail) {
    try {
      // Load schedule + CoA from cache (fetched once per process, not per snapshot)
      const { mgtLines, bsLines, coaEndTotals, coaPostingRows } = await getBcStatic();

      // Index rows by RowNo for fast lookup (BC returns PascalCase field names). Scoped to
      // the M-MGT-RPT schedule specifically — KFT_MGT_RPT_Lines now also carries a second
      // schedule (FS-IFRS 18, added for the new IFRS 18 income-statement presentation), and
      // the two share many identical RowNo values (5010, 6019, 30000, ...) with a handful of
      // deliberately different formulas (IFRS 18's Total OPEX folds in Office Shared
      // Services Fees (8341) and Depreciation (9299), which M-MGT-RPT instead subtracts
      // separately in Net Profit). Without this filter the two schedules' rows land in one
      // shared object keyed by RowNo and whichever schedule the API happens to return last
      // silently wins — same risk this file already guards against for M-BALANCE below.
      const mgtLinesSched = mgtLines.filter(r => r.ScheduleName === 'M-MGT-RPT');
      const rowMap = {};
      mgtLinesSched.forEach(r => { if (r.RowNo) rowMap[r.RowNo] = r; });

      // Extract 4-6 digit account numbers from a Totaling string.
      // Used for Formula rows that list GL accounts directly (Revenue, COS, Salaries).
      const extractAccts = t => new Set((t || '').match(/\b\d{4,6}\b/g) || []);

      // All CoA posting accounts (5000-9999). Used as the universe for sub-account
      // expansion — broader than current-period actuals so early-period snapshots
      // (with few transactions) still resolve the full account set correctly.
      const allActualAccts = new Set(actuals.map(x => String(x.accountNo)));
      const coaPostingAccts = coaPostingRows.length > 0
        ? new Set(coaPostingRows.map(r => r.No.trim()))
        : allActualAccts; // fall back to actuals if CoA query failed

      // Build CoA range map from End-Total accounts: No → [lo, hi]
      // Each End-Total account's Totaling field is "lo..hi" (e.g. "8360..8379").
      const coaRange = {};
      coaEndTotals.forEach(r => {
        const m = (r.Totaling || '').match(/^(\d+)\.\.(\d+)$/);
        if (m) coaRange[r.No.trim()] = [Number(m[1]), Number(m[2])];
      });

      // Find all CoA posting accounts that roll up into a CoA End-Total account.
      // Uses the authoritative range from the Chart of Accounts when available.
      const findSubAccounts = totalAcct => {
        const range = coaRange[totalAcct];
        const n = Number(totalAcct);
        const lo = range ? range[0] : Math.floor(n / 100) * 100;
        const hi = range ? range[1] - 1 : n - 1;
        const result = new Set();
        for (const a of coaPostingAccts) {
          const v = Number(a);
          if (v >= lo && v <= hi) result.add(a);
        }
        return result;
      };

      // Resolve a RowNo to the set of actual GL accounts it represents, minus salSet.
      // Every token in a Formula row's Totaling is a RowNo (not a GL account number).
      // Takes `rowMap` explicitly (rather than closing over the one below) so the same
      // resolver can be reused for the FS-IFRS 18 schedule further down with its own rowMap.
      const resolveRow = (rowMapArg, rowNo, salSet, visited = new Set()) => {
        if (visited.has(rowNo)) return new Set();
        const visit = new Set(visited); visit.add(rowNo);
        const row = rowMapArg[rowNo];
        if (!row) return new Set();
        const result = new Set();
        const tt = row.TotalingType;
        const totaling = (row.Totaling || '').replace(/[()]/g, '');

        if (tt === 'Posting Accounts') {
          // Totaling is a direct GL account number
          if (coaPostingAccts.has(totaling) && !salSet.has(totaling)) result.add(totaling);
        } else if (tt === 'Total Accounts') {
          // Totaling is a CoA Total account — expand to posting sub-accounts by range
          findSubAccounts(totaling).forEach(a => { if (!salSet.has(a)) result.add(a); });
        } else {
          // Formula (or unknown) — each digit token is a RowNo; resolve recursively
          totaling.split(/[+\-*/,]/).map(s => s.trim()).filter(s => /^\d+$/.test(s))
            .forEach(p => resolveRow(rowMapArg, p, salSet, visit).forEach(a => result.add(a)));
        }
        return result;
      };

      // Revenue (RowNo 10000) and COS (RowNo 6019): account numbers listed directly in Totaling
      if (rowMap['10000']?.Totaling) {
        MGT_REV = extractAccts(rowMap['10000'].Totaling);
        // Each revenue account is also its own schedule row (RowNo === account number),
        // one per revenue stream — pull its live Description for the drilldown.
        MGT_REV_LINES = [...MGT_REV].map(acct => ({
          account: acct,
          description: (rowMap[acct]?.Description || acct).trim()
        }));
      }
      if (rowMap['6019']?.Totaling) {
        MGT_COS = extractAccts(rowMap['6019'].Totaling);
        // Same pattern as revenue: each CoS account is also its own schedule row.
        MGT_COS_LINES = [...MGT_COS].map(acct => ({
          account: acct,
          description: (rowMap[acct]?.Description || acct).trim()
        }));
      }
      if (rowMap['1']?.Totaling) {
        MGT_SAL = extractAccts(rowMap['1'].Totaling);
        MGT_SAL_LINES = [...MGT_SAL].map(acct => ({
          account: acct,
          description: (rowMap[acct]?.Description || acct).trim().replace(/^Opex-/i, '')
        }));
      }

      // Financial Costs (RowNo 9598): a "Total Accounts" row whose Totaling is the CoA
      // Total-Accounts marker 9598 itself — resolveRow expands it via findSubAccounts.
      if (rowMap['9598']?.Totaling) {
        const finExpanded = resolveRow(rowMap, '9598', new Set());
        if (finExpanded.size > 0) MGT_FIN = finExpanded;
      }

      // Depreciation (RowNo 9299): same "Total Accounts" pattern as Financial Costs above.
      if (rowMap['9299']?.Totaling) {
        const daExpanded = resolveRow(rowMap, '9299', new Set());
        if (daExpanded.size > 0) MGT_DA = daExpanded;
      }

      // OPEX (RowNo 30000): all tokens in the Totaling are RowNos — resolve via rowMap
      if (rowMap['30000']?.Totaling) {
        const expanded = resolveRow(rowMap, '30000', MGT_SAL);
        if (expanded.size > 5) MGT_OPEX = expanded;

        // Same formula, but keep each top-level term as its own category (Office Rent,
        // Vehicle Rentals, Total Insurance, Total Selling & Distribution, ...) instead of
        // flattening everything into the one 41-account MGT_OPEX set above — this is what
        // lets "OPEX by Category" show a real breakdown rather than one lump sum.
        const terms = rowMap['30000'].Totaling.replace(/[()]/g, '').split('+').map(s => s.trim()).filter(Boolean);
        const categories = terms
          .filter(t => t !== '1') // Salaries — shown separately via MGT_SAL_LINES
          .map(t => ({
            accounts: resolveRow(rowMap, t, MGT_SAL),
            description: (rowMap[t]?.Description || t).trim().replace(/^Total\s+/i, '')
          }))
          .filter(c => c.accounts.size > 0);
        if (categories.length > 3) MGT_OPEX_CATEGORIES = categories;
      }

      console.log(`  M-MGT-RPT: Rev=${MGT_REV.size} accts, COS=${MGT_COS.size} accts, Sal=${MGT_SAL.size} accts, OPEX=${MGT_OPEX.size} accts`);

      // ── FS-IFRS 18 — same resolution mechanism, a different schedule name ──
      // resolveRow/extractAccts/findSubAccounts/coaPostingAccts are schedule-agnostic
      // (they only take a rowMap + row numbers), so this is the exact same logic as the
      // M-MGT-RPT block just above, pointed at a rowMap built from the other schedule.
      const rowMapI18 = {};
      mgtLines.filter(r => r.ScheduleName === 'FS-IFRS 18').forEach(r => { if (r.RowNo) rowMapI18[r.RowNo] = r; });

      if (rowMapI18['10000']?.Totaling) {
        MGT_REV_I18 = extractAccts(rowMapI18['10000'].Totaling);
        MGT_REV_LINES_I18 = [...MGT_REV_I18].map(acct => ({
          account: acct,
          description: (rowMapI18[acct]?.Description || acct).trim()
        }));
      }
      if (rowMapI18['6019']?.Totaling) {
        MGT_COS_I18 = extractAccts(rowMapI18['6019'].Totaling);
        MGT_COS_LINES_I18 = [...MGT_COS_I18].map(acct => ({
          account: acct,
          description: (rowMapI18[acct]?.Description || acct).trim()
        }));
      }
      if (rowMapI18['1']?.Totaling) {
        MGT_SAL_I18 = extractAccts(rowMapI18['1'].Totaling);
        MGT_SAL_LINES_I18 = [...MGT_SAL_I18].map(acct => ({
          account: acct,
          description: (rowMapI18[acct]?.Description || acct).trim().replace(/^Opex-/i, '')
        }));
      }
      if (rowMapI18['9598']?.Totaling) {
        const finExpandedI18 = resolveRow(rowMapI18, '9598', new Set());
        if (finExpandedI18.size > 0) MGT_FIN_I18 = finExpandedI18;
      }

      if (rowMapI18['30000']?.Totaling) {
        const expandedI18 = resolveRow(rowMapI18, '30000', MGT_SAL_I18);
        if (expandedI18.size > 5) MGT_OPEX_I18 = expandedI18;

        const termsI18 = rowMapI18['30000'].Totaling.replace(/[()]/g, '').split('+').map(s => s.trim()).filter(Boolean);
        const categoriesI18 = termsI18
          .filter(t => t !== '1')
          .map(t => ({
            accounts: resolveRow(rowMapI18, t, MGT_SAL_I18),
            description: (rowMapI18[t]?.Description || t).trim().replace(/^Total\s+/i, '')
          }))
          .filter(c => c.accounts.size > 0);
        if (categoriesI18.length > 3) MGT_OPEX_CATEGORIES_I18 = categoriesI18;
      }

      console.log(`  FS-IFRS 18: Rev=${MGT_REV_I18.size} accts, COS=${MGT_COS_I18.size} accts, Sal=${MGT_SAL_I18.size} accts, OPEX=${MGT_OPEX_I18.size} accts`);

      // ── Balance Sheet (SOFP-KFT) — resolve the real schedule into account sets ──
      // This is the same schedule Report 151 "Balance Sheet" runs via
      // GeneralLedgerSetup."Acc. Sched. for Balance Sheet" (originally M-BALANCE, renamed
      // to SOFP-KFT in BC — same row structure, confirmed live).
      try {
        // BC renamed this schedule from 'M-BALANCE' to 'SOFP-KFT' (confirmed live — the old
        // name now returns 0 rows). Row numbering/formulas are otherwise identical (F0018,
        // F0031, F0062, P0057-P0061), except Liabilities: see the F0054/F0055 note below.
        const bsRowsSched = (bsLines || []).filter(r => r.ScheduleName === 'SOFP-KFT');
        if (bsRowsSched.length) {
          const bsIdxByRowNo = {}, bsByRowNo = {};
          bsRowsSched.forEach((r, i) => { bsIdxByRowNo[r.RowNo] = i; bsByRowNo[r.RowNo] = r; });

          // A Posting-Accounts row's Totaling is an account filter: "lo..hi" ranges,
          // single account numbers, or "|"-separated alternatives of either
          // (e.g. "4030|4041", "4040|2995|5000..9999"). SOFP-KFT's P0038 "Trade Creditors"
          // has a stray trailing comma in its live Totaling value ("3111..3116,") — BC data
          // entry quirk, not a different syntax — so commas are treated as another
          // alternative-separator alongside "|" rather than being left to break the "lo..hi"
          // regex match and silently drop the whole row (this one is ETB 307.6M, by far the
          // largest current-liability line — confirmed missing via a direct GL balance check).
          const parseAcctTotaling = totaling => {
            const result = new Set();
            (totaling || '').replace(/[()]/g, '').split(/[|,]/).map(s => s.trim()).filter(Boolean).forEach(tok => {
              const m = tok.match(/^(\d+)\.\.(\d+)$/);
              if (m) {
                const lo = Number(m[1]), hi = Number(m[2]);
                coaPostingAccts.forEach(a => { const v = Number(a); if (v >= lo && v <= hi) result.add(a); });
              } else if (/^\d+$/.test(tok) && coaPostingAccts.has(tok)) {
                result.add(tok);
              }
            });
            return result;
          };

          // A Formula row's Totaling references other RowNos: a row range ("P0002..P0017")
          // or a "+"-joined sum of rows ("F0054+F0062"). Resolve recursively down to accounts.
          const resolveBsRow = (rowNo, visited = new Set()) => {
            if (visited.has(rowNo)) return new Set();
            const visit = new Set(visited); visit.add(rowNo);
            const row = bsByRowNo[rowNo];
            if (!row) return new Set();
            if (row.TotalingType === 'Posting Accounts') return parseAcctTotaling(row.Totaling);
            const result = new Set();
            (row.Totaling || '').split('+').map(s => s.trim()).filter(Boolean).forEach(term => {
              const rangeM = term.match(/^([A-Za-z]\d+)\.\.([A-Za-z]\d+)$/);
              if (rangeM) {
                const i0 = bsIdxByRowNo[rangeM[1]], i1 = bsIdxByRowNo[rangeM[2]];
                if (i0 != null && i1 != null)
                  for (let i = i0; i <= i1; i++) resolveBsRow(bsRowsSched[i].RowNo, visit).forEach(a => result.add(a));
              } else {
                resolveBsRow(term, visit).forEach(a => result.add(a));
              }
            });
            return result;
          };

          // F0018 Total Fixed Assets, F0031 Total Current Assets, F0062 Total Equity.
          // Liabilities: in SOFP-KFT (unlike the old M-BALANCE, where the equivalent Long
          // Term Liabilities row was a dead/orphaned stub with no accounts), F0036 "Total
          // Long Term Liabilities" now has real accounts (3701..3749), and F0054 is only
          // "Total Short Term Liabilities" — using F0054 alone would silently drop the
          // long-term portion. F0055 ("=F0036+F0054") is the schedule's own real "Total
          // Liabilities" row; use that instead.
          const fixed = resolveBsRow('F0018'), current = resolveBsRow('F0031');
          const liab  = resolveBsRow('F0055'), equity  = resolveBsRow('F0062');
          const currentLiab = resolveBsRow('F0054'), nonCurrentLiab = resolveBsRow('F0036');

          if (fixed.size && current.size && liab.size && equity.size) {
            BS_FIXED = fixed; BS_CURRENT = current; BS_LIAB = liab; BS_EQUITY = equity;
            // Current/Non-Current liability sub-sets straight from the schedule, when it
            // actually splits them (nonCurrentLiab is only non-empty now that SOFP-KFT's
            // Long Term Liabilities row has real accounts) — CONFIG.ranges.currentLiab/
            // nonCurrentLiab stay the fallback further down otherwise.
            if (currentLiab.size && nonCurrentLiab.size) { BS_CURRENT_LIAB = currentLiab; BS_NONCURRENT_LIAB = nonCurrentLiab; }
            console.log(`  SOFP-KFT: Fixed=${fixed.size} accts, Current=${current.size} accts, Liab=${liab.size} accts (CL=${currentLiab.size}, NCL=${nonCurrentLiab.size}), Equity=${equity.size} accts`);

            // Keep F0062's own child rows separate (Paid up Capital / Legal Reserves /
            // Other Reserves / Retained Earnings) rather than flattening them all into one
            // set like `equity` above. Retained Earnings' own Totaling is "4040|2995|5000..9999"
            // — BC computes it as prior retained earnings PLUS the entire P&L (current-year
            // earnings not yet closed to equity), which is correct for the schedule's total
            // but means the generic per-CoA-subcategory grouping every other Balance Sheet
            // section uses would explode that into 20+ individual revenue/expense line items
            // under "Equity". Grouping by the schedule's own 4 sub-rows instead collapses all
            // of Retained Earnings' accounts (4040, 2995, the whole P&L range) into that one
            // "Retained Earnings" line, matching what M-BALANCE itself actually presents.
            const f0062 = bsByRowNo['F0062'];
            if (f0062 && f0062.TotalingType !== 'Posting Accounts') {
              const equityRows = [];
              const pushEquityRow = (rowNo) => {
                const row = bsByRowNo[rowNo];
                const accts = resolveBsRow(rowNo);
                if (row && accts.size > 0)
                  equityRows.push({ label: (row.Description || rowNo).replace(/^\d+\s*[-.\s]+/, '').trim(), accounts: accts });
              };
              (f0062.Totaling || '').split('+').map(s => s.trim()).filter(Boolean).forEach(term => {
                const rangeM = term.match(/^([A-Za-z]\d+)\.\.([A-Za-z]\d+)$/);
                if (rangeM) {
                  const i0 = bsIdxByRowNo[rangeM[1]], i1 = bsIdxByRowNo[rangeM[2]];
                  if (i0 != null && i1 != null) for (let i = i0; i <= i1; i++) pushEquityRow(bsRowsSched[i].RowNo);
                } else {
                  pushEquityRow(term);
                }
              });
              if (equityRows.length) BS_EQUITY_ROWS = equityRows;
            }
          }
        }
      } catch (e) {
        console.warn('  SOFP-KFT fetch failed — using hardcoded account ranges:', e.message);
      }
    } catch (e) {
      console.warn('  M-MGT-RPT fetch failed — using hardcoded account sets:', e.message);
    }
  }

  const sumAccts = (rows, accts) =>
    rows.filter(x => accts.has(String(x.accountNo))).reduce((s, x) => s + num(x.amount), 0);

  const mgtRevA     = -sumAccts(actuals, MGT_REV);
  const mgtCosA     =  sumAccts(actuals, MGT_COS);
  const mgtGpA      = mgtRevA - mgtCosA;
  const mgtSalA     =  sumAccts(actuals, MGT_SAL);
  const mgtOpexA    =  sumAccts(actuals, MGT_OPEX);  // non-salary OPEX, matching M-MGT-RPT
  const mgtTotOpexA = mgtSalA + mgtOpexA;            // = M-MGT-RPT "Total OPEX" (row 30000)
  const mgtFinA     = MGT_FIN.size > 0 ? sumAccts(actuals, MGT_FIN) : finA; // row 9598 "Total Other Financial Costs"
  // Office Shared Services Fees (account 8341) — M-MGT-RPT's own schedule (KFT_MGT_RPT_Lines)
  // excludes this from row 30000 "Total OPEX" but still subtracts it in both row 50000 "Net
  // Profit" (20000-30000-9299-9598-8341) and row 40000 "EBITDA" (50000+9299+9598, which
  // algebraically reduces to 20000-30000-8341 once Net Profit is substituted in) — so BC's
  // own EBITDA is Gross Profit minus Total OPEX minus this one extra account, not just minus
  // Total OPEX. Confirmed against BC's live KFT_MGT_RPT_Lines row definitions.
  const mgtOffice8341A = sumAccts(actuals, new Set(['8341']));
  const mgtEbA = mgtGpA - mgtTotOpexA - mgtOffice8341A;
  // Depreciation: schedule-resolved (MGT_DA, row 9299) when available, same fallback
  // convention as mgtFinA above — matches BC's own row 50000 "Net Profit" exactly rather
  // than approximating it with the hardcoded CONFIG.ranges.depAmort account list.
  const mgtDaA      = MGT_DA.size > 0 ? sumAccts(actuals, MGT_DA) : daA;
  const mgtNetA     = mgtEbA - mgtDaA - mgtFinA;
  const ytdGPMgn    = mgtRevA ? parseFloat((mgtGpA / mgtRevA * 100).toFixed(1)) : null;
  const ytdEBMgn    = mgtRevA ? parseFloat((mgtEbA / mgtRevA * 100).toFixed(1)) : null;

  // Budget-side counterparts, resolved from the exact same M-MGT-RPT schedule account
  // sets as mgtRevA/mgtCosA/etc. just above — Financial Performance's "vs budget"
  // figures previously compared these schedule-exact actuals against revB/cosB/etc
  // (CONFIG.ranges' broad CoA ranges), which include/exclude a different account set
  // than the schedule itself: the salaries range (8101-8108) has two extra accounts
  // the schedule's Total-Salaries row (8101-8106) doesn't, and the opex ranges
  // (7000-8100 / 8110-9199) wrongly include Office Shared Services Fees (8341), which
  // the schedule explicitly excludes from OPEX and subtracts separately in Net Profit.
  // That mismatch made every KPI card's budget, variance and utilization % disagree
  // with what M-MGT-RPT itself shows. Math.abs matches every other budget sum in this
  // file — BC's budget entries aren't credit/debit-signed the way GL postings are.
  const sumAcctsBudget = (rows, accts) =>
    rows.filter(x => accts.has(String(x.accountNo))).reduce((s, x) => s + Math.abs(num(x.amount)), 0);
  const mgtRevB     = sumAcctsBudget(ytdBudgets, MGT_REV);
  const mgtCosB     = sumAcctsBudget(ytdBudgets, MGT_COS);
  const mgtGpB      = mgtRevB - mgtCosB;
  const mgtSalB     = sumAcctsBudget(ytdBudgets, MGT_SAL);
  const mgtOpexB    = sumAcctsBudget(ytdBudgets, MGT_OPEX);
  const mgtTotOpexB = mgtSalB + mgtOpexB;
  const mgtFinB     = MGT_FIN.size > 0 ? sumAcctsBudget(ytdBudgets, MGT_FIN) : finB;
  // Same Office Shared Services Fees (8341) subtraction as mgtEbA above, for the budget side.
  const mgtOffice8341B = sumAcctsBudget(ytdBudgets, new Set(['8341']));
  const mgtEbB      = mgtGpB - mgtTotOpexB - mgtOffice8341B;
  const mgtNetB     = mgtEbB - daB - mgtFinB;

  // Per-line department drilldowns for Financial Performance's KPI cards (click to
  // expand). Built from the same MGT_* account sets that drive each card's own actual
  // total, so a drilldown's parts always sum back to exactly the card's headline figure.
  // Department display names aren't resolved yet at this point in the snapshot build —
  // the frontend resolves 'unit' codes via dimensionNames/hr.deptDisplayNames, same as
  // the existing "Budget Utilization by Business Unit" section does.
  // Budget rows use the same globalDim2/accountNo fields as actuals (just budgetDate
  // instead of postingDate, and amounts that need Math.abs since BC's budget entries
  // aren't credit/debit-signed the same way GL postings are) — every drilldown helper
  // below takes an optional parallel `budgetRows` array and emits `.budget` alongside
  // `.actual` on each row so the panel can show both instead of actual only.
  const byDeptFromAccts = (rows, accts, negate = false, budgetRows = null) => {
    const m = {};
    rows.forEach(x => {
      if (!accts.has(String(x.accountNo))) return;
      const u = x.globalDim2 || 'Unassigned';
      m[u] = (m[u] || 0) + num(x.amount);
    });
    const bm = {};
    (budgetRows || []).forEach(x => {
      if (!accts.has(String(x.accountNo))) return;
      const u = x.globalDim2 || 'Unassigned';
      bm[u] = (bm[u] || 0) + Math.abs(num(x.amount));
    });
    const units = new Set([...Object.keys(m), ...Object.keys(bm)]);
    return [...units]
      .map(unit => ({ unit, actual: toM(negate ? -(m[unit] || 0) : (m[unit] || 0)), budget: toM(bm[unit] || 0) }))
      .filter(r => r.actual !== 0 || r.budget !== 0)
      .sort((a, b) => Math.abs(b.actual) - Math.abs(a.actual));
  };
  // Sum actuals per schedule line's account (raw, un-rounded, un-negated). Pre-seeds
  // every line at 0 — including accounts with zero postings this period — so the
  // drilldown always mirrors the full schedule, not just the accounts that happened
  // to post this period.
  const sumByScheduleLine = (rows, lines, useAbs = false) => {
    const m = {};
    lines.forEach(l => { m[l.account] = 0; });
    rows.forEach(x => {
      const a = String(x.accountNo);
      if (a in m) m[a] += useAbs ? Math.abs(num(x.amount)) : num(x.amount);
    });
    return m;
  };

  // Generic schedule-line drilldown (Cost of Sales, and anything else without special
  // grouping): one row per schedule line, zero-balance lines included.
  const byScheduleLine = (rows, lines, negate = false, budgetRows = null) => {
    const m = sumByScheduleLine(rows, lines);
    const bm = budgetRows ? sumByScheduleLine(budgetRows, lines, true) : {};
    return lines
      .map(l => ({ unit: l.description, actual: toM(negate ? -m[l.account] : m[l.account]), budget: toM(bm[l.account] || 0) }))
      .sort((a, b) => Math.abs(b.actual) - Math.abs(a.actual));
  };

  // Revenue drilldown by M-MGT-RPT line item (BPASS by bank partner, Device Financing,
  // Invoice Financing, etc.) rather than by department — mirrors the actual account
  // schedule's own revenue breakdown instead of a globalDim2 regrouping of it. The 6
  // BPASS-by-bank-partner lines collapse into one "BPASS" row at the top level; its own
  // drilldown (children) breaks back out to the individual bank partners.
  const byRevenueLine = (rows, lines, budgetRows = null) => {
    const m = sumByScheduleLine(rows, lines);
    const bm = budgetRows ? sumByScheduleLine(budgetRows, lines, true) : {};

    const isBpass = l => /^BPASS/i.test(l.description);
    const bpassLines = lines.filter(isBpass);
    const otherLines = lines.filter(l => !isBpass(l));

    const bpassChildren = bpassLines
      .map(l => ({ unit: l.description, actual: toM(-m[l.account]), budget: toM(bm[l.account] || 0) }))
      .sort((a, b) => Math.abs(b.actual) - Math.abs(a.actual));
    const bpassRawTotal = bpassLines.reduce((s, l) => s - m[l.account], 0);
    const bpassBudgetTotal = bpassLines.reduce((s, l) => s + (bm[l.account] || 0), 0);
    const bpassRow = { unit: 'BPASS (by bank partner)', actual: toM(bpassRawTotal), budget: toM(bpassBudgetTotal), children: bpassChildren };

    const otherRows = otherLines.map(l => ({ unit: l.description, actual: toM(-m[l.account]), budget: toM(bm[l.account] || 0) }));

    return [bpassRow, ...otherRows].sort((a, b) => Math.abs(b.actual) - Math.abs(a.actual));
  };

  const MGT_EXP = new Set([...MGT_SAL, ...MGT_OPEX]);

  // Sums actual/budget rows into arbitrary account-set "categories" — used for OPEX by
  // Category, where each category is a whole set of accounts (e.g. Total Insurance's 4
  // sub-accounts) rather than one account per row the way schedule-line drilldowns work.
  const byAcctCategory = (rows, categories, budgetRows = null) => {
    const am = {}, bm = {};
    categories.forEach(c => { am[c.description] = 0; bm[c.description] = 0; });
    rows.forEach(x => {
      const a = String(x.accountNo);
      const cat = categories.find(c => c.accounts.has(a));
      if (cat) am[cat.description] += num(x.amount);
    });
    (budgetRows || []).forEach(x => {
      const a = String(x.accountNo);
      const cat = categories.find(c => c.accounts.has(a));
      if (cat) bm[cat.description] += Math.abs(num(x.amount));
    });
    return categories
      .map(c => ({ unit: c.description, actual: toM(am[c.description] || 0), budget: toM(bm[c.description] || 0) }))
      .filter(r => r.actual !== 0 || r.budget !== 0)
      .sort((a, b) => Math.abs(b.actual) - Math.abs(a.actual));
  };

  const lineDrilldowns = {
    'Revenue':       byRevenueLine(actuals, MGT_REV_LINES, ytdBudgets),
    'Cost of Sales': byScheduleLine(actuals, MGT_COS_LINES, false, ytdBudgets),
    // "OPEX" (schedule row 1, salaries only) and "Expenses" (schedule row 30000, Total
    // OPEX = salaries + everything else) are two distinct cards — OPEX's own drilldown
    // is the same salaries-by-department data as the "HR Related Expenses" table nested
    // inside Expenses' breakdown, just surfaced as its own top-level card too.
    'OPEX':          byScheduleLine(actuals, MGT_SAL_LINES, false, ytdBudgets),
    'Expenses':      byDeptFromAccts(actuals, MGT_EXP, false, ytdBudgets),
    'Financial Costs': byDeptFromAccts(actuals, MGT_FIN, false, ytdBudgets),
    // Gross Profit is a derived subtotal, not its own account bucket — show the bridge instead.
    'Gross Profit': [
      { unit: 'Revenue',       actual: toM(mgtRevA),  budget: toM(mgtRevB)  },
      { unit: 'Cost of Sales', actual: toM(-mgtCosA), budget: toM(-mgtCosB) }
    ],
    // Two more ways to slice "Expenses" the KPI card doesn't split out on its own —
    // Salaries by department and OPEX by the schedule's own categories.
    'HR Related Expenses': byScheduleLine(actuals, MGT_SAL_LINES, false, ytdBudgets),
    'OPEX by Category':    byAcctCategory(actuals, MGT_OPEX_CATEGORIES, ytdBudgets)
  };

  const budgetActual = { lineDrilldowns, lines: [
    { name: 'Revenue',         budget: toM(mgtRevB),     actual: toM(mgtRevA),     higherIsBetter: true  },
    { name: 'Cost of Sales',   budget: toM(mgtCosB),     actual: toM(mgtCosA),     higherIsBetter: false },
    { name: 'Gross Profit',    budget: toM(mgtGpB),      actual: toM(mgtGpA),      higherIsBetter: true  },
    { name: 'Gross Margin %',  budget: mgtRevB ? +(mgtGpB / mgtRevB * 100).toFixed(1) : null, actual: +(mgtGpA / mgtRevA * 100).toFixed(1), higherIsBetter: true, isPercent: true },
    { name: 'OPEX',            budget: toM(mgtSalB),     actual: toM(mgtSalA),     higherIsBetter: false },
    { name: 'Expenses',        budget: toM(mgtTotOpexB), actual: toM(mgtTotOpexA), higherIsBetter: false },
    { name: 'Financial Costs', budget: toM(mgtFinB),     actual: toM(mgtFinA),     higherIsBetter: false },
    { name: 'EBITDA',          budget: toM(mgtEbB),      actual: toM(mgtEbA),      higherIsBetter: true  },
    { name: 'EBITDA Margin %', budget: mgtRevB ? +(mgtEbB / mgtRevB * 100).toFixed(1) : null, actual: +(mgtEbA / mgtRevA * 100).toFixed(1), higherIsBetter: true, isPercent: true }
  ]};

  const bm = {}, um = {};
  budgets.forEach(x => { const u = x.globalDim2 || 'Unassigned'; bm[u] = (bm[u] || 0) + Math.abs(num(x.amount)); });
  actuals.forEach(x => {
    const a = String(x.accountNo);
    if (inRange(a, CONFIG.ranges.cosBpass) || inRange(a, CONFIG.ranges.cosProduct) ||
        inRange(a, CONFIG.ranges.salaries) || inRange(a, CONFIG.ranges.opexA) || inRange(a, CONFIG.ranges.opexB)) {
      const u = x.globalDim2 || 'Unassigned';
      um[u] = (um[u] || 0) + num(x.amount);
    }
  });
  const units = Object.keys(bm).filter(u => bm[u] > 0);
  const byUnit = units.map(u => ({ unit: u, budget: toM(bm[u]) }));
  const utilizationYTD = units.map(u => ({ unit: u, used: toM(Math.abs(um[u] || 0)), budget: toM(bm[u]) }));

  const mN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const aMonth = Array(12).fill(0), bMonth = Array(12).fill(0);
  const isPL = a => inRange(a, CONFIG.ranges.revenue) || inRange(a, CONFIG.ranges.cosBpass) ||
    inRange(a, CONFIG.ranges.cosProduct) || inRange(a, CONFIG.ranges.salaries) ||
    inRange(a, CONFIG.ranges.opexA) || inRange(a, CONFIG.ranges.opexB);
  actuals.forEach(x => { if (isPL(String(x.accountNo)) && x.postingDate)
    aMonth[new Date(x.postingDate).getUTCMonth()] += num(x.amount); });
  budgets.forEach(x => { if (isPL(String(x.accountNo)) && x.budgetDate)
    bMonth[new Date(x.budgetDate).getUTCMonth()] += num(x.amount); });

  const revBMonth = Array(12).fill(0);
  const cosBMonth = Array(12).fill(0);
  const salBMonth = Array(12).fill(0);
  const opBMonth  = Array(12).fill(0);
  const finBMonth = Array(12).fill(0);
  const officeBMonth = Array(12).fill(0); // account 8341 budget — see mgtOffice8341A's comment above
  // Classified by the exact M-MGT-RPT schedule account sets (MGT_REV/MGT_COS/MGT_SAL/
  // MGT_OPEX/MGT_FIN), not CONFIG.ranges' broad CoA ranges — same mismatch reasoning as
  // mgtRevB/mgtCosB/etc. above, just at monthly granularity. This feeds the monthly
  // Budget vs Actual chart, the per-month line drilldowns, and (via revBYTD/cosBYTD/
  // etc. below) the YTD KPI cards actually sent to the frontend.
  budgets.forEach(x => {
    const mi = x.budgetDate ? new Date(x.budgetDate).getUTCMonth() : -1;
    if (mi < 0) return;
    const amt = Math.abs(num(x.amount));
    const a = String(x.accountNo);
    if (MGT_REV.has(a)) { revBMonth[mi] += amt; return; }
    if (MGT_COS.has(a)) { cosBMonth[mi] += amt; return; }
    if (MGT_SAL.has(a)) { salBMonth[mi] += amt; return; }
    if (MGT_FIN.has(a)) { finBMonth[mi] += amt; return; }
    if (a === '8341') { officeBMonth[mi] += amt; return; }
    if (MGT_OPEX.has(a)) opBMonth[mi] += amt;
  });
  // Depreciation & amortisation budget per month (CoA 9210-9299, schedule row 9299) — only
  // needed for Net Profit (= EBITDA − Depreciation − Financial Costs, M-MGT-RPT row 50000).
  const daBMonth = Array(12).fill(0);
  budgets.forEach(x => {
    if (!x.budgetDate || !inRange(String(x.accountNo), CONFIG.ranges.depAmort)) return;
    daBMonth[new Date(x.budgetDate).getUTCMonth()] += Math.abs(num(x.amount));
  });
  const gpBMonth      = revBMonth.map((v, i) => v - cosBMonth[i]);
  const totOpexBMonth = salBMonth.map((v, i) => v + opBMonth[i]);
  const ebBMonth      = gpBMonth.map((v, i) => v - totOpexBMonth[i] - officeBMonth[i]);
  const lm = new Date(targetDate + 'T12:00:00').getMonth();
  const labels = mN.slice(0, lm + 1);

  // Per-metric monthly arrays using M-MGT-RPT account sets
  const revM = Array(12).fill(0), cosM = Array(12).fill(0);
  const salM = Array(12).fill(0), opM  = Array(12).fill(0);
  const daM  = Array(12).fill(0), finM = Array(12).fill(0);
  const officeM = Array(12).fill(0); // account 8341 — see mgtOffice8341A's comment above
  actuals.forEach(x => {
    const a = String(x.accountNo);
    const mi = x.postingDate ? new Date(x.postingDate).getUTCMonth() : -1;
    if (mi < 0) return;
    if (MGT_REV.has(a)) { revM[mi] += num(x.amount); return; }
    if (MGT_COS.has(a)) { cosM[mi] += num(x.amount); return; }
    if (MGT_SAL.has(a)) { salM[mi] += num(x.amount); return; }
    if (inRange(a, CONFIG.ranges.depAmort)) { daM[mi] += num(x.amount); return; }
    if (MGT_FIN.size > 0 ? MGT_FIN.has(a) : inRange(a, CONFIG.ranges.finCosts)) { finM[mi] += num(x.amount); return; }
    if (a === '8341') { officeM[mi] += num(x.amount); return; }
    if (MGT_OPEX.has(a)) opM[mi] += num(x.amount);
  });

  // Per (month, virtual company, business unit) breakdown of each raw P&L metric — both
  // actuals (GL globalDim1/globalDim2, same fields HR/Tax already key off) and budget
  // (same dims on KFT_GL_Budget) — so Financial Performance's headline KPIs can be
  // filtered by Virtual Company and/or Business Unit without precomputing every
  // combination server-side. Sign flips applied here (Revenue negated to read positive)
  // so the client only ever needs to sum whichever rows match its selected filters.
  const bumpDimMap = (map, mi, vc, bu, metric, amt) => {
    const k = `${mi}|${vc}|${bu}|${metric}`;
    map[k] = (map[k] || 0) + amt;
  };
  const dimActualMap = {};
  actuals.forEach(x => {
    const a = String(x.accountNo);
    const mi = x.postingDate ? new Date(x.postingDate).getUTCMonth() : -1;
    if (mi < 0) return;
    const vc = (x.globalDim1 || '').trim() || 'Unknown';
    const bu = (x.globalDim2 || '').trim() || 'Unassigned';
    const amt = num(x.amount);
    if (MGT_REV.has(a)) { bumpDimMap(dimActualMap, mi, vc, bu, 'rev', -amt); return; }
    if (MGT_COS.has(a)) { bumpDimMap(dimActualMap, mi, vc, bu, 'cos', amt); return; }
    if (MGT_SAL.has(a)) { bumpDimMap(dimActualMap, mi, vc, bu, 'sal', amt); return; }
    if (MGT_FIN.has(a)) { bumpDimMap(dimActualMap, mi, vc, bu, 'fin', amt); return; }
    if (MGT_OPEX.has(a)) { bumpDimMap(dimActualMap, mi, vc, bu, 'opex', amt); return; }
    // Not part of Total OPEX, but BC's EBITDA subtracts 8341 and Net Profit subtracts
    // depreciation — see mgtOffice8341A / mgtNetA.
    if (a === '8341') { bumpDimMap(dimActualMap, mi, vc, bu, 'office', amt); return; }
    if (inRange(a, CONFIG.ranges.depAmort)) bumpDimMap(dimActualMap, mi, vc, bu, 'da', amt);
  });
  // Same M-MGT-RPT schedule account sets as dimActualMap just above, not CONFIG.ranges —
  // otherwise Financial Performance's VC/BU-filtered "vs budget" figures mismatch the
  // schedule the same way the headline KPI cards did (see mgtRevB/mgtCosB/etc. above).
  const dimBudgetMap = {};
  budgets.forEach(x => {
    const a = String(x.accountNo);
    const mi = x.budgetDate ? new Date(x.budgetDate).getUTCMonth() : -1;
    if (mi < 0) return;
    const vc = (x.globalDim1 || '').trim() || 'Unknown';
    const bu = (x.globalDim2 || '').trim() || 'Unassigned';
    const amt = Math.abs(num(x.amount));
    if (MGT_REV.has(a)) { bumpDimMap(dimBudgetMap, mi, vc, bu, 'rev', amt); return; }
    if (MGT_COS.has(a)) { bumpDimMap(dimBudgetMap, mi, vc, bu, 'cos', amt); return; }
    if (MGT_SAL.has(a)) { bumpDimMap(dimBudgetMap, mi, vc, bu, 'sal', amt); return; }
    if (MGT_FIN.has(a)) { bumpDimMap(dimBudgetMap, mi, vc, bu, 'fin', amt); return; }
    if (MGT_OPEX.has(a)) { bumpDimMap(dimBudgetMap, mi, vc, bu, 'opex', amt); return; }
    if (a === '8341') { bumpDimMap(dimBudgetMap, mi, vc, bu, 'office', amt); return; }
    if (inRange(a, CONFIG.ranges.depAmort)) bumpDimMap(dimBudgetMap, mi, vc, bu, 'da', amt);
  });
  const mapToDimRows = (map) => Object.entries(map).map(([k, amt]) => {
    const [mi, vc, bu, metric] = k.split('|');
    return { mi: Number(mi), vc, bu, metric, amount: toM(amt) };
  });
  budgetActual.dimActual = mapToDimRows(dimActualMap);
  budgetActual.dimBudget = mapToDimRows(dimBudgetMap);

  // Same (month, VC, BU) dimensioning, one level finer — per individual schedule-line
  // account rather than collapsed into a single 'rev'/'cos' total — so Revenue by Line
  // and Cost of Sales by Line can also be filtered by Virtual Company/Business Unit,
  // not just the headline KPI cards. Every GL actuals row already carries accountNo,
  // globalDim1 (VC), globalDim2 (BU) and postingDate, so this is the same source data,
  // just grouped one dimension deeper.
  const dimLineRows = (rows, dateField, lines, negate, isBudget) => {
    const acctToDesc = {};
    lines.forEach(l => { acctToDesc[l.account] = l.description; });
    const map = {};
    rows.forEach(x => {
      const a = String(x.accountNo);
      if (!(a in acctToDesc)) return;
      const mi = x[dateField] ? new Date(x[dateField]).getMonth() : -1;
      if (mi < 0) return;
      const vc = (x.globalDim1 || '').trim() || 'Unknown';
      const bu = (x.globalDim2 || '').trim() || 'Unassigned';
      const amt = isBudget ? Math.abs(num(x.amount)) : num(x.amount);
      const k = `${mi}|${vc}|${bu}|${a}`;
      map[k] = (map[k] || 0) + amt;
    });
    return Object.entries(map).map(([k, amt]) => {
      const [mi, vc, bu, account] = k.split('|');
      return { mi: Number(mi), vc, bu, unit: acctToDesc[account], amount: toM(negate ? -amt : amt) };
    });
  };
  budgetActual.dimRevenueLines = dimLineRows(actuals, 'postingDate', MGT_REV_LINES, true, false);
  budgetActual.dimCosLines     = dimLineRows(actuals, 'postingDate', MGT_COS_LINES, false, false);
  // Budget equivalents, same (month, VC, BU, account) shape — lets the frontend show
  // Budget alongside Actual in the Revenue/Cost of Sales by Line drilldowns even when
  // filtered by VC/BU (the same reason dimActual has a dimBudget counterpart above).
  budgetActual.dimRevenueLinesBudget = dimLineRows(budgets, 'budgetDate', MGT_REV_LINES, true, true);
  budgetActual.dimCosLinesBudget     = dimLineRows(budgets, 'budgetDate', MGT_COS_LINES, false, true);

  const curM = lm;
  const prvM = curM > 0 ? curM - 1 : null;

  // Monthly metric helpers — null when no revenue data for that month (guards against
  // old archives, and against Revenue/Cost of Sales/Gross Profit/EBITDA being
  // meaningless without revenue). Expenses gets its own independent check: Revenue is
  // recognized with a real posting lag behind Salaries/Opex in this ERP (payroll posts
  // at month-end, revenue reconciliation with partner banks takes longer), so a recent
  // month can have real Expense postings weeks before Revenue catches up — hiding
  // Expenses too in that window was hiding real, already-posted data for no reason.
  const hasData = i => revM[i] !== 0;
  const hasExpData = i => salM[i] !== 0 || opM[i] !== 0;
  const mRev  = i => hasData(i) ? toM(-revM[i]) : null;
  const mCos  = i => hasData(i) ? toM(cosM[i]) : null;
  const mGP   = i => hasData(i) ? toM(-revM[i] - cosM[i]) : null;
  const mOpex = i => hasExpData(i) ? toM(salM[i] + opM[i]) : null;
  const mEB   = i => hasData(i) ? toM(-revM[i] - cosM[i] - salM[i] - opM[i] - officeM[i]) : null;
  const mNet  = i => hasData(i) ? toM(-revM[i] - cosM[i] - salM[i] - opM[i] - officeM[i] - daM[i] - finM[i]) : null;
  const mSal  = i => hasExpData(i) ? toM(salM[i]) : null
  const mFin  = i => hasData(i) ? toM(finM[i]) : null
  const mGPMgn = i => mRev(i) ? parseFloat((mGP(i) / mRev(i) * 100).toFixed(1)) : null;
  const mEBMgn = i => mRev(i) ? parseFloat((mEB(i) / mRev(i) * 100).toFixed(1)) : null;

  // Cap YTD budget at the last month that has actual postings (avoids comparing
  // Jan-Jun actuals against Jan-Jul budget when the snapshot date is early in the month)
  const lastDataM = Array.from({ length: 12 }, (_, i) => i).reverse().find(i => hasData(i)) ?? lm;
  const ytdSum = arr => arr.slice(0, lastDataM + 1).reduce((s, v) => s + v, 0);
  const revBYTD     = ytdSum(revBMonth);
  const cosBYTD     = ytdSum(cosBMonth);
  const totOpexBYTD = ytdSum(totOpexBMonth);
  const officeBYTD  = ytdSum(officeBMonth);
  const gpBYTD      = revBYTD - cosBYTD;
  const ebBYTD      = gpBYTD - totOpexBYTD - officeBYTD;
  budgetActual.lines = [
    { name: 'Revenue',         budget: toM(revBYTD),     actual: toM(mgtRevA),     higherIsBetter: true  },
    { name: 'Cost of Sales',   budget: toM(cosBYTD),     actual: toM(mgtCosA),     higherIsBetter: false },
    { name: 'Gross Profit',    budget: toM(gpBYTD),      actual: toM(mgtGpA),      higherIsBetter: true  },
    { name: 'Gross Margin %',  budget: revBYTD ? +(gpBYTD / revBYTD * 100).toFixed(1) : null, actual: ytdGPMgn, higherIsBetter: true, isPercent: true },
    { name: 'OPEX',            budget: toM(salB),        actual: toM(mgtSalA),     higherIsBetter: false },
    { name: 'Expenses',        budget: toM(totOpexBYTD), actual: toM(mgtTotOpexA), higherIsBetter: false },
    { name: 'Financial Costs', budget: toM(finB),        actual: toM(mgtFinA),     higherIsBetter: false },
    { name: 'EBITDA',          budget: toM(ebBYTD),      actual: toM(mgtEbA),      higherIsBetter: true  },
    { name: 'EBITDA Margin %', budget: revBYTD ? +(ebBYTD / revBYTD * 100).toFixed(1) : null, actual: ytdEBMgn, higherIsBetter: true, isPercent: true },
    // M-MGT-RPT row 50000: EBITDA − Depreciation (9299) − Financial Costs (9598).
    { name: 'Net Profit',      budget: toM(ebBYTD - ytdSum(daBMonth) - finB), actual: toM(mgtNetA), higherIsBetter: true }
  ];

  budgetActual.monthlyLines = Array(12).fill(null).map((_, i) => [
    { name: 'Revenue',         budget: toM(revBMonth[i]),      actual: mRev(i),  higherIsBetter: true  },
    { name: 'Cost of Sales',   budget: toM(cosBMonth[i]),      actual: mCos(i),  higherIsBetter: false },
    { name: 'Gross Profit',    budget: toM(gpBMonth[i]),       actual: mGP(i),   higherIsBetter: true  },
    { name: 'Gross Margin %',  budget: revBMonth[i] ? +(gpBMonth[i] / revBMonth[i] * 100).toFixed(1) : null, actual: mGPMgn(i), higherIsBetter: true, isPercent: true },
    { name: 'OPEX',            budget: toM(salBMonth[i]),      actual: mSal(i),  higherIsBetter: false },
    { name: 'Expenses',        budget: toM(totOpexBMonth[i]),  actual: mOpex(i), higherIsBetter: false },
    { name: 'Financial Costs', budget: toM(finBMonth[i]),      actual: mFin(i),  higherIsBetter: false },
    { name: 'EBITDA',          budget: toM(ebBMonth[i]),       actual: mEB(i),   higherIsBetter: true  },
    { name: 'EBITDA Margin %', budget: revBMonth[i] ? +(ebBMonth[i] / revBMonth[i] * 100).toFixed(1) : null, actual: mEBMgn(i), higherIsBetter: true, isPercent: true },
    { name: 'Net Profit',      budget: toM(ebBMonth[i] - daBMonth[i] - finBMonth[i]), actual: mNet(i), higherIsBetter: true }
  ]);

  // Per-month line-item drilldowns (Revenue by Line, Cost of Sales by Line, Expenses by
  // Department, Gross Profit bridge) — same aggregation helpers as the YTD lineDrilldowns
  // above, just given only that one calendar month's postings, so Financial Performance's
  // drilldown panel can follow the Monthly/Quarterly month-or-quarter selection instead of
  // always showing the full-year breakdown regardless of what's selected up top.
  budgetActual.monthlyLineDrilldowns = Array(12).fill(null).map((_, mi) => {
    const monthActuals = actuals.filter(x => x.postingDate && new Date(x.postingDate).getUTCMonth() === mi);
    const monthBudgets = budgets.filter(x => x.budgetDate && new Date(x.budgetDate).getUTCMonth() === mi);
    return {
      'Revenue':       byRevenueLine(monthActuals, MGT_REV_LINES, monthBudgets),
      'Cost of Sales': byScheduleLine(monthActuals, MGT_COS_LINES, false, monthBudgets),
      'OPEX':            byScheduleLine(monthActuals, MGT_SAL_LINES, false, monthBudgets),
      'Expenses':        byDeptFromAccts(monthActuals, MGT_EXP, false, monthBudgets),
      'Financial Costs': byDeptFromAccts(monthActuals, MGT_FIN, false, monthBudgets),
      'Gross Profit': [
        { unit: 'Revenue',       actual: mRev(mi), budget: toM(revBMonth[mi]) },
        { unit: 'Cost of Sales', actual: mCos(mi) != null ? -mCos(mi) : null, budget: toM(-cosBMonth[mi]) }
      ],
      'HR Related Expenses': byScheduleLine(monthActuals, MGT_SAL_LINES, false, monthBudgets),
      'OPEX by Category':    byAcctCategory(monthActuals, MGT_OPEX_CATEGORIES, monthBudgets)
    };
  });

  const budgetOverview = {
    byUnit,
    monthly: {
      labels,
      budget: labels.map((_, i) => toM(revBMonth[i])),
      actual: labels.map((_, i) => mRev(i) ?? 0)
    },
    utilizationYTD
  };

  // ══════════════════════════════════════════════════════════════════════════
  // FS-IFRS 18 — "Financial Performance 2"'s data, parallel to budgetActual above
  // but resolved from the FS-IFRS 18 schedule instead of M-MGT-RPT. Reuses the same
  // pure aggregation helpers (byRevenueLine, byScheduleLine, byDeptFromAccts,
  // byAcctCategory, dimLineRows, bumpDimMap, mapToDimRows) and the same budget-side
  // figures (revB/cosB/gpB/totOpexB/ebB and their monthly arrays, dimBudgetMap) —
  // those are crude CoA-range sums already, not M-MGT-RPT-specific, so nothing about
  // them needs to change for a second schedule. Only the actual-side account sets
  // differ. Left null if the schedule didn't resolve (see MGT_REV_I18 declaration).
  // ══════════════════════════════════════════════════════════════════════════
  let budgetActualIfrs18 = null;
  if (MGT_REV_I18.size > 0) {
    const mgtRevA18     = -sumAccts(actuals, MGT_REV_I18);
    const mgtCosA18     =  sumAccts(actuals, MGT_COS_I18);
    const mgtGpA18      = mgtRevA18 - mgtCosA18;
    const mgtSalA18     =  sumAccts(actuals, MGT_SAL_I18);
    const mgtOpexA18    =  sumAccts(actuals, MGT_OPEX_I18);
    const mgtTotOpexA18 = mgtSalA18 + mgtOpexA18;
    const mgtFinA18     = MGT_FIN_I18.size > 0 ? sumAccts(actuals, MGT_FIN_I18) : finA; // row 9598
    // FS-IFRS 18's own row 30000 "Total OPEX" (what mgtTotOpexA18 matches, via MGT_OPEX_I18)
    // folds Depreciation (9299) into OPEX, unlike M-MGT-RPT. But BC's own row 40000 "EBITDA"
    // formula is 50000+9299+9598, where 50000 "Net Profit" = (20000-30000)-9598 — substituting
    // shows EBITDA = 20000-30000+9299, i.e. Gross Profit minus Total OPEX with Depreciation
    // added straight back. Office Shared Services Fees (8341) stays subtracted either way
    // (same as M-MGT-RPT's own EBITDA) — only Depreciation needs adding back here. Confirmed
    // against BC's live KFT_MGT_RPT_Lines row definitions for the FS-IFRS 18 schedule.
    const mgtDepreciation18 = sumAccts(actuals, new Set([...MGT_OPEX_I18].filter(a => inRange(a, CONFIG.ranges.depAmort))));
    const mgtEbA18      = mgtGpA18 - mgtTotOpexA18 + mgtDepreciation18;
    const MGT_EXP_I18   = new Set([...MGT_SAL_I18, ...MGT_OPEX_I18]);

    const ytdGPMgn18 = mgtRevA18 ? parseFloat((mgtGpA18 / mgtRevA18 * 100).toFixed(1)) : null;
    const ytdEBMgn18 = mgtRevA18 ? parseFloat((mgtEbA18 / mgtRevA18 * 100).toFixed(1)) : null;

    const lineDrilldowns18 = {
      'Revenue':       byRevenueLine(actuals, MGT_REV_LINES_I18, ytdBudgets),
      'Cost of Sales': byScheduleLine(actuals, MGT_COS_LINES_I18, false, ytdBudgets),
      'OPEX':            byScheduleLine(actuals, MGT_SAL_LINES_I18, false, ytdBudgets),
      'Expenses':        byDeptFromAccts(actuals, MGT_EXP_I18, false, ytdBudgets),
      'Financial Costs': byDeptFromAccts(actuals, MGT_FIN_I18, false, ytdBudgets),
      'Gross Profit': [
        { unit: 'Revenue',       actual: toM(mgtRevA18),  budget: toM(revB)  },
        { unit: 'Cost of Sales', actual: toM(-mgtCosA18), budget: toM(-cosB) }
      ],
      'HR Related Expenses': byScheduleLine(actuals, MGT_SAL_LINES_I18, false, ytdBudgets),
      'OPEX by Category':    byAcctCategory(actuals, MGT_OPEX_CATEGORIES_I18, ytdBudgets)
    };

    // `label` carries the FS-IFRS 18 schedule's own row description — Financial
    // Performance 2's cards show these instead of the generic M-MGT-RPT-style names
    // (`name` stays the internal key used for drilldown lookups/selLine matching/colors,
    // shared with the M-MGT-RPT page, so nothing else needs to change).
    budgetActualIfrs18 = { lineDrilldowns: lineDrilldowns18, lines: [
      { name: 'Revenue',         label: 'Total Revenue',                       budget: toM(revB),     actual: toM(mgtRevA18),     higherIsBetter: true  },
      { name: 'Cost of Sales',   label: 'KFT-Total Cost of Sales',             budget: toM(cosB),     actual: toM(mgtCosA18),     higherIsBetter: false },
      { name: 'Gross Profit',    label: 'Gross Profit',                        budget: toM(gpB),      actual: toM(mgtGpA18),      higherIsBetter: true  },
      { name: 'Gross Margin %',  label: 'Gross Margin %',                      budget: revB ? +(gpB / revB * 100).toFixed(1) : null, actual: ytdGPMgn18, higherIsBetter: true, isPercent: true },
      { name: 'OPEX',            label: 'Total-Salaries Operating Expenses',   budget: toM(salB),     actual: toM(mgtSalA18),     higherIsBetter: false },
      { name: 'Expenses',        label: 'Total OPEX',                         budget: toM(totOpexB), actual: toM(mgtTotOpexA18), higherIsBetter: false },
      { name: 'Financial Costs', label: 'Total Other Financial Costs',         budget: toM(finB),     actual: toM(mgtFinA18),     higherIsBetter: false },
      { name: 'EBITDA',          label: 'EBITDA',                              budget: toM(ebB),      actual: toM(mgtEbA18),      higherIsBetter: true  },
      { name: 'EBITDA Margin %', label: 'EBITDA Margin %',                     budget: revB ? +(ebB / revB * 100).toFixed(1) : null, actual: ytdEBMgn18, higherIsBetter: true, isPercent: true }
    ], depreciation18: toM(mgtDepreciation18) }; // used below to re-derive Net Profit from the now-true EBITDA — not a displayed line

    // Actual-side monthly buckets for this schedule's account sets — the budget-side
    // monthly arrays (revBMonth/cosBMonth/gpBMonth/totOpexBMonth/ebBMonth/finBMonth) are
    // reused unchanged from the M-MGT-RPT computation above (schedule-independent).
    const revM18 = Array(12).fill(0), cosM18 = Array(12).fill(0);
    const salM18 = Array(12).fill(0), opM18  = Array(12).fill(0), finM18 = Array(12).fill(0);
    actuals.forEach(x => {
      const a = String(x.accountNo);
      const mi = x.postingDate ? new Date(x.postingDate).getUTCMonth() : -1;
      if (mi < 0) return;
      if (MGT_REV_I18.has(a)) { revM18[mi] += num(x.amount); return; }
      if (MGT_COS_I18.has(a)) { cosM18[mi] += num(x.amount); return; }
      if (MGT_SAL_I18.has(a)) { salM18[mi] += num(x.amount); return; }
      if (MGT_FIN_I18.has(a)) { finM18[mi] += num(x.amount); return; }
      if (inRange(a, CONFIG.ranges.opexA) || inRange(a, CONFIG.ranges.opexB)) opM18[mi] += num(x.amount);
    });
    const hasData18    = i => revM18[i] !== 0;
    const hasExpData18 = i => salM18[i] !== 0 || opM18[i] !== 0;
    const mRev18  = i => hasData18(i) ? toM(-revM18[i]) : null;
    const mCos18  = i => hasData18(i) ? toM(cosM18[i]) : null;
    const mGP18   = i => hasData18(i) ? toM(-revM18[i] - cosM18[i]) : null;
    const mSal18  = i => hasExpData18(i) ? toM(salM18[i]) : null;
    const mOpex18 = i => hasExpData18(i) ? toM(salM18[i] + opM18[i]) : null;
    const mFin18  = i => hasData18(i) ? toM(finM18[i]) : null;
    const mEB18   = i => hasData18(i) ? toM(-revM18[i] - cosM18[i] - salM18[i] - opM18[i]) : null;
    const mGPMgn18 = i => mRev18(i) ? parseFloat((mGP18(i) / mRev18(i) * 100).toFixed(1)) : null;
    const mEBMgn18 = i => mRev18(i) ? parseFloat((mEB18(i) / mRev18(i) * 100).toFixed(1)) : null;
    const mNet18   = i => hasData18(i) ? toM(-revM18[i] - cosM18[i] - salM18[i] - opM18[i] - daM[i] - finM18[i]) : null;

    const lastDataM18 = Array.from({ length: 12 }, (_, i) => i).reverse().find(i => hasData18(i)) ?? lm;
    const ytdSum18 = arr => arr.slice(0, lastDataM18 + 1).reduce((s, v) => s + v, 0);
    const revBYTD18 = ytdSum18(revBMonth), cosBYTD18 = ytdSum18(cosBMonth), totOpexBYTD18 = ytdSum18(totOpexBMonth);
    const officeBYTD18 = ytdSum18(officeBMonth);
    const gpBYTD18 = revBYTD18 - cosBYTD18, ebBYTD18 = gpBYTD18 - totOpexBYTD18 - officeBYTD18;
    budgetActualIfrs18.lines = [
      { name: 'Revenue',         label: 'Total Revenue',                     budget: toM(revBYTD18),     actual: toM(mgtRevA18),     higherIsBetter: true  },
      { name: 'Cost of Sales',   label: 'KFT-Total Cost of Sales',           budget: toM(cosBYTD18),     actual: toM(mgtCosA18),     higherIsBetter: false },
      { name: 'Gross Profit',    label: 'Gross Profit',                      budget: toM(gpBYTD18),      actual: toM(mgtGpA18),      higherIsBetter: true  },
      { name: 'Gross Margin %',  label: 'Gross Margin %',                    budget: revBYTD18 ? +(gpBYTD18 / revBYTD18 * 100).toFixed(1) : null, actual: ytdGPMgn18, higherIsBetter: true, isPercent: true },
      { name: 'OPEX',            label: 'Total-Salaries Operating Expenses', budget: toM(salB),          actual: toM(mgtSalA18),     higherIsBetter: false },
      { name: 'Expenses',        label: 'Total OPEX',                        budget: toM(totOpexBYTD18), actual: toM(mgtTotOpexA18), higherIsBetter: false },
      { name: 'Financial Costs', label: 'Total Other Financial Costs',       budget: toM(finB),          actual: toM(mgtFinA18),     higherIsBetter: false },
      { name: 'EBITDA',          label: 'EBITDA',                            budget: toM(ebBYTD18),      actual: toM(mgtEbA18),      higherIsBetter: true  },
      { name: 'EBITDA Margin %', label: 'EBITDA Margin %',                   budget: revBYTD18 ? +(ebBYTD18 / revBYTD18 * 100).toFixed(1) : null, actual: ytdEBMgn18, higherIsBetter: true, isPercent: true },
      // Same formula as the Net Margin ratio below: EBITDA − Depreciation − Financial Costs.
      { name: 'Net Profit',      label: 'Net Profit',                        budget: toM(ebBYTD18 - ytdSum18(daBMonth) - finB), actual: toM(mgtEbA18 - mgtDepreciation18 - mgtFinA18), higherIsBetter: true }
    ];

    budgetActualIfrs18.monthlyLines = Array(12).fill(null).map((_, i) => [
      { name: 'Revenue',         budget: toM(revBMonth[i]),      actual: mRev18(i),  higherIsBetter: true  },
      { name: 'Cost of Sales',   budget: toM(cosBMonth[i]),      actual: mCos18(i),  higherIsBetter: false },
      { name: 'Gross Profit',    budget: toM(gpBMonth[i]),       actual: mGP18(i),   higherIsBetter: true  },
      { name: 'Gross Margin %',  budget: revBMonth[i] ? +(gpBMonth[i] / revBMonth[i] * 100).toFixed(1) : null, actual: mGPMgn18(i), higherIsBetter: true, isPercent: true },
      { name: 'OPEX',            budget: toM(salBMonth[i]),      actual: mSal18(i),  higherIsBetter: false },
      { name: 'Expenses',        budget: toM(totOpexBMonth[i]),  actual: mOpex18(i), higherIsBetter: false },
      { name: 'Financial Costs', budget: toM(finBMonth[i]),      actual: mFin18(i),  higherIsBetter: false },
      { name: 'EBITDA',          budget: toM(ebBMonth[i]),       actual: mEB18(i),   higherIsBetter: true  },
      { name: 'EBITDA Margin %', budget: revBMonth[i] ? +(ebBMonth[i] / revBMonth[i] * 100).toFixed(1) : null, actual: mEBMgn18(i), higherIsBetter: true, isPercent: true },
      { name: 'Net Profit',      budget: toM(ebBMonth[i] - daBMonth[i] - finBMonth[i]), actual: mNet18(i), higherIsBetter: true }
    ]);

    budgetActualIfrs18.monthlyLineDrilldowns = Array(12).fill(null).map((_, mi) => {
      const monthActuals = actuals.filter(x => x.postingDate && new Date(x.postingDate).getUTCMonth() === mi);
      const monthBudgets = budgets.filter(x => x.budgetDate && new Date(x.budgetDate).getUTCMonth() === mi);
      return {
        'Revenue':       byRevenueLine(monthActuals, MGT_REV_LINES_I18, monthBudgets),
        'Cost of Sales': byScheduleLine(monthActuals, MGT_COS_LINES_I18, false, monthBudgets),
        'OPEX':            byScheduleLine(monthActuals, MGT_SAL_LINES_I18, false, monthBudgets),
        'Expenses':        byDeptFromAccts(monthActuals, MGT_EXP_I18, false, monthBudgets),
        'Financial Costs': byDeptFromAccts(monthActuals, MGT_FIN_I18, false, monthBudgets),
        'Gross Profit': [
          { unit: 'Revenue',       actual: mRev18(mi), budget: toM(revBMonth[mi]) },
          { unit: 'Cost of Sales', actual: mCos18(mi) != null ? -mCos18(mi) : null, budget: toM(-cosBMonth[mi]) }
        ],
        'HR Related Expenses': byScheduleLine(monthActuals, MGT_SAL_LINES_I18, false, monthBudgets),
        'OPEX by Category':    byAcctCategory(monthActuals, MGT_OPEX_CATEGORIES_I18, monthBudgets)
      };
    });

    // dimActual: fresh rev/cos/sal buckets for this schedule; the 'opex' bucket uses the
    // same crude account-range test M-MGT-RPT's own dimActualMap already uses (it isn't
    // MGT_OPEX-specific there either), so it's identical either way. dimBudget is fully
    // schedule-independent — reused unchanged from the M-MGT-RPT computation above.
    const dimActualMap18 = {};
    actuals.forEach(x => {
      const a = String(x.accountNo);
      const mi = x.postingDate ? new Date(x.postingDate).getUTCMonth() : -1;
      if (mi < 0) return;
      const vc = (x.globalDim1 || '').trim() || 'Unknown';
      const bu = (x.globalDim2 || '').trim() || 'Unassigned';
      const amt = num(x.amount);
      if (MGT_REV_I18.has(a)) { bumpDimMap(dimActualMap18, mi, vc, bu, 'rev', -amt); return; }
      if (MGT_COS_I18.has(a)) { bumpDimMap(dimActualMap18, mi, vc, bu, 'cos', amt); return; }
      if (MGT_SAL_I18.has(a)) { bumpDimMap(dimActualMap18, mi, vc, bu, 'sal', amt); return; }
      if (MGT_FIN_I18.has(a)) { bumpDimMap(dimActualMap18, mi, vc, bu, 'fin', amt); return; }
      if (inRange(a, CONFIG.ranges.opexA) || inRange(a, CONFIG.ranges.opexB)) { bumpDimMap(dimActualMap18, mi, vc, bu, 'opex', amt); return; }
      if (inRange(a, CONFIG.ranges.depAmort)) bumpDimMap(dimActualMap18, mi, vc, bu, 'da', amt);
    });
    budgetActualIfrs18.dimActual = mapToDimRows(dimActualMap18);
    budgetActualIfrs18.dimBudget = mapToDimRows(dimBudgetMap);

    budgetActualIfrs18.dimRevenueLines       = dimLineRows(actuals, 'postingDate', MGT_REV_LINES_I18, true, false);
    budgetActualIfrs18.dimCosLines           = dimLineRows(actuals, 'postingDate', MGT_COS_LINES_I18, false, false);
    budgetActualIfrs18.dimRevenueLinesBudget = dimLineRows(budgets, 'budgetDate', MGT_REV_LINES_I18, true, true);
    budgetActualIfrs18.dimCosLinesBudget     = dimLineRows(budgets, 'budgetDate', MGT_COS_LINES_I18, false, true);

    console.log(`  FS-IFRS 18 P&L: Revenue ${toM(mgtRevA18)}M, Cost of Sales ${toM(mgtCosA18)}M, Expenses ${toM(mgtTotOpexA18)}M, EBITDA ${toM(mgtEbA18)}M`);
  }

  // ── Corporate Budget Analysis ──────────────────────────────────────────────
  const CB_ACCT_LABELS = {
    '501': 'Revenue',            '603': 'COS - Salaries',
    '701': 'Selling & Dist.',    '801': 'Salaries & Benefits',
    '811': 'Insurance',          '820': 'Repair & Maintenance',
    '822': 'Hotels & Accom.',    '824': 'Rentals & Hires',
    '826': 'Consultancy',        '830': 'Utilities',
    '832': 'Telecom',            '836': 'Fuel & Oil',
    '840': 'Staff Welfare'
  };
  const cbBudU = {}, cbActU = {}, cbBudA = {}, cbActA = {};
  // Department × category cross-tab — powers the "By Business Unit" tab's expense
  // category breakdown (rentals, consultancy, utilities, etc.).
  const cbBudUA = {}, cbActUA = {};
  // Account numbers actually posted to, per department and per department×category —
  // lets the frontend drill into the real GL entries behind a department's Actual
  // figure (same click-a-number-to-see-the-ledger as Balance Sheet), scoped to just the
  // accounts that make up that figure rather than every expense account in the chart.
  const cbAcctsByU = {}, cbAcctsByUPfx = {};

  budgets.forEach(x => {
    const u  = x.globalDim2 || 'Unassigned';
    const mi = x.budgetDate ? new Date(x.budgetDate).getUTCMonth() : -1;
    if (mi < 0) return;
    const amt = Math.abs(num(x.amount));
    if (!cbBudU[u]) cbBudU[u] = Array(12).fill(0);
    cbBudU[u][mi] += amt;
    const pfx = String(x.accountNo).slice(0, 3);
    if (CB_ACCT_LABELS[pfx]) {
      if (!cbBudA[pfx]) cbBudA[pfx] = Array(12).fill(0);
      cbBudA[pfx][mi] += amt;
      if (!cbBudUA[u]) cbBudUA[u] = {};
      cbBudUA[u][pfx] = (cbBudUA[u][pfx] || 0) + amt;
    }
  });

  actuals.forEach(x => {
    const a = String(x.accountNo);
    const isExp = inRange(a, CONFIG.ranges.cosBpass) || inRange(a, CONFIG.ranges.cosProduct) ||
      inRange(a, CONFIG.ranges.salaries) || inRange(a, CONFIG.ranges.opexA) || inRange(a, CONFIG.ranges.opexB);
    if (!isExp) return;
    const u  = x.globalDim2 || 'Unassigned';
    const mi = x.postingDate ? new Date(x.postingDate).getUTCMonth() : -1;
    if (mi < 0) return;
    if (!cbActU[u]) cbActU[u] = Array(12).fill(0);
    cbActU[u][mi] += num(x.amount);
    (cbAcctsByU[u] || (cbAcctsByU[u] = new Set())).add(a);
    const pfx = a.slice(0, 3);
    if (CB_ACCT_LABELS[pfx]) {
      if (!cbActA[pfx]) cbActA[pfx] = Array(12).fill(0);
      cbActA[pfx][mi] += num(x.amount);
      if (!cbActUA[u]) cbActUA[u] = {};
      cbActUA[u][pfx] = (cbActUA[u][pfx] || 0) + num(x.amount);
      const byPfx = cbAcctsByUPfx[u] || (cbAcctsByUPfx[u] = {});
      (byPfx[pfx] || (byPfx[pfx] = new Set())).add(a);
    }
  });

  const cbAllU  = new Set([...Object.keys(cbBudU), ...Object.keys(cbActU)]);
  const arrSum  = arr => (arr || []).reduce((s, v) => s + v, 0);

  // Raw ETB throughout (not toM()'d) — a department's actual OPEX can be well under
  // the ~100K-ETB precision 1-decimal-millions rounding allows for, which was
  // rendering as a misleading "0.0M" instead of its real (smaller) figure. The
  // frontend now does its own scale-appropriate formatting (K/M as the value warrants).
  const cbYtdFrom = `${today.slice(0, 4)}-01-01`;
  const corporateBudget = {
    budgetName:  CONFIG.BUDGET_NAME,
    totalBudget: Array.from(cbAllU).reduce((s, u) => s + arrSum(cbBudU[u]), 0),
    actualYTD:   Math.abs(Array.from(cbAllU).reduce((s, u) => s + arrSum(cbActU[u]), 0)),
    ytdFrom:     cbYtdFrom,
    ytdTo:       today,

    byBU: Array.from(cbAllU)
      .map(u => {
        const bud = arrSum(cbBudU[u]);
        const act = Math.abs(arrSum(cbActU[u]));
        const variance = bud - act;
        return {
          unit:        u,
          budgetYTD:   bud,
          actualYTD:   act,
          varianceYTD: variance,
          varPct:      bud ? parseFloat((variance / bud * 100).toFixed(1)) : null,
          utilPct:     bud ? parseFloat((act / bud * 100).toFixed(1)) : null,
          monthly: mN.map((_, i) => ({
            bud: cbBudU[u]?.[i] || 0,
            act: Math.abs(cbActU[u]?.[i] || 0)
          })),
          // Every account actually posted to for this department — drives the
          // click-the-Actual-number GL drilldown (/api/gl-drilldown with `from`).
          accounts: [...(cbAcctsByU[u] || [])].sort(),
          // Expense category breakdown for this one department — click-through
          // drilldown on the "By Business Unit" tab (rentals, consultancy, etc.)
          categories: Object.keys(CB_ACCT_LABELS)
            .filter(pfx => (cbBudUA[u]?.[pfx]) || (cbActUA[u]?.[pfx]))
            .map(pfx => {
              const cBud = cbBudUA[u]?.[pfx] || 0;
              const cAct = Math.abs(cbActUA[u]?.[pfx] || 0);
              return {
                code: pfx, name: CB_ACCT_LABELS[pfx],
                budgetYTD: cBud, actualYTD: cAct,
                utilPct: cBud ? parseFloat((cAct / cBud * 100).toFixed(1)) : null,
                accounts: [...(cbAcctsByUPfx[u]?.[pfx] || [])].sort()
              };
            })
            .sort((a, b) => (b.actualYTD || b.budgetYTD || 0) - (a.actualYTD || a.budgetYTD || 0))
        };
      })
      .filter(r => r.budgetYTD > 0 || r.actualYTD > 0)
      .sort((a, b) => (b.budgetYTD || 0) - (a.budgetYTD || 0)),

    monthly: {
      labels: mN,
      budget: mN.map((_, i) => Array.from(cbAllU).reduce((s, u) => s + (cbBudU[u]?.[i] || 0), 0)),
      actual: mN.map((_, i) => Math.abs(Array.from(cbAllU).reduce((s, u) => s + (cbActU[u]?.[i] || 0), 0)))
    },

    byAccount: Object.keys(CB_ACCT_LABELS)
      .filter(pfx => cbBudA[pfx] || cbActA[pfx])
      .map(pfx => ({
        code:      pfx,
        name:      CB_ACCT_LABELS[pfx],
        budgetYTD: arrSum(cbBudA[pfx]),
        actualYTD: Math.abs(arrSum(cbActA[pfx])),
        utilPct:   arrSum(cbBudA[pfx])
          ? parseFloat((Math.abs(arrSum(cbActA[pfx])) / arrSum(cbBudA[pfx]) * 100).toFixed(1))
          : null,
        monthly: mN.map((_, i) => ({
          bud: cbBudA[pfx]?.[i] || 0,
          act: Math.abs(cbActA[pfx]?.[i] || 0)
        }))
      }))
      .sort((a, b) => (b.budgetYTD || 0) - (a.budgetYTD || 0))
  };

  let glAccountNames = {};
  try {
    const glAccts = await cachedBc('KFT_GL_Accounts', undefined, bypassCache);
    glAccts.forEach(a => { if (a.no && a.name) glAccountNames[a.no] = a.name; });
  } catch (e) {
    console.warn('  KFT_GL_Accounts not reachable:', e.message);
  }

  const collections = Math.abs(A('bankCash'));
  const debtUsed    = Math.abs(A('debtShort')) + Math.abs(A('debtLong'));
  const capexOut    = Math.abs(A('wip'));
  const operatingOut = Math.abs(cosA) + Math.abs(totOpexA);

  const bank = bcAvail ? await cachedBc('KFT_Bank_Ledger', fy, bypassCache) : [];
  bank.sort((a, b) => new Date(a.postingDate) - new Date(b.postingDate));

  const collByMonth = Array(12).fill(0);
  bank.forEach(x => {
    if (num(x.amount) > 0 && x.postingDate)
      collByMonth[new Date(x.postingDate).getUTCMonth()] += num(x.amount);
  });

  let run = 0;
  const dayMap = {}, bankMap = {};
  bank.forEach(x => {
    run += num(x.amount);
    const d = String(x.postingDate).slice(0, 10);
    dayMap[d] = run;
    if (num(x.amount) > 0) {
      const b = x.bankAccountNo || 'Other';
      bankMap[b] = (bankMap[b] || 0) + num(x.amount);
    }
  });
  const days = Object.keys(dayMap).sort().slice(-30);
  const cashflow = {
    bankDaily: { labels: days.map(d => d.slice(8, 10)), balances: days.map(d => toM(dayMap[d])) },
    collectionsByBank: Object.entries(bankMap)
      .map(([code, a]) => ({ bank: glAccountNames[code] || code, amount: toM(a) }))
      .sort((a, b) => b.amount - a.amount).slice(0, 6),
    flows: { collections: toM(collections), otherInflows: 0, operatingOut: toM(operatingOut), capexOut: toM(capexOut) },
    debtUtilisation: { used: toM(debtUsed), facility: CONFIG.DEBT_FACILITY || toM(debtUsed) || 1 },
    capexUtilisation: { used: toM(capexOut), budget: CONFIG.CAPEX_BUDGET || toM(capexOut) || 1 },
    monthlyCollections: { labels, data: labels.map((_, i) => toM(collByMonth[i])) }
  };

  const pct = (n, d) => d ? (n / d * 100).toFixed(1) + '%' : 'n/a';
  const rat = (n, d) => d ? (n / d).toFixed(2) : 'n/a';
  const plBridge = [
    { name: 'Revenue',         value: toM(revA),  type: 'total' },
    { name: 'Cost of Sales',   value: -toM(cosA), type: 'neg' },
    { name: 'Gross Profit',    value: toM(gpA),   type: 'subtotal' },
    { name: 'Salaries',        value: -toM(salA), type: 'neg' },
    { name: 'Operating Exp.',  value: -toM(opA),  type: 'neg' },
    { name: 'EBITDA',          value: toM(ebA),   type: 'subtotal' },
    { name: 'Depreciation',    value: -toM(daA),  type: 'neg' },
    { name: 'Financial Costs', value: -toM(finA), type: 'neg' },
    { name: 'Net Profit',      value: toM(netA),  type: 'total' }
  ];

  let bsRows, glAccounts, glEntriesBS, glEntriesAll;
  if (IS_HISTORICAL) {
    const [glE, rawGlAccounts] = await Promise.all([
      // Unfiltered by incomeBalance (every account, Income Statement + Balance Sheet) —
      // the Direct Cash Flow statement below needs the full ledger (it touches both
      // P&L and Balance Sheet account ranges), and glEntriesBS is just this filtered
      // down, so one fetch now covers both instead of two.
      bcAvail ? cachedBc('KFT_GL_Entries', `?$filter=postingDate le ${targetDate}`, bypassCache) : Promise.resolve([]),
      bcAvail ? cachedBc('KFT_GL_Accounts', undefined, bypassCache).catch(() => []) : Promise.resolve([])
    ]);
    glAccounts = rawGlAccounts;
    glEntriesAll = glE;
    glEntriesBS = glE.filter(e => e.incomeBalance === 'Balance Sheet');
    const bsMap = {};
    glEntriesBS.forEach(e => { const k = String(e.accountNo); bsMap[k] = (bsMap[k] || 0) + num(e.amount); });
    bsRows = Object.entries(bsMap).map(([accountNo, balance]) => ({ accountNo, balance }));
  } else {
    // Also fetch dated entries in live mode (not just the historical-rebuild path) —
    // KFT_GL_Balances only ever gives TODAY's cumulative balance, with no way to ask what
    // it was at an earlier month-end. The trailing-months computation just below needs the
    // raw dated entries to answer that automatically for any past month, straight from
    // BC's own ledger, rather than depending on whether a historical sync snapshot happens
    // to exist for that date. Unfiltered by incomeBalance for the same reason as the
    // historical branch above — the Direct Cash Flow statement needs every account.
    [bsRows, glAccounts, glEntriesAll] = await Promise.all([
      bcAvail ? cachedBc('KFT_GL_Balances', undefined, bypassCache) : Promise.resolve([]),
      bcAvail ? cachedBc('KFT_GL_Accounts', undefined, bypassCache).catch(() => []) : Promise.resolve([]),
      bcAvail ? cachedBc('KFT_GL_Entries', `?$filter=postingDate le ${targetDate}`, bypassCache).catch(() => []) : Promise.resolve([])
    ]);
    glEntriesBS = glEntriesAll.filter(e => e.incomeBalance === 'Balance Sheet');
  }

  // ── Cashflow Statement — Direct Method, from BC's own schedule ──────────────────
  // buildDirectCashflow (standalone function below, also used by the on-demand
  // /api/cashflow route for the page's own Year/Month filter) replaces the old ad hoc
  // bank-ledger-derived cashflow view (kept below as `cashflow.flows`/
  // `monthlyCollections`/etc. — Collections and Executive Overview still read those)
  // with the real statement BC itself defines via its cash flow account schedule (CF_SCHEDULE).
  // Exposed as its own key on the already-built `cashflow` object (declared above,
  // before glEntriesAll was available) — the Cashflow page reads `data.cashflow.directStatement`.
  cashflow.directStatement = bcAvail
    ? await buildDirectCashflow({ glEntriesAll, periodStart: CONFIG.FY_START, periodEnd: targetDate })
    : { rows: [], asOf: targetDate, periodStart: CONFIG.FY_START, check: null };

  // Account detail map: accountNo → { name, sub-category, type }
  const acctDetailMap = {};
  (glAccounts || []).forEach(r => {
    if (r.no) acctDetailMap[String(r.no).trim()] = {
      name: r.name            || '',
      sub:  r.accountSubCategory || '',
      type: r.accountType     || ''
    };
  });

  const G = k => bsRows
    .filter(x => inRange(String(x.accountNo), CONFIG.ranges[k]))
    .reduce((s, x) => s + num(x.balance), 0);
  const Gset = set => bsRows
    .filter(x => set.has(String(x.accountNo)))
    .reduce((s, x) => s + num(x.balance), 0);

  // Prefer the real SOFP-KFT schedule's account sets (matches BC's official Balance
  // Sheet report exactly); fall back to the hardcoded CONFIG.ranges if the schedule
  // couldn't be resolved this run. Current/Non-Current Liabilities prefer the schedule's
  // own BS_CURRENT_LIAB/BS_NONCURRENT_LIAB (F0054/F0036) directly — intersecting the
  // combined BS_LIAB (F0055, current+non-current together) with CONFIG.ranges.currentLiab/
  // nonCurrentLiab the way this used to work only made sense back when BS_LIAB was itself
  // just the current portion (the old M-BALANCE's Long Term Liabilities row was a dead
  // stub); doing that intersection against the new combined set instead drops most of the
  // real current-liability accounts (CONFIG.ranges.currentLiab doesn't cover SOFP-KFT's
  // full, non-contiguous current-liability account list).
  const clAcctSet  = BS_CURRENT_LIAB || (BS_LIAB ? new Set([...BS_LIAB].filter(a => inRange(a, CONFIG.ranges.currentLiab)))    : null);
  const nclAcctSet = BS_NONCURRENT_LIAB || (BS_LIAB ? new Set([...BS_LIAB].filter(a => inRange(a, CONFIG.ranges.nonCurrentLiab))) : null);
  const invAcctSet = BS_CURRENT ? new Set([...BS_CURRENT].filter(a => inRange(a, CONFIG.ranges.inventory))) : null;

  const ca  = BS_CURRENT ? Gset(BS_CURRENT) : G('currentAssets');
  const inv = invAcctSet ? Gset(invAcctSet) : G('inventory');
  const cl  = Math.abs(clAcctSet ? Gset(clAcctSet) : G('currentLiab'));
  const liab = Math.abs(BS_LIAB   ? Gset(BS_LIAB)   : G('totalLiabilities'));
  // Equity, unlike every other Balance Sheet section above, has no CONFIG.ranges fallback —
  // only ever shows the real M-BALANCE schedule's figure (0 if that schedule couldn't be
  // resolved this run), never the crude account-range approximation.
  const eq   = BS_EQUITY ? Math.abs(Gset(BS_EQUITY)) : 0;

  // Balance Sheet — sub-category-grouped account rows for each BS section.
  // Assets are positive (DR normal), liabilities and equity are negated (CR stored).
  // `accounts` on each row/section (the GL account numbers behind that figure) exists
  // purely so the frontend can ask the GL drilldown endpoint "show me the entries behind
  // this number" — same click-to-source-entries behavior as BC itself — without the
  // frontend needing to know anything about CoA subcategories or how a row was grouped.
  // `balanceMap` (accountNo → balance), when passed, replaces bsRows as the balance
  // source — used by the monthly trailing computation further below to produce the exact
  // same row shape from a past month-end's running balances, so the frontend can show a
  // Compare To column on the statement table by matching rows between two calls of this
  // same function (one against `bsRows` for today, one against a month's snapshot).
  const bsSectionRaw = (acctSet, negate = false, balanceMap = null) => {
    const subMap = {}, subMinAcct = {}, subAccts = {};
    const source = balanceMap
      ? Object.entries(balanceMap).map(([accountNo, balance]) => ({ accountNo, balance }))
      : bsRows;
    source.forEach(x => {
      const a = String(x.accountNo);
      if (!acctSet.has(a)) return;
      const detail = acctDetailMap[a] || {};
      const sub = detail.sub || detail.name || a;
      const bal = num(x.balance) * (negate ? -1 : 1);
      subMap[sub] = (subMap[sub] || 0) + bal;
      if (!subMinAcct[sub] || a < subMinAcct[sub]) subMinAcct[sub] = a;
      (subAccts[sub] || (subAccts[sub] = new Set())).add(a);
    });
    const rows = Object.entries(subMap)
      .filter(([, v]) => v !== 0)
      .sort(([a], [b]) => (subMinAcct[a] || '').localeCompare(subMinAcct[b] || ''))
      .map(([rawName, balance]) => ({
        name: rawName.replace(/^\d+\s*[-.\s]+/, '').trim(),
        balance: Math.round(balance),
        accounts: [...subAccts[rawName]].sort()
      }));
    const total = rows.reduce((s, x) => s + x.balance, 0);
    return { rows, total, accounts: [...acctSet].sort() };
  };

  // Same shape as bsSectionRaw, but one row per *schedule* row rather than one row per CoA
  // subcategory — see BS_EQUITY_ROWS' own comment above for why Equity specifically needs
  // this (Retained Earnings' accounts span the entire P&L range, which bsSectionRaw would
  // otherwise explode into 20+ individual revenue/expense line items).
  const bsSectionByRows = (equityRows, negate = false, balanceMap = null) => {
    const source = balanceMap
      ? Object.entries(balanceMap).map(([accountNo, balance]) => ({ accountNo, balance }))
      : bsRows;
    const rows = equityRows
      .map(r => ({
        name: r.label,
        balance: Math.round(source
          .filter(x => r.accounts.has(String(x.accountNo)))
          .reduce((s, x) => s + num(x.balance) * (negate ? -1 : 1), 0)),
        accounts: [...r.accounts].sort()
      }))
      .filter(r => r.balance !== 0);
    const total = rows.reduce((s, x) => s + x.balance, 0);
    const accounts = [...new Set(equityRows.flatMap(r => [...r.accounts]))].sort();
    return { rows, total, accounts };
  };

  const rangeSet = ([lo, hi]) => new Set(bsRows.map(x => String(x.accountNo)).filter(a => inRange(a, [lo, hi])));

  const nca = BS_FIXED ? Gset(BS_FIXED) : G('nonCurrentAssets');
  const ncLiab = Math.abs(nclAcctSet ? Gset(nclAcctSet) : G('nonCurrentLiab'));
  const totalAssets = nca + ca;

  const ncaSection = bsSectionRaw(BS_FIXED   || rangeSet(CONFIG.ranges.nonCurrentAssets));
  const caSection  = bsSectionRaw(BS_CURRENT || rangeSet(CONFIG.ranges.currentAssets));
  const clSection  = bsSectionRaw(clAcctSet  || rangeSet(CONFIG.ranges.currentLiab),    true);
  const nclSection = bsSectionRaw(nclAcctSet || rangeSet(CONFIG.ranges.nonCurrentLiab), true);
  // Same no-fallback rule as `eq` above — empty rather than rangeSet(...) when BS_EQUITY
  // is unresolved, so the detail page shows no rows rather than the range approximation's
  // account list. Grouped by the schedule's own 4 sub-rows (BS_EQUITY_ROWS) rather than
  // bsSectionRaw's per-CoA-subcategory grouping — see BS_EQUITY_ROWS' own comment.
  const eqSection  = BS_EQUITY_ROWS ? bsSectionByRows(BS_EQUITY_ROWS, true) : { rows: [], total: 0 };

  const balanceSheet = {
    asOf: targetDate,
    // Scalar KPIs (M ETB) kept for ratio cards
    nonCurrentAssets:   toM(nca),
    currentAssets:      toM(ca),
    inventory:          toM(inv),
    totalAssets:        toM(totalAssets),
    currentLiabilities: toM(cl),
    nonCurrentLiabilities: toM(ncLiab),
    totalLiabilities:   toM(liab),
    equity:             toM(eq),
    totalAssetsImplied: toM(liab + eq),
    ratios: {
      currentRatio:  cl ? +(ca / cl).toFixed(2) : null,
      quickRatio:    cl ? +((ca - inv) / cl).toFixed(2) : null,
      debtToEquity:  eq ? +(liab / eq).toFixed(2) : null
    },
    // Account-level sections for the Balance Sheet detail page. The *Accounts arrays
    // alongside each grand total (themselves plain numbers, read by GrandTotalRow) are
    // for the GL drilldown — "click this total to see every entry behind it", same as
    // each row/section already carries its own `accounts` array.
    sections: {
      nonCurrentAssets:      ncaSection,
      currentAssets:         caSection,
      totalAssets:           ncaSection.total + caSection.total,
      totalAssetsAccounts:   [...new Set([...ncaSection.accounts, ...caSection.accounts])].sort(),
      currentLiabilities:    clSection,
      nonCurrentLiabilities: nclSection,
      totalLiabilities:      clSection.total + nclSection.total,
      totalLiabilitiesAccounts: [...new Set([...clSection.accounts, ...nclSection.accounts])].sort(),
      equity:                eqSection,
      totalEquity:           eqSection.total,
      totalLiabEquity:       clSection.total + nclSection.total + eqSection.total
    }
  };

  // ── Balance Sheet — trailing 24 months, point-in-time ───────────────────────────────
  // Unlike P&L, Balance Sheet accounts are cumulative since inception, so a given month's
  // figure means "balance AS OF that month's end", not a sum of that month's own activity.
  // Walk every dated GL entry once (glEntriesBS, fetched above in both live and historical
  // mode specifically for this), keeping a running per-account cumulative balance, and
  // snapshot it at each of the last 24 month-end boundaries — this is what lets the Balance
  // Sheet page answer "July 2026" automatically straight from BC's own ledger, for any
  // month, instead of depending on whether a historical sync snapshot happens to exist for
  // that exact date. 24 rather than 12 specifically so a year-over-year comparison (e.g.
  // July 2026 vs July 2025) has its prior-year month available — both PeriodTree (now
  // showing as many quarters as the data actually spans, not a hardcoded 4) and
  // ComparePicker's own "explicit" dropdown reach every month in this array, so last
  // year's matching month is directly pickable as a Compare To target.
  const bsMonthly = [];
  if (glEntriesBS && glEntriesBS.length) {
    const bsTargetDt = new Date(targetDate);
    const monthsBS = Array.from({ length: 24 }, (_, i) => {
      const d = new Date(bsTargetDt.getFullYear(), bsTargetDt.getMonth() - (23 - i), 1);
      return {
        label: d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }),
        end:   new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59)
      };
    });
    const sortedEntries = [...glEntriesBS].sort((a, b) => new Date(a.postingDate) - new Date(b.postingDate));
    const running = {};
    const GsetRunning = set => [...set].reduce((s, a) => s + (running[a] || 0), 0);
    let idx = 0;
    monthsBS.forEach(m => {
      while (idx < sortedEntries.length && new Date(sortedEntries[idx].postingDate) <= m.end) {
        const e = sortedEntries[idx];
        const a = String(e.accountNo);
        running[a] = (running[a] || 0) + num(e.amount);
        idx++;
      }
      const mNca  = BS_FIXED   ? GsetRunning(BS_FIXED)   : 0;
      const mCa   = BS_CURRENT ? GsetRunning(BS_CURRENT) : 0;
      const mInv  = invAcctSet ? GsetRunning(invAcctSet) : 0;
      const mCl   = Math.abs(clAcctSet  ? GsetRunning(clAcctSet)  : 0);
      const mNcl  = Math.abs(nclAcctSet ? GsetRunning(nclAcctSet) : 0);
      const mLiab = Math.abs(BS_LIAB   ? GsetRunning(BS_LIAB)   : 0);
      const mEq   = BS_EQUITY  ? Math.abs(GsetRunning(BS_EQUITY)) : 0;
      // Same per-subcategory/per-equity-row breakdown as the live `sections` above (reusing
      // the same two grouping functions against `running` instead of `bsRows`), raw ETB —
      // lets the Balance Sheet Statement table add a Compare To column by matching rows
      // between this and the live sections by `name`, instead of only comparing the 7
      // section-level scalars the KPI cards already show.
      const sectionsRows = {
        nonCurrentAssets:      bsSectionRaw(BS_FIXED   || rangeSet(CONFIG.ranges.nonCurrentAssets), false, running).rows,
        currentAssets:         bsSectionRaw(BS_CURRENT || rangeSet(CONFIG.ranges.currentAssets),    false, running).rows,
        currentLiabilities:    bsSectionRaw(clAcctSet   || rangeSet(CONFIG.ranges.currentLiab),     true,  running).rows,
        nonCurrentLiabilities: bsSectionRaw(nclAcctSet  || rangeSet(CONFIG.ranges.nonCurrentLiab),  true,  running).rows,
        equity: BS_EQUITY_ROWS ? bsSectionByRows(BS_EQUITY_ROWS, true, running).rows : []
      };
      bsMonthly.push({
        label: m.label,
        // YYYY-MM-DD month-end — lets the frontend ask the GL drilldown endpoint for
        // entries "as of" this exact historical month instead of always today's date,
        // once a period filter picks a month other than the live/current one.
        asOf: m.end.toISOString().slice(0, 10),
        totalAssets:        toM(mNca + mCa),
        nonCurrentAssets:    toM(mNca),
        currentAssets:       toM(mCa),
        inventory:           toM(mInv),
        totalLiabilities:    toM(mLiab),
        currentLiabilities:  toM(mCl),
        nonCurrentLiabilities: toM(mNcl),
        equity:              toM(mEq),
        sectionsRows,
        ratios: {
          currentRatio: mCl ? +(mCa / mCl).toFixed(2) : null,
          quickRatio:   mCl ? +((mCa - mInv) / mCl).toFixed(2) : null,
          debtToEquity: mEq ? +(mLiab / mEq).toFixed(2) : null
        }
      });
    });
    console.log(`  Balance Sheet monthly: ${bsMonthly.length} months, ${sortedEntries.length} dated entries`);
  }
  balanceSheet.monthly = bsMonthly;

  // ── Tax (VAT / WHT / Corporate / Payroll) ───────────────────────────────────
  // Tax type accounts are resolved dynamically from KFT_Chart_Of_Accounts (subcategory
  // "326 - Tax payables"), not hardcoded, so a new tax account added in BC picks up here
  // automatically. Outstanding = current balance (same bsRows as the Balance Sheet);
  // monthly = net change per month from the same `actuals` used for the P&L — both are
  // credit-normal liability accounts, so negated to read positive when tax is owed/accrued.
  const { taxAccounts } = await getBcStatic();
  const TAX_LINES = (taxAccounts || [])
    .filter(a => a.no)
    .map(a => ({ account: String(a.no).trim(), description: (a.name || a.no).trim() }));

  const taxBalByAcct = {};
  bsRows.forEach(x => { const a = String(x.accountNo); taxBalByAcct[a] = (taxBalByAcct[a] || 0) + num(x.balance); });

  const taxMonthlyByAcct = {};
  TAX_LINES.forEach(l => { taxMonthlyByAcct[l.account] = Array(12).fill(0); });
  // Virtual-company split (globalDim1 on the GL actuals — HUB / ETH / blank) for the
  // "Total Tax By Virtual Company" breakdown, accumulated alongside the per-account
  // monthly totals above so it's a single pass over `actuals`. Kept both as a global
  // aggregate (taxMonthlyByVC) AND per-account (taxMonthlyByAcctVC) so the frontend can
  // show the VC split either across all tax types or scoped to one clicked type.
  const taxMonthlyByVC = {};
  const taxMonthlyByAcctVC = {};
  TAX_LINES.forEach(l => { taxMonthlyByAcctVC[l.account] = {}; });
  actuals.forEach(x => {
    const a = String(x.accountNo);
    if (!(a in taxMonthlyByAcct)) return;
    const mi = x.postingDate ? new Date(x.postingDate).getUTCMonth() : -1;
    if (mi < 0) return;
    taxMonthlyByAcct[a][mi] += num(x.amount);
    const vc = (x.globalDim1 || '').trim() || 'Unknown';
    if (!taxMonthlyByVC[vc]) taxMonthlyByVC[vc] = Array(12).fill(0);
    taxMonthlyByVC[vc][mi] += num(x.amount);
    if (!taxMonthlyByAcctVC[a][vc]) taxMonthlyByAcctVC[a][vc] = Array(12).fill(0);
    taxMonthlyByAcctVC[a][vc][mi] += num(x.amount);
  });

  const tax = {
    asOf: targetDate,
    labels,
    byType: TAX_LINES
      .map(l => ({
        type: l.description,
        outstanding: toM(-(taxBalByAcct[l.account] || 0)),
        monthly: { labels, data: labels.map((_, i) => toM(-taxMonthlyByAcct[l.account][i])) },
        byVirtualCompany: Object.entries(taxMonthlyByAcctVC[l.account] || {})
          .map(([vc, arr]) => ({
            vc,
            monthly: { labels, data: labels.map((_, i) => toM(-arr[i])) },
            total: toM(-arr.reduce((s, v) => s + v, 0))
          }))
          .sort((a, b) => Math.abs(b.total) - Math.abs(a.total))
      }))
      .sort((a, b) => Math.abs(b.outstanding) - Math.abs(a.outstanding)),
    totalOutstanding: toM(-TAX_LINES.reduce((s, l) => s + (taxBalByAcct[l.account] || 0), 0)),
    monthlyTotal: {
      labels,
      data: labels.map((_, i) => toM(-TAX_LINES.reduce((s, l) => s + taxMonthlyByAcct[l.account][i], 0)))
    },
    byVirtualCompany: Object.entries(taxMonthlyByVC)
      .map(([vc, arr]) => ({
        vc,
        monthly: { labels, data: labels.map((_, i) => toM(-arr[i])) },
        total: toM(-arr.reduce((s, v) => s + v, 0))
      }))
      .sort((a, b) => Math.abs(b.total) - Math.abs(a.total))
  };

  // Margins use the M-MGT-RPT schedule-resolved P&L (mgtRevA/mgtGpA/mgtEbA/mgtNetA — same
  // figures behind the Revenue/Gross Profit/EBITDA cards further down this page and the
  // `management` YTD rows above), NOT the crude revA/gpA/ebA/netA CoA-range sums. Those
  // crude ranges sweep non-operating accounts (e.g. 5105 Grant & Program Income) into
  // "Revenue" that the schedule's own Total Revenue formula excludes, which was inflating
  // Gross Margin from ~53% to a misleading ~82%.
  const reports = {
    ratios: [
      { label: 'Gross Margin',  value: pct(mgtGpA, mgtRevA),  trend: 0 },
      { label: 'EBITDA Margin', value: pct(mgtEbA, mgtRevA),  trend: 0 },
      { label: 'Net Margin',    value: pct(mgtNetA, mgtRevA), trend: 0 },
      { label: 'Current Ratio', value: rat(ca, cl),     trend: 0 },
      { label: 'Quick Ratio',   value: rat(ca - inv, cl), trend: 0 },
      { label: 'Debt / Equity', value: rat(liab, eq),   trend: 0 }
    ],
    pl: plBridge,
    management: [
      { metric: 'Total Revenue',   month: mRev(curM),      last: prvM !== null ? mRev(prvM)      : null, ytd: toM(mgtRevA),     vsBudget: mgtRevB      ? +((mgtRevA     - mgtRevB)      / mgtRevB      * 100).toFixed(1) : null },
      { metric: 'Cost of Sales',   month: mCos(curM),      last: prvM !== null ? mCos(prvM)      : null, ytd: toM(mgtCosA),     vsBudget: mgtCosB      ? +((mgtCosA     - mgtCosB)      / mgtCosB      * 100).toFixed(1) : null },
      { metric: 'Gross Profit',    month: mGP(curM),       last: prvM !== null ? mGP(prvM)       : null, ytd: toM(mgtGpA),      vsBudget: mgtGpB       ? +((mgtGpA      - mgtGpB)       / mgtGpB       * 100).toFixed(1) : null },
      { metric: 'Gross Margin %',  month: mGPMgn(curM),    last: prvM !== null ? mGPMgn(prvM)    : null, ytd: ytdGPMgn,         vsBudget: null,  isPercent: true },
      { metric: 'Total OPEX',      month: mOpex(curM),     last: prvM !== null ? mOpex(prvM)     : null, ytd: toM(mgtTotOpexA), vsBudget: mgtTotOpexB  ? +((mgtTotOpexA - mgtTotOpexB)  / mgtTotOpexB  * 100).toFixed(1) : null },
      { metric: 'EBITDA',          month: mEB(curM),       last: prvM !== null ? mEB(prvM)       : null, ytd: toM(mgtEbA),      vsBudget: mgtEbB       ? +((mgtEbA      - mgtEbB)       / mgtEbB       * 100).toFixed(1) : null },
      { metric: 'EBITDA Margin %', month: mEBMgn(curM),    last: prvM !== null ? mEBMgn(prvM)    : null, ytd: ytdEBMgn,         vsBudget: null,  isPercent: true },
      { metric: 'Net Profit',      month: mNet(curM),      last: prvM !== null ? mNet(prvM)      : null, ytd: toM(mgtNetA),     vsBudget: mgtNetB      ? +((mgtNetA     - mgtNetB)      / mgtNetB      * 100).toFixed(1) : null },
    ]
  };

  // FS-IFRS 18's own margin ratios — Financial Performance 2 must NOT reuse
  // reports.ratios above unchanged: those margins are computed from the M-MGT-RPT-
  // scoped figures. Current/Quick/Debt-Equity are balance-sheet ratios, schedule-
  // independent — reused as-is. Net Margin subtracts Depreciation again here because
  // `eb18` (lineVal('EBITDA')) is now the true, Depreciation-excluded EBITDA (see
  // budgetActualIfrs18.depreciation18's own comment) — BC's own Net Profit formula is
  // EBITDA − Depreciation − Financial Costs (row 50000 = 40000−9299−9598), not just
  // EBITDA − Financial Costs.
  if (budgetActualIfrs18) {
    const lineVal = n => budgetActualIfrs18.lines.find(l => l.name === n)?.actual || 0;
    const rev18 = lineVal('Revenue'), gp18 = lineVal('Gross Profit'), eb18 = lineVal('EBITDA');
    const net18 = eb18 - (budgetActualIfrs18.depreciation18 || 0) - lineVal('Financial Costs');
    budgetActualIfrs18.ratios = [
      { label: 'Gross Margin',  value: pct(gp18, rev18),  trend: 0 },
      { label: 'EBITDA Margin', value: pct(eb18, rev18),  trend: 0 },
      { label: 'Net Margin',    value: pct(net18, rev18), trend: 0 },
      { label: 'Current Ratio', value: rat(ca, cl),       trend: 0 },
      { label: 'Quick Ratio',   value: rat(ca - inv, cl), trend: 0 },
      { label: 'Debt / Equity', value: rat(liab, eq),     trend: 0 }
    ];
  }

  let [employees, headcountRows, rawDimVals, empHist] = await Promise.all([
    bcAvail ? cachedBc('GetEmployee', undefined, bypassCache).catch(() => [])                                           : Promise.resolve([]),
    bcAvail ? cachedBc('KFT_Employee_Headcount', undefined, bypassCache).catch(() => [])                                : Promise.resolve([]),
    bcAvail ? cachedBc('KFT_Dimension_Values', '?$orderby=dimensionCode,code', bypassCache).catch(() => []) : Promise.resolve([]),
    bcAvail ? cachedBc('KFT_Employment_History', undefined, bypassCache).catch(() => [])                                : Promise.resolve([])
  ]);

  // Known vendors/companies with a BC-side data error putting them under a plain
  // KFT-format employee/consultant ID instead of the proper KFTV vendor-ID convention.
  // KFT0967 ("Cabinet D'Expertise") is the same vendor already excluded under KFTV431/
  // KFTV729 below — it even has a full Employee master record (GetEmployee), so no
  // automatic check (KFTV prefix, headcount presence) catches it. Scrubbed at the source
  // so it's excluded from headcount, payroll, and every downstream figure, not just one path.
  const KNOWN_VENDOR_IDS = new Set(['KFT0967']);
  employees = employees.filter(e => !KNOWN_VENDOR_IDS.has(e.no));
  empHist   = empHist.filter(e => !KNOWN_VENDOR_IDS.has(e.employeeNo));

  // GetEmployee returns one row per job-title MOVEMENT event (promotion/transfer), not one
  // row per employee — every core field (status, department, gender, employmentDate, ...)
  // is identical across an employee's rows, only the movement* fields and AuxiliaryIndex5
  // (that movement's own sequence number) differ. 1,707 unique employee numbers currently
  // span 2,350 rows here. Anything that iterates `employees` without deduplicating first
  // double/triple-counts whoever has a recorded movement — this is what inflated past
  // months in headcountEvolution's reconstruction below (e.g. a historical month showing
  // MORE headcount than the live "now" count, which should be structurally impossible).
  // Keep the highest AuxiliaryIndex5 (most recent movement) per employee number.
  {
    const latestByNo = new Map();
    employees.forEach(e => {
      const prev = latestByNo.get(e.no);
      if (!prev || num(e.AuxiliaryIndex5) >= num(prev.AuxiliaryIndex5)) latestByNo.set(e.no, e);
    });
    employees = [...latestByNo.values()];
  }

  // KFT_Employee_Headcount now exposes an explicit 'employeeNo' column (Employee."No.").
  // When BC returns the explicit column, AuxiliaryIndex1 (the legacy system-column alias
  // for the root dataitem's primary key) may no longer be populated. Backfill it so all
  // downstream references to r.AuxiliaryIndex1 continue to work without any other changes.
  headcountRows.forEach(r => { if (!r.AuxiliaryIndex1 && r.employeeNo) r.AuxiliaryIndex1 = r.employeeNo; });

  // Manual department/section overrides (dashboard-only — never written back to BC).
  // Patched onto the raw headcount row before any dept/BU aggregation runs below, so
  // every downstream view (headcount charts, cost by BU, HR Page Review, CSV export)
  // picks up the reassignment automatically without needing its own override logic.
  const deptOverrides = {};
  db.prepare('SELECT employee_no, section_code FROM department_overrides').all()
    .forEach(r => { deptOverrides[r.employee_no] = r.section_code; });
  headcountRows.forEach(r => {
    if (deptOverrides[r.AuxiliaryIndex1]) r.businessUnitDept = deptOverrides[r.AuxiliaryIndex1];
  });

  // Manual Budget Source (Corporate/KIFIYA vs Programme/SAFEE) overrides — same
  // dashboard-only philosophy as deptOverrides above, but applied much further down
  // (see the two "budgetSourceOverrides" uses below): Budget Source isn't a field on the
  // headcount row at all, it's decided per payroll row by which BC payroll book it came
  // from, so this map is only consulted once payroll rows exist to relabel.
  const budgetSourceOverrides = {};
  db.prepare('SELECT employee_no, budget_source FROM budget_source_overrides').all()
    .forEach(r => { budgetSourceOverrides[r.employee_no] = r.budget_source; });

  // Per-voucher currency corrections (see db.js's payroll_currency_corrections) — keyed by
  // voucher number, consulted in the payroll currency-conversion logic further down
  // (both the Direct Pay and Consultant Payroll blocks) to override a specific voucher's
  // wrong CurrencyCode tag without waiting on a Business Central fix that may never touch
  // that original voucher record.
  const currencyCorrections = {};
  db.prepare('SELECT voucher_no, correct_currency FROM payroll_currency_corrections').all()
    .forEach(r => { currencyCorrections[r.voucher_no] = r.correct_currency; });

  // Persist every employee's job title (KFT_Employee_Headcount now covers Active and
  // Inactive/Terminated/New — its BC-side active-only filter was removed). A minority of
  // inactive rows still have a blank jobTitle in BC itself; this cache preserves whatever
  // title we've ever seen for someone so it survives even if BC's own field later goes
  // blank, via historicalJobTitleByNo built from this table further below.
  if (headcountRows.length > 0) {
    _jobTitleUpsertMany(
      headcountRows
        .filter(r => r.AuxiliaryIndex1 && r.jobTitle && r.jobTitle.trim())
        .map(r => [r.AuxiliaryIndex1, r.jobTitle.trim()])
    );
  }
  const historicalJobTitleByNo = {};
  db.prepare('SELECT employee_no, job_title FROM employee_job_titles').all()
    .forEach(r => { historicalJobTitleByNo[r.employee_no] = r.job_title; });

  // Dimension names flat map — include blocked values so employees assigned to
  // blocked sections still get a human-readable name
  let dimensionNames = {};
  rawDimVals.forEach(d => { if (d.code && d.name) dimensionNames[d.code] = d.name; });

  // ── Dimension hierarchy: auto-detect Global Dim 2 and parse parent→section ──
  // Employees are assigned to "section" codes (Standard, higher indentation).
  // Parent "department/BU" rows are Heading/Begin-Total at lower indentation.
  const empSectionCodes = new Set(headcountRows.map(r => r.businessUnitDept).filter(Boolean));
  const dimCodeScore = {};
  rawDimVals.forEach(d => {
    if (d.dimensionCode && empSectionCodes.has(d.code))
      dimCodeScore[d.dimensionCode] = (dimCodeScore[d.dimensionCode] || 0) + 1;
  });
  const gd2DimCode = Object.entries(dimCodeScore).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  console.log(`  HR dim: ${rawDimVals.length} dim values, ${empSectionCodes.size} section codes, gd2DimCode=${gd2DimCode}`);

  // sectionCode → parent deptCode; deptNames for those parent codes
  // The OData call uses $orderby=dimensionCode,code so within each dimension the
  // entries are sorted by code. BC convention: parent Begin-Total codes (e.g. BUS-000)
  // always sort before their child sections (BUS-001, BUS-002…), so a sequential scan
  // correctly pairs parents with sections.
  const sectionToDept = {}, deptDisplayNames = {};
  if (gd2DimCode) {
    const gd2Dims = rawDimVals.filter(d => d.dimensionCode === gd2DimCode);

    // Diagnostic: log the first few entries to verify type values from BC
    console.log(`  HR dim: gd2 has ${gd2Dims.length} entries. First 8:`);
    gd2Dims.slice(0, 8).forEach(d =>
      console.log(`    code=${d.code} type="${d.dimensionValueType}" ind=${d.indentation} blocked=${d.blocked} inEmpSet=${empSectionCodes.has(d.code)}`)
    );

    // ONLY Begin-Total entries are parent departments (the 7 BUs the user wants).
    // Heading, Standard, and any other types are sections mapped to their Begin-Total parent.
    const parentByCode = {};
    gd2Dims.forEach(d => {
      const t = (d.dimensionValueType || '').replace(/[^a-z]/gi, '').toLowerCase();
      if (t === 'begintotal' && d.code && d.name) {
        parentByCode[d.code] = d.name;
        deptDisplayNames[d.code] = d.name;
      }
    });
    const parentCodes = Object.keys(parentByCode).sort();

    // Sequential pass — curDept advances only on Begin-Total.
    // Heading, Standard, and blank types are all sections under the current Begin-Total.
    let curDept = null;
    gd2Dims.forEach(d => {
      const t = (d.dimensionValueType || '').replace(/[^a-z]/gi, '').toLowerCase();
      if (t === 'begintotal') {
        curDept = d.code;
      } else if (t !== 'endtotal' && d.code) {
        // Heading (e.g. "Tech-IFS"), Standard, or blank → section under current Begin-Total
        const target = curDept || parentCodes.filter(p => p <= d.code).reverse()[0] || null;
        if (target) sectionToDept[d.code] = target;
        else console.warn(`  HR dim: no Begin-Total parent for ${d.code} (${d.name})`);
      }
    });

    console.log(`  HR dim: ${Object.keys(sectionToDept).length} sections mapped to ${Object.keys(deptDisplayNames).length} parent depts`);
    console.log(`  HR dim: sectionToDept = ${JSON.stringify(sectionToDept)}`);
  }

  // Helper: gender bucket — unknown/blank treated as Female
  const addGender = (map, key, g) => {
    if (!map[key]) map[key] = { male: 0, female: 0 };
    if (g === 'Male') map[key].male++; else map[key].female++;
  };

  // BC's Employee_Location field is free-text (office/branch names like "ADDIS
  // ABABA-FIELD-AU", "BAHIR DAR, AMHARA") — normalize down to the broad region an
  // HR summary cares about. Falls back to null (excluded from hr.byLocation)
  // rather than guessing when nothing matches.
  const REGION_KEYWORDS = [
    ['Addis Ababa',  /ADDIS ABABA/],
    ['Amhara',       /AMHARA|BAHIR ?DAR|GONDER|GOJJAM|GOJAM|WOLLO|SHOWA|MENZ|DAWENT/],
    ['Tigray',       /TIGRAY|MEKELE|SHIRE|AXUM|ADIGRAT|ADWA|HINTALO|RAYA/],
    ['Oromia',       /OROMIA|ADAMA|JIMMA|HARAR|BALE|NEKEMET|AMBO|WOLISSO|GELEMSO|SEBETA|ELUBABUR|GINCHISE/],
    ['SNNP',         /SNNP|WOLAITA|ARBA ?MINCH|HOSAANA|BONGA|GAMBELA/],
    ['Sidama',       /SIDAMA|HAWASSA|ALETAWONDO|DILLA/],
    ['Somali',       /SOMALI|JIGJIGA/],
    ['Diredawa',     /DIRE ?DAWA|CHIRO/],
    ['South Africa', /SOUTH AFRICA/],
    ['Kenya',        /KENYA/],
    ['Pakistan',     /PAKISTAN/],
  ];
  const normalizeRegion = (raw) => {
    const t = (raw || '').trim().toUpperCase();
    if (!t) return null;
    const hit = REGION_KEYWORDS.find(([, re]) => re.test(t));
    return hit ? hit[0] : 'Other';
  };

  // Country rollup on top of the region buckets above — every Ethiopian region
  // collapses to 'Ethiopia', foreign regions are already country names.
  const REGION_TO_COUNTRY = {
    'Addis Ababa': 'Ethiopia', 'Amhara': 'Ethiopia', 'Tigray': 'Ethiopia', 'Oromia': 'Ethiopia',
    'SNNP': 'Ethiopia', 'Sidama': 'Ethiopia', 'Somali': 'Ethiopia', 'Diredawa': 'Ethiopia',
    'South Africa': 'South Africa', 'Kenya': 'Kenya', 'Pakistan': 'Pakistan',
  };
  const normalizeCountry = (raw) => {
    const region = normalizeRegion(raw);
    if (!region) return null;
    return REGION_TO_COUNTRY[region] || 'Other';
  };

  // 'New' employees (recently onboarded, not yet transitioned to 'Active' in BC) count
  // as current headcount everywhere 'Active' does — same treatment, just a different
  // BC-side status label for someone who is genuinely on staff right now. BUT only once
  // their record is actually filled in: a 'New' row still missing gender, job title,
  // business unit, virtual company, or contract type is mid-onboarding data entry in BC
  // and would otherwise show up as an unlabeled/'Unknown' blip in every breakdown, so it's
  // excluded from headcount until those fields are populated. 'Active' people are never
  // held to this — a gap on an already-active record is a separate data-quality issue,
  // not a reason to drop them from headcount.
  const hasCompleteDetails = (row) => {
    const gender = ['Male', 'Female'].includes((row.gender || '').trim());
    const notBlankOrUnknown = (v) => !!(v || '').toString().trim() && (v || '').toString().trim() !== 'Unknown';
    return gender
      && notBlankOrUnknown(row.jobTitle)
      && notBlankOrUnknown(row.businessUnitDept)
      && notBlankOrUnknown(row.virtualCompany)
      && notBlankOrUnknown(row.employeeType);
  };
  const completeEmpNoSet = new Set(
    headcountRows.filter(r => r.AuxiliaryIndex1 && hasCompleteDetails(r)).map(r => r.AuxiliaryIndex1)
  );
  const isActiveStatus = (status, empNo) =>
    status === 'Active' || (status === 'New' && completeEmpNoSet.has(empNo));

  const hrByStatus = {}, hrByType = {}, hrByGender = {};

  if (IS_HISTORICAL) {
    const currentActiveNos = new Set();
    employees.forEach(e => {
      if (!isActiveStatus(e.employeeStatus, e.no)) return;
      const hired = String(e.employmentDate || '').slice(0, 10);
      if (!hired || hired > targetDate) return;
      currentActiveNos.add(e.no);
      hrByStatus.Active = (hrByStatus.Active || 0) + 1;
      const g = e.gender === 'Male' ? 'Male' : 'Female';
      hrByGender[g] = (hrByGender[g] || 0) + 1;
      addGender(hrByType, e.employeeType || 'Unknown', g);
    });
    const NULL_DATE = '0001-01-01';
    const addedBack = new Set();
    empHist.forEach(e => {
      if (currentActiveNos.has(e.employeeNo)) return;
      const hired     = String(e.dateHired     || '').slice(0, 10);
      const separated = String(e.dateSeparated || '').slice(0, 10);
      if (separated !== NULL_DATE && separated !== '' && separated > targetDate && hired <= targetDate)
        addedBack.add(e.employeeNo);
    });
    hrByStatus.Active = (hrByStatus.Active || 0) + addedBack.size;
  } else {
    employees.forEach(e => {
      const s = e.employeeStatus || 'Unknown';
      hrByStatus[s] = (hrByStatus[s] || 0) + 1;
      if (isActiveStatus(s, e.no)) {
        const g = e.gender === 'Male' ? 'Male' : 'Female';
        hrByGender[g] = (hrByGender[g] || 0) + 1;
        addGender(hrByType, e.employeeType || 'Unknown', g);
      }
    });
  }

  // ── Dept hierarchy from headcount rows ──────────────────────────────────────
  // Groups: top-level dept → sections → individual employees
  const hrByVirtualCo = {};
  const deptHierMap = {};

  headcountRows.forEach(r => {
    if (r.employeeStatus && !isActiveStatus(r.employeeStatus, r.AuxiliaryIndex1)) return;
    const sectionCode = r.businessUnitDept || 'Unknown';
    const deptCode    = sectionToDept[sectionCode] || sectionCode;
    const deptName    = deptDisplayNames[deptCode] || dimensionNames[deptCode] || deptCode;
    const sectionName = dimensionNames[sectionCode] || sectionCode;
    const g = r.gender === 'Male' ? 'Male' : 'Female';

    if (!deptHierMap[deptCode])
      deptHierMap[deptCode] = { deptCode, deptName, male: 0, female: 0, sections: {} };
    const dept = deptHierMap[deptCode];
    if (g === 'Male') dept.male++; else dept.female++;

    if (!dept.sections[sectionCode])
      dept.sections[sectionCode] = { sectionCode, sectionName, male: 0, female: 0, employees: [] };
    const sec = dept.sections[sectionCode];
    if (g === 'Male') sec.male++; else sec.female++;
    sec.employees.push({
      employeeNo:     r.AuxiliaryIndex1 || '',
      name:           r.fullName      || '',
      gender:         ['Male', 'Female'].includes((r.gender || '').trim()) ? r.gender.trim() : '',
      jobTitle:       r.jobTitle      || '',
      employeeType:   r.employeeType  || '',
      virtualCompany: r.virtualCompany || '',
      sectionCode,
      sectionName,
      region:         normalizeRegion(r.Employee_Location),
      country:        normalizeCountry(r.Employee_Location),
      isHQ:           (r.Employee_Location || '').trim().toUpperCase().includes('HQ')
    });

    const vc = r.virtualCompany || 'Unknown';
    hrByVirtualCo[vc] = (hrByVirtualCo[vc] || 0) + 1;
  });

  const byDeptHierarchy = Object.values(deptHierMap)
    .map(d => ({
      deptCode: d.deptCode,
      deptName: d.deptName,
      male:     d.male,
      female:   d.female,
      count:    d.male + d.female,
      sections: Object.values(d.sections)
        .map(s => ({ ...s, count: s.male + s.female,
          employees: s.employees.sort((a, b) => a.name.localeCompare(b.name)) }))
        .sort((a, b) => b.count - a.count)
    }))
    .sort((a, b) => b.count - a.count);

  const byDept = byDeptHierarchy.map(d => ({
    dept: d.deptCode, male: d.male, female: d.female, count: d.count
  }));

  // Headcount by region (from BC's Employee_Location field, active only) — rows with
  // no location set or that don't match a known region are excluded rather than
  // dumped into a misleading "Unknown" bucket.
  const hrByLocation = {};
  const hrByCountry  = {};
  let hqCount = 0, fieldCount = 0;
  headcountRows.forEach(r => {
    if (r.employeeStatus && !isActiveStatus(r.employeeStatus, r.AuxiliaryIndex1)) return;
    const rawLoc = (r.Employee_Location || '').trim();
    const region = normalizeRegion(rawLoc);
    if (!region) return;
    hrByLocation[region] = (hrByLocation[region] || 0) + 1;
    const country = REGION_TO_COUNTRY[region] || 'Other';
    hrByCountry[country] = (hrByCountry[country] || 0) + 1;
    if (rawLoc.toUpperCase().includes('HQ')) hqCount++; else fieldCount++;
  });
  const byLocation = Object.entries(hrByLocation)
    .map(([region, count]) => ({ region, count }))
    .sort((a, b) => b.count - a.count);
  const byCountry = Object.entries(hrByCountry)
    .map(([country, count]) => ({ country, count }))
    .sort((a, b) => b.count - a.count);
  const hqFieldSplit = { hq: hqCount, field: fieldCount };

  // Gender breakdown by job title — all titles, no cap
  const hrByJobTitle = {};
  headcountRows.forEach(r => {
    if (r.employeeStatus && !isActiveStatus(r.employeeStatus, r.AuxiliaryIndex1)) return;
    const job = (r.jobTitle || '').trim() || 'Unknown';
    addGender(hrByJobTitle, job, r.gender === 'Male' ? 'Male' : 'Female');
  });
  const byJobTitle = Object.entries(hrByJobTitle)
    .map(([jobTitle, v]) => ({ jobTitle, male: v.male, female: v.female, count: v.male + v.female }))
    .sort((a, b) => b.count - a.count);

  // Employee seniority list (active, oldest hire date first)
  const NULL_DATE_STR = '0001-01-01';
  const seniorityList = headcountRows
    .filter(r => (!r.employeeStatus || isActiveStatus(r.employeeStatus, r.AuxiliaryIndex1)) && r.employmentDate && String(r.employmentDate).slice(0, 10) > NULL_DATE_STR)
    .map(r => ({
      employeeNo: r.AuxiliaryIndex1 || '',
      name:   r.fullName || '',
      hired:  String(r.employmentDate).slice(0, 10),
      title:  r.jobTitle || '',
      type:   r.employeeType || '',
      gender: ['Male', 'Female'].includes((r.gender || '').trim()) ? r.gender.trim() : '',
      vc:     r.virtualCompany || ''
    }))
    .sort((a, b) => a.hired.localeCompare(b.hired));

  // ── Active Contract Type per BU matrix ──────────────────────────────────────
  const deptByTypeMap = {};
  headcountRows.forEach(r => {
    if (r.employeeStatus && !isActiveStatus(r.employeeStatus, r.AuxiliaryIndex1)) return;
    const sc      = r.businessUnitDept || 'Unknown';
    const dc      = sectionToDept[sc] || sc;
    const dn      = deptDisplayNames[dc] || dimensionNames[dc] || dc;
    const empType = r.employeeType || 'Unknown';
    if (!deptByTypeMap[dc]) deptByTypeMap[dc] = { deptCode: dc, deptName: dn, types: {} };
    deptByTypeMap[dc].types[empType] = (deptByTypeMap[dc].types[empType] || 0) + 1;
  });
  const allContractTypes = [...new Set(headcountRows.map(r => r.employeeType || 'Unknown'))].sort();
  const byDeptByType = Object.values(deptByTypeMap)
    .sort((a, b) => Object.values(b.types).reduce((s, v) => s + v, 0) - Object.values(a.types).reduce((s, v) => s + v, 0));

  // ── Contract Status per BU matrix ───────────────────────────────────────────
  const deptByStatusMap = {};
  const ensureDSEntry = (dc, dn) => {
    if (!deptByStatusMap[dc]) deptByStatusMap[dc] = { deptCode: dc, deptName: dn, Active: 0, Inactive: 0 };
  };
  headcountRows.forEach(r => {
    if (r.employeeStatus && !isActiveStatus(r.employeeStatus, r.AuxiliaryIndex1)) return;
    const sc = r.businessUnitDept || 'Unknown';
    const dc = sectionToDept[sc] || sc;
    const dn = deptDisplayNames[dc] || dimensionNames[dc] || dc;
    ensureDSEntry(dc, dn); deptByStatusMap[dc].Active++;
  });
  empHist.forEach(e => {
    const sc = e.dimension2 || 'Unknown';
    const dc = sectionToDept[sc] || sc;
    const dn = deptDisplayNames[dc] || dimensionNames[dc] || dc;
    ensureDSEntry(dc, dn); deptByStatusMap[dc].Inactive++;
  });
  const byDeptByStatus = Object.values(deptByStatusMap)
    .sort((a, b) => (b.Active + b.Inactive) - (a.Active + a.Inactive));

  // ── Monthly headcount evolution (last 12 months) ────────────────────────────
  const targetDt   = new Date(targetDate);
  const months12   = Array.from({ length: 12 }, (_, i) => {
    const d = new Date(targetDt.getFullYear(), targetDt.getMonth() - (11 - i), 1);
    return {
      label: d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }),
      start: new Date(d.getFullYear(), d.getMonth(), 1),
      end:   new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59)
    };
  });
  const NULL_EPOCH = new Date('0001-01-01').getTime();

  // Build a set of active employee nos to avoid double-counting with empHist
  const activeNosSet = new Set(
    employees.filter(e => isActiveStatus(e.employeeStatus, e.no)).map(e => e.no).filter(Boolean)
  );

  // employeeNo → employeeStatus (Active/Inactive/Terminated/New), sourced from GetEmployee.
  // (KFT_Employee_Headcount also carries its own employeeStatus field now, used directly
  // wherever headcountRows is tallied below.) Used to keep payroll-derived headcount counts
  // (e.g. Individual Consultants, who aren't in KFT_Employee_Headcount) limited to currently
  // -active people instead of "anyone who ever had a payroll transaction."
  const empStatusByNo = {};
  employees.forEach(e => { if (e.no) empStatusByNo[e.no] = e.employeeStatus || 'Unknown'; });

  // virtualCompany / parent-BU for currently active employees, sourced from the employee
  // table (KFT_Employee_Headcount, keyed by AuxiliaryIndex1). Used only for the `employees`
  // loop below (which is already active-only) — KFT_Employment_History carries its own
  // dimension1 (VC) / dimension2 (BU) directly, so departed employees don't need this map.
  // employeeNo → employeeType, from the FULL (unfiltered) headcountRows — covers
  // Inactive/Terminated people too now that KFT_Employee_Headcount's active-only filter
  // was removed. Used as a fallback for empHist-sourced historical entries below, which
  // otherwise have no type at all (KFT_Employment_History's "classification" field is a
  // payroll-source distinction, not Permanent/Contract/etc) and were undercounting
  // hr.headcountEvolution[].byType relative to the bucket's real total count.
  const typeByEmpNo = {};
  // employeeNo → Agent (boolean), from KFT_Employee_Headcount's explicit 'Agent' column.
  // "Turnover Rate w/o Agents" excludes whoever this flags, not employeeType — Agents
  // aren't the same population as Individual Consultants. Same full (all-statuses)
  // coverage as typeByEmpNo above, so it's usable as a historical-bucket fallback too.
  const agentByEmpNo = {};
  headcountRows.forEach(r => {
    if (r.AuxiliaryIndex1 && r.employeeType) typeByEmpNo[r.AuxiliaryIndex1] = r.employeeType;
    if (r.AuxiliaryIndex1) agentByEmpNo[r.AuxiliaryIndex1] = !!r.Agent;
  });

  const vcByEmpNo = {};
  const buByEmpNo = {};
  headcountRows.forEach(r => {
    if (!r.AuxiliaryIndex1) return;
    vcByEmpNo[r.AuxiliaryIndex1] = r.virtualCompany || 'Unknown';
    const sc = r.businessUnitDept || 'Unknown';
    buByEmpNo[r.AuxiliaryIndex1] = sectionToDept[sc] || sc;
  });

  // Gender by employeeNo from the FULL GetEmployee result (not just the Active-filtered
  // subset already used elsewhere) — GetEmployee actually returns every status (Active,
  // Inactive, Terminated, New), so this covers departed employees too, unlike
  // KFT_Employment_History which has no gender field of its own at all.
  const genderByEmpNo = {};
  employees.forEach(e => { if (e.no) genderByEmpNo[e.no] = e.gender; });

  // Clean, trusted gender: BC occasionally has stray whitespace instead of a real value
  // (blank/whitespace should never silently become its own bucket).
  const cleanGender = g => { const t = (g || '').trim(); return (t === 'Male' || t === 'Female') ? t : null; };

  const bumpBU = (byBU, buCode, vc, g, type) => {
    if (!buCode || buCode === 'Unknown') return;
    if (!byBU[buCode]) byBU[buCode] = { count: 0, eth: 0, hub: 0, male: 0, female: 0, byType: {} };
    const b = byBU[buCode];
    b.count++;
    if (vc === 'ETH') b.eth++; else if (vc === 'HUB') b.hub++;
    if (g === 'Male') b.male++; else if (g === 'Female') b.female++;
    if (type && type !== 'Unknown') {
      if (!b.byType[type]) b.byType[type] = { male: 0, female: 0 };
      if (g === 'Male') b.byType[type].male++; else if (g === 'Female') b.byType[type].female++;
    }
  };
  const bumpGenderMap = (map, key, g) => {
    if (!key || key === 'Unknown') return;
    if (!map[key]) map[key] = { male: 0, female: 0 };
    if (g === 'Male') map[key].male++; else if (g === 'Female') map[key].female++;
  };

  const headcountEvolution = months12.map((m, i) => {
    // Last bucket = the current month: tally directly from headcountRows (the employee
    // table), the same source and same values already shown when no month filter is applied.
    if (i === months12.length - 1) {
      let male = 0, female = 0, eth = 0, hub = 0, agents = 0;
      const byBU = {}, byType = {}, byJobTitle = {};
      // roster — one tagged entry per counted employee this month, used by the frontend to
      // recompute a BU/Type/VC-filtered average headcount for turnover (the byBU/byType maps
      // above only support one dimension at a time, not an arbitrary AND of several).
      const roster = [];
      headcountRows.forEach(r => {
        if (r.employeeStatus && !isActiveStatus(r.employeeStatus, r.AuxiliaryIndex1)) return;
        const g = cleanGender(r.gender);
        if (g === 'Male') male++; else if (g === 'Female') female++;
        if (r.virtualCompany === 'ETH') eth++; else if (r.virtualCompany === 'HUB') hub++;
        const isAgent = !!r.Agent;
        if (isAgent) agents++;
        const sc = r.businessUnitDept || 'Unknown';
        const buCode = sectionToDept[sc] || sc;
        bumpBU(byBU, buCode, r.virtualCompany, g, r.employeeType);
        bumpGenderMap(byType, r.employeeType, g);
        bumpGenderMap(byJobTitle, r.jobTitle, g);
        roster.push({ no: r.AuxiliaryIndex1, buCode, type: r.employeeType || 'Unknown', vc: r.virtualCompany || 'Unknown', isAgent });
      });
      return { label: m.label, count: activeNosSet.size, male, female, eth, hub, agents, byBU, byType, byJobTitle, roster };
    }

    let count = 0, male = 0, female = 0, eth = 0, hub = 0, agents = 0;
    const byBU = {}, byType = {};
    const roster = [];
    // No byJobTitle for past months — GetEmployee carries no job-title field at all
    // (only headcountRows/KFT_Employee_Headcount does, which is current-only), so there's
    // no historical source to fall back to, not even a partial/best-effort one.
    employees.forEach(e => {
      if (!isActiveStatus(e.employeeStatus, e.no)) return;
      const hired = e.employmentDate ? new Date(e.employmentDate) : null;
      if (!(hired && hired <= m.end)) return;
      count++;
      const g = cleanGender(e.gender);
      if (g === 'Male') male++; else if (g === 'Female') female++;
      const vc = vcByEmpNo[e.no];
      if (vc === 'ETH') eth++; else if (vc === 'HUB') hub++;
      const type = e.employeeType || typeByEmpNo[e.no];
      // Agent is only carried by headcountRows (KFT_Employee_Headcount), which has no
      // per-month history — agentByEmpNo[e.no] is that source's current/latest value used
      // as a best-effort fallback for past months, same limitation as typeByEmpNo above.
      const isAgent = agentByEmpNo[e.no] || false;
      if (isAgent) agents++;
      bumpBU(byBU, buByEmpNo[e.no], vc, g, type);
      bumpGenderMap(byType, type, g);
      roster.push({ no: e.no, buCode: buByEmpNo[e.no] || 'Unknown', type: type || 'Unknown', vc: vc || 'Unknown', isAgent });
    });
    empHist.forEach(e => {
      if (activeNosSet.has(e.employeeNo)) return; // already counted above
      const hired     = e.dateHired     ? new Date(e.dateHired)     : null;
      const separated = e.dateSeparated ? new Date(e.dateSeparated) : null;
      if (!hired || hired > m.end) return;
      if (separated && separated.getTime() > NULL_EPOCH && separated < m.start) return;
      count++;
      const g = cleanGender(genderByEmpNo[e.employeeNo]);
      if (g === 'Male') male++; else if (g === 'Female') female++;
      // VC and department for historical entries come straight from empHist's own
      // dimension1 (VC) / dimension2 (BU) — they may no longer be in the current
      // employee table at all, so the headcountRows-based lookup can't reach them.
      const vc = e.dimension1;
      if (vc === 'ETH') eth++; else if (vc === 'HUB') hub++;
      const sc = e.dimension2 || 'Unknown';
      const buCode = sectionToDept[sc] || sc;
      // KFT_Employment_History itself has no employeeType field (its "classification" is
      // a payroll-source distinction, not Permanent/Contract/etc) — fall back to the
      // unfiltered headcountRows lookup, which now covers departed people too.
      const type = typeByEmpNo[e.employeeNo];
      const isAgent = agentByEmpNo[e.employeeNo] || false;
      if (isAgent) agents++;
      bumpBU(byBU, buCode, vc, g, type);
      bumpGenderMap(byType, type, g);
      roster.push({ no: e.employeeNo, buCode, type: type || 'Unknown', vc: vc || 'Unknown', isAgent });
    });
    return { label: m.label, count, male, female, eth, hub, agents, byBU, byType, byJobTitle: {}, roster };
  });

  // ── Turnover rate (last 12 months) ──────────────────────────────────────────
  // Joiners = hired in that month; Leavers = separated in that month. Both carry
  // buCode/type/vc tags (same lookup priority as the roster above) so the frontend can
  // recompute a BU/Type/Virtual-Company-filtered joiner/leaver count and rate — the
  // top-level joiners/leavers/rate below stay company-wide for the no-filter default.
  const allForJoiners = [
    ...employees.map(e => ({
      no: e.no, hired: e.employmentDate,
      buCode: buByEmpNo[e.no] || 'Unknown', type: e.employeeType || typeByEmpNo[e.no] || 'Unknown', vc: vcByEmpNo[e.no] || 'Unknown'
    })),
    ...empHist.filter(e => !activeNosSet.has(e.employeeNo)).map(e => ({
      no: e.employeeNo, hired: e.dateHired,
      buCode: sectionToDept[e.dimension2] || e.dimension2 || 'Unknown', type: typeByEmpNo[e.employeeNo] || 'Unknown', vc: e.dimension1 || 'Unknown'
    }))
  ];
  // Leavers only ever come from empHist — no active employee is a "leaver" by definition.
  const allLeavers = empHist.map(e => ({
    no: e.employeeNo, separated: e.dateSeparated,
    buCode: sectionToDept[e.dimension2] || e.dimension2 || 'Unknown', type: typeByEmpNo[e.employeeNo] || 'Unknown', vc: e.dimension1 || 'Unknown'
  }));
  const turnover = months12.map((m, i) => {
    const prev = i > 0 ? headcountEvolution[i - 1] : headcountEvolution[0];
    const curr = headcountEvolution[i];
    // Denominator excludes Agents (KFT_Employee_Headcount's explicit 'Agent' flag) —
    // there is only ever one turnover rate now, and it's always agent-excluded.
    const avgCount = ((prev.count - (prev.agents || 0)) + (curr.count - (curr.agents || 0))) / 2;

    const joinerRecords = allForJoiners.filter(e => {
      const d = e.hired ? new Date(e.hired) : null;
      return d && d >= m.start && d <= m.end;
    });

    const leaverRecords = allLeavers.filter(e => {
      const d = e.separated ? new Date(e.separated) : null;
      return d && d.getTime() > NULL_EPOCH && d >= m.start && d <= m.end;
    });

    const rate = avgCount > 0 ? +((leaverRecords.length / avgCount) * 100).toFixed(1) : 0;
    return {
      label: m.label, joiners: joinerRecords.length, leavers: leaverRecords.length, rate,
      roster: headcountEvolution[i].roster, joinerRecords, leaverRecords
    };
  });

  // Trailing-12-month aggregate turnover rate. Denominator excludes Agents
  // (KFT_Employee_Headcount's explicit 'Agent' flag — a distinct, much larger population
  // than Individual Consultants). empHist (the leavers source above) has no Agent field
  // and in practice almost never contains agents at all — they exit via payroll simply
  // stopping, not a formal separation record — so the leavers count is already agent-free;
  // only the headcount denominator matters here. There is only ever one turnover rate now.
  const totalLeavers12mo = turnover.reduce((s, t) => s + t.leavers, 0);
  const avgHeadcount12mo = headcountEvolution.length > 0
    ? headcountEvolution.reduce((s, m) => s + (m.count - (m.agents || 0)), 0) / headcountEvolution.length
    : 0;
  const turnoverRate12mo = avgHeadcount12mo > 0 ? +((totalLeavers12mo / avgHeadcount12mo) * 100).toFixed(1) : 0;

  // ── Turnover / Monthly Hires by calendar year ─────────────────────────────────
  // Same reconstruction as headcountEvolution/turnover above, but aligned to actual
  // calendar years (Jan–Dec) instead of a rolling 12-month window — lets the frontend
  // show turnover/hires for "2025" or "2026" specifically instead of only the trailing
  // 12 months from today. The current month re-uses headcountEvolution's live bucket
  // (built from headcountRows) rather than recomputing it, so the two stay consistent.
  const buildYearMonths = (year) => {
    const lastMonth = year === targetDt.getFullYear() ? targetDt.getMonth() : 11;
    return Array.from({ length: lastMonth + 1 }, (_, i) => {
      const d = new Date(year, i, 1);
      return {
        label: d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }),
        start: new Date(d.getFullYear(), d.getMonth(), 1),
        end:   new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59)
      };
    });
  };
  const buildHistoricalBucket = (m) => {
    let count = 0, male = 0, female = 0, eth = 0, hub = 0, agents = 0;
    const byBU = {}, byType = {};
    const roster = [];
    employees.forEach(e => {
      if (!isActiveStatus(e.employeeStatus, e.no)) return;
      const hired = e.employmentDate ? new Date(e.employmentDate) : null;
      if (!(hired && hired <= m.end)) return;
      count++;
      const g = cleanGender(e.gender);
      if (g === 'Male') male++; else if (g === 'Female') female++;
      const vc = vcByEmpNo[e.no];
      if (vc === 'ETH') eth++; else if (vc === 'HUB') hub++;
      const type = e.employeeType || typeByEmpNo[e.no];
      const isAgent = agentByEmpNo[e.no] || false;
      if (isAgent) agents++;
      bumpBU(byBU, buByEmpNo[e.no], vc, g, type);
      bumpGenderMap(byType, type, g);
      roster.push({ no: e.no, buCode: buByEmpNo[e.no] || 'Unknown', type: type || 'Unknown', vc: vc || 'Unknown', isAgent });
    });
    empHist.forEach(e => {
      if (activeNosSet.has(e.employeeNo)) return;
      const hired     = e.dateHired     ? new Date(e.dateHired)     : null;
      const separated = e.dateSeparated ? new Date(e.dateSeparated) : null;
      if (!hired || hired > m.end) return;
      if (separated && separated.getTime() > NULL_EPOCH && separated < m.start) return;
      count++;
      const g = cleanGender(genderByEmpNo[e.employeeNo]);
      if (g === 'Male') male++; else if (g === 'Female') female++;
      const vc = e.dimension1;
      if (vc === 'ETH') eth++; else if (vc === 'HUB') hub++;
      const sc = e.dimension2 || 'Unknown';
      const buCode = sectionToDept[sc] || sc;
      const type = typeByEmpNo[e.employeeNo];
      const isAgent = agentByEmpNo[e.employeeNo] || false;
      if (isAgent) agents++;
      bumpBU(byBU, buCode, vc, g, type);
      bumpGenderMap(byType, type, g);
      roster.push({ no: e.employeeNo, buCode, type: type || 'Unknown', vc: vc || 'Unknown', isAgent });
    });
    return { label: m.label, count, male, female, eth, hub, agents, byBU, byType, byJobTitle: {}, roster };
  };

  const currentBucketLabel = months12[months12.length - 1].label;
  const currentBucketData  = headcountEvolution[headcountEvolution.length - 1];

  const yearsWithData = [];
  for (let y = new Date(CONFIG.PAYROLL_START).getFullYear(); y <= targetDt.getFullYear(); y++) yearsWithData.push(y);

  const turnoverByYear = {};
  const turnoverSummaryByYear = {};
  yearsWithData.forEach(year => {
    const yMonths = buildYearMonths(year);
    const series  = yMonths.map(m => m.label === currentBucketLabel ? currentBucketData : buildHistoricalBucket(m));

    turnoverByYear[year] = series.map((bucket, i) => {
      const m = yMonths[i];
      const prev = i > 0 ? series[i - 1] : series[0];
      const avgCount = ((prev.count - (prev.agents || 0)) + (bucket.count - (bucket.agents || 0))) / 2;
      const joinerRecords = allForJoiners.filter(e => {
        const d = e.hired ? new Date(e.hired) : null;
        return d && d >= m.start && d <= m.end;
      });
      const leaverRecords = allLeavers.filter(e => {
        const d = e.separated ? new Date(e.separated) : null;
        return d && d.getTime() > NULL_EPOCH && d >= m.start && d <= m.end;
      });
      const rate = avgCount > 0 ? +((leaverRecords.length / avgCount) * 100).toFixed(1) : 0;
      return {
        label: bucket.label, joiners: joinerRecords.length, leavers: leaverRecords.length, rate,
        roster: bucket.roster, joinerRecords, leaverRecords
      };
    });

    const totalLeavers = turnoverByYear[year].reduce((s, t) => s + t.leavers, 0);
    const avgHC = series.length > 0
      ? series.reduce((s, m) => s + (m.count - (m.agents || 0)), 0) / series.length
      : 0;
    turnoverSummaryByYear[year] = {
      rate: avgHC > 0 ? +((totalLeavers / avgHC) * 100).toFixed(1) : 0,
    };
  });

  const hr = {
    sectionToDept,
    deptDisplayNames,
    total: IS_HISTORICAL
      ? (hrByStatus.Active || 0)
      : employees.filter(e => isActiveStatus(e.employeeStatus, e.no)).length,
    byStatus:         Object.entries(hrByStatus).map(([status, count]) => ({ status, count })).sort((a, b) => b.count - a.count),
    byType:           Object.entries(hrByType).map(([type, v]) => ({ type, male: v.male, female: v.female, count: v.male + v.female })).sort((a, b) => b.count - a.count),
    byGender:         Object.entries(hrByGender).map(([gender, count]) => ({ gender, count })).sort((a, b) => b.count - a.count),
    byDept,
    byDeptHierarchy,
    byVirtualCompany: Object.entries(hrByVirtualCo).map(([virtualCompany, count]) => ({ virtualCompany, count })).sort((a, b) => b.count - a.count),
    byLocation,
    byCountry,
    hqFieldSplit,
    byJobTitle,
    seniorityList,
    byDeptByType,
    allContractTypes,
    byDeptByStatus,
    headcountEvolution,
    turnover,
    turnoverRate12mo,
    turnoverByYear,
    turnoverSummaryByYear,
    // Live per-employee active roster (from KFT_Employee_Headcount) — used by HR Page
    // Review to populate the employee drill-down for a month with headcount data but
    // no payroll data yet (e.g. the current in-progress month), including active
    // employees who have no payroll history at all yet and would otherwise be missing.
    activeRoster: headcountRows
      .filter(r => !r.employeeStatus || isActiveStatus(r.employeeStatus, r.AuxiliaryIndex1))
      .map(r => {
        const sc = r.businessUnitDept || 'Unknown';
        return {
          employeeNo:  r.AuxiliaryIndex1 || '',
          name:        r.fullName || '',
          buCode:      sectionToDept[sc] || sc,
          sectionCode: sc,
          sectionName: dimensionNames[sc] || sc,
          jobTitle:    r.jobTitle || 'Unknown',
          vc:          r.virtualCompany || 'Unknown',
          type:        r.employeeType || 'Unknown',
          status:      r.employeeStatus || 'Active'
        };
      })
      .filter(r => r.employeeNo)
  };

  console.time('[profile] PAYROLL');
  // Payroll cost — standard (KIFIYA) + programme (SAFEE)
  // AL Query has no UNION, so we fetch both and merge here.
  let employeeCost = { byVirtualCompany: [], byDeptAndSource: [], monthly: [] };
  let hrReview     = { headcountMatrix: [], costMatrix: [], allEmployeeTypes: [], allVirtualCompanies: [], payrollMonths: [] };
  try {
    const payrollQueryNames = [
      'KFT_Payroll_Cost',              // 0 stdPay
      'KFT_Prog_Payroll_Cost',         // 1 progPay
      'KFT_Consultant_Payroll_Cost',   // 2 consPay
      'KFT_Period_Trans_Verify',       // 3 stdPT  — raw component rows (KIFIYA)
      'KFT_Prog_Period_Trans_Verify',  // 4 progPT — raw component rows (SAFEE)
      'KFT_Direct_Pay_Vouchers'        // 5 rawDirectPay — FIN-Payments Header salary vouchers
    ];
    let [stdPay, progPay, consPay, stdPT, progPT, rawDirectPay] = await Promise.all(
      payrollQueryNames.map(name =>
        bcAvail
          ? cachedBc(name, undefined, bypassCache).catch(err => {
              console.error(`  ERROR: BC query '${name}' failed — ${err.message || err}. Payroll data from this source will be MISSING from the snapshot.`);
              return [];
            })
          : Promise.resolve([])
      )
    );

    const payrollStart = new Date(CONFIG.PAYROLL_START);
    const targetEnd    = new Date(targetDate + 'T23:59:59');

    // Memoized payroll-period parsing — `payrollPeriod` only ever takes one of ~22 distinct
    // "YYYY-MM-01" values across the whole dataset (one per calendar month in range), but
    // this block re-parses it with `new Date(...)` (and often `toLocaleDateString(...)` too)
    // independently in well over a dozen separate per-row passes below — tens of thousands
    // of redundant Date constructions for only ~22 unique inputs. Cache by the exact string
    // so every pass after this point shares one parse per distinct period instead.
    // `valid` is purely informational for call sites that check it (matching their original
    // `isNaN(d.getTime())` guard) — every field is always computed the same way `new
    // Date(...).getFullYear()` etc. would for ANY input, valid or not, so a call site that
    // never guarded validity in the first place (there's at least one below) still gets the
    // exact same NaN/"Invalid Date" values it always did, not a behavior change.
    const _periodInfoCache = new Map();
    const periodInfo = (payrollPeriod) => {
      if (_periodInfoCache.has(payrollPeriod)) return _periodInfoCache.get(payrollPeriod);
      const d = new Date(payrollPeriod);
      const info = {
        valid: !isNaN(d.getTime()),
        time: d.getTime(),
        year: d.getFullYear(),
        month: d.getMonth(), // 0-indexed, matches Date#getMonth()
        mthKey: d.getFullYear() * 100 + (d.getMonth() + 1),
        mthLbl: d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })
      };
      _periodInfoCache.set(payrollPeriod, info);
      return info;
    };

    console.log(`  Payroll raw: KFT_Payroll_Cost=${stdPay.length} rows, KFT_Prog_Payroll_Cost=${progPay.length} rows, KFT_Consultant_Payroll_Cost=${consPay.length} rows`);
    if (stdPay.length === 0 && progPay.length === 0 && consPay.length === 0)
      console.warn('  WARNING: all payroll queries returned 0 rows — check BC web services are published');

    // KFTV-prefixed IDs are vendor/company contractors billed through the MSP mechanism
    // (e.g. KFTV431 "Cabinet D'Expertise Comptable ET D'Audit", KFTV729, etc.).
    // KFT-prefixed IDs are real employees — keep all of them, even when their MSP ID
    // differs from the Employee table ID (BC data mismatch: e.g. KFT0959 in MSP vs
    // KFT1100 in Employee table for Kedir Mussa).
    //
    // KNOWN_VENDOR_IDS (declared above, near the employees/empHist fetch) catches
    // KFT0967 here too — the same "Cabinet D'Expertise" vendor as KFTV431/KFTV729,
    // misfiled under a plain KFT-format consultant ID instead of the KFTV convention.
    //
    // PayrollStatus is now exposed from the BC query (no server-side filter).
    // Exclude Rejected batches for KFTV vendors and genuinely rejected KFT rows,
    // but keep Rejected-status rows for KFT employees — these are often historical
    // payments that were rejected during a consultant ID correction in BC master data.
    consPay = consPay.filter(r => {
      const id     = String(r.ConsultantID || '');
      const status = String(r.PayrollStatus || '').toLowerCase();
      if (id.startsWith('KFTV')) return false;          // always exclude vendors
      if (KNOWN_VENDOR_IDS.has(id)) return false;         // vendor misfiled under a KFT-format ID
      // ConsultantType is BC's own classification of who's being paid — only
      // "Individual Consultant" belongs on the dashboard; any other type (company/vendor
      // contracts, etc.) is excluded outright, regardless of ID format.
      if (String(r.ConsultantType || '').trim() !== 'Individual Consultant') return false;
      if (status === 'rejected') return false;           // exclude genuinely rejected KFT batches
      return true;
    });
    // For standard/programme payroll, the headcount set guards against stray vendor rows.
    const hcNoSet = new Set(headcountRows.map(r => r.AuxiliaryIndex1).filter(Boolean));
    stdPay  = stdPay.filter(r => hcNoSet.has(r.employeeNo));
    progPay = progPay.filter(r => hcNoSet.has(r.employeeNo));

    // ── Consultant payroll currency-gap fallback ──────────────────────────────
    // Two scenarios:
    // (A) Voucher exists but ExchangeRate=0 for a known foreign currency (e.g. USD) — data-entry
    //     gap in BC. Use another consultant's rate for the same currency + pay period.
    // (B) No voucher at all (LeftOuterJoin null, CurrencyCode empty) — infer currency from the
    //     same consultant's historical vouchers, then take any foreign rate for the period/batch.
    const batchRateFallback  = {}; // PayrollBatchNo           → first non-zero foreign rate (scenario B)
    const periodRateFallback = {}; // PayPeriod                → first non-zero foreign rate (scenario B)
    const batchRateByCur     = {}; // `${cur}|${PayrollBatchNo}` → rate for that currency (scenario A)
    const periodRateByCur    = {}; // `${cur}|${PayPeriod}`      → rate for that currency (scenario A)
    consPay.forEach(r => {
      const cur  = (r.CurrencyCode || '').trim().toUpperCase();
      const rate = Number(r.ExchangeRate) || 0;
      if (cur && cur !== 'ETB' && rate > 0) {
        if (!batchRateFallback[r.PayrollBatchNo])                   batchRateFallback[r.PayrollBatchNo]                   = rate;
        if (!periodRateFallback[r.PayPeriod])                       periodRateFallback[r.PayPeriod]                       = rate;
        if (!batchRateByCur[`${cur}|${r.PayrollBatchNo}`])         batchRateByCur[`${cur}|${r.PayrollBatchNo}`]         = rate;
        if (!periodRateByCur[`${cur}|${r.PayPeriod}`])             periodRateByCur[`${cur}|${r.PayPeriod}`]             = rate;
      }
    });
    const consPayByConsultant = {};
    consPay.forEach(r => {
      if (!r.ConsultantID) return;
      (consPayByConsultant[r.ConsultantID] ||= []).push(r);
    });
    const isForeignCurrencyGap = (r) => {
      const history = (consPayByConsultant[r.ConsultantID] || []).filter(x => (x.CurrencyCode || '').trim());
      if (history.length > 0) {
        const target = new Date(r.VoucherDate || 0).getTime();
        let nearest = history[0], nearestDiff = Infinity;
        history.forEach(h => {
          const diff = Math.abs(new Date(h.VoucherDate || 0).getTime() - target);
          if (diff < nearestDiff) { nearestDiff = diff; nearest = h; }
        });
        return (nearest.CurrencyCode || '').trim().toUpperCase() !== 'ETB';
      }
      // LineAmount is the MSP Lines amount — present even when FINPaymentHeader has no voucher
      return Number(r.Amount || r.LineAmount || 0) < 50000;
    };

    // ── Late-payment redistribution ───────────────────────────────────────────
    // If a consultant has 2+ vouchers in the same MSP pay period and the voucher
    // dates are more than LATE_PAY_DAYS apart, the earliest-dated voucher is likely
    // a delayed payment from the prior period. Reassign it to that prior period
    // only when the prior period has no entries for this consultant (avoids moving
    // a legitimate late payment on top of an already-present entry).
    const LATE_PAY_DAYS = 14;
    const _cPeriods = {};
    consPay.forEach(r => {
      if (r.ConsultantID && r.PayPeriod) ((_cPeriods[r.ConsultantID] ||= new Set())).add(r.PayPeriod);
    });
    const _cGroups = {};
    consPay.forEach(r => {
      if (r.ConsultantID && r.PayPeriod) ((_cGroups[`${r.ConsultantID}|${r.PayPeriod}`] ||= [])).push(r);
    });
    Object.values(_cGroups).forEach(grp => {
      if (grp.length < 2) return;
      const vouchers = grp.filter(r => r.VoucherDate && new Date(r.VoucherDate).getTime() > 86400000);
      if (vouchers.length < 2) return;
      const times = vouchers.map(r => new Date(r.VoucherDate).getTime());
      const spreadDays = (Math.max(...times) - Math.min(...times)) / 86400000;
      if (spreadDays < LATE_PAY_DAYS) return;
      const [mon, yr] = (grp[0].PayPeriod || '').split('-').map(Number);
      if (!mon || !yr) return;
      const priorMon  = mon === 1 ? 12 : mon - 1;
      const priorYr   = mon === 1 ? yr - 1 : yr;
      const priorPeriod = `${priorMon}-${priorYr}`;
      if (_cPeriods[grp[0].ConsultantID]?.has(priorPeriod)) return; // prior period already has data
      vouchers.sort((a, b) => new Date(a.VoucherDate) - new Date(b.VoucherDate));
      const target = vouchers[0];
      const origPeriod = target.PayPeriod;
      target.PayPeriod = priorPeriod;
      console.log(`  [redistribute] ${target.ConsultantID} voucher ${target.VoucherDate} (${Math.round(spreadDays)}d spread) ${origPeriod} → ${priorPeriod}`);
    });

    // ── Direct-pay vouchers (FIN-Payments Header salary payments) ────────────────
    // Covers employees whose monthly CTC is captured as a posted FIN-Payments Header
    // voucher rather than through Payroll Processing Lines.
    //
    // Identity resolution:
    //   Any date  → referenceNo (KFT####) when the narration has no ID but says
    //               Payroll/Salary/Consultancy fee (CPVs from ~Sep 2026 put the ID there)
    //   Aug 2026+ → parse "ID No - KFT####" from paymentNarration
    //   Pre-Aug   → exact/partial match of payTo name against headcount fullName,
    //               then fall back to accountNo if it is already a KFT employee number.
    //
    // Posted and Approved vouchers (filtered in AL query). Only 2026 onwards is relevant.
    const _directPayAugCutoff = new Date('2026-08-01');
    const _hcNameToEmpNo      = {};
    const _hcEmpNoToRow       = {};
    headcountRows.forEach(r => {
      if (!r.AuxiliaryIndex1) return;
      _hcEmpNoToRow[r.AuxiliaryIndex1] = r;
      if (r.fullName) _hcNameToEmpNo[r.fullName.trim().toLowerCase()] = r.AuxiliaryIndex1;
    });

    const _stdPayEmpMonths = new Set();
    stdPay.forEach(r => {
      if (!r.employeeNo || !r.payrollPeriod) return;
      const pi = periodInfo(r.payrollPeriod);
      if (!pi.valid) return;
      _stdPayEmpMonths.add(`${r.employeeNo}|${pi.year}-${String(pi.month + 1).padStart(2, '0')}`);
    });

    // ConsultantID|YYYY-MM for every consultant-payroll row (PayPeriod is "M-YYYY").
    const _consPayEmpMonths = new Set();
    (consPay || []).forEach(r => {
      const m = String(r.PayPeriod || '').match(/^(\d{1,2})-(\d{4})$/);
      if (r.ConsultantID && m) _consPayEmpMonths.add(`${r.ConsultantID}|${m[2]}-${m[1].padStart(2, '0')}`);
    });

    const directPay = (rawDirectPay || [])
      .filter(r => {
        const d = new Date(r.voucherDate || 0);
        return d >= new Date('2026-01-01') && d <= targetEnd;
      })
      .map(r => {
        const d = new Date(r.voucherDate || 0);
        if (isNaN(d.getTime())) return null;

        // ── Resolve employee number ────────────────────────────────
        let empNo = null;
        const narration   = String(r.paymentNarration || r.payNarration || '');
        const idMatch     = narration.match(/ID\s*No\.?\s*[-:\s]+\s*(KFT\d+)/i);
        const isAugOrLater = d >= _directPayAugCutoff;
        // Some payroll vouchers carry the employee number in Reference No. instead of the
        // narration (e.g. CPV23383: narration "Payroll for November 2026", Reference No.
        // KFT1149). Reference No. is also used on non-salary vouchers (advances,
        // reimbursements), so it only counts when the narration itself says it's pay.
        const refNo       = String(r.referenceNo || '').trim().toUpperCase();
        const refIsPay    = /^KFT\d+$/.test(refNo) && hcNoSet.has(refNo)
          && /payroll|salary|consultan\w*\s*fee/i.test(narration) // "Consultancey fee" typo seen in BC
          && !/advance|loan|reimburs/i.test(narration);

        if (!idMatch && refIsPay) {
          // Reference No. vouchers can duplicate a consultant-payroll payment for the same
          // month (e.g. CPV23267 "Salary October-2026" vs that employee's October consPay
          // voucher). Payee-name/Account No. matching is deliberately NOT used here: every
          // post-Aug voucher found that way was already a consPay voucher (double count).
          const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
          if (_consPayEmpMonths.has(`${refNo}|${ym}`)) return null;
          empNo = refNo;
        } else if (idMatch) {
          // The narration text is free-typed in BC and not guaranteed to be a real
          // employee. Validate against hcNoSet (same check the pre-Aug fallback below
          // already does) rather than trusting the parsed ID blindly.
          const parsedId = idMatch[1].toUpperCase();
          if (hcNoSet.has(parsedId)) empNo = parsedId;
          else return null;
        } else if (isAugOrLater) {
          // Aug 2026+: ID in narration is mandatory. Skip vouchers without it —
          // they are reimbursements, advances, or other non-salary payments.
          return null;
        } else {
          // Pre-Aug: narration must still say "Salary" or "Consultancy fee" — real
          // Individual Consultants (employees, not vendors) are commonly paid via
          // "Consultancy fee" narration rather than "Salary". Payee-name matching below
          // still has to resolve to an actual headcount record either way, so this
          // doesn't reopen the door to vendor payments (e.g. KFTV-prefixed accounts, or
          // KFT0967 — both already excluded upstream regardless of narration wording).
          if (!/salary|consultancy\s*fee/i.test(narration)) return null;

          // Identify by payTo name match against headcount full names
          const payToRaw = String(r.payTo || r.accountName || '').trim();
          const payToLow = payToRaw.toLowerCase();
          if (payToLow) {
            empNo = _hcNameToEmpNo[payToLow];
            if (!empNo) {
              // Partial match: find longest headcount name that is a substring
              let bestLen = 0;
              for (const [nm, no] of Object.entries(_hcNameToEmpNo)) {
                if ((payToLow.includes(nm) || nm.includes(payToLow)) && nm.length > bestLen) {
                  bestLen = nm.length; empNo = no;
                }
              }
            }
          }
          // Fallback: accountNo if it is already in headcount
          if (!empNo) {
            const acct = String(r.accountNo || '').trim();
            if (hcNoSet.has(acct)) empNo = acct;
          }
        }
        if (!empNo) return null;

        // Skip if this employee already has a stdPay entry for the same month
        // (prevents double-counting for employees partially on both systems)
        const monthKey = `${empNo}|${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        if (_stdPayEmpMonths.has(monthKey)) return null;

        // ── Currency conversion ────────────────────────────────────
        // A manual correction (currencyCorrections) wins over the voucher's own tag — see
        // db.js's payroll_currency_corrections for why BC's own record can still be wrong.
        const currency = (currencyCorrections[r.voucherNo] || r.currencyCode || '').trim().toUpperCase();
        const isForeign = currency !== '' && currency !== 'ETB';
        const rate      = Number(r.exchangeRate) || 1;
        const rawAmt    = Number(r.totalPaymentAmount) || 0;
        const earning   = isForeign && rate > 0 ? rawAmt * rate : rawAmt;
        if (earning <= 0) return null;

        const hcRow = _hcEmpNoToRow[empNo] || {};
        return {
          employeeNo:       empNo,
          firstName:        hcRow.fullName || String(r.payTo || '').trim(),
          lastName:         '',
          employeeType:     hcRow.employeeType || 'Unknown',
          virtualCompany:   (r.globalDim1 || hcRow.virtualCompany || 'Unknown').trim(),
          businessUnitDept: (r.globalDim2 || hcRow.businessUnitDept || 'Unknown').trim(),
          totalEarning:     earning,
          payrollPeriod:    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`,
          payrollStatus:    String(r.status || '').trim() || 'Posted',
          payrollSource:    'KIFIYA',
          _isDirectPay:     true
        };
      })
      .filter(Boolean);

    if (rawDirectPay?.length > 0 || directPay.length > 0)
      console.log(`  Direct pay: ${directPay.length} resolved from ${rawDirectPay.length} raw vouchers (2026)`);

    const allPay = [
      ...stdPay.map(r  => ({ ...r, payrollSource: 'KIFIYA' })),
      ...progPay.map(r => ({ ...r, payrollSource: 'SAFEE', _isProgPay: true })),
      ...consPay.map(r => {
        // BC returns PascalCase field names matching the AL column definitions.
        // PayPeriod is "M-YYYY" (e.g. "9-2025") — convert to ISO "YYYY-MM-01" for date parsing.
        const rawPeriod   = String(r.PayPeriod || '');
        const periodMatch = rawPeriod.match(/^(\d{1,2})-(\d{4})$/);
        const payrollPeriod = periodMatch
          ? `${periodMatch[2]}-${String(periodMatch[1]).padStart(2, '0')}-01`
          : r.PayPeriod || null;

        // A manual correction (currencyCorrections) wins over the voucher's own tag — see
        // db.js's payroll_currency_corrections for why BC's own record can still be wrong.
        const currency = (currencyCorrections[r.IndividualVoucherNo] || r.CurrencyCode || '').trim().toUpperCase();
        let   rate      = Number(r.ExchangeRate) || 0;
        let   isForeign = currency !== '' && currency !== 'ETB';

        // Scenario A: voucher has currency (e.g. USD) but ExchangeRate=0 — BC data-entry gap.
        // Find another consultant's rate for the same currency + pay period.
        if (isForeign && rate === 0) {
          rate = batchRateByCur[`${currency}|${r.PayrollBatchNo}`]
              || periodRateByCur[`${currency}|${r.PayPeriod}`]
              || 0;
          if (!rate) console.warn(`  WARNING: consultant ${r.ConsultantID} period ${r.PayPeriod} — ${currency} rate=0, no peer rate found; amount left unconverted`);
        }

        // Scenario B: no voucher yet (LeftOuterJoin null, CurrencyCode empty).
        // Infer whether this is a foreign-currency consultant from payment history,
        // then take any available foreign rate for this period/batch.
        if (!isForeign && currency === '' && isForeignCurrencyGap(r)) {
          isForeign = true;
          rate = batchRateFallback[r.PayrollBatchNo] || periodRateFallback[r.PayPeriod] || 0;
          if (!rate) console.warn(`  WARNING: consultant ${r.ConsultantID} period ${r.PayPeriod} batch ${r.PayrollBatchNo} — inferred foreign currency but no fallback rate found; amount left unconverted`);
        }

        const toETB = v => (isForeign && rate > 0) ? Number(v) * rate : Number(v);
        // Always use the MSP Processing Line amount as the authoritative payroll figure.
        // FINPaymentHeader is used only for CurrencyCode and ExchangeRate.
        const rawAmount = Number(r.LineAmount || 0);
        return {
          ...r,
          employeeNo:       r.ConsultantID,
          firstName:        r.ConsultantName || '',
          lastName:         '',
          employeeType:     'Individual Consultant',
          virtualCompany:   r.VirtualCompanyCode || 'Unknown',
          businessUnitDept: deptOverrides[r.ConsultantID] || r.BusinessUnitCode || 'Unknown',
          jobTitle:         '',
          totalEarning:     toETB(rawAmount),
          payrollPeriod,
          payrollSource:    'SAFEE'
        };
      }),
      ...directPay   // already formatted; Posted-only, 2026+, no stdPay overlap
    ].filter(r => {
      const st = (r.payrollStatus || '').toLowerCase();
      if (st === 'open' || st === 'pending approval') return false;
      if (!r.payrollPeriod) return true;
      const pi = periodInfo(r.payrollPeriod);
      if (!pi.valid) return false; // matches the old NaN-comparison-is-always-false behavior
      return pi.time >= payrollStart.getTime() && pi.time <= targetEnd.getTime();
    });
    if (allPay.length === 0 && (stdPay.length + progPay.length + consPay.length + directPay.length) > 0)
      console.warn(`  WARNING: payroll rows fetched but all filtered out — check BC_PAYROLL_START (${CONFIG.PAYROLL_START}) and status values`);

    // Employer pension = exactly 11% of Total Earning per employee per month.
    // Derived from stdPay/progPay (Payroll Processing Lines) — no Period Transactions needed.
    const pensionByEmpMonth = {};
    [...stdPay, ...progPay].forEach(r => {
      if (!r.payrollPeriod || !r.employeeNo || !r.totalEarning) return;
      const pi = periodInfo(r.payrollPeriod);
      if (!pi.valid) return;
      const key = `${r.employeeNo}|${pi.mthLbl}`;
      pensionByEmpMonth[key] = (pensionByEmpMonth[key] || 0) + Math.abs(Number(r.totalEarning)) * 0.11;
    });

    // ── Period Transactions component lookup ──────────────────────────────────
    // Q50228/50229 return one row per wage-type component per employee per period
    // (no aggregation). We sum abs(Employer Amount) per employee per month, split by
    // source: KIFIYA employees get pension only from stdPT (report 50230), SAFEE
    // employees only from progPT (report 50231). Kept source-scoped so an employee
    // paid from more than one source in the same month (e.g. a Permanent staffer who
    // is ALSO an Individual Consultant, like KFT0028) doesn't have their KIFIYA
    // salary's PT amount leak into their SAFEE/consultant row.
    const ptKifiyaEmployerByEmpMonth = {}; // KIFIYA-only employer amounts (for pension dimension maps)
    const ptSafeeEmployerByEmpMonth  = {}; // SAFEE-only employer amounts (for pension dimension maps)
    // AuxiliaryIndex2 'E001' is the Basic Salary wage-type component (verified against live
    // data: the D002 pension component's employerAmount is exactly 11% of the same
    // employee/month's E001 amount, every time — never 11% of Total Earning, which includes
    // allowances E001 doesn't). Captured per source|empNo|month so that when an employee/month
    // has PT rows but BC simply never posted a D002 pension component for them (does happen —
    // ~3% of KIFIYA rows), the fallback below can still use 11% of their real PT-reported Basic
    // Salary instead of falling all the way back to 11% of Total Earning.
    const ptKifiyaBasicByEmpMonth = {};
    const ptSafeeBasicByEmpMonth  = {};
    [...stdPT.map(r => ({ ...r, _ptSource: 'KIFIYA' })), ...progPT.map(r => ({ ...r, _ptSource: 'SAFEE' }))]
      // Budget Source override relabels pension's source too, so an overridden employee's
      // Corporate/Programme totals (which include pension) stay internally consistent.
      .map(r => budgetSourceOverrides[r.employeeNo] ? { ...r, _ptSource: budgetSourceOverrides[r.employeeNo] } : r)
      .forEach(r => {
      if (!r.payrollPeriod || !r.employeeNo) return;
      const pi = periodInfo(r.payrollPeriod);
      if (!pi.valid) return;
      const key    = `${r.employeeNo}|${pi.mthLbl}`;
      const empAmt = Math.abs(Number(r.employerAmount || 0));
      if (empAmt > 0) {
        if (r._ptSource === 'KIFIYA') ptKifiyaEmployerByEmpMonth[key] = (ptKifiyaEmployerByEmpMonth[key] || 0) + empAmt;
        else                          ptSafeeEmployerByEmpMonth[key]  = (ptSafeeEmployerByEmpMonth[key]  || 0) + empAmt;
      }
      if (r.AuxiliaryIndex2 === 'E001') {
        const basicAmt = Math.abs(Number(r.amount || 0));
        if (r._ptSource === 'KIFIYA') ptKifiyaBasicByEmpMonth[key] = (ptKifiyaBasicByEmpMonth[key] || 0) + basicAmt;
        else                          ptSafeeBasicByEmpMonth[key]  = (ptSafeeBasicByEmpMonth[key]  || 0) + basicAmt;
      }
    });
    const ptDataAvailable = (stdPT.length + progPT.length) > 0;
    if (ptDataAvailable) {
      console.log(`  Period Transactions: ${stdPT.length + progPT.length} component rows loaded (KIFIYA: ${stdPT.length}, SAFEE: ${progPT.length})`);
    } else {
      console.log('  Period Transactions: no rows — publish KFT_Period_Trans_Verify and KFT_Prog_Period_Trans_Verify as BC web services');
    }

    // Employer-cost aggregations by dimension.
    // When Period Transactions are available we use the actual employer amounts from BC
    // (pension on basic salary + gratuity + any other employer-borne items) — this is more
    // accurate than applying a flat 11% to Total Earning which includes allowances.
    // When PT data is absent we fall back to 11% × Total Earning as an approximation.
    const pensionVCMap      = {};
    const pensionSrcMap     = {};
    const pensionEntSrcMap  = {};  // "vc|src" → amount
    const pensionDeptMap    = {};  // parentBU → { kifiya, safee }
    const pensionMthMap     = {};  // monthLabel → amount
    const pensionStdMthMap  = {};  // standard (KIFIYA) employer cost by month
    const pensionProgMthMap = {};  // programme (SAFEE) employer cost by month

    // Quick empNo → {vc, dept} from headcount (authoritative).
    // Full empNoToHC is built later; this copy is only for the pension dimension maps here.
    const _hcVCDept = {};
    headcountRows.forEach(r => {
      const no = r.AuxiliaryIndex1;
      if (no && !_hcVCDept[no]) _hcVCDept[no] = {
        vc:   r.virtualCompany   || 'Unknown',
        dept: sectionToDept[r.businessUnitDept || 'Unknown'] || r.businessUnitDept || 'Unknown'
      };
    });

    const _addPensionDim = (empNo, mth, amt, src, fallbackVC, fallbackBU) => {
      const hc   = _hcVCDept[empNo] || {};
      const vc   = hc.vc   || fallbackVC || 'Unknown';
      const dept = hc.dept || sectionToDept[fallbackBU || 'Unknown'] || fallbackBU || 'Unknown';
      pensionVCMap[vc]                  = (pensionVCMap[vc] || 0) + amt;
      pensionSrcMap[src]                = (pensionSrcMap[src] || 0) + amt;
      pensionEntSrcMap[`${vc}|${src}`]  = (pensionEntSrcMap[`${vc}|${src}`] || 0) + amt;
      if (!pensionDeptMap[dept]) pensionDeptMap[dept] = { kifiya: 0, safee: 0 };
      if (src === 'KIFIYA') { pensionDeptMap[dept].kifiya += amt; pensionStdMthMap[mth]  = (pensionStdMthMap[mth]  || 0) + amt; }
      else                  { pensionDeptMap[dept].safee  += amt; pensionProgMthMap[mth] = (pensionProgMthMap[mth] || 0) + amt; }
      pensionMthMap[mth] = (pensionMthMap[mth] || 0) + amt;
    };

    if (ptDataAvailable) {
      // PT-based employer costs: pension (on basic salary), gratuity, and any other employer items
      Object.entries(ptKifiyaEmployerByEmpMonth).forEach(([key, amt]) => {
        const i = key.indexOf('|');
        _addPensionDim(key.slice(0, i), key.slice(i + 1), amt, 'KIFIYA');
      });
      Object.entries(ptSafeeEmployerByEmpMonth).forEach(([key, amt]) => {
        const i = key.indexOf('|');
        _addPensionDim(key.slice(0, i), key.slice(i + 1), amt, 'SAFEE');
      });
    } else {
      // Fallback: approximate employer pension as 11% of Total Earning
      stdPay.forEach(r => {
        if (!r.payrollPeriod || !r.totalEarning) return;
        const pi = periodInfo(r.payrollPeriod);
        if (!pi.valid) return;
        _addPensionDim(r.employeeNo, pi.mthLbl,
          Math.abs(Number(r.totalEarning)) * 0.11, 'KIFIYA', r.virtualCompany, r.businessUnitDept);
      });
      progPay.forEach(r => {
        if (!r.payrollPeriod || !r.totalEarning) return;
        const pi = periodInfo(r.payrollPeriod);
        if (!pi.valid) return;
        _addPensionDim(r.employeeNo, pi.mthLbl,
          Math.abs(Number(r.totalEarning)) * 0.11, 'SAFEE', r.virtualCompany, r.businessUnitDept);
      });
    }

    // Build headcount name → employeeType and name → jobTitle maps
    // Both use a shortKey (first + last) to handle 3-part Ethiopian names where
    // payroll stores firstName+lastName but headcount stores the full 3-part name.
    const hcTypeByName     = {};
    const hcJobTitleByName = {};
    headcountRows.forEach(r => {
      if (!r.fullName) return;
      const key   = r.fullName.trim().toLowerCase();
      const parts = r.fullName.trim().split(/\s+/);
      const short = parts.length >= 3 ? `${parts[0]} ${parts[parts.length - 1]}`.toLowerCase() : null;
      if (r.employeeType && r.employeeType !== 'Unknown') {
        if (!hcTypeByName[key]) hcTypeByName[key] = r.employeeType;
        if (short && !hcTypeByName[short]) hcTypeByName[short] = r.employeeType;
      }
      if (r.jobTitle && r.jobTitle !== 'Unknown') {
        if (!hcJobTitleByName[key]) hcJobTitleByName[key] = r.jobTitle;
        if (short && !hcJobTitleByName[short]) hcJobTitleByName[short] = r.jobTitle;
      }
    });

    // employeeNo → { vc, type, bu } straight from the employee table (KFT_Employee_Headcount,
    // keyed by AuxiliaryIndex1). This is the authoritative source for Virtual Company / Hub,
    // Business Unit, and Employment Type — payroll rows carry their own copies of these fields
    // but those can be stale or, for Individual Consultants, hardcoded/self-declared. Every
    // payroll-derived employee record below prefers this lookup and only falls back to the
    // payroll row's own fields for people who genuinely have no employee-table record
    // (e.g. external consultants who never appear in KFT_Employee_Headcount).
    const empNoToHC = {};
    headcountRows.forEach(r => {
      const no = r.AuxiliaryIndex1;
      if (!no || empNoToHC[no]) return;
      empNoToHC[no] = {
        vc:       r.virtualCompany   || 'Unknown',
        type:     r.employeeType     || 'Unknown',
        bu:       r.businessUnitDept || 'Unknown',
        jobTitle: r.jobTitle         || 'Unknown'
      };
    });

    // employeeNo → employeeType: employee table first (authoritative), then payroll row's
    // own field, then the headcount name-bridge for edge cases the ID lookup misses.
    const empNoToType = {};
    allPay.forEach(r => {
      if (!r.employeeNo || empNoToType[r.employeeNo]) return;
      const hc = empNoToHC[r.employeeNo];
      if (hc && hc.type !== 'Unknown') {
        empNoToType[r.employeeNo] = hc.type;
      } else if (r.employeeType && r.employeeType !== 'Unknown') {
        empNoToType[r.employeeNo] = r.employeeType;
      } else {
        const name = [r.firstName, r.lastName].filter(Boolean).join(' ').trim().toLowerCase();
        const t = hcTypeByName[name];
        if (t) empNoToType[r.employeeNo] = t;
      }
    });
    hr.empNoToType = empNoToType;

    // employeeNo → virtualCompany / businessUnitDept: same employee-table-first priority.
    const empNoToVC = {};
    const empNoToBU = {};
    allPay.forEach(r => {
      if (!r.employeeNo) return;
      const hc = empNoToHC[r.employeeNo];
      if (!empNoToVC[r.employeeNo]) empNoToVC[r.employeeNo] = (hc && hc.vc !== 'Unknown') ? hc.vc : (r.virtualCompany   || 'Unknown');
      if (!empNoToBU[r.employeeNo]) empNoToBU[r.employeeNo] = (hc && hc.bu !== 'Unknown') ? hc.bu : (r.businessUnitDept || 'Unknown');
    });

    // Individual Consultants are MSP/programme costs — reclassify any that ended up
    // in the KIFIYA source (e.g. appearing in standard payroll) to SAFEE so they show
    // in the correct column across all charts and filters.
    allPay.forEach(r => {
      if (r.payrollSource !== 'KIFIYA') return;
      const type = r.employeeType || empNoToType[r.employeeNo] || '';
      if (type === 'Individual Consultant') r.payrollSource = 'SAFEE';
    });

    // Manual Budget Source override — applied LAST, after the Individual Consultant
    // correction above, so an explicit override always wins regardless of employee type.
    // Relabels every one of this employee's payroll rows (standard, programme, consultant,
    // direct-pay alike) to the chosen source; pension was already relabeled via _ptSource
    // further up. "Dual-hatted" employees (payrollSource would otherwise read "Both" on
    // the frontend) collapse entirely onto the override's source.
    allPay.forEach(r => {
      if (r.employeeNo && budgetSourceOverrides[r.employeeNo]) r.payrollSource = budgetSourceOverrides[r.employeeNo];
    });

    // employeeNo → jobTitle ("Job Description") via headcount name bridge
    const empNoToJobTitle = {};
    allPay.forEach(r => {
      if (!r.employeeNo || empNoToJobTitle[r.employeeNo]) return;
      const name  = [r.firstName, r.lastName].filter(Boolean).join(' ').trim().toLowerCase();
      const title = hcJobTitleByName[name];
      if (title) empNoToJobTitle[r.employeeNo] = title;
    });
    hr.empNoToJobTitle = empNoToJobTitle;

    // ETH / HUB KPI card totals
    const vcMap = {};
    allPay.forEach(r => {
      const vc = r.virtualCompany || 'Unknown';
      vcMap[vc] = (vcMap[vc] || 0) + num(r.totalEarning);
    });

    // KIFIYA vs SAFEE cost split (for HR cost allocation pie)
    const srcMap = {};
    allPay.forEach(r => {
      const src = r.payrollSource || 'Unknown';
      srcMap[src] = (srcMap[src] || 0) + num(r.totalEarning);
    });

    // Entity × PayrollSource cross-tab: ETH/HUB × KIFIYA/SAFEE (count unique employees + total)
    const entitySrcMap = {};
    allPay.forEach(r => {
      const vc  = r.virtualCompany || 'Unknown';
      const src = r.payrollSource  || 'Unknown';
      const key = `${vc}|${src}`;
      if (!entitySrcMap[key]) entitySrcMap[key] = { entity: vc, source: src, total: 0, employees: new Set() };
      entitySrcMap[key].total += num(r.totalEarning);
      if (r.employeeNo) entitySrcMap[key].employees.add(r.employeeNo);
    });
    // Also build a per-employee set so we can say "employee X paid by KIFIYA and SAFEE"
    const empSourceMap = {};
    allPay.forEach(r => {
      const vc  = r.virtualCompany || 'Unknown';
      const src = r.payrollSource  || 'Unknown';
      const emp = r.employeeNo || 'Unknown';
      if (!empSourceMap[emp]) empSourceMap[emp] = { vc, sources: new Set() };
      empSourceMap[emp].sources.add(src);
    });
    // Flatten into array groupd by entity, with kifiya/safee columns
    const entitySrcGrouped = {};
    Object.values(entitySrcMap).forEach(v => {
      if (!entitySrcGrouped[v.entity]) entitySrcGrouped[v.entity] = { entity: v.entity, kifiyaTotal: 0, safeeTotal: 0, kifiyaCount: 0, safeeCount: 0 };
      const g = entitySrcGrouped[v.entity];
      if (v.source === 'KIFIYA') { g.kifiyaTotal += v.total; g.kifiyaCount = v.employees.size; }
      else                       { g.safeeTotal  += v.total; g.safeeCount  = v.employees.size; }
    });
    // KIFIYA vs SAFEE clustered bar — grouped by PARENT business unit (not section)
    const deptMap = {};
    allPay.forEach(r => {
      const sectionCode = r.businessUnitDept || 'Unknown';
      const dept        = sectionToDept[sectionCode] || sectionCode;
      const deptName    = deptDisplayNames[dept] || dimensionNames[dept] || dept;
      if (!deptMap[dept]) deptMap[dept] = { dept, deptName, kifiya: 0, safee: 0 };
      if (r.payrollSource === 'KIFIYA') deptMap[dept].kifiya += num(r.totalEarning);
      else                              deptMap[dept].safee  += num(r.totalEarning);
    });

    // Monthly trend line — one data point per payroll period
    const mthMap  = {};
    const typeMap = {};  // key → { key, label, standard, programme, consultant }
    allPay.forEach(r => {
      if (!r.payrollPeriod) return;
      const { mthKey: key, mthLbl: label } = periodInfo(r.payrollPeriod);
      if (!mthMap[key])  mthMap[key]  = { key, label, total: 0 };
      if (!typeMap[key]) typeMap[key] = { key, label, standard: 0, programme: 0, consultant: 0 };
      const amt = num(r.totalEarning);
      mthMap[key].total += amt;
      // Use empNoToType as fallback — some BC rows have blank employeeType even when the
      // Employee table has it set (e.g. stdPay rows for employees whose type is 'Individual
      // Consultant' in the employee table). Without the fallback, reclassified KIFIYA IC rows
      // (payrollSource='SAFEE' but r.employeeType='') land in programme instead of consultant.
      const effectiveType = (r.employeeType || '').trim() || (empNoToType[r.employeeNo] || '');
      if (effectiveType === 'Individual Consultant') {
        typeMap[key].consultant += amt;
      } else if ((r.payrollSource || '') === 'KIFIYA') {
        typeMap[key].standard   += amt;
      } else {
        typeMap[key].programme  += amt;
      }
    });
    // Inject employer pension into all snapshot-level cost aggregations
    Object.entries(pensionVCMap).forEach(([vc, amt]) => {
      vcMap[vc] = (vcMap[vc] || 0) + amt;
    });
    Object.entries(pensionSrcMap).forEach(([src, amt]) => {
      srcMap[src] = (srcMap[src] || 0) + amt;
    });
    Object.entries(pensionEntSrcMap).forEach(([key, amt]) => {
      const sep = key.lastIndexOf('|');
      const vc  = key.slice(0, sep);
      const src = key.slice(sep + 1);
      if (entitySrcGrouped[vc]) {
        if (src === 'KIFIYA') entitySrcGrouped[vc].kifiyaTotal += amt;
        else                  entitySrcGrouped[vc].safeeTotal  += amt;
      }
    });
    Object.entries(pensionDeptMap).forEach(([dept, p]) => {
      if (deptMap[dept]) {
        deptMap[dept].kifiya += p.kifiya;
        deptMap[dept].safee  += p.safee;
      }
    });
    Object.values(mthMap).forEach(m => {
      m.total += pensionMthMap[m.label] || 0;
    });
    // Pension is kept out of typeMap so monthlyByType totals are ERP-matching (raw Total Earning).
    // Pension is still reflected in mthMap.total (full employer cost) and in the pension dimension maps.

    // Raw per-source monthly totals — sums allPay.totalEarning grouped by origin payroll table.
    // progPay rows are tagged _isProgPay to distinguish them from consPay (both payrollSource='SAFEE').
    // This matches BC ERP page totals: all employees in the source table, no PT adjustment, no pension.
    const rawMthBySource = {};
    allPay.forEach(r => {
      if (!r.payrollPeriod) return;
      const pi = periodInfo(r.payrollPeriod);
      if (!pi.valid) return;
      const k = pi.mthKey;
      if (!rawMthBySource[k]) rawMthBySource[k] = { standard: 0, programme: 0 };
      if (r.payrollSource === 'KIFIYA') rawMthBySource[k].standard  += num(r.totalEarning);
      else if (r._isProgPay)            rawMthBySource[k].programme += num(r.totalEarning);
      // consPay rows omitted — consultant amounts come from typeMap
    });

    // byEntitySource computed after pension injection so totals are pension-inclusive
    const byEntitySource = Object.values(entitySrcGrouped)
      .map(g => ({ entity: g.entity, kifiyaTotal: Math.round(g.kifiyaTotal), safeeTotal: Math.round(g.safeeTotal), kifiyaCount: g.kifiyaCount, safeeCount: g.safeeCount }))
      .sort((a, b) => (b.kifiyaTotal + b.safeeTotal) - (a.kifiyaTotal + a.safeeTotal));

    // Drill-down: dept → employee → per-month earnings (for the expandable cost table)
    const drillMap = {};
    allPay.forEach(r => {
      if (!r.payrollPeriod) return;
      const dept    = r.businessUnitDept || 'Unknown';
      const empKey  = r.employeeNo || 'Unknown';
      const name    = [r.firstName, r.lastName].filter(Boolean).join(' ').trim() || empKey;
      const { mthKey, mthLbl } = periodInfo(r.payrollPeriod);
      const earning = num(r.totalEarning);

      if (!drillMap[dept]) drillMap[dept] = {
        dept, deptName: dimensionNames[dept] || dept,
        employees: {}, monthTotals: {}, total: 0
      };
      const de = drillMap[dept];
      if (!de.employees[empKey]) de.employees[empKey] = { employeeNo: empKey, name, monthly: {}, mthKeys: {}, total: 0 };
      const ee = de.employees[empKey];

      // Pension: include once per employee per month. When an employee has rows from
      // multiple payroll sources (KIFIYA + SAFEE), both rows land on the same ee entry;
      // adding pension for each row would double-count it.
      const isFirstMonth = !Object.prototype.hasOwnProperty.call(ee.monthly, mthLbl);
      const pensionAmt   = isFirstMonth ? (pensionByEmpMonth[`${empKey}|${mthLbl}`] || 0) : 0;
      ee.monthly[mthLbl]    = (ee.monthly[mthLbl]    || 0) + earning + pensionAmt;
      ee.mthKeys[mthKey]    = mthLbl;
      ee.total             += earning + pensionAmt;
      de.monthTotals[mthLbl] = (de.monthTotals[mthLbl] || 0) + earning + pensionAmt;
      de.total             += earning + pensionAmt;
    });

    // Sorted unique month labels across all payroll data
    const mthKeyLblMap = {};
    allPay.forEach(r => {
      if (!r.payrollPeriod) return;
      const { mthKey: k, mthLbl } = periodInfo(r.payrollPeriod);
      mthKeyLblMap[k] = mthLbl;
    });
    const payrollMonths = Object.entries(mthKeyLblMap)
      .sort(([a], [b]) => Number(a) - Number(b))
      .map(([, lbl]) => lbl);

    // Standard-only months (stdPay + progPay, excluding consPay).
    // Consultant payroll may have a more recent period than regular payroll;
    // using allPay months as the default would make all staff show zero cost
    // on HRPageReview when the consultant period is most recent.
    const stdMthKeyLblMap = {};
    [...stdPay, ...progPay].forEach(r => {
      if (!r.payrollPeriod) return;
      const st = (r.payrollStatus || '').toLowerCase();
      if (st === 'open' || st === 'pending approval') return;
      const pi = periodInfo(r.payrollPeriod);
      if (!pi.valid) return;
      stdMthKeyLblMap[pi.mthKey] = pi.mthLbl;
    });
    const stdPayrollMonths = Object.entries(stdMthKeyLblMap)
      .sort(([a], [b]) => Number(a) - Number(b))
      .map(([, lbl]) => lbl);

    const drillDown = Object.values(drillMap)
      .sort((a, b) => b.total - a.total)
      .map(d => ({
        dept:        d.dept,
        deptName:    d.deptName,
        total:       Math.round(d.total),
        monthTotals: d.monthTotals,
        employees:   Object.values(d.employees)
          .sort((a, b) => (a.employeeNo || '').localeCompare(b.employeeNo || ''))
          .map(e => ({ employeeNo: e.employeeNo, name: e.name, monthly: e.monthly, total: Math.round(e.total) }))
      }));

    // 3-level hierarchy for Cost by BU page: parent BU → section → employee
    // Uses the same sectionToDept map built from dimension values
    const buDrillMap = {};
    allPay.forEach(r => {
      if (!r.payrollPeriod) return;
      // Group by the employee's home department from the employee table when known,
      // rather than whichever department the payroll transaction happened to post to.
      const hcBU        = empNoToHC[r.employeeNo || '']?.bu;
      const sectionCode = (hcBU && hcBU !== 'Unknown') ? hcBU : (r.businessUnitDept || 'Unknown');
      const buCode      = sectionToDept[sectionCode] || sectionCode;
      const buName      = deptDisplayNames[buCode] || dimensionNames[buCode] || buCode;
      const sectionName = dimensionNames[sectionCode] || sectionCode;
      const empKey  = r.employeeNo || 'Unknown';
      const name    = [r.firstName, r.lastName].filter(Boolean).join(' ').trim() || empKey;
      const { mthLbl } = periodInfo(r.payrollPeriod);
      const earning = num(r.totalEarning);

      if (!buDrillMap[buCode]) buDrillMap[buCode] = { buCode, buName, sections: {}, monthTotals: {}, total: 0 };
      const bu = buDrillMap[buCode];
      bu.monthTotals[mthLbl] = (bu.monthTotals[mthLbl] || 0) + earning;
      bu.total += earning;

      if (!bu.sections[sectionCode]) bu.sections[sectionCode] = { sectionCode, sectionName, employees: {}, monthTotals: {}, total: 0 };
      const sec = bu.sections[sectionCode];
      sec.monthTotals[mthLbl] = (sec.monthTotals[mthLbl] || 0) + earning;
      sec.total += earning;

      if (!sec.employees[empKey]) sec.employees[empKey] = { employeeNo: empKey, name, vc: empNoToVC[empKey] || r.virtualCompany || 'Unknown', employeeType: empNoToType[empKey] || r.employeeType || '', monthly: {}, pensionMonthly: {}, total: 0, pension: 0, kifiya: 0, safee: 0 };
      const ee = sec.employees[empKey];
      ee.monthly[mthLbl] = (ee.monthly[mthLbl] || 0) + earning;
      ee.total += earning;
      if (r.payrollSource === 'KIFIYA') ee.kifiya += earning;
      else                              ee.safee  += earning;
      if (!Object.prototype.hasOwnProperty.call(ee.pensionMonthly, mthLbl)) {
        const pensionAmt = pensionByEmpMonth[`${empKey}|${mthLbl}`] || 0;
        ee.pensionMonthly[mthLbl] = pensionAmt;
        ee.pension += pensionAmt;
      }
    });

    const buDrillDown = Object.values(buDrillMap)
      .sort((a, b) => b.total - a.total)
      .map(bu => ({
        buCode:      bu.buCode,
        buName:      bu.buName,
        total:       Math.round(bu.total),
        monthTotals: bu.monthTotals,
        sections:    Object.values(bu.sections)
          .sort((a, b) => b.total - a.total)
          .map(sec => ({
            sectionCode:  sec.sectionCode,
            sectionName:  sec.sectionName,
            total:        Math.round(sec.total),
            monthTotals:  sec.monthTotals,
            employees:    Object.values(sec.employees)
              .sort((a, b) => (a.employeeNo || '').localeCompare(b.employeeNo || ''))
              .map(e => ({
                employeeNo:    e.employeeNo,
                name:          e.name,
                vc:            e.vc,
                employeeType:  e.employeeType || '',
                monthly:       e.monthly,
                pensionMonthly: Object.fromEntries(Object.entries(e.pensionMonthly || {}).map(([k, v]) => [k, Math.round(v)])),
                pension:       Math.round(e.pension || 0),
                total:         Math.round(e.total),
                kifiya:        Math.round(e.kifiya || 0),
                safee:         Math.round(e.safee  || 0)
              }))
          }))
      }));

    // Job type drill-down: jobTitle → employees → monthly costs
    const jobDrillMap = {};
    allPay.forEach(r => {
      if (!r.payrollPeriod) return;
      const jobTitle = (r.jobTitle || '').trim() || 'Unknown';
      const empKey   = r.employeeNo || 'Unknown';
      const name     = [r.firstName, r.lastName].filter(Boolean).join(' ').trim() || empKey;
      const { mthLbl } = periodInfo(r.payrollPeriod);
      const earning  = num(r.totalEarning);
      if (!jobDrillMap[jobTitle]) jobDrillMap[jobTitle] = { jobTitle, employees: {}, monthTotals: {}, total: 0 };
      const jd = jobDrillMap[jobTitle];
      if (!jd.employees[empKey]) jd.employees[empKey] = { employeeNo: empKey, name, monthly: {}, total: 0 };
      const ee = jd.employees[empKey];
      ee.monthly[mthLbl] = (ee.monthly[mthLbl] || 0) + earning;
      ee.total           += earning;
      jd.monthTotals[mthLbl] = (jd.monthTotals[mthLbl] || 0) + earning;
      jd.total               += earning;
    });
    const byJobDrillDown = Object.values(jobDrillMap)
      .map(jd => ({
        jobTitle:    jd.jobTitle,
        total:       Math.round(jd.total),
        monthTotals: Object.fromEntries(Object.entries(jd.monthTotals).map(([k, v]) => [k, Math.round(v)])),
        employees:   Object.values(jd.employees)
          .map(e => ({
            employeeNo: e.employeeNo,
            name:       e.name,
            total:      Math.round(e.total),
            monthly:    Object.fromEntries(Object.entries(e.monthly).map(([k, v]) => [k, Math.round(v)]))
          }))
          .sort((a, b) => a.name.localeCompare(b.name))
      }))
      .sort((a, b) => a.jobTitle.localeCompare(b.jobTitle));

    employeeCost = {
      byVirtualCompany: Object.entries(vcMap)
        .map(([virtualCompany, total]) => ({ virtualCompany, total: Math.round(total) }))
        .sort((a, b) => b.total - a.total),
      byPayrollSource: Object.entries(srcMap)
        .map(([source, total]) => ({ source, total: Math.round(total) }))
        .sort((a, b) => b.total - a.total),
      byEntitySource,
      byDeptAndSource: Object.values(deptMap)
        .sort((a, b) => (b.kifiya + b.safee) - (a.kifiya + a.safee)),
      monthly: Object.values(mthMap)
        .sort((a, b) => a.key - b.key)
        .map(({ label, total }) => ({ label, total: Math.round(total) })),
      monthlyByType: Object.values(typeMap)
        .sort((a, b) => a.key - b.key)
        .map(({ key, label, consultant }) => ({
          label,
          standard:   Math.round(rawMthBySource[key]?.standard  || 0),
          programme:  Math.round(rawMthBySource[key]?.programme || 0),
          consultant: Math.round(consultant)
        })),
      drillDown,
      buDrillDown,
      byJobDrillDown,
      payrollMonths
    };

    // ── HR Page Review ────────────────────────────────────────────────────────
    // Step 1: headcount name → employeeType lookup (for joining onto payroll rows)
    // Index by both the full BC "Full Name" and a shortened first+last key so we
    // can match Ethiopian 3-part names whose payroll record only has first+last.
    const hcByName = {};
    headcountRows.forEach(r => {
      if (!r.fullName) return;
      const key = r.fullName.trim().toLowerCase();
      hcByName[key] = r.employeeType || 'Unknown';
      const parts = r.fullName.trim().split(/\s+/);
      if (parts.length >= 3) {
        const shortKey = `${parts[0]} ${parts[parts.length - 1]}`.toLowerCase();
        if (!hcByName[shortKey]) hcByName[shortKey] = r.employeeType || 'Unknown';
      }
    });

    // Step 2: per-employee payroll enriched with employeeType via name join.
    // Best-effort: try firstName+lastName match against headcount full names.
    // Unmatched rows still included (employeeType = 'Unknown') so cost data is never lost.
    const empPayMap = {};
    // Global set: tracks `${empKey}|${mthLbl}` to ensure employer pension is counted once per
    // employee per month even when the employee appears in multiple payroll sources (KIFIYA + SAFEE).
    // Since allPay = [...stdPay, ...progPay, ...consPay], KIFIYA rows process first,
    // so pension is attributed to the KIFIYA entry for cross-funded employees.
    const _pensionAccounted = new Set();
    allPay.forEach(r => {
      if (!r.payrollPeriod) return;
      const name    = [r.firstName, r.lastName].filter(Boolean).join(' ').trim();
      const empKey  = r.employeeNo || 'Unknown';
      const hc      = empNoToHC[empKey];
      const isIC    = r.employeeType === 'Individual Consultant';
      // Individual Consultant rows (consPay) always keep their explicit type — some consultants
      // also have an Employee-table record with a different type (e.g. Permanent), but for
      // payroll classification purposes the consPay row's own label is authoritative.
      // For everyone else, the Employee table is authoritative, then the payroll row, then
      // the headcount name-bridge as a last resort.
      const et      = isIC ? 'Individual Consultant'
        : (hc && hc.type !== 'Unknown') ? hc.type
        : (r.employeeType && r.employeeType !== 'Unknown') ? r.employeeType
        : hcByName[name.toLowerCase()] || 'Unknown';
      // Group by the employee's home department from the employee table when known,
      // rather than whichever department the payroll transaction happened to post to.
      // sc is the raw section (e.g. "TEC-004"); buCode is its resolved parent BU.
      const sc          = (hc && hc.bu !== 'Unknown') ? hc.bu : (r.businessUnitDept || 'Unknown');
      const buCode      = sectionToDept[sc] || sc;
      const buName      = deptDisplayNames[buCode] || dimensionNames[buCode] || buCode;
      const sectionName = dimensionNames[sc] || sc;
      const jobTitle    = (hc && hc.jobTitle !== 'Unknown') ? hc.jobTitle
        : empNoToJobTitle[empKey] || historicalJobTitleByNo[empKey] || 'Unknown';
      const src     = r.payrollSource || 'KIFIYA';
      const vc      = ((hc && hc.vc !== 'Unknown') ? hc.vc : (r.virtualCompany || 'Unknown')).trim();
      const { mthLbl } = periodInfo(r.payrollPeriod);
      const earning = num(r.totalEarning);
      // IC rows get a distinct key suffix so their amounts are never merged with a same-employee
      // progPay record that has a different type — both progPay and consPay use payrollSource SAFEE,
      // and without the suffix the first-processed (progPay) entry's type would win for both.
      const key     = isIC ? `${empKey}||${src}||IC` : `${empKey}||${src}`;
      const status  = empStatusByNo[empKey] || 'Unknown';
      // isCountable mirrors hr.*'s Active/New-with-complete-details headcount rule — used by
      // the frontend to decide whether this person adds to Head Count, independent of the
      // (always-shown) cost row itself. Computed here since gender isn't part of this
      // payroll-derived record, so completeness can only be resolved with the backend's
      // headcount-sourced completeEmpNoSet.
      // genderByEmpNo is sourced from GetEmployee's full roster (not filtered to active-only),
      // so it covers departed employees too — unlike KFT_Employee_Headcount, which is
      // current-only and can't answer gender for a historical month at all (see PeopleHRSummary.jsx's
      // Male/Female fix, which needs this for the same reason totalEmployees needed isCountable).
      const gender  = cleanGender(genderByEmpNo[empKey]) || 'Unknown';
      if (!empPayMap[key]) empPayMap[key] = {
        employeeNo: empKey, name, buCode, buName, sectionCode: sc, sectionName, jobTitle,
        payrollSource: src, virtualCompany: vc, employeeType: et, employeeStatus: status, gender,
        isCountable: isActiveStatus(status, empKey),
        monthTotals: {}, pensionMonthTotals: {}, total: 0, pensionTotal: 0
      };
      const e          = empPayMap[key];
      const ptKey      = `${empKey}|${mthLbl}`;
      // Source-scoped pension key so KIFIYA and SAFEE entries for the same employee
      // are accounted independently (prevents SAFEE PT amounts leaking into a KIFIYA
      // employee's pension, which caused the dashboard to exceed the report by ~20 778).
      const pensionAcctKey = `${src}|${ptKey}`;
      // Use totalEarning from payroll lines as the authoritative earnings figure —
      // matches what the ERP queries and payroll reports show. PT gross is not used
      // to inflate this because doing so causes the dashboard to exceed the report total.
      e.monthTotals[mthLbl] = (e.monthTotals[mthLbl] || 0) + earning;
      e.total += earning;
      if (!_pensionAccounted.has(pensionAcctKey)) {
        _pensionAccounted.add(pensionAcctKey);
        // Individual Consultants are contractors — no employer pension contribution.
        if (!isIC) {
          // Use source-specific PT employer amounts so KIFIYA employees get pension only
          // from Period Transactions (matching report 50230) and SAFEE employees only from
          // Prog-Period Transactions (matching report 50231). Falls back to 11% of Basic
          // Salary from PT, then 11% of Total Earning as a last resort.
          const srcPtMap    = src === 'KIFIYA' ? ptKifiyaEmployerByEmpMonth : ptSafeeEmployerByEmpMonth;
          const srcBasicMap = src === 'KIFIYA' ? ptKifiyaBasicByEmpMonth    : ptSafeeBasicByEmpMonth;
          const pensionAmt = ptDataAvailable
            ? (srcPtMap[ptKey] || (srcBasicMap[ptKey] ? srcBasicMap[ptKey] * 0.11 : 0) || pensionByEmpMonth[ptKey] || 0)
            : (pensionByEmpMonth[ptKey] || 0);
          e.pensionMonthTotals[mthLbl] = pensionAmt;
          e.pensionTotal += pensionAmt;
        }
      }
    });

    const employeePayroll = Object.values(empPayMap).map(e => ({
      ...e,
      total:             Math.round(e.total),
      monthTotals:       Object.fromEntries(Object.entries(e.monthTotals).map(([k, v]) => [k, Math.round(v)])),
      pensionTotal:      Math.round(e.pensionTotal || 0),
      pensionMonthTotals: Object.fromEntries(Object.entries(e.pensionMonthTotals || {}).map(([k, v]) => [k, Math.round(v)]))
    }));

    // Step 3: headcountMatrix — buCode × employeeType × virtualCompany → count
    const hcMatrixMap = {};
    headcountRows.forEach(r => {
      if (r.employeeStatus && !isActiveStatus(r.employeeStatus, r.AuxiliaryIndex1)) return;
      const sc     = r.businessUnitDept || 'Unknown';
      const buCode = sectionToDept[sc] || sc;
      const buName = deptDisplayNames[buCode] || dimensionNames[buCode] || buCode;
      const et     = (r.employeeType || 'Unknown').trim();
      const vc     = (r.virtualCompany || 'Unknown').trim();
      const key    = `${buCode}||${et}||${vc}`;
      if (!hcMatrixMap[key]) hcMatrixMap[key] = { buCode, buName, employeeType: et, virtualCompany: vc, count: 0 };
      hcMatrixMap[key].count++;
    });

    const allEmployeeTypes = [...new Set([
      ...headcountRows.map(r => (r.employeeType || '').trim()),
      ...employeePayroll.map(e => e.employeeType)
    ].filter(t => t && t !== 'Unknown'))].sort();

    // Map GL salary totals (MGT_SAL accounts) to full month labels matching payrollMonths format
    const fyYear = new Date(CONFIG.FY_START).getFullYear();
    const fullMonthNames = ['January','February','March','April','May','June',
                            'July','August','September','October','November','December'];
    const glSalaryByMonth = {};
    fullMonthNames.forEach((name, i) => {
      glSalaryByMonth[`${name} ${fyYear}`] = Math.round(salM[i]);
    });

    hrReview = {
      headcountMatrix: Object.values(hcMatrixMap),
      employeePayroll,
      allEmployeeTypes,
      allVirtualCompanies: [...new Set(headcountRows.map(r => (r.virtualCompany || '').trim()).filter(Boolean))].sort(),
      payrollMonths,
      stdPayrollMonths,
      glSalaryByMonth
    };

    console.log(`  Payroll cost: ${allPay.length} rows, ${Object.keys(drillMap).length} depts, ${payrollMonths.length} months`);
    console.timeEnd('[profile] PAYROLL');
  } catch (e) {
    console.warn('  Payroll cost fetch failed:', e.message);
  }

  const disbursementsYTD = toM(Math.abs(A('disbursements')));
  // Same accounts per calendar month (index 0 = Jan, same month bucketing as revM etc.
  // above) so the Executive Overview's period filter can show disbursements for any
  // selected months, not just the YTD total.
  const disbM = Array(12).fill(0);
  actuals.forEach(x => {
    if (!inRange(String(x.accountNo), CONFIG.ranges.disbursements) || !x.postingDate) return;
    disbM[new Date(x.postingDate).getUTCMonth()] += num(x.amount);
  });

  const lending = {
    disbursementsYTD,
    disbursementsMonthly: disbM.map(v => toM(Math.abs(v))),
  };

  // Superset charts — fetched daily alongside BC, stored in SQLite
  const [c1, c10, c15, c19, c23, c27, c29, c36, c37, c38,
         c53, c89, c95, c104, c106, c107] = await Promise.all([
    cachedSuperset(1, bypassCache),   cachedSuperset(10, bypassCache),  cachedSuperset(15, bypassCache),  cachedSuperset(19, bypassCache),
    cachedSuperset(23, bypassCache),  cachedSuperset(27, bypassCache),  cachedSuperset(29, bypassCache),  cachedSuperset(36, bypassCache),
    cachedSuperset(37, bypassCache),  cachedSuperset(38, bypassCache),
    cachedSuperset(53, bypassCache),  cachedSuperset(89, bypassCache),  cachedSuperset(95, bypassCache),
    cachedSuperset(104, bypassCache), cachedSuperset(106, bypassCache), cachedSuperset(107, bypassCache)
  ]);
  console.log(`  Superset: ${[c1,c10,c15,c19,c23,c27,c29,c36,c37,c38,c53,c89,c95,c104,c106,c107].filter(Boolean).length}/16 charts loaded`);

  const safeM = v => v != null ? toM(v) : null;

  const capDepSS = c38?.[0] ? {
    committed: safeM(c38[0]['Committed Amount']),
    deployed:  safeM(c38[0]['Deployed Amount']),
    undrawn:   safeM(c38[0]['Undrawn Amount']),
  } : null;
  const opIncomeSS = safeM(c23?.[0]?.['SUM(total_operating_income::NUMERIC)'] ?? null);

  // Monthly Kifiya share from chart 36 — filter to FY 2026 months up to targetDate
  const fyStartTs  = new Date(CONFIG.FY_START);
  const targetEndTs = new Date(targetDate + 'T23:59:59');
  const kifiyaMonthly = (c36 || [])
    .filter(r => {
      const d = new Date(r.month);
      return d >= fyStartTs && d <= targetEndTs && r['Total Kifiya Share'] != null;
    })
    .sort((a, b) => a.month - b.month)
    .map(r => ({
      label:  new Date(r.month).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }),
      Amount: safeM(r['Total Kifiya Share'])
    }));

  // Chart 53 — average loan size in ETB (raw value, not divided by 1M)
  const avgLoanSize = c53?.[0] != null
    ? Math.round(Number(c53[0]['AVG(approved_amount::NUMERIC)']))
    : null;

  // Chart 89 — weekly disbursement trend from realtime_synced_fact (Jan 2026+)
  const weeklyDisbTrend = (c89 || [])
    .filter(r => r.disbursement_date != null)
    .sort((a, b) => new Date(a.disbursement_date) - new Date(b.disbursement_date))
    .slice(-16)
    .map(r => ({
      label:  new Date(r.disbursement_date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }),
      Amount: safeM(r['SUM(disbursed_amount::NUMERIC)'])
    }));

  // Chart 95 — YTD disbursements by partner bank (monthly_financial_reports via synced_fact)
  const disbByBankMap = {};
  (c95 || []).forEach(r => {
    if (!r['Disbursement Month'] || r['Disbursment Amount'] == null) return;
    const d = new Date(r['Disbursement Month']);
    if (d >= fyStartTs && d <= targetEndTs) {
      const b = r.bank_name;
      disbByBankMap[b] = (disbByBankMap[b] || 0) + Number(r['Disbursment Amount']);
    }
  });
  const disbByBank = Object.entries(disbByBankMap)
    .map(([bank, total]) => ({ bank, Amount: safeM(total) }))
    .sort((a, b) => b.Amount - a.Amount);

  // Chart 104 — monthly Revenue + Provision trend
  const provisionTrend = (c104 || [])
    .filter(r => {
      if (!r.month) return false;
      const d = new Date(r.month);
      return d >= fyStartTs && d <= targetEndTs;
    })
    .sort((a, b) => new Date(a.month) - new Date(b.month))
    .map(r => ({
      label:     new Date(r.month).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }),
      Revenue:   safeM(r['100% revenue']),
      Provision: safeM(r['Provision amount']),
      ProvPct:   r['Provision %'] != null ? parseFloat(Number(r['Provision %']).toFixed(1)) : null
    }));

  // Chart 106 — latest provision % KPI (most recent month ≤ targetDate)
  const provPctRows = (c106 || [])
    .filter(r => r.month != null && new Date(r.month) <= targetEndTs)
    .sort((a, b) => new Date(b.month) - new Date(a.month));
  const provisionPct = provPctRows[0]?.['Provision %'] != null
    ? parseFloat(Number(provPctRows[0]['Provision %']).toFixed(1))
    : null;

  // Chart 107 — YTD revenue + provision by partner bank
  const revByBankMap = {};
  (c107 || []).forEach(r => {
    if (!r['Month'] || r['Revenue'] == null) return;
    const d = new Date(r['Month']);
    if (d >= fyStartTs && d <= targetEndTs) {
      const b = r['Bank Name'];
      if (!revByBankMap[b]) revByBankMap[b] = { Revenue: 0, Provision: 0 };
      revByBankMap[b].Revenue   += Number(r['Revenue']   || 0);
      revByBankMap[b].Provision += Number(r['Provision'] || 0);
    }
  });
  const revenueByBank = Object.entries(revByBankMap)
    .map(([bank, v]) => ({ bank, Revenue: safeM(v.Revenue), Provision: safeM(v.Provision) }))
    .sort((a, b) => b.Revenue - a.Revenue);

  const loanOps = {
    disbYTD:           safeM(c15?.[0]?.['SUM(approved_amount::NUMERIC)'] ?? null),
    disbYest:          safeM(c19?.[0]?.['SUM(approved_amount::NUMERIC)'] ?? null),
    kifiyaShare:       safeM(c29?.[0]?.['SUM(total_kifiya_share::NUMERIC)'] ?? null),
    opIncome:          opIncomeSS,
    capitalDeployment: capDepSS,
    kifiyaMonthly,
    avgLoanSize,
    weeklyDisbTrend,
    disbByBank,
    cashflowProjection: (c37 || []).map(row => ({
      label:  new Date(row.projection_month).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }),
      Amount: safeM(row['Projected Cashflow'])
    }))
  };

  const rarRaw = c1?.[0] ? (Object.values(c1[0])[0] ?? null) : null;
  const risk = {
    riskAdjRevenueLTM:  safeM(rarRaw),
    riskAdjRevenueYTD:  (c10 || [])
      .filter(r => r.maturity_date != null)
      .sort((a, b) => new Date(a.maturity_date) - new Date(b.maturity_date))
      .map(r => ({
        label:   new Date(r.maturity_date).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }),
        Revenue: safeM(r.Revenue)
      })),
    netProfitBeforeTax: safeM(c27?.[0]?.['SUM(net_profit_before_tax::NUMERIC)'] ?? null),
    opIncome:           opIncomeSS,
    capitalDeployment:  capDepSS,
    provisionTrend,
    provisionPct,
  };

  // ── AR/AP Aging ──────────────────────────────────────────────────────────────
  // Each row is one open (unpaid) customer/vendor ledger entry — the bucket itself
  // isn't on the row, it's computed here from how many days past its due date the
  // snapshot's "as of" date is, same convention every standard aging report uses.
  const AGING_BUCKETS = ['Current', '1-30 Days', '31-60 Days', '61-90 Days', '90+ Days'];
  const agingBucket = (dueDate) => {
    if (!dueDate) return 'Current';
    const days = Math.floor((new Date(targetDate) - new Date(dueDate)) / 86400000);
    if (days <= 0) return 'Current';
    if (days <= 30) return '1-30 Days';
    if (days <= 60) return '31-60 Days';
    if (days <= 90) return '61-90 Days';
    return '90+ Days';
  };
  const buildAging = (rows, noField, nameField, topN = 8) => {
    if (!rows.length) return null;
    const partyTotal = {}, partyName = {}, byBucket = {}, partyBucket = {};
    const buTotal = {}, buBucket = {};
    AGING_BUCKETS.forEach(b => { byBucket[b] = 0; });
    rows.forEach(x => {
      const key = (x[noField] || 'Unknown').trim();
      const amt = num(x.remainingAmount);
      const bucket = agingBucket(x.dueDate);
      const bu = (x.globalDim2 || '').trim() || 'Unassigned';
      partyTotal[key] = (partyTotal[key] || 0) + amt;
      partyName[key] = (x[nameField] || key).trim();
      byBucket[bucket] += amt;
      if (!partyBucket[key]) partyBucket[key] = {};
      partyBucket[key][bucket] = (partyBucket[key][bucket] || 0) + amt;
      buTotal[bu] = (buTotal[bu] || 0) + amt;
      if (!buBucket[bu]) buBucket[bu] = {};
      buBucket[bu][bucket] = (buBucket[bu][bucket] || 0) + amt;
    });
    const sortedKeys = Object.keys(partyTotal).sort((a, b) => Math.abs(partyTotal[b]) - Math.abs(partyTotal[a]));
    const topKeys = sortedKeys.slice(0, topN);
    const otherKeys = sortedKeys.slice(topN);
    const seriesNames = [...topKeys.map(k => partyName[k]), ...(otherKeys.length ? ['Other'] : [])];
    // Per-bucket, per-party amounts (not just each party's grand total) — lets the
    // frontend click a bucket bar and show exactly who makes it up, not just an
    // unscoped "top parties overall" list.
    const stackedByBucket = AGING_BUCKETS.map(bucket => {
      const row = { bucket }
      topKeys.forEach(k => { row[partyName[k]] = toM(partyBucket[k]?.[bucket] || 0); });
      if (otherKeys.length) row['Other'] = toM(otherKeys.reduce((s, k) => s + (partyBucket[k]?.[bucket] || 0), 0));
      return row;
    });
    const partiesByBucket = {};
    AGING_BUCKETS.forEach(bucket => {
      partiesByBucket[bucket] = sortedKeys
        .map(k => ({ name: partyName[k], amount: toM(partyBucket[k]?.[bucket] || 0) }))
        .filter(p => p.amount !== 0)
        .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
    });
    const sortedBUs = Object.keys(buTotal).sort((a, b) => Math.abs(buTotal[b]) - Math.abs(buTotal[a]));
    const buByBucket = {};
    AGING_BUCKETS.forEach(bucket => {
      buByBucket[bucket] = sortedBUs
        .map(u => ({ unit: u, amount: toM(buBucket[u]?.[bucket] || 0) }))
        .filter(b => b.amount !== 0)
        .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
    });
    return {
      totalOutstanding: toM(Object.values(partyTotal).reduce((s, v) => s + v, 0)),
      byBucket: AGING_BUCKETS.map(b => ({ bucket: b, amount: toM(byBucket[b]) })),
      stackedByBucket,
      seriesNames,
      topParties: topKeys.map(k => ({ name: partyName[k], total: toM(partyTotal[k]) })),
      partiesByBucket,
      byBU: sortedBUs.slice(0, topN).map(u => ({ unit: u, total: toM(buTotal[u]) })),
      buByBucket
    };
  };
  const arAging = buildAging(arAgingRows, 'customerNo', 'customerName');
  const apAging = buildAging(apAgingRows, 'vendorNo', 'vendorName');

  // Procurement pages read live PO/spend/commitment endpoints that have no point-in-time
  // filter, so a historical rebuild would just stamp today's data onto an old date —
  // skipped there (the pages show "latest snapshot only"). A failure here never breaks the
  // rest of the snapshot.
  let procurement = null;
  if (bcAvail && !IS_HISTORICAL) {
    try {
      procurement = await buildProcurement(targetDate, bypassCache);
      const ep = procurement.endpoints;
      console.log(`  Procurement: ${procurement.po.rows.length} POs, ${procurement.spend.rows.length} spend lines, ${procurement.commitments.entries} commitments; endpoints ok ${Object.values(ep).filter(e => e.ok).length}/${Object.keys(ep).length}`);
    } catch (e) {
      console.warn('  Procurement build failed:', e.message);
    }
  }

  // SAFEE Budget Analysis's own 5-year overview, baked into the snapshot so the AI
  // chatbot can actually see it — the page itself fetches live from
  // /api/safee-budget/* (it needs per-year/per-period drilldowns this snapshot summary
  // doesn't carry), so without this the snapshot had no SAFEE budget data at all and
  // the assistant could never answer a SAFEE Budget question correctly. A failure here
  // never breaks the rest of the snapshot.
  let safeeBudget = null;
  if (bcAvail && !IS_HISTORICAL) {
    try {
      safeeBudget = await buildSafeeOverview({ selMonths: [] });
    } catch (e) {
      console.warn('  SAFEE Budget overview build failed:', e.message);
    }
  }

  // P&L by Business Line — BUS-003 PL / BUS-004PL / BUS-007 PL, three Account Schedules
  // added in BC specifically for this (ScheduleName values confirmed live against
  // KFT_MGT_RPT_Lines, not guessed — 'BUS-004PL' has no space before 'PL', unlike the
  // other two). Unlike M-MGT-RPT, every Total/subtotal/margin row in these three
  // schedules (Total revenue, KFT-Total Cost of Sales, Total OPEX, Net Profit, EBITDA,
  // both margin %) is a byte-for-byte copy of the company-wide M-MGT-RPT formulas —
  // e.g. "Total revenue" sums all 14 company-wide revenue accounts (5013-5026) in all
  // three schedules alike. Using those rows as written would show the same
  // whole-company total on all three business-line pages. Only the individually
  // hand-picked leaf accounts are genuinely scoped to that line — identified as rows
  // where Totaling is literally just the row's own account number (not a formula) and
  // Indentation > 0 (which excludes the section-header rows that reuse an anchor
  // account number, e.g. "Revenue" itself sits on account 5010 at Indentation 0). Every
  // total below is computed locally from just those leaf accounts.
  const BUSINESS_LINE_SCHEDULES = [
    { code: 'BUS-003', name: 'Sharia Finance & Market Solutions',  scheduleName: 'BUS-003 PL' },
    { code: 'BUS-004', name: 'Smart Mobility',                     scheduleName: 'BUS-004PL'  },
    { code: 'BUS-007', name: 'Financial & Market Linkage Solutions', scheduleName: 'BUS-007 PL' }
  ];
  let businessLines = [];
  if (bcAvail) {
    try {
      const { mgtLines: mgtLinesForBL } = await getBcStatic();
      const monthsForBL = Array.from({ length: lastDataM + 1 }, (_, i) => i);
      const months = monthsForBL.length || 1;

      businessLines = BUSINESS_LINE_SCHEDULES.map(({ code, name, scheduleName }) => {
        const detailRows = mgtLinesForBL.filter(r =>
          r.ScheduleName === scheduleName && r.TotalingType === 'Posting Accounts' &&
          r.RowNo && r.Totaling === r.RowNo && Number(r.Indentation) > 0
        );

        const revenueLines = [], cosLines = [], opexLines = [], salaryLines = [];
        detailRows.forEach(r => {
          const acct = r.RowNo;
          const line = { account: acct, description: r.Description || acct };
          if (inRange(acct, CONFIG.ranges.revenue)) revenueLines.push(line);
          else if (inRange(acct, CONFIG.ranges.cosBpass) || inRange(acct, CONFIG.ranges.cosProduct)) cosLines.push(line);
          else if (inRange(acct, CONFIG.ranges.salaries)) salaryLines.push(line);
          else if (inRange(acct, CONFIG.ranges.opexA) || inRange(acct, CONFIG.ranges.opexB)) opexLines.push(line);
        });

        // Per-account monthly series (actual + budget), so the frontend can recompute
        // every figure on this page — KPI cards, P&L statement, mix tables, takeaways —
        // for any month/quarter selection, the same way Financial Performance's dimActual
        // lets it recompute under a VC/BU filter without another round trip. Budget is
        // summed the same way every other budget figure in this file is (Math.abs, since
        // BC's budget entries aren't credit/debit-signed the way GL postings are) — kept
        // even if these niche accounts turn out to carry no budget, so the page degrades
        // to actual-only rather than breaking.
        const acctMonthly = acct => {
          const arr = Array(12).fill(0);
          actuals.forEach(x => {
            if (String(x.accountNo) !== acct) return;
            const mi = x.postingDate ? new Date(x.postingDate).getUTCMonth() : -1;
            if (mi >= 0) arr[mi] += num(x.amount);
          });
          return arr;
        };
        const acctMonthlyBudget = acct => {
          const arr = Array(12).fill(0);
          budgets.forEach(x => {
            if (String(x.accountNo) !== acct) return;
            const mi = x.budgetDate ? new Date(x.budgetDate).getUTCMonth() : -1;
            if (mi >= 0) arr[mi] += Math.abs(num(x.amount));
          });
          return arr;
        };
        const sumArrays = arrs => Array(12).fill(0).map((_, i) => arrs.reduce((s, a) => s + a[i], 0));
        const sumAll = arr => arr.reduce((s, v) => s + v, 0);

        [...revenueLines, ...cosLines, ...salaryLines, ...opexLines].forEach(l => {
          l.monthly = acctMonthly(l.account);
          l.budgetMonthly = acctMonthlyBudget(l.account);
        });

        // Revenue accounts are credit-normal (negative in GL postings) — negated here,
        // same convention as every other revenue figure in this file.
        const revenueMonthly       = sumArrays(revenueLines.map(l => l.monthly)).map(v => -v);
        const revenueBudgetMonthly = sumArrays(revenueLines.map(l => l.budgetMonthly));
        const costOfSalesMonthly       = sumArrays(cosLines.map(l => l.monthly));
        const costOfSalesBudgetMonthly = sumArrays(cosLines.map(l => l.budgetMonthly));
        const salariesMonthly       = sumArrays(salaryLines.map(l => l.monthly));
        const salariesBudgetMonthly = sumArrays(salaryLines.map(l => l.budgetMonthly));
        const opexMonthly       = sumArrays(opexLines.map(l => l.monthly));
        const opexBudgetMonthly = sumArrays(opexLines.map(l => l.budgetMonthly));

        const revenue  = sumAll(revenueMonthly);
        const cos      = sumAll(costOfSalesMonthly);
        const salaries = sumAll(salariesMonthly);
        const opex     = sumAll(opexMonthly);
        const revenueBudget  = sumAll(revenueBudgetMonthly);
        const costOfSalesBudget = sumAll(costOfSalesBudgetMonthly);
        const salariesBudget = sumAll(salariesBudgetMonthly);
        const opexBudget     = sumAll(opexBudgetMonthly);

        const grossProfit  = revenue - cos;
        const totalOpex    = salaries + opex;
        const ebitda        = grossProfit - totalOpex; // Net Profit === EBITDA here: these
        // schedules allocate no Depreciation/Amortization or Financial Costs per line
        // (same as the sample reports — "Net profit" and "EBITDA (as reported)" always
        // matched), so there is nothing further to subtract.
        const grossProfitBudget = revenueBudget - costOfSalesBudget;
        const totalOpexBudget   = salariesBudget + opexBudget;
        const ebitdaBudget      = grossProfitBudget - totalOpexBudget;
        const grossMarginPct  = revenue ? Math.round(grossProfit / revenue * 1000) / 10 : null;
        const ebitdaMarginPct = revenue ? Math.round(ebitda / revenue * 1000) / 10 : null;

        // Per-account revenue mix, actual only, sorted largest first — a zero-actual line
        // still appears, since a configured account with no postings yet is itself worth
        // surfacing (the sample reports call this out explicitly as a "diversification gap").
        const revenueMix = revenueLines.map(l => {
          const amt = -sumAll(l.monthly);
          return { description: l.description, account: l.account, actual: toM(amt), pct: revenue ? Math.round(amt / revenue * 1000) / 10 : 0 };
        }).sort((a, b) => b.actual - a.actual);

        const opexDetail = [...salaryLines, ...opexLines].map(l => {
          const amt = sumAll(l.monthly);
          return { description: l.description, account: l.account, actual: toM(amt) };
        }).sort((a, b) => b.actual - a.actual);

        // Per-account Cost of Sales breakdown, same shape as revenueMix — the P&L
        // statement table lists these individually (e.g. "FMLS Project" vs "Financial
        // and Market Linkage solutions"), not just the Cost of Sales total.
        const costOfSalesMix = cosLines.map(l => {
          const amt = sumAll(l.monthly);
          return { description: l.description, account: l.account, actual: toM(amt), pct: cos ? Math.round(amt / cos * 1000) / 10 : 0 };
        }).sort((a, b) => b.actual - a.actual);

        const avgMonthlyRevenueM = toM(revenue / months);
        const avgMonthlyEbitdaM  = toM(ebitda / months);

        // Deterministic, number-driven key takeaways — same substance as the hand-built
        // sample reports (concentration, margin, unallocated OPEX, zero-revenue lines,
        // run-rate), computed from the actual figures rather than fixed wording.
        const takeaways = [];
        const nonZeroMix = revenueMix.filter(r => r.actual !== 0);
        const zeroMix = revenueMix.filter(r => r.actual === 0);
        if (revenue !== 0) {
          if (nonZeroMix.length > 1) {
            takeaways.push(`Revenue of ETB ${toM(revenue)}M across ${nonZeroMix.length} active revenue line(s); ${nonZeroMix[0].description} alone contributes ${nonZeroMix[0].pct}%.`);
          } else if (nonZeroMix.length === 1) {
            takeaways.push(`Revenue of ETB ${toM(revenue)}M, entirely from ${nonZeroMix[0].description}.`);
          }
          takeaways.push(`Cost of sales of ETB ${toM(cos)}M (${Math.round(cos / revenue * 1000) / 10}% of revenue) gives a gross margin of ${grossMarginPct}%.`);
        }
        if (salaries === 0 && opex === 0) {
          takeaways.push(`No salaries or OPEX are allocated to this line, so EBITDA of ETB ${toM(ebitda)}M does not reflect fully-loaded profitability.`);
        } else if (salaries === 0) {
          takeaways.push(`No salaries are allocated; OPEX of ETB ${toM(opex)}M is included, but EBITDA is still not fully-loaded profitability.`);
        }
        if (zeroMix.length > 0) {
          takeaways.push(`${zeroMix.map(r => r.description).join(', ')} ${zeroMix.length > 1 ? 'are' : 'is'} set up but recorded no revenue in the period.`);
        }
        if (revenue !== 0) {
          takeaways.push(`Run-rate of ETB ${avgMonthlyRevenueM}M revenue per month implies ETB ${toM(revenue / months * 12)}M on a 12-month basis.`);
        }

        return {
          code, name, scheduleName, months,
          revenue: toM(revenue),
          costOfSales: toM(cos),
          grossProfit: toM(grossProfit),
          grossMarginPct,
          salaries: toM(salaries),
          opex: toM(opex),
          totalOpex: toM(totalOpex),
          netProfit: toM(ebitda),
          ebitda: toM(ebitda),
          ebitdaMarginPct,
          // Budget YTD — null-safe for the frontend badge: these niche per-line accounts
          // may carry no budget postings at all, in which case every *Budget field is 0
          // and the UI should just omit the "vs budget" comparison rather than show it.
          revenueBudget: toM(revenueBudget),
          costOfSalesBudget: toM(costOfSalesBudget),
          grossProfitBudget: toM(grossProfitBudget),
          totalOpexBudget: toM(totalOpexBudget),
          ebitdaBudget: toM(ebitdaBudget),
          avgMonthlyRevenue: avgMonthlyRevenueM,
          avgMonthlyEbitda: avgMonthlyEbitdaM,
          costOfSalesToRevenuePct: revenue ? Math.round(cos / revenue * 1000) / 10 : null,
          opexToRevenuePct: revenue ? Math.round(totalOpex / revenue * 1000) / 10 : null,
          revenueMix,
          costOfSalesMix,
          opexDetail,
          takeaways,
          // Monthly series (actual + budget), scaled to ETB millions like every other
          // figure in this snapshot (toM) — for client-side period filtering/MoM/QoQ, same
          // (category, month) shape Financial Performance's monthlyLines already uses.
          monthly: {
            revenue: revenueMonthly.map(toM), revenueBudget: revenueBudgetMonthly.map(toM),
            costOfSales: costOfSalesMonthly.map(toM), costOfSalesBudget: costOfSalesBudgetMonthly.map(toM),
            salaries: salariesMonthly.map(toM), salariesBudget: salariesBudgetMonthly.map(toM),
            opex: opexMonthly.map(toM), opexBudget: opexBudgetMonthly.map(toM),
          },
          // Per-account monthly series (also scaled to M), for recomputing revenueMix/
          // costOfSalesMix/opexDetail and the full P&L statement under any period filter.
          accounts: {
            revenue: revenueLines.map(l => ({ account: l.account, description: l.description, monthly: l.monthly.map(toM), budgetMonthly: l.budgetMonthly.map(toM) })),
            costOfSales: cosLines.map(l => ({ account: l.account, description: l.description, monthly: l.monthly.map(toM), budgetMonthly: l.budgetMonthly.map(toM) })),
            salaries: salaryLines.map(l => ({ account: l.account, description: l.description, monthly: l.monthly.map(toM), budgetMonthly: l.budgetMonthly.map(toM) })),
            opex: opexLines.map(l => ({ account: l.account, description: l.description, monthly: l.monthly.map(toM), budgetMonthly: l.budgetMonthly.map(toM) })),
          },
        };
      });
    } catch (e) {
      console.warn('  Business Line P&L build failed:', e.message);
    }
  }

  console.timeEnd('[profile] TOTAL');
  return {
    asOf: new Date(targetDate + 'T12:00:00').toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }),
    budgetActual,
    budgetActualIfrs18,
    budgetOverview,
    corporateBudget,
    safeeBudget,
    cashflow,
    reports,
    balanceSheet,
    tax,
    hr,
    hrReview,
    employeeCost,
    lending,
    loanOps,
    risk,
    dimensionNames,
    financialSS: { revenueByBank },
    arAging,
    apAging,
    procurement,
    businessLines
  };
}

module.exports = { buildSnapshot, buildDirectCashflow, buildBankCollections, refreshBcStatic };

