// Agentic AI — domain lookup tools (Finance, HR, Employee Cost, Procurement, Aging, Tax,
// Collections/Disbursements). Merged into ai-tools.js's TOOLS list.
//
// Why these exist: the chatbot used to answer from a JSON dump of whichever page the user
// was on, sliced to 20,000 characters. That (a) failed outright when the dump pushed the
// request past the provider's token limit ("AI service returned an error"), (b) cut data
// off mid-way so answers were guessed from fragments, and (c) couldn't answer anything
// about another page. Each tool here instead returns a small, labelled summary for one
// area, scoped to the month/year asked about, straight from the latest synced snapshot —
// the same figures the dashboard pages show.
//
// Units are stated in every result (`units`) because the snapshot mixes them: P&L, tax,
// aging, collections and disbursements are ETB millions; employee cost and procurement
// are whole ETB.
const db = require('../db');

// The snapshot is a few MB of JSON — parse it once per sync, not once per tool call.
let _cache = { id: null, data: null };
function snapshot() {
  const row = db.prepare('SELECT id, data FROM snapshots ORDER BY snapshot_date DESC, id DESC LIMIT 1').get();
  if (!row) return null;
  if (_cache.id !== row.id) _cache = { id: row.id, data: JSON.parse(row.data) };
  return _cache.data;
}

const FULL_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const ABBR = FULL_MONTHS.map(m => m.slice(0, 3));
const r1 = n => (n == null || isNaN(n) ? null : Math.round(n * 10) / 10);
const r0 = n => (n == null || isNaN(n) ? null : Math.round(n));

// Accepts "2026-11", "November 2026", "Nov 2026", "nov" → { year, mi } (mi = 0-11).
function parseMonth(s, defaultYear) {
  if (!s) return null;
  const str = String(s).trim();
  let m = /^(\d{4})-(\d{1,2})$/.exec(str);
  if (m) return { year: Number(m[1]), mi: Number(m[2]) - 1 };
  m = /^([a-z]+)\.?\s*(\d{4})?$/i.exec(str);
  if (m) {
    const mi = ABBR.findIndex(a => a.toLowerCase() === m[1].slice(0, 3).toLowerCase());
    if (mi >= 0) return { year: m[2] ? Number(m[2]) : defaultYear, mi };
  }
  return null;
}
const snapYear = snap => Number(String(snap?.asOf || '').match(/\d{4}/)?.[0]) || new Date().getFullYear();
const fullLabel = ({ year, mi }) => `${FULL_MONTHS[mi]} ${year}`;
// Common schema fragment for month/year scoped tools.
const MONTH_PARAMS = {
  month: { type: 'string', description: 'One month, as YYYY-MM (e.g. "2026-11") or "November 2026" — only when the user asks about a specific month. Omit it otherwise to get the whole year / latest figures.' },
  year:  { type: 'string', description: 'Calendar year, e.g. "2026". Defaults to the current year.' },
};
const noData = what => ({ error: `No ${what} in the latest snapshot yet.` });
const deptName = (snap, code) => snap?.dimensionNames?.[code] || snap?.hr?.deptDisplayNames?.[code] || code;

