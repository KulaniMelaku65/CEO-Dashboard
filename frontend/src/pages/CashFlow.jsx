import { useEffect, useState } from 'react'
import { fmtETB, fmtDate } from '../lib/fmt.js'
import { cashflow as cashflowApi } from '../lib/api.js'
import GLDrilldownPanel from '../components/GLDrilldownPanel.jsx'
import { usePeriodSelection, YearPeriodFilterBar, yearsFromMonthData } from '../components/PeriodFilterBar.jsx'

const NAVY   = '#0F5565'
const TEAL   = '#12707F'
const ORANGE = '#EB7D23'
const GREEN  = '#2E7D32'
const RED    = '#D32F2F'

// Signed ETB-millions value, red-in-parentheses for negative (same convention the
// Balance Sheet statement uses) — `value` is already in millions (backend's toM()).
function fmtSigned(value) {
  if (value == null) return { text: '—', color: undefined }
  if (value < 0) return { text: `(ETB ${fmtETB(Math.abs(value))})`, color: RED }
  return { text: `ETB ${fmtETB(value)}`, color: undefined }
}

// `delta`/`deltaLabel`, when a Compare To baseline is active, show a small vs-prior
// line with an ▲/▼ arrow — same convention Balance Sheet's StatCard uses.
function StatCard({ label, value, sub, accent, delta, deltaLabel }) {
  return (
    <div className="bg-white rounded-2xl border border-border shadow-card p-4 relative overflow-hidden">
      <div className="absolute left-0 top-0 bottom-0 w-1.5" style={{ background: accent || NAVY }} />
      <div className="pl-2">
        <p className="text-[10px] font-extrabold uppercase tracking-widest text-muted mb-1">{label}</p>
        <p className="text-xl font-extrabold text-ink leading-none mb-1">{value}</p>
        {sub && <p className="text-[10px] text-muted">{sub}</p>}
        {delta != null && (
          <p className="text-[10px] font-semibold mt-1" style={{ color: delta >= 0 ? '#2E7D32' : '#D32F2F' }}>
            {delta >= 0 ? '▲' : '▼'} ETB {fmtETB(Math.abs(delta))} vs {deltaLabel}
          </p>
        )}
      </div>
    </div>
  )
}

const MONTH_NAMES = ['January','February','March','April','May','June','July','August','September','October','November','December']

