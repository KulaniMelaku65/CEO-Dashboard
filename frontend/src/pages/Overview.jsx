import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, Cell
} from 'recharts'
import KpiCard from '../components/KpiCard.jsx'
import PeriodFilterBar, { usePeriodSelection } from '../components/PeriodFilterBar.jsx'
import { fmtETB, fmtPct, fmtNum } from '../lib/fmt.js'

const BANK_COLORS = ['#12707F', '#EB7D23', '#2E7D32', '#F39A4D', '#90D4CE', '#D32F2F', '#9BAAB8']
const AXIS_COLOR = 'var(--chart-axis)'
const GRID_COLOR = 'var(--chart-grid)'
const TOOLTIP_STYLE = { fontSize: 11, borderRadius: 8, border: '1px solid rgba(255,255,255,0.15)', background: '#0A3A46', color: '#fff' } // retheme-skip
// Tooltip text otherwise takes each bar's own colour — the grey Budget bar's is unreadable
// on the dark tooltip background — so title and rows get fixed light colours instead.
const TOOLTIP_LABEL = { color: '#FFFFFF', fontWeight: 700 }
const TOOLTIP_ITEM  = { color: '#E6F0F3' }
const FULL_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

// P&L lines for any set of months — the exact same recomputation Financial Performance
// does from the (month, virtual company, business unit) rows when a period is selected,
// so the two pages always show the same figures for the same selection.
function computeLines(dimActual, dimBudget, months) {
  const sum = (rows, metric) => rows
    .filter(r => months.includes(r.mi) && r.metric === metric)
    .reduce((s, r) => s + r.amount, 0)
  const rev = sum(dimActual, 'rev'), revB = sum(dimBudget, 'rev')
  const cos = sum(dimActual, 'cos'), cosB = sum(dimBudget, 'cos')
  const sal = sum(dimActual, 'sal'), salB = sum(dimBudget, 'sal')
  const opex = sum(dimActual, 'opex'), opexB = sum(dimBudget, 'opex')
  const fin = sum(dimActual, 'fin'), finB = sum(dimBudget, 'fin')
  const gp = rev - cos, exp = sal + opex, eb = gp - exp
  const gpB = revB - cosB, expB = salB + opexB, ebB = gpB - expB
  const round1 = n => Math.round(n * 10) / 10
  return [
    { name: 'Revenue',         actual: rev, budget: revB, higherIsBetter: true  },
    { name: 'Cost of Sales',   actual: cos, budget: cosB, higherIsBetter: false },
    { name: 'Gross Profit',    actual: gp,  budget: gpB,  higherIsBetter: true  },
    { name: 'Gross Margin %',  actual: rev ? round1(gp / rev * 100) : 0, budget: revB ? round1(gpB / revB * 100) : 0, higherIsBetter: true, isPercent: true },
    { name: 'OPEX',            actual: sal, budget: salB, higherIsBetter: false },
    { name: 'Expenses',        actual: exp, budget: expB, higherIsBetter: false },
    { name: 'Financial Costs', actual: fin, budget: finB, higherIsBetter: false },
    { name: 'EBITDA',          actual: eb,  budget: ebB,  higherIsBetter: true  },
    { name: 'EBITDA Margin %', actual: rev ? round1(eb / rev * 100) : 0, budget: revB ? round1(ebB / revB * 100) : 0, higherIsBetter: true, isPercent: true },
  ]
}

const sumAt = (arr, months) => (arr ? months.reduce((s, i) => s + (Number(arr[i]) || 0), 0) : null)
// "▲ 12.3% vs Oct" — change against the Compare To period, or null when there's none.
function changeVs(cur, prior, label) {
  if (cur == null || prior == null || !label || !prior) return null
  const pct = ((cur - prior) / Math.abs(prior)) * 100
  return `${pct >= 0 ? '▲' : '▼'} ${Math.abs(pct).toFixed(1)}% vs ${label}`
}