// ── HR ──────────────────────────────────────────────────────────────────────────────
const getHrSummary = {
  name: 'get_hr_summary',
  description: 'HR / People figures: headcount (current, or at the end of a given month), joiners, leavers and turnover rate for a month, the monthly turnover series for a year, annual and trailing-12-month turnover rates, and headcount split by gender, employee type, department, virtual company and location. Use for any headcount, hiring, attrition or turnover question.',
  parameters: { type: 'object', properties: MONTH_PARAMS },
  handler: async ({ month, year }) => {
    const snap = snapshot();
    const hr = snap?.hr;
    if (!hr) return noData('HR data');
    const y = Number(year) || snapYear(snap);
    const pm = parseMonth(month, y);
    const series = (hr.turnoverByYear?.[pm?.year || y] || hr.turnover || [])
      .map(t => ({ month: t.label, joiners: t.joiners, leavers: t.leavers, turnoverRatePct: t.rate }));
    const out = {
      asOf: snap.asOf,
      notes: 'Monthly turnover rate % = leavers in the month ÷ headcount, as the HR Analysis page shows it. A month still in progress only counts leavers recorded so far.',
      currentHeadcount: hr.total,
      annualTurnoverRatePct: Object.fromEntries(Object.entries(hr.turnoverSummaryByYear || {}).map(([k, v]) => [k, v.rate])),
      trailing12MonthTurnoverRatePct: hr.turnoverRate12mo,
    };
    if (pm) {
      const label = fullLabel(pm);
      const t = series.find(s => s.month === label);
      const hc = hr.headcountEvolution?.find(h => h.label === label);
      out.month = label;
      out.monthFigures = t || null;
      out.headcountEndOfMonth = hc ? { total: hc.count, male: hc.male, female: hc.female, ethiopia: hc.eth, hub: hc.hub } : null;
      if (!t && !hc) out.error = `No HR figures for ${label}. Months available: ${series.map(s => s.month).join(', ')}`;
    } else {
      out.monthlyTurnover = series;
      out.headcountByMonth = (hr.headcountEvolution || []).map(h => ({ month: h.label, headcount: h.count }));
    }
    out.currentSplit = {
      byGender: hr.byGender,
      byEmployeeType: (hr.byType || []).map(t => ({ type: t.type, count: t.count, male: t.male, female: t.female })),
      byDepartment: (hr.byDept || []).slice(0, 15).map(d => ({ department: deptName(snap, d.dept), count: d.count, male: d.male, female: d.female })),
      byVirtualCompany: hr.byVirtualCompany,
      byLocation: (hr.byLocation || []).slice(0, 10),
      hqVsField: hr.hqFieldSplit,
    };
    return out;
  }
};

// ── Employee cost ───────────────────────────────────────────────────────────────────
const getEmployeeCost = {
  name: 'get_employee_cost',
  description: 'Employee / payroll cost: monthly payroll totals (standard staff, programme staff, consultants), totals by payroll source (KIFIYA corporate vs SAFEE programme), by virtual company and the top departments. Use for salary, payroll, staff cost or cost-to-company questions (for one person, use find_employee).',
  parameters: { type: 'object', properties: MONTH_PARAMS },
  handler: async ({ month, year }) => {
    const snap = snapshot();
    const ec = snap?.employeeCost;
    if (!ec) return noData('employee cost data');
    const y = Number(year) || snapYear(snap);
    const pm = parseMonth(month, y);
    const byType = new Map((ec.monthlyByType || []).map(m => [m.label, m]));
    const months = (ec.monthly || []).filter(m => (pm ? m.label === fullLabel(pm) : m.label.endsWith(String(y))))
      .map(m => ({ month: m.label, total: r0(m.total), standard: r0(byType.get(m.label)?.standard), programme: r0(byType.get(m.label)?.programme), consultant: r0(byType.get(m.label)?.consultant) }));
    const deptKey = pm ? fullLabel(pm) : null;
    const topDepts = (ec.buDrillDown || []).map(b => ({
      businessUnit: b.buName || b.buCode,
      cost: r0(deptKey ? b.monthTotals?.[deptKey] : Object.entries(b.monthTotals || {}).filter(([k]) => k.endsWith(String(y))).reduce((s, [, v]) => s + (v || 0), 0)),
    })).filter(d => d.cost).sort((a, b) => b.cost - a.cost).slice(0, 12);
    return {
      asOf: snap.asOf, units: 'ETB (whole birr)',
      period: pm ? fullLabel(pm) : String(y),
      periodTotal: r0(months.reduce((s, m) => s + (m.total || 0), 0)),
      months,
      topBusinessUnits: topDepts,
      allTimeByPayrollSource: ec.byPayrollSource,
      allTimeByVirtualCompany: ec.byVirtualCompany,
      notes: 'allTime* totals cover every payroll month in the data (since January 2025), not just the period asked about.',
    };
  }
};