// Filter by Period, top-right in a single line — same placement/box style every other
// Finance page uses (Financial Performance, Balance Sheet, P&L by Business Line,
// Corporate Budget), just two plain Year/Month dropdowns instead of the quarter-tree
// control, since this page's period is a single fiscal statement (one year, optionally
// one month within it) rather than a multi-month/quarter selection. Month only enables
// once a year is picked; clearing either resets back to the live snapshot's YTD.
export function YearMonthFilter({ year, month, onYear, onMonth, onClear, years }) {
  return (
    <div className="flex flex-wrap items-end gap-2.5 ml-auto">
      <div className="flex flex-col gap-1" style={{ minWidth: 130 }}>
        <span className="text-[10px] font-extrabold text-muted uppercase tracking-wider">Year</span>
        <select
          value={year ?? ''}
          onChange={e => onYear(e.target.value ? Number(e.target.value) : null)}
          className="bg-white border border-border rounded-xl px-3 py-2 text-xs font-bold text-ink outline-none focus:border-navy"
        >
          <option value="">Live (current)</option>
          {years.map(y => <option key={y} value={y}>{y}</option>)}
        </select>
      </div>
      <div className="flex flex-col gap-1" style={{ minWidth: 130 }}>
        <span className="text-[10px] font-extrabold text-muted uppercase tracking-wider">Month</span>
        <select
          value={month ?? ''}
          onChange={e => onMonth(e.target.value ? Number(e.target.value) : null)}
          disabled={!year}
          className="bg-white border border-border rounded-xl px-3 py-2 text-xs font-bold text-ink outline-none focus:border-navy disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <option value="">Full year</option>
          {MONTH_NAMES.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
        </select>
      </div>
      {(year || month) && (
        <button
          onClick={onClear}
          className="text-[11px] font-bold px-3 py-2 rounded-xl border border-border text-muted hover:text-ink hover:border-navy transition-colors"
        >
          Clear filters
        </button>
      )}
    </div>
  )
}

// The GL date window behind a row, by its BC Row Type: "Net Change" = postings within
// the period; "Beginning Balance" = everything strictly before the period starts;
// "Balance at Date" = everything up to the period end. Same windows the backend's
// buildDirectCashflow sums, so the panel's ledger total matches the row.
function drillWindow(row, periodStart, periodEnd) {
  if (row.rowType === 'Beginning Balance') {
    const d = new Date(periodStart + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - 1)
    return { asOf: d.toISOString().slice(0, 10), from: undefined }
  }
  if (row.rowType === 'Balance at Date') return { asOf: periodEnd, from: undefined }
  return { asOf: periodEnd, from: periodStart }
}

// Same compare-column look as Balance Sheet's own CompareCell.
function CompareCell({ value }) {
  const { text } = fmtSigned(value)
  return <td className="px-5 py-2 text-right text-[13px] text-muted align-middle">{text}</td>
}

// One non-header row of the statement, matching BC's own "CFS-REPORT" account schedule
// layout exactly (same row order/indentation/bold as BC's own report). Rows with
// accounts behind them are clickable — same click-a-number-to-see-the-ledger drilldown
// as the Balance Sheet, opening the GL entries directly beneath the row. `compareValue`,
// when a Compare To baseline is active, is that baseline period's own value for this
// same schedule line (matched by lineNo — see compareByLineNo in the page body).
function StatementRow({ row, drillOpen, onDrill, periodStart, periodEnd, showCompare, compareValue }) {
  if (!row.rowNo && !row.description) return <tr><td colSpan={showCompare ? 3 : 2} className="py-1.5" /></tr>

  const { text, color } = fmtSigned(row.value)
  const pad = 20 + (row.indentation || 0) * 16
  const clickable = row.accounts?.length > 0
  const { asOf, from } = drillWindow(row, periodStart, periodEnd)

  return (
    <>
      <tr
        className={`${row.bold ? '' : 'border-b border-border/30 hover:bg-bg/40'} ${clickable ? 'cursor-pointer' : ''}`}
        style={row.bold ? { background: 'var(--row-tint-b)' } : undefined}
        onClick={clickable ? () => onDrill(row.lineNo) : undefined}
        title={clickable ? 'Click to see the general ledger entries behind this figure' : undefined}
      >
        <td className={`py-2 text-[13px] ${row.bold ? 'font-extrabold text-ink' : 'font-medium text-ink'}`} style={{ paddingLeft: pad }}>
          {row.description}
        </td>
        <td
          className={`px-5 py-2 text-right text-[13px] ${row.bold ? 'font-extrabold text-ink' : 'font-semibold text-ink'} ${clickable ? 'underline decoration-dotted underline-offset-2' : ''}`}
          style={color ? { color } : undefined}
        >
          {text}
        </td>
        {showCompare && <CompareCell value={compareValue} />}
      </tr>
      {drillOpen && (
        <GLDrilldownPanel
          colSpan={showCompare ? 3 : 2}
          label={row.description}
          accounts={row.accounts}
          asOf={asOf}
          from={from}
          scope="all"
          note={row.showOppositeSign ? 'This line is shown with the opposite sign on the statement (Business Central "Show Opposite Sign"), so the ledger total below has the reverse sign of the figure above.' : undefined}
          onClose={() => onDrill(row.lineNo)}
        />
      )}
    </>
  )
}

// One collapsible section (CASH FROM OPERATING ACTIVITIES, INVESTING ACTIVITIES, ...) —
// same tinted-header + click-to-expand/collapse pattern as the Balance Sheet statement,
// so the two statements read as one consistent "system" instead of Cashflow being a
// single long flat table next to Balance Sheet's collapsible one.
function StatementSection({ header, rows, defaultExpanded = true, drillLine, onDrill, periodStart, periodEnd, showCompare, compareByLineNo }) {
  const [expanded, setExpanded] = useState(defaultExpanded)
  return (
    <>
      <tr className="cursor-pointer select-none" style={{ background: NAVY + '10' }} onClick={() => setExpanded(e => !e)}>
        <td colSpan={showCompare ? 3 : 2} className="px-5 py-2 text-[11px] font-extrabold tracking-widest uppercase text-ink">
          <span className="mr-2 text-[10px]">{expanded ? '▼' : '▶'}</span>
          {header.description}
        </td>
      </tr>
      {expanded && rows.map(row => (
        <StatementRow
          key={row.lineNo} row={row}
          drillOpen={drillLine === row.lineNo} onDrill={onDrill}
          periodStart={periodStart} periodEnd={periodEnd}
          showCompare={showCompare} compareValue={compareByLineNo?.get(row.lineNo)}
        />
      ))}
    </>
  )
}

// Trailing months from Jan 2024 through the current month, purely to drive the shared
// Year/Quarter/Month filter tree (PeriodTree/usePeriodSelection) the same way Balance
// Sheet's own 24-month `monthly` array does — Cashflow has no equivalent pre-loaded
// array of its own (each period's full statement is computed fresh on demand), so this
// carries only {label, from, to} for date-range lookups, never any figures.
function buildMonthsWindow() {
  const months = []
  const now = new Date()
  const start = new Date(2024, 0, 1)
  for (let d = new Date(start); d <= now; d.setMonth(d.getMonth() + 1)) {
    const y = d.getFullYear(), m = d.getMonth()
    const pad = n => String(n).padStart(2, '0')
    const lastDay = new Date(y, m + 1, 0).getDate()
    months.push({
      label: `${MONTH_NAMES[m]} ${y}`,
      from: `${y}-${pad(m + 1)}-01`,
      to: `${y}-${pad(m + 1)}-${pad(lastDay)}`
    })
  }
  return months
}
const MONTHS_WINDOW = buildMonthsWindow()

export default function CashFlow({ data }) {
  const liveCf = data?.cashflow?.directStatement

  const mData = MONTHS_WINDOW.map(m => ({ label: m.label }))
  const sel = usePeriodSelection(mData)
  // Same Year dropdown + PeriodTree combo Balance Sheet uses (YearPeriodFilterBar) —
  // "nothing selected" here means the whole calendar year (this is a flow statement
  // summed across a period, not a point-in-time balance, so there's no "latest month"
  // fallback the way Balance Sheet resolves an empty selection).
  const liveYear = String(new Date().getFullYear())
  const [year, setYear] = useState(liveYear)
  const years = (() => { const ys = yearsFromMonthData(mData); return ys.includes(liveYear) ? ys : [liveYear, ...ys] })()
  const isLive = sel.selMonths.length === 0 && year === liveYear

  // A set of mData indices → the {from, to} date range it spans (min month's 1st to max
  // month's last day) — one month, a quarter, or any arbitrary multi-month selection.
  const rangeFor = (idxs) => {
    if (!idxs || !idxs.length) return null
    const lo = MONTHS_WINDOW[Math.min(...idxs)], hi = MONTHS_WINDOW[Math.max(...idxs)]
    return lo && hi ? { from: lo.from, to: hi.to } : null
  }
  const primaryRange = sel.selMonths.length > 0 ? rangeFor(sel.selMonths) : { from: `${year}-01-01`, to: `${year}-12-31` }
  const compareRange = rangeFor(sel.priorMonths)

  const [filteredCf, setFilteredCf] = useState(null)
  const [compareCf, setCompareCf]   = useState(null)
  const [loading, setLoading]       = useState(false)
  const [error, setError]           = useState('')
  // One GL drilldown open at a time (lineNo of the row); clicking it again closes it.
  const [drillLine, setDrillLine] = useState(null)
  const toggleDrill = (lineNo) => setDrillLine(cur => cur === lineNo ? null : lineNo)

  // A different period's statement has different figures — close any open drilldown.
  useEffect(() => { setDrillLine(null) }, [primaryRange?.from, primaryRange?.to])

  useEffect(() => {
    if (isLive) { setFilteredCf(null); setError(''); return }
    let cancelled = false
    setLoading(true); setError('')
    cashflowApi.get(primaryRange.from, primaryRange.to)
      .then(r => r.ok ? r.json() : r.json().then(e => Promise.reject(new Error(e.error || 'Failed to load.'))))
      .then(j => { if (!cancelled) setFilteredCf(j) })
      .catch(e => { if (!cancelled) setError(typeof e.message === 'string' ? e.message : 'Failed to load cash flow for that period.') })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [isLive, primaryRange?.from, primaryRange?.to])

  // Compare To baseline — fetched independently of the primary period so a slow/failed
  // compare fetch never blocks the primary statement from showing.
  useEffect(() => {
    if (!compareRange) { setCompareCf(null); return }
    let cancelled = false
    cashflowApi.get(compareRange.from, compareRange.to)
      .then(r => r.ok ? r.json() : null)
      .then(j => { if (!cancelled) setCompareCf(j) })
      .catch(() => { if (!cancelled) setCompareCf(null) })
    return () => { cancelled = true }
  }, [compareRange?.from, compareRange?.to])

  const cf = isLive ? liveCf : filteredCf
  const rows = cf?.rows || []
  const checkOk = cf?.check != null && Math.abs(cf.check) < 1 // within ETB 1M of reconciling
  const showCompare = !!compareCf
  const compareByLineNo = showCompare ? new Map(compareCf.rows.map(r => [r.lineNo, r.value])) : null
  const delta = (curr, prior) => (curr == null || prior == null) ? null : +(curr - prior).toFixed(1)

  // Group the flat row list into sections at each header row (no rowNo, has a
  // description) — same shape Balance Sheet's statement collapses by, so the two pages'
  // tables behave the same way (click a section header to expand/collapse).
  const sections = []
  rows.forEach(row => {
    if (!row.rowNo && row.description) {
      sections.push({ header: row, rows: [] })
    } else if (sections.length) {
      sections[sections.length - 1].rows.push(row)
    }
  })

  return (
    <div className="space-y-6">
      {/* Header + filter — same layout as Financial Performance: title on the left,
          the period filter inline at the top-right, one line, no separate card. */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-extrabold text-ink mb-0.5">Cashflow</h2>
          <p className="text-xs text-muted font-medium">
            {cf
              ? <>Direct Method Statement · {fmtDate(cf.periodStart)} – {fmtDate(cf.asOf)} · source: Business Central</>
              : 'Direct Method Statement · source: Business Central'}
          </p>
        </div>
        <YearPeriodFilterBar
          sel={sel} mData={mData} year={year} years={years}
          onYearChange={y => { setYear(y); sel.setSelMonths([]) }}
          onClear={(sel.selMonths.length > 0 || year !== liveYear) ? () => { sel.clearPeriod(); setYear(liveYear) } : null}
        />
      </div>

      {loading && (
          <div className="bg-white rounded-2xl border border-border p-10 text-center text-muted text-sm">
            Loading cash flow for {sel.periodLabel}…
          </div>
        )}

        {!loading && error && (
          <div className="bg-white rounded-2xl border border-border p-10 text-center text-sm" style={{ color: RED }}>
            {error}
          </div>
        )}

        {!loading && !error && (!cf || rows.length === 0) && (
          <div className="bg-white rounded-2xl border border-border p-10 text-center text-muted text-sm">
            No cash flow data available for this period yet.
          </div>
        )}

        {!loading && !error && cf && rows.length > 0 && (
          <>
            {/* KPI cards — the three activity totals plus the net change they roll up to */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              <StatCard label="Operating Activities" value={fmtSigned(cf.netCashOperating).text} accent={TEAL}
                delta={showCompare ? delta(cf.netCashOperating, compareCf.netCashOperating) : null} deltaLabel={sel.priorLabel} />
              <StatCard label="Investing Activities" value={fmtSigned(cf.netCashInvesting).text} accent={ORANGE}
                delta={showCompare ? delta(cf.netCashInvesting, compareCf.netCashInvesting) : null} deltaLabel={sel.priorLabel} />
              <StatCard label="Financing Activities" value={fmtSigned(cf.netCashFinancing).text} accent={NAVY}
                delta={showCompare ? delta(cf.netCashFinancing, compareCf.netCashFinancing) : null} deltaLabel={sel.priorLabel} />
              <StatCard
                label="Total Change in Cash"
                value={fmtSigned(cf.totalChange).text}
                accent={(cf.totalChange || 0) >= 0 ? GREEN : RED}
                sub="Operating + Investing + Financing"
                delta={showCompare ? delta(cf.totalChange, compareCf.totalChange) : null} deltaLabel={sel.priorLabel}
              />
            </div>

            {/* Opening → calculated closing → actual ending cash, plus BC's own
                reconciliation check between them — surfaced rather than hidden, same
                as BC's own report. */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              <StatCard label="Opening Cash" value={fmtSigned(cf.openingCash).text} accent={NAVY} sub={`As of ${fmtDate(cf.periodStart)}`} />
              <StatCard label="Calculated Closing Cash" value={fmtSigned(cf.calculatedClosingCash).text} accent={NAVY} sub="Opening + Total Change" />
              <StatCard label="Actual Ending Cash (ERP)" value={fmtSigned(cf.actualEndingCash).text} accent={TEAL} sub="Live bank + pettycash balance" />
              <StatCard
                label="Check"
                value={fmtSigned(cf.check).text}
                accent={checkOk ? GREEN : RED}
                sub={checkOk ? 'Reconciles' : 'Calculated vs. actual — does not reconcile'}
              />
            </div>

            {!checkOk && (
              <div className="bg-white rounded-2xl border p-4 flex items-start gap-2.5" style={{ borderColor: RED + '40', background: RED + '08' }}>
                <span className="text-sm" style={{ color: RED }}>ⓘ</span>
                <p className="text-[11px] font-medium text-ink leading-relaxed">
                  <strong>Calculated Closing Cash doesn't match the Actual Ending Cash balance</strong> (ETB {fmtETB(Math.abs(cf.check))} gap) —
                  this is the CFS-REPORT schedule's own "CHECK" row, and Business Central's report shows the same gap for this period.
                  Some cash movements in this period are posted against accounts that none of the schedule's lines cover,
                  so the row definitions' Totaling ranges in Business Central need review.
                </p>
              </div>
            )}

            {/* Full statement, same row order BC's own "CFS-REPORT" schedule defines */}
            <div className="bg-white rounded-2xl border border-border shadow-card overflow-hidden">
              <div className="px-5 py-4 border-b border-border">
                <h3 className="text-sm font-bold text-ink">Cashflow Statement</h3>
                <p className="text-[10px] text-muted mt-0.5">
                  {fmtDate(cf.periodStart)} – {fmtDate(cf.asOf)}{showCompare ? ` vs ${sel.priorLabel}` : ''} · amounts in ETB · click a section header to expand / collapse · click an underlined figure to see its GL entries
                </p>
              </div>
              <table className="w-full text-sm">
                <tbody>
                  {sections.map((s, i) => (
                    <StatementSection
                      key={s.header.lineNo ?? i} header={s.header} rows={s.rows}
                      drillLine={drillLine} onDrill={toggleDrill}
                      periodStart={cf.periodStart} periodEnd={cf.asOf}
                      showCompare={showCompare} compareByLineNo={compareByLineNo}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
    </div>
  )
}
