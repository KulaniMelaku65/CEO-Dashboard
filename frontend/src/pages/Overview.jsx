import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, Cell
} from 'recharts'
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
// Collections and Disbursements tiles are hidden for now — the figures are still computed below, so turning
// these back on is just flipping the flag.
const SHOW_COLLECTIONS_DISBURSEMENTS = false
// Partner-bank disbursement feed isn't connected yet — shows a "Coming soon" card instead.
const SHOW_PARTNER_BANK_CHART = false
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
  const office = sum(dimActual, 'office'), officeB = sum(dimBudget, 'office')
  const da = sum(dimActual, 'da'), daB = sum(dimBudget, 'da')
  const gp = rev - cos, exp = sal + opex, eb = gp - exp - office, net = eb - da - fin
  const gpB = revB - cosB, expB = salB + opexB, ebB = gpB - expB - officeB, netB = ebB - daB - finB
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
    { name: 'Net Profit',      actual: net, budget: netB, higherIsBetter: true  },
  ]
}

const sumAt = (arr, months) => (arr ? months.reduce((s, i) => s + (Number(arr[i]) || 0), 0) : null)

// Small line icons for the KPI cards (inherit the card's accent colour).
const ICONS = {
  revenue: <path d="M3 17l6-6 4 4 8-8M15 7h6v6" />,
  cost:    <path d="M4 3h16v18l-3-2-3 2-2-2-2 2-3-2-3 2V3zM8 8h8M8 12h8M8 16h5" />,
  profit:  <path d="M12 2l9 5-9 5-9-5 9-5zM3 12l9 5 9-5M3 17l9 5 9-5" />,
  ebitda:  <path d="M22 12h-4l-3 9L9 3l-3 9H2" />,
  people:  <path d="M17 21v-2a4 4 0 00-4-4H7a4 4 0 00-4 4v2M9 11a4 4 0 100-8 4 4 0 000 8zM23 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75" />,
}
const GOOD = '#2E7D32', BAD = '#D32F2F'

// Executive Overview KPI card: accent stripe + icon, the headline value, and — when the
// figure has a budget — a budget-attainment bar with "x% of budget" and the budget
// amount spelled out, plus a "vs <compare period>" change chip when Compare To applies.
// `lowerIsBetter` flips the colouring (Cost of Sales under budget is good).
function OverviewKpi({ label, value, icon, accent, actual, budget, lowerIsBetter, change, footnote }) {
  const pct = budget ? (actual / budget) * 100 : null
  const good = pct == null ? null : lowerIsBetter ? pct <= 100 : pct >= 100
  const tone = good == null ? 'var(--tbl-fg-muted)' : good ? GOOD : BAD
  const changeGood = change == null ? null : lowerIsBetter ? change.pct <= 0 : change.pct >= 0
  return (
    <div className="relative bg-white rounded-2xl border border-border shadow-card p-5 overflow-hidden flex flex-col">
      <div className="absolute inset-x-0 top-0 h-1" style={{ background: accent }} />
      <div className="flex items-start justify-between gap-3">
        <p className="text-[11px] font-bold uppercase tracking-wider text-muted leading-tight pt-1">{label}</p>
        <span className="w-9 h-9 rounded-xl flex items-center justify-center flex-shrink-0" style={{ background: `${accent}1F`, color: accent }}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">{ICONS[icon]}</svg>
        </span>
      </div>
      <p className="text-[26px] font-extrabold text-ink leading-tight tabular-nums mt-1">{value}</p>
      {pct != null && (
        <div className="mt-3">
          <div className="h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--tbl-row-sub)' }}>
            <div className="h-full rounded-full transition-all" style={{ width: `${Math.min(Math.max(pct, 0), 100)}%`, background: tone }} />
          </div>
          <div className="flex items-center justify-between gap-2 mt-1.5 text-[11px]">
            <span className="font-bold" style={{ color: tone }}>{fmtPct(pct)} of budget</span>
            <span className="text-muted font-medium truncate">Budget ETB {fmtETB(budget)}</span>
          </div>
        </div>
      )}
      {(change || footnote) && (
        <div className="flex items-center gap-2 mt-auto pt-3 flex-wrap">
          {change && (
            <span
              className="text-[10px] font-bold px-2 py-0.5 rounded-full"
              style={{ background: changeGood ? 'rgba(46,125,50,.12)' : 'rgba(211,47,47,.12)', color: changeGood ? GOOD : BAD }}
            >
              {change.pct >= 0 ? '▲' : '▼'} {Math.abs(change.pct).toFixed(1)}% vs {change.label}
            </span>
          )}
          {footnote && <span className="text-[11px] text-muted font-medium">{footnote}</span>}
        </div>
      )}
    </div>
  )
}