// ── Financial performance (P&L) ─────────────────────────────────────────────────────
// Same recomputation Financial Performance / Executive Overview do for a period selection.
function plForMonths(snap, months) {
  const A = snap.budgetActual?.dimActual || [], B = snap.budgetActual?.dimBudget || [];
  const sum = (rows, metric) => rows.filter(r => months.includes(r.mi) && r.metric === metric).reduce((s, r) => s + r.amount, 0);
  const rev = sum(A, 'rev'), cos = sum(A, 'cos'), sal = sum(A, 'sal'), opex = sum(A, 'opex'), fin = sum(A, 'fin'), office = sum(A, 'office'), da = sum(A, 'da');
  const revB = sum(B, 'rev'), cosB = sum(B, 'cos'), salB = sum(B, 'sal'), opexB = sum(B, 'opex'), finB = sum(B, 'fin'), officeB = sum(B, 'office'), daB = sum(B, 'da');
  // BC's formulas: EBITDA also subtracts account 8341; Net Profit = EBITDA − Depreciation − Financial Costs.
  const gp = rev - cos, gpB = revB - cosB, eb = gp - sal - opex - office, ebB = gpB - salB - opexB - officeB;
  const line = (name, a, b) => ({ line: name, actual: r1(a), budget: r1(b), pctOfBudget: b ? r1((a / b) * 100) : null });
  return [
    line('Revenue', rev, revB), line('Cost of Sales', cos, cosB), line('Gross Profit', gp, gpB),
    { line: 'Gross Margin %', actual: rev ? r1((gp / rev) * 100) : null, budget: revB ? r1((gpB / revB) * 100) : null },
    line('Salaries (OPEX)', sal, salB), line('Other operating expenses', opex, opexB), line('Expenses (total)', sal + opex, salB + opexB),
    line('Financial Costs', fin, finB), line('EBITDA', eb, ebB),
    { line: 'EBITDA Margin %', actual: rev ? r1((eb / rev) * 100) : null, budget: revB ? r1((ebB / revB) * 100) : null },
    line('Net Profit', eb - da - fin, ebB - daB - finB),
  ];
}

const getFinancialPerformance = {
  name: 'get_financial_performance',
  description: 'Company P&L (Financial Performance): revenue, cost of sales, gross profit and margin, salaries, operating expenses, financial costs, EBITDA and margin, net profit — actual vs budget — year to date or for one month, plus the monthly revenue budget-vs-actual series and the headline financial ratios (margins, current ratio, debt/equity…). Use for revenue, profit, EBITDA, expense or budget-attainment questions.',
  parameters: {
    type: 'object',
    properties: {
      month: MONTH_PARAMS.month,
      quarter: { type: 'string', description: 'A quarter of the current year: "Q1".."Q4". Omit for year to date.' },
    }
  },
  handler: async ({ month, quarter }) => {
    const snap = snapshot();
    if (!snap?.budgetActual) return noData('financial performance data');
    const y = snapYear(snap);
    const labels = snap.budgetOverview?.monthly?.labels || [];
    const pm = parseMonth(month, y);
    const q = /^q([1-4])$/i.exec(String(quarter || '').trim());
    let period = `Year to date ${y} (through ${snap.asOf})`, lines;
    if (pm) {
      if (pm.year !== y) return { error: `Only ${y} is in the latest snapshot; ${fullLabel(pm)} isn't available.` };
      period = fullLabel(pm); lines = plForMonths(snap, [pm.mi]);
    } else if (q) {
      const ms = [0, 1, 2].map(i => (Number(q[1]) - 1) * 3 + i).filter(i => i < labels.length);
      period = `Q${q[1]} ${y}`; lines = plForMonths(snap, ms);
    } else {
      lines = (snap.budgetActual.lines || []).map(l => ({ line: l.name, actual: l.actual, budget: l.budget, pctOfBudget: !l.isPercent && l.budget ? r1((l.actual / l.budget) * 100) : null }));
    }
    const mo = snap.budgetOverview?.monthly;
    return {
      asOf: snap.asOf, units: 'ETB millions (margins in %)', period, lines,
      monthlyRevenue: labels.map((l, i) => ({ month: `${l} ${y}`, actual: mo.actual?.[i], budget: mo.budget?.[i] })),
      ratios: snap.reports?.ratios,
      notes: 'Year-to-date figures are the server\'s exact totals; single months and quarters are recomputed from monthly detail like the Financial Performance page does, so twelve months summed may differ slightly from YTD.',
    };
  }
};