export default function Overview({ data }) {
  const monthly     = data.budgetOverview?.monthly
  const monthLabels = monthly?.labels || []
  const year        = String(data.asOf || '').match(/\d{4}/)?.[0] || String(new Date().getFullYear())

  // One entry per month of the current year so far (Jan → snapshot month) — the same
  // month list Financial Performance builds its Filter by Period / Compare To from.
  const mData = monthLabels.map((label, i) => ({
    label,
    Budget: monthly.budget?.[i] || 0,
    Actual: monthly.actual?.[i] || 0,
  }))
  const sel = usePeriodSelection(mData)
  const { selMonths, priorMonths, priorLabel, periodLabel } = sel
  const filtered = selMonths.length > 0
  const ytdMonths = mData.map((_, i) => i)
  const months = filtered ? [...selMonths].sort((a, b) => a - b) : ytdMonths

  // P&L: no selection → the server's own YTD lines (exact, as before); a selection → the
  // same per-month recomputation Financial Performance uses.
  const dimActual = data.budgetActual?.dimActual || []
  const dimBudget = data.budgetActual?.dimBudget || []
  const linesFor = ms => computeLines(dimActual, dimBudget, ms)
  const lines = filtered ? linesFor(months) : (data.budgetActual?.lines || [])
  const priorLines = priorMonths ? linesFor(priorMonths) : null
  const line = (ls, name) => ls?.find(l => l.name === name)

  const rev = line(lines, 'Revenue')
  const cos = line(lines, 'Cost of Sales')
  const gp = line(lines, 'Gross Profit')
  const ebitda = line(lines, 'EBITDA')
  const revPct = rev?.budget ? (rev.actual / rev.budget) * 100 : null

  // Collections = money received into the bank accounts (bank ledger inflows), month by
  // month — summed over whichever months are selected (all of them for YTD), so the YTD
  // figure and any period's figure always add up the same way.
  const collMonthly = data.cashflow?.monthlyCollections?.data
  const collections = sumAt(collMonthly, months)
  const collPrior = priorMonths ? sumAt(collMonthly, priorMonths) : null

  // Disbursements per month (accounts 6021-6022). Older snapshots only carry the YTD
  // total, so a period selection shows "—" for them until the next sync.
  const disbMonthly = data.lending?.disbursementsMonthly
  const disbursements = filtered ? (disbMonthly ? sumAt(disbMonthly, months) : null) : data.lending?.disbursementsYTD
  const disbPrior = priorMonths && disbMonthly ? sumAt(disbMonthly, priorMonths) : null

  // Headcount at the end of the selected period (last selected month), from the monthly
  // headcount history; current headcount when nothing is selected.
  const headcountAt = mi => data.hr?.headcountEvolution?.find(h => h.label === `${FULL_MONTHS[mi]} ${year}`)?.count ?? null
  const headcount = filtered ? headcountAt(months[months.length - 1]) : data.hr?.total
  const headPrior = priorMonths ? headcountAt(priorMonths[priorMonths.length - 1]) : null
  const lp = data.lending?.loanPortfolio

  const pLabel = filtered ? periodLabel : 'YTD'
  const budgetSub = (l, cur) => {
    const parts = []
    if (l?.budget) parts.push(`${fmtPct((l.actual / l.budget) * 100)} of budget`)
    const ch = changeVs(cur, line(priorLines, l?.name)?.actual, priorLabel)
    if (ch) parts.push(ch)
    return parts.join(' · ') || null
  }

  const disbByBank = data.loanOps?.disbByBank || []
  const toggleMonth = i => sel.setSelMonths(cur => (cur.includes(i) ? cur.filter(x => x !== i) : [...cur, i]))

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-extrabold text-ink mb-0.5">Executive Overview</h2>
          <p className="text-xs text-muted font-medium">
            {filtered
              ? `Viewing ${periodLabel} — all business units · uncheck it (or use Clear filters) to return to YTD`
              : `Year-to-date performance — all business units${data.asOf ? ` · through ${data.asOf}` : ''}`}
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-2.5 ml-auto">
          <PeriodFilterBar sel={sel} mData={mData} />
          {filtered && (
            <button
              onClick={sel.clearPeriod}
              className="text-[11px] font-bold px-3 py-2 rounded-xl border border-border text-muted hover:text-ink hover:border-navy transition-colors"
            >
              Clear filters
            </button>
          )}
        </div>
      </div>

      {/* KPIs */}
      <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-4 gap-4">
        <KpiCard
          label={`Revenue ${pLabel}`}
          value={`ETB ${fmtETB(rev?.actual)}`}
          sub={budgetSub(rev, rev?.actual)}
          trend={revPct != null ? (revPct >= 100 ? 'up' : 'down') : null}
        />
        <KpiCard
          label={`Cost of Sales ${pLabel}`}
          value={`ETB ${fmtETB(cos?.actual)}`}
          sub={budgetSub(cos, cos?.actual)}
          trend={cos?.actual != null ? (cos.actual <= cos?.budget ? 'up' : 'down') : null}
          accent={cos?.actual != null && cos.actual > cos?.budget ? '#D32F2F' : undefined}
        />
        <KpiCard
          label={`Gross Profit ${pLabel}`}
          value={`ETB ${fmtETB(gp?.actual)}`}
          sub={budgetSub(gp, gp?.actual)}
          trend={gp?.actual >= gp?.budget ? 'up' : 'down'}
        />
        <KpiCard
          label={`EBITDA ${pLabel}`}
          value={`ETB ${fmtETB(ebitda?.actual)}`}
          sub={[`Budget ETB ${fmtETB(ebitda?.budget)}`, changeVs(ebitda?.actual, line(priorLines, 'EBITDA')?.actual, priorLabel)].filter(Boolean).join(' · ')}
          trend={ebitda?.actual > 0 ? 'up' : 'down'}
        />
        <KpiCard
          label={`Collections ${pLabel}`}
          value={`ETB ${fmtETB(collections)}`}
          sub={changeVs(collections, collPrior, priorLabel) || 'Cash received into bank accounts'}
          trend="up"
        />
        <KpiCard
          label={`Disbursements ${pLabel}`}
          value={`ETB ${fmtETB(disbursements)}`}
          sub={filtered && !disbMonthly
            ? 'Monthly split arrives with the next sync'
            : changeVs(disbursements, disbPrior, priorLabel) || 'Loans issued'}
          trend="up"
        />
        <KpiCard
          label={filtered ? `Headcount end of ${FULL_MONTHS[months[months.length - 1]] || ''}` : 'Headcount'}
          value={fmtNum(headcount)}
          sub={changeVs(headcount, headPrior, priorLabel) || (lp ? `PAR: ${fmtPct(lp.parPct)}` : 'Active staff')}
          trend={lp ? (lp.parPct > 5 ? 'down' : 'up') : null}
        />
      </div>

      {/* Charts */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        <div className="bg-white rounded-2xl border border-border p-5 shadow-card">
          <h3 className="text-sm font-bold text-ink mb-0.5">Monthly Revenue — Budget vs Actual (ETB)</h3>
          <p className="text-[11px] text-muted mb-3">Click a month to filter the page by it</p>
          <ResponsiveContainer width="100%" height={220}>
            <BarChart data={mData} margin={{ top: 0, right: 4, left: 0, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke={GRID_COLOR} vertical={false} />
              <XAxis dataKey="label" tick={{ fontSize: 10, fill: AXIS_COLOR }} axisLine={false} tickLine={false} />
              <YAxis tickFormatter={v => fmtETB(v)} tick={{ fontSize: 10, fill: AXIS_COLOR }} axisLine={false} tickLine={false} width={46} />
              <Tooltip formatter={(v, n) => [`ETB ${fmtETB(v, 2)}`, n]} contentStyle={TOOLTIP_STYLE} labelStyle={TOOLTIP_LABEL} itemStyle={TOOLTIP_ITEM} cursor={{ fill: 'var(--chart-cursor)' }} />
              <Bar dataKey="Budget" fill="var(--chart-muted-fill)" radius={[3, 3, 0, 0]} maxBarSize={24} onClick={(_, i) => toggleMonth(i)} style={{ cursor: 'pointer' }}>
                {mData.map((_, i) => <Cell key={i} fillOpacity={!filtered || selMonths.includes(i) ? 1 : 0.35} />)}
              </Bar>
              <Bar dataKey="Actual" fill="#EB7D23" radius={[3, 3, 0, 0]} maxBarSize={24} onClick={(_, i) => toggleMonth(i)} style={{ cursor: 'pointer' }}>
                {mData.map((_, i) => <Cell key={i} fillOpacity={!filtered || selMonths.includes(i) ? 1 : 0.35} />)}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>

        <div className="bg-white rounded-2xl border border-border p-5 shadow-card">
          <h3 className="text-sm font-bold text-ink mb-4">Disbursements by Partner Bank — YTD (ETB)</h3>
          {disbByBank.length > 0 ? (
            <ResponsiveContainer width="100%" height={220}>
              <BarChart data={disbByBank} layout="vertical" margin={{ top: 0, right: 10, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke={GRID_COLOR} horizontal={false} />
                <XAxis type="number" tickFormatter={v => fmtETB(v)} tick={{ fontSize: 10, fill: AXIS_COLOR }} axisLine={false} tickLine={false} />
                <YAxis type="category" dataKey="bank" tick={{ fontSize: 10, fill: AXIS_COLOR }} axisLine={false} tickLine={false} width={64} />
                <Tooltip formatter={v => [`ETB ${fmtETB(v, 2)}`, 'Disbursements']} contentStyle={TOOLTIP_STYLE} labelStyle={TOOLTIP_LABEL} itemStyle={TOOLTIP_ITEM} />
                <Bar dataKey="Amount" radius={[0, 4, 4, 0]} maxBarSize={20}>
                  {disbByBank.map((_, i) => <Cell key={i} fill={BANK_COLORS[i % BANK_COLORS.length]} />)}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          ) : (
            <div className="h-[220px] flex items-center justify-center text-muted text-sm">No disbursements data yet</div>
          )}
        </div>
      </div>

      {/* Budget vs Actual progress bars */}
      <div className="bg-white rounded-2xl border border-border p-5 shadow-card">
        <h3 className="text-sm font-bold text-ink mb-4">P&L — Budget Attainment ({pLabel})</h3>
        <div className="space-y-4">
          {lines.map(l => {
            const hasActual = l.actual != null
            const pct = hasActual && l.budget ? (l.actual / l.budget) * 100 : null
            const good = pct != null ? (l.higherIsBetter ? pct >= 100 : pct <= 100) : null
            const color = good === null ? '#9BAAB8' : good ? '#2E7D32' : '#D32F2F'
            const fmtVal = v => (l.isPercent ? fmtPct(v) : `ETB ${fmtETB(v)}`)
            return (
              <div key={l.name}>
                <div className="flex justify-between text-xs font-semibold mb-1">
                  <span className="text-ink">{l.name}</span>
                  <span style={{ color }}>
                    {pct != null ? `${fmtPct(pct)} of budget` : 'No data yet'}
                  </span>
                </div>
                <div className="h-2 rounded-full overflow-hidden bg-bg">
                  <div className="h-full rounded-full" style={{ width: `${Math.min(Math.max(pct ?? 0, 0), 100)}%`, background: color }} />
                </div>
                <div className="flex justify-between text-[10px] text-muted mt-0.5">
                  <span>Actual: {hasActual ? fmtVal(l.actual) : '—'}</span>
                  <span>Budget: {fmtVal(l.budget)}</span>
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
