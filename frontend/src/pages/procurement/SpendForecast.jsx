import { useMemo } from 'react'
import { ComposedChart, Bar, Line, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend, LabelList } from 'recharts'
import {
  NAVY, TEAL, ORANGE, DTEAL, BLUE, AXIS_TICK, GRID_STROKE, TOOLTIP_STYLE,
  fmtMoney, fmtMonth, monthAxis, sumBy, legendFormatter,
  Kpi, Panel, Notice, PageHeader, DrillTable, ProcData,
} from './shared.jsx'

// How many complete months the forecast averages over, and how far ahead it projects.
const WINDOW = 6
const MIN_AHEAD = 6

const addMonths = (ym, n) => {
  const d = new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)) - 1 + n, 1)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}
const compact = v => fmtMoney(v, '').trim()

// Business Central's own purchase-forecast feed (PurchForecast) isn't published, so this
// projects forward from actual posted spend (KFT_Procrument_Spend, ETB ex-VAT): each future
// month = the average of the last WINDOW complete months, with a ±1 standard deviation band
// showing how much monthly spend has actually swung over that window. Uses the full spend
// history regardless of the page's year filter — a forecast needs the recent past.
function Body({ data }) {
  const all = data.procurement.spend.rows
  const today = (data.procurement.asOfDate || new Date().toISOString()).slice(0, 10)
  const thisMonth = today.slice(0, 7)
  const year = thisMonth.slice(0, 4)

  const model = useMemo(() => {
    const byMonth = new Map()
    all.forEach(r => { const m = r.d.slice(0, 7); byMonth.set(m, (byMonth.get(m) || 0) + (r.amt || 0)) })
    const first = [...byMonth.keys()].sort()[0]
    // Every month from the first posting to last month, zero-filled — a month with no
    // invoices is a real 0, not a gap to skip, or the average would overstate spend.
    const complete = []
    for (let m = first; m && m < thisMonth; m = addMonths(m, 1)) complete.push({ m, actual: byMonth.get(m) || 0 })
    const win = complete.slice(-WINDOW)
    const avg = win.length ? sumBy(win, x => x.actual) / win.length : 0
    const sd = win.length ? Math.sqrt(sumBy(win, x => (x.actual - avg) ** 2) / win.length) : 0
    const mtd = byMonth.get(thisMonth) || 0

    const yearEnd = `${year}-12`
    const ahead = []
    for (let i = 0, m = thisMonth; i < MIN_AHEAD || m <= yearEnd; i++, m = addMonths(m, 1)) ahead.push(m)

    const chart = [
      ...complete.slice(-12).map(x => ({ m: x.m, actual: x.actual })),
      ...ahead.map(m => ({
        m, forecast: avg, lo: Math.max(0, avg - sd), band: avg + sd - Math.max(0, avg - sd),
        ...(m === thisMonth ? { actual: mtd, partial: true } : {}),
      })),
    ]
    // Bridge the forecast line back to the last actual so the two read as one series.
    const lastActualIdx = chart.findIndex(c => c.forecast != null) - 1
    if (lastActualIdx >= 0) chart[lastActualIdx].forecast = chart[lastActualIdx].actual

    const ytdComplete = sumBy(complete.filter(x => x.m.startsWith(year)), x => x.actual)
    const restOfYear = ahead.filter(m => m <= yearEnd)
    // Current month: whichever is larger of what's already posted and the forecast.
    const restForecast = restOfYear.reduce((s, m) => s + (m === thisMonth ? Math.max(mtd, avg) : avg), 0)
    return { complete, win, avg, sd, mtd, chart, ahead, ytdComplete, restOfYear, restForecast }
  }, [all, thisMonth, year])

  const { win, avg, sd, mtd, chart, ahead, ytdComplete, restOfYear, restForecast } = model
  const prevWin = model.complete.slice(-WINDOW * 2, -WINDOW)
  const prevAvg = prevWin.length ? sumBy(prevWin, x => x.actual) / prevWin.length : null
  const trendPct = prevAvg ? ((avg - prevAvg) / prevAvg) * 100 : null

  return (
    <div className="space-y-4">
      <Notice tone="info" title="How this forecast is built">
        Business Central's purchase-forecast feed (<strong>PurchForecast</strong>) isn't published, so this is projected from actual posted purchase-invoice spend
        (ETB, ex-VAT). Each future month is the average of the last {WINDOW} complete months
        ({win.length ? `${fmtMonth(win[0].m)} – ${fmtMonth(win[win.length - 1].m)}` : '—'}); the shaded band is ±1 standard deviation, i.e. the range monthly spend
        has typically moved within. {fmtMonth(thisMonth)} is shown as posted so far, and it's still in progress.
      </Notice>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Kpi label="Forecast per month" value={fmtMoney(avg)} sub={`Range ${fmtMoney(Math.max(0, avg - sd))} – ${fmtMoney(avg + sd)}`} accent={DTEAL} />
        <Kpi label={`${fmtMonth(thisMonth)} posted so far`} value={fmtMoney(mtd)} sub={`${avg ? ((mtd / avg) * 100).toFixed(0) : 0}% of the monthly forecast`} accent={ORANGE} />
        <Kpi label={`Forecast rest of ${year}`} value={fmtMoney(restForecast)} sub={`${restOfYear.length} month${restOfYear.length !== 1 ? 's' : ''} incl. ${fmtMonth(thisMonth)}`} accent={BLUE} />
        <Kpi
          label={`Projected ${year} total`}
          value={fmtMoney(ytdComplete + restForecast)}
          sub={trendPct == null ? `${fmtMoney(ytdComplete)} actual so far` : `Last ${WINDOW} months ${trendPct >= 0 ? 'up' : 'down'} ${Math.abs(trendPct).toFixed(0)}% vs the ${WINDOW} before`}
          accent={NAVY}
        />
      </div>

      <Panel title="Monthly spend — actual and forecast" subtitle={`Last 12 complete months actual, then forecast through ${fmtMonth(ahead[ahead.length - 1])}`}>
        <ResponsiveContainer width="100%" height={320}>
          <ComposedChart data={chart} margin={{ top: 22, right: 12, left: 0, bottom: 0 }}>
            <CartesianGrid stroke={GRID_STROKE} vertical={false} />
            <XAxis {...monthAxis('m')} />
            <YAxis tick={AXIS_TICK} axisLine={false} tickLine={false} width={52} tickFormatter={compact} />
            <Tooltip
              {...TOOLTIP_STYLE}
              labelFormatter={fmtMonth}
              formatter={(v, name, p) => {
                if (name === 'band') return [`${fmtMoney(p.payload.lo)} – ${fmtMoney(p.payload.lo + v)}`, 'Range (±1 SD)']
                if (name === 'actual') return [fmtMoney(v), p.payload.partial ? 'Posted so far' : 'Actual']
                return [fmtMoney(v), 'Forecast']
              }}
            />
            <Legend iconType="circle" iconSize={8} formatter={v => legendFormatter({ actual: 'Actual', forecast: 'Forecast', band: 'Range (±1 SD)' }[v] || v)} />
            <Area dataKey="lo" stackId="band" stroke="none" fill="transparent" legendType="none" tooltipType="none" isAnimationActive={false} />
            <Area dataKey="band" stackId="band" stroke="none" fill={BLUE} fillOpacity={0.15} isAnimationActive={false} />
            <Bar dataKey="actual" fill={ORANGE} radius={[4, 4, 0, 0]} maxBarSize={36}>
              <LabelList dataKey="actual" position="top" formatter={v => (v ? compact(v) : '')} style={{ fill: 'var(--tbl-fg)', fontSize: 10, fontWeight: 700 }} />
            </Bar>
            <Line dataKey="forecast" stroke={TEAL} strokeWidth={2} strokeDasharray="6 4" dot={{ r: 3, fill: TEAL }} connectNulls={false} isAnimationActive={false} />
          </ComposedChart>
        </ResponsiveContainer>
      </Panel>

      <Panel title="Forecast by month" subtitle="ETB, ex-VAT">
        <DrillTable
          minWidth={0}
          rows={ahead.map(m => ({
            m,
            forecast: avg,
            lo: Math.max(0, avg - sd),
            hi: avg + sd,
            posted: m === thisMonth ? mtd : null,
          }))}
          columns={[
            { key: 'm', label: 'Month', align: 'left', format: fmtMonth },
            { key: 'forecast', label: 'Forecast', format: v => Math.round(v).toLocaleString() },
            { key: 'lo', label: 'Low', format: v => Math.round(v).toLocaleString() },
            { key: 'hi', label: 'High', format: v => Math.round(v).toLocaleString() },
            { key: 'posted', label: 'Posted so far', format: v => (v == null ? '—' : Math.round(v).toLocaleString()) },
          ]}
        />
      </Panel>
    </div>
  )
}

export default function SpendForecast({ data }) {
  return (
    <div className="space-y-4">
      <PageHeader category="Spend Analysis" title="Procurement Spend Forecast" subtitle="Forecasted monthly spend, projected from actual posted spend" asOf={data?.asOf} />
      <ProcData data={data} need="spend" noPeriodFilter>{() => <Body data={data} />}</ProcData>
    </div>
  )
}