const getBusinessLines = {
  name: 'get_business_line_pl',
  description: 'P&L by business line (each business unit\'s own P&L schedule): revenue, cost of sales, gross profit and margin, expenses, EBITDA and net profit, with revenue budget. Use for questions comparing or naming business lines / business units\' profitability.',
  parameters: { type: 'object', properties: {} },
  handler: async () => {
    const snap = snapshot();
    if (!snap?.businessLines?.length) return noData('business line P&L data');
    return {
      asOf: snap.asOf, units: 'ETB millions (margins in %), year to date',
      businessLines: snap.businessLines.map(b => ({
        code: b.code, name: b.name, revenue: b.revenue, revenueBudget: b.revenueBudget, costOfSales: b.costOfSales,
        grossProfit: b.grossProfit, grossMarginPct: b.grossMarginPct, totalExpenses: b.totalOpex, ebitda: b.ebitda,
        ebitdaMarginPct: b.ebitdaMarginPct, netProfit: b.netProfit,
      })),
    };
  }
};

// ── Collections & disbursements ─────────────────────────────────────────────────────
const getCollections = {
  name: 'get_collections_and_disbursements',
  description: 'Cash collections (money received into the bank accounts) and loan disbursements, by month and year to date, plus collections by bank. Use for collections, cash received, disbursement or loans-issued questions.',
  parameters: { type: 'object', properties: { month: MONTH_PARAMS.month } },
  handler: async ({ month }) => {
    const snap = snapshot();
    if (!snap?.cashflow) return noData('collections data');
    const y = snapYear(snap);
    const labels = snap.cashflow.monthlyCollections?.labels || [];
    const coll = snap.cashflow.monthlyCollections?.data || [];
    const disb = snap.lending?.disbursementsMonthly || [];
    const rows = labels.map((l, i) => ({ month: `${FULL_MONTHS[i]} ${y}`, collections: coll[i] ?? null, disbursements: disb[i] ?? null }));
    const pm = parseMonth(month, y);
    return {
      asOf: snap.asOf, units: 'ETB millions',
      ...(pm ? { month: fullLabel(pm), figures: rows.find(r => r.month === fullLabel(pm)) || { error: 'Month not in the latest snapshot.' } } : {}),
      yearToDate: { collections: r1(coll.reduce((s, v) => s + (v || 0), 0)), disbursements: snap.lending?.disbursementsYTD ?? null },
      byMonth: rows,
      collectionsByBank: snap.cashflow.collectionsByBank,
    };
  }
};

// ── Aging & tax ─────────────────────────────────────────────────────────────────────
const getAging = {
  name: 'get_aging',
  description: 'Accounts receivable (what customers owe us) or accounts payable (what we owe suppliers) aging: total outstanding, amounts by age bucket (current, 1-30, 31-60, 61-90, 90+ days), the largest parties and the split by business unit.',
  parameters: {
    type: 'object',
    properties: { type: { type: 'string', enum: ['receivable', 'payable'], description: '"receivable" (AR) or "payable" (AP).' } },
    required: ['type']
  },
  handler: async ({ type }) => {
    const snap = snapshot();
    const a = type === 'payable' ? snap?.apAging : snap?.arAging;
    if (!a) return noData(`${type} aging data`);
    return {
      asOf: snap.asOf, units: 'ETB millions', type,
      totalOutstanding: a.totalOutstanding, byBucket: a.byBucket,
      topParties: (a.topParties || []).slice(0, 10),
      byBusinessUnit: (a.byBU || []).slice(0, 10),
    };
  }
};

const getTax = {
  name: 'get_tax_summary',
  description: 'Tax position: outstanding balance by tax type (VAT, withholding, income tax, pension…) and each type\'s monthly movement this year.',
  parameters: { type: 'object', properties: {} },
  handler: async () => {
    const snap = snapshot();
    const t = snap?.tax;
    if (!t) return noData('tax data');
    return {
      asOf: t.asOf || snap.asOf, units: 'ETB millions (negative = liability owed)',
      byType: (t.byType || []).map(x => ({ type: x.type, outstanding: x.outstanding, monthly: (x.monthly?.labels || []).map((l, i) => ({ month: l, amount: x.monthly.data?.[i] })) })),
    };
  }
};