// Change vs the Compare To period as { pct, label }, or null when there's none.
const delta = (cur, prior, label) => (cur == null || prior == null || !prior || !label ? null : { pct: ((cur - prior) / Math.abs(prior)) * 100, label })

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

  const disbByBank = data.loanOps?.disbByBank || []
  const toggleMonth = i => sel.setSelMonths(cur => (cur.includes(i) ? cur.filter(x => x !== i) : [...cur, i]))

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-extrabold text-ink mb-1">Executive Overview</h2>
          <div className="flex items-center gap-2 flex-wrap">
            <span
              className="text-[11px] font-bold px-2.5 py-1 rounded-full"
              style={{ background: 'rgba(235,125,35,.14)', color: '#EB7D23' }}
            >
              {filtered ? `${periodLabel} ${year}` : `Year to date${data.asOf ? ` · through ${data.asOf}` : ''}`}
            </span>
            <span className="text-xs text-muted font-medium">All business units</span>
            {priorLabel && <span className="text-xs text-muted font-medium">· compared with {priorLabel}</span>}
          </div>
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
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-4">
        <OverviewKpi
          label="Revenue" icon="revenue" accent="#EB7D23"
          value={`ETB ${fmtETB(rev?.actual)}`} actual={rev?.actual} budget={rev?.budget}
          change={delta(rev?.actual, line(priorLines, 'Revenue')?.actual, priorLabel)}
        />
        <OverviewKpi
          label="Cost of Sales" icon="cost" accent="#12707F" lowerIsBetter
          value={`ETB ${fmtETB(cos?.actual)}`} actual={cos?.actual} budget={cos?.budget}
          change={delta(cos?.actual, line(priorLines, 'Cost of Sales')?.actual, priorLabel)}
        />
        <OverviewKpi
          label="Gross Profit" icon="profit" accent="#2E7D32"
          value={`ETB ${fmtETB(gp?.actual)}`} actual={gp?.actual} budget={gp?.budget}
          change={delta(gp?.actual, line(priorLines, 'Gross Profit')?.actual, priorLabel)}
        />
        <OverviewKpi
          label="EBITDA" icon="ebitda" accent="#3FA7E1"
          value={`ETB ${fmtETB(ebitda?.actual)}`} actual={ebitda?.actual} budget={ebitda?.budget}
          change={delta(ebitda?.actual, line(priorLines, 'EBITDA')?.actual, priorLabel)}
        />
        {SHOW_COLLECTIONS_DISBURSEMENTS && <>
          <OverviewKpi
            label="Collections" icon="revenue" accent="#90D4CE"
            value={`ETB ${fmtETB(collections)}`}
            change={delta(collections, collPrior, priorLabel)} footnote="Cash received into bank accounts"
          />
          <OverviewKpi
            label="Disbursements" icon="revenue" accent="#F39A4D"
            value={`ETB ${fmtETB(disbursements)}`}
            change={delta(disbursements, disbPrior, priorLabel)}
            footnote={filtered && !disbMonthly ? 'Monthly split arrives with the next sync' : 'Loans issued'}
          />
        </>}
        <OverviewKpi
          label={filtered ? `Headcount · end of ${FULL_MONTHS[months[months.length - 1]] || ''}` : 'Headcount'}
          icon="people" accent="#7A2E8A"
          value={fmtNum(headcount)}
          change={delta(headcount, headPrior, priorLabel)}
          footnote={lp ? `PAR: ${fmtPct(lp.parPct)}` : 'Active staff'}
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
          {!SHOW_PARTNER_BANK_CHART ? (
            <div className="h-[220px] flex flex-col items-center justify-center gap-2 text-center">
              <span className="text-[10px] font-extrabold uppercase tracking-wider px-2.5 py-1 rounded-full" style={{ background: 'rgba(235,125,35,.15)', color: '#EB7D23' }}>
                Coming soon
              </span>
              <p className="text-xs text-muted max-w-[260px]">Disbursements by partner bank will appear here once its data feed is connected.</p>
            </div>
          ) : disbByBank.length > 0 ? (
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