// ── Procurement ─────────────────────────────────────────────────────────────────────
const sumBy = (rows, f) => rows.reduce((s, r) => s + (f(r) || 0), 0);
const groupTop = (rows, keyFn, valFn, n = 8) => {
  const m = new Map();
  rows.forEach(r => { const k = keyFn(r) || '(none)'; const g = m.get(k) || { name: k, count: 0, total: 0 }; g.count++; g.total += valFn(r) || 0; m.set(k, g); });
  return [...m.values()].sort((a, b) => b.total - a.total || b.count - a.count).slice(0, n).map(g => ({ ...g, total: r0(g.total) }));
};
const days = (a, b) => (a && b ? (new Date(b) - new Date(a)) / 86400000 : null);
const avg = xs => (xs.length ? r1(xs.reduce((s, x) => s + x, 0) / xs.length) : null);
const median = xs => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return r1(s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2); };
const stage = rows => {
  const ap = rows.filter(r => r.sent && r.appr).map(r => Math.max(0, days(r.sent, r.appr)));
  return { documents: rows.length, approved: ap.length, avgApprovalDays: avg(ap), medianApprovalDays: median(ap), rejected: rows.filter(r => r.rej > 0).length, pendingNow: rows.filter(r => r.pend).length };
};

const getProcurement = {
  name: 'get_procurement_summary',
  description: 'Procurement figures for a year or one month. topic: "spend" (posted purchase-invoice spend by month, category, vendor, business unit; plus foreign-currency purchase payment vouchers), "purchase_orders" (POs by status/vendor/currency), "requisitions" (purchase requisitions by status, rejected, pending approval, raised-to-released SLA), "cycle_time" (days in approval for requisitions, POs and payment vouchers; PR→PO hand-off), "budget" (procurement budget vs commitments), or "overview" (headline figures from all of these).',
  parameters: {
    type: 'object',
    properties: {
      topic: { type: 'string', enum: ['overview', 'spend', 'purchase_orders', 'requisitions', 'cycle_time', 'budget'] },
      ...MONTH_PARAMS,
    },
    required: ['topic']
  },
  handler: async ({ topic, month, year }) => {
    const snap = snapshot();
    const p = snap?.procurement;
    if (!p) return noData('procurement data');
    const y = Number(year) || Number(p.procYear) || snapYear(snap);
    const pm = parseMonth(month, y);
    const inP = d => !!d && d.slice(0, 4) === String(pm?.year || y) && (!pm || Number(d.slice(5, 7)) - 1 === pm.mi);
    const period = pm ? fullLabel(pm) : String(y);
    const buName = c => deptName(snap, c);
    const out = { asOf: snap.asOf, units: 'ETB (whole birr) unless a currency is named; days are calendar days', period };
    const want = t => topic === 'overview' || topic === t;

    if (want('spend')) {
      const sp = (p.spend?.rows || []).filter(r => inP(r.d));
      const ppv = (p.cycle?.pv || []).filter(v => inP(v.raised) && v.cur !== 'ETB');
      out.spend = {
        source: 'Posted purchase-invoice lines, ex-VAT',
        total: r0(sumBy(sp, r => r.amt)), invoices: new Set(sp.map(r => r.doc)).size, vendors: new Set(sp.map(r => r.vn)).size,
        ...(topic === 'spend' ? {
          byMonth: groupTop(sp, r => r.d.slice(0, 7), r => r.amt, 24).sort((a, b) => a.name.localeCompare(b.name)),
          byCategory: groupTop(sp, r => r.t, r => r.amt), topVendors: groupTop(sp, r => r.v?.trim() || r.vn, r => r.amt, 10),
          byBusinessUnit: groupTop(sp, r => buName(r.bu), r => r.amt, 10),
        } : {}),
        foreignCurrencyPayments: {
          source: 'Purchase payment vouchers (PPV) in a foreign currency — foreign purchases are paid this way, not invoiced in foreign currency',
          vouchers: ppv.length, etbEquivalent: r0(sumBy(ppv, v => v.etb)),
          byCurrency: groupTop(ppv, v => v.cur, v => v.amt), byPayeeType: groupTop(ppv, v => v.kind, v => v.etb),
          ...(topic === 'spend' ? { topPayees: groupTop(ppv, v => `${v.payTo} (${v.cur})`, v => v.amt, 8) } : {}),
        },
      };
    }
    if (want('purchase_orders')) {
      const po = (p.po?.rows || []).filter(r => inP(r.od));
      const etb = po.filter(r => r.cur === 'ETB');
      out.purchaseOrders = {
        count: po.length, valueETB: r0(sumBy(etb, r => r.amt)),
        byStatus: groupTop(etb, r => r.st, r => r.amt),
        ...(topic === 'purchase_orders' ? { topVendors: groupTop(etb, r => r.v || r.vn, r => r.amt, 10), byBusinessUnit: groupTop(etb, r => buName(r.bu), r => r.amt, 10) } : {}),
        foreignCurrency: groupTop(po.filter(r => r.cur !== 'ETB'), r => r.cur, r => r.amt),
      };
    }
    if (want('requisitions')) {
      const pr = (p.requisitions?.rows || []).filter(r => inP(r.d));
      const etb = pr.filter(r => r.cur === 'ETB');
      const sla = pr.filter(r => r.st === 'Released' && r.d && r.rel).map(r => Math.max(0, days(r.d, r.rel)));
      const pend = (p.pendingPr?.rows || []).filter(r => inP(r.d));
      out.requisitions = {
        count: pr.length, valueETB: r0(sumBy(etb, r => r.amt)),
        byStatus: groupTop(pr, r => r.st, r => (r.cur === 'ETB' ? r.amt : 0)),
        rejected: { count: pr.filter(r => r.rej > 0).length, laterReleased: pr.filter(r => r.rej > 0 && r.st === 'Released').length, note: 'A rejected requisition returns to Open in Business Central; counted from approval history.' },
        slaRaisedToReleased: { released: sla.length, avgDays: avg(sla), medianDays: median(sla) },
        pendingApproval: { count: pend.length, valueETB: r0(sumBy(pend.filter(r => r.cur === 'ETB'), r => r.amt)) },
        ...(topic === 'requisitions' ? { byRequester: groupTop(pr, r => r.u, r => (r.cur === 'ETB' ? r.amt : 0), 10), largest: [...etb].sort((a, b) => b.amt - a.amt).slice(0, 5).map(r => ({ no: r.no, payee: r.v, status: r.st, amount: r0(r.amt), description: r.desc })) } : {}),
      };
    }
    if (want('cycle_time')) {
      const c = p.cycle;
      if (c) {
        const po = (c.po || []).filter(r => inP(r.raised));
        const linked = po.filter(r => r.pr && r.prSent);
        const prAll = [...(c.pr || []).filter(r => inP(r.raised)), ...linked.map(r => ({ sent: r.prSent, appr: r.prAppr, rej: r.prRej }))];
        const handoff = linked.filter(r => r.prAppr && r.sent).map(r => Math.max(0, days(r.prAppr, r.sent)));
        out.cycleTime = {
          requisitionApproval: stage(prAll), purchaseOrderApproval: stage(po), paymentVoucherApproval: stage((c.pv || []).filter(r => inP(r.raised))),
          prApprovedToPoSentAvgDays: avg(handoff),
          notes: 'Approval days = first sent for approval → final approval (includes time rejected and resubmitted). Payment vouchers can\'t be linked to their PO yet (the voucher feed has no PO number).',
        };
      }
    }
    if (want('budget')) {
      out.budget = (p.budget?.budgets || []).map(b => ({ name: b.name, currency: b.currency, allocated: r0(b.allocated), committed: r0(b.committed), utilizationPct: b.utilizationPct }));
    }
    return out;
  }
};

module.exports = {
  DOMAIN_TOOLS: [getFinancialPerformance, getBusinessLines, getHrSummary, getEmployeeCost, getCollections, getAging, getTax, getProcurement],
};
