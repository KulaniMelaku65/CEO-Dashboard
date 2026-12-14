import { useMemo, useState } from 'react'
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer, LabelList } from 'recharts'
import {
  NAVY, TEAL, ORANGE, BLUE, SERIES_COLORS, AXIS_TICK, GRID_STROKE, TOOLTIP_STYLE,
  fmtMoney, fmtInt, fmtMonth, monthAxis, truncateLabel, sumBy, legendFormatter, nb,
  Kpi, Panel, PageHeader, DrillTable,
} from '../procurement/shared.jsx'
import { AssetData, Toggle, deptLabel, periodLabel } from './shared.jsx'
import { ACTIVITY_LABEL } from './assetConfig.js'

const OTHER = 'Other departments'
const TOP_DEPTS = 8
const METRICS = { itemCount: '# of items', quantity: 'Quantity', amount: 'Amount' }
const fmtMetric = (m, v) => (m === 'amount' ? fmtMoney(v) : fmtInt(Math.round(v * 100) / 100))
const shortMoney = v => (v ? fmtMoney(v, '').trim() : '')

// Label drawn above each month's stack: the chosen metric on the first line and, unless
// the metric already is the amount, the amount underneath — the "with amount label" ask.
function StackLabel({ x, y, width, index, totals, metric }) {
  const t = totals[index]
  if (!t || (!t.itemCount && !t.amount)) return null
  const cx = x + width / 2
  const line1 = metric === 'amount' ? shortMoney(t.amount) : fmtInt(Math.round(t[metric] * 100) / 100)
  const line2 = metric === 'amount' ? `${fmtInt(t.itemCount)} items` : shortMoney(t.amount)
  return (
    <g>
      <text x={cx} y={y - (line2 ? 16 : 5)} textAnchor="middle" style={{ fill: 'var(--tbl-fg)', fontSize: 10, fontWeight: 800 }}>{nb(line1)}</text>
      {line2 && <text x={cx} y={y - 5} textAnchor="middle" style={{ fill: 'var(--tbl-fg-muted)', fontSize: 9, fontWeight: 700 }}>{nb(line2)}</text>}
    </g>
  )
}

function Body({ cfg, data }) {
  const [category, setCategory] = useState(cfg.category || 'All')
  const [metric, setMetric] = useState(cfg.activity === 'PurchaseOrder' ? 'amount' : 'itemCount')
  const [dept, setDept] = useState(null)

  const rows = useMemo(() => data.activity.filter(r =>
    r.activity === cfg.activity && (category === 'All' || r.category === category)
  ), [data.activity, cfg.activity, category])
  const scoped = useMemo(() => (dept ? rows.filter(r => deptLabel(r) === dept) : rows), [rows, dept])

  // Departments ranked by the chosen metric; the rest fold into "Other" so the stack stays legible.
  const deptTotals = useMemo(() => {
    const m = new Map()
    rows.forEach(r => {
      const k = deptLabel(r)
      const g = m.get(k) || { dept: k, code: r.departmentCode, itemCount: 0, quantity: 0, amount: 0 }
      g.itemCount += r.itemCount || 0; g.quantity += r.quantity || 0; g.amount += r.amount || 0
      m.set(k, g)
    })
    return [...m.values()].sort((a, b) => b[metric] - a[metric] || b.itemCount - a.itemCount)
  }, [rows, metric])
  const topDepts = deptTotals.slice(0, TOP_DEPTS).map(d => d.dept)
  const hasOther = deptTotals.length > TOP_DEPTS
  const series = hasOther ? [...topDepts, OTHER] : topDepts
  const colorOf = d => (d === OTHER ? '#9AA5AD' : SERIES_COLORS[topDepts.indexOf(d) % SERIES_COLORS.length])

  const months = data.months

  const { chartRows, totals } = useMemo(() => {
    const byMonth = Object.fromEntries(months.map(m => [m, { m, __top: 0 }]))
    const tot = Object.fromEntries(months.map(m => [m, { itemCount: 0, quantity: 0, amount: 0 }]))
    scoped.forEach(r => {
      const m = (r.periodStart || '').slice(0, 7)
      if (!byMonth[m]) return
      const d = topDepts.includes(deptLabel(r)) ? deptLabel(r) : OTHER
      byMonth[m][d] = (byMonth[m][d] || 0) + (r[metric] || 0)
      byMonth[m][`${d}__detail`] = byMonth[m][`${d}__detail`] || { itemCount: 0, quantity: 0, amount: 0 }
      ;['itemCount', 'quantity', 'amount'].forEach(k => { byMonth[m][`${d}__detail`][k] += r[k] || 0; tot[m][k] += r[k] || 0 })
    })
    return { chartRows: months.map(m => byMonth[m]), totals: months.map(m => tot[m]) }
  }, [months, scoped, metric, topDepts.join('|')])

  const totalItems = sumBy(scoped, r => r.itemCount)
  const totalQty = sumBy(scoped, r => r.quantity)
  const totalAmt = sumBy(scoped, r => r.amount)
  const deptCount = new Set(scoped.map(deptLabel)).size
  const noun = ACTIVITY_LABEL[cfg.activity]

  const tableRows = useMemo(() => [...scoped]
    .sort((a, b) => (b.periodStart || '').localeCompare(a.periodStart || '') || b.amount - a.amount)
    .map(r => ({ ...r, m: (r.periodStart || '').slice(0, 7), dept: deptLabel(r) })), [scoped])

  const tooltip = ({ active, payload, label }) => {
    if (!active || !payload?.length) return null
    const row = payload[0].payload
    const items = series.filter(s => row[`${s}__detail`]).map(s => ({ s, ...row[`${s}__detail`] })).sort((a, b) => b[metric] - a[metric])
    return (
      <div style={TOOLTIP_STYLE.contentStyle} className="px-3 py-2">
        <p style={TOOLTIP_STYLE.labelStyle} className="mb-1">{fmtMonth(label)}</p>
        {items.map(i => (
          <p key={i.s} style={{ ...TOOLTIP_STYLE.itemStyle, fontSize: 11 }}>
            <span style={{ color: colorOf(i.s) }}>■</span> {truncateLabel(i.s, 28)}: {fmtInt(i.itemCount)} items · {fmtInt(i.quantity)} qty · {fmtMoney(i.amount)}
          </p>
        ))}
      </div>
    )
  }

  return (
    <>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Kpi label="Number of items" value={fmtInt(totalItems)} sub={`${noun} · ${periodLabel(data)}`} accent={NAVY} />
        <Kpi label="Quantity" value={fmtInt(Math.round(totalQty * 100) / 100)} sub="Units across all items" accent={TEAL} />
        <Kpi label="Amount" value={fmtMoney(totalAmt)} sub="Excl. VAT" accent={ORANGE} />
        <Kpi label="Departments" value={fmtInt(deptCount)} sub={dept ? `Filtered to ${truncateLabel(dept, 26)}` : 'With activity in the period'} accent={BLUE} onClick={dept ? () => setDept(null) : undefined} />
      </div>

      <Panel
        title={`${noun} by month and department`}
        subtitle={`Bars show ${METRICS[metric].toLowerCase()}, stacked by department; the label on top is the month's ${metric === 'amount' ? 'amount and number of items' : `${METRICS[metric].toLowerCase()} and amount`}. Click a department in the legend to filter.`}
        right={
          <div className="flex flex-wrap gap-2 justify-end">
            {!cfg.category && <Toggle value={category} onChange={c => { setCategory(c); setDept(null) }} options={[['All', 'All'], ['Asset', 'Asset'], ['Inventory', 'Inventory']]} />}
            <Toggle value={metric} onChange={setMetric} options={Object.entries(METRICS)} />
          </div>
        }
      >
        {!scoped.length ? (
          <p className="text-xs text-muted py-12 text-center">No {noun.toLowerCase()} {category !== 'All' ? `for ${category.toLowerCase()} ` : ''}in {periodLabel(data) || 'this period'}.</p>
        ) : (
          <ResponsiveContainer width="100%" height={360}>
            <BarChart data={chartRows} margin={{ top: 34, right: 12, left: 4, bottom: 0 }}>
              <CartesianGrid stroke={GRID_STROKE} vertical={false} />
              <XAxis {...monthAxis('m')} />
              <YAxis tick={AXIS_TICK} axisLine={false} tickLine={false} width={metric === 'amount' ? 56 : 40}
                tickFormatter={v => (metric === 'amount' ? fmtMoney(v, '').trim() : fmtInt(v))} allowDecimals={metric !== 'itemCount'} />
              <Tooltip content={tooltip} cursor={TOOLTIP_STYLE.cursor} />
              <Legend
                iconType="circle" iconSize={8}
                payload={series.map(s => ({ value: s, id: s, type: 'circle', color: colorOf(s) }))}
                formatter={v => legendFormatter(truncateLabel(v, 24))}
                onClick={e => e.value !== OTHER && setDept(d => (d === e.value ? null : e.value))}
                wrapperStyle={{ cursor: 'pointer', paddingTop: 6 }}
              />
              {series.map((s, i) => (
                <Bar key={s} dataKey={s} stackId="a" fill={colorOf(s)} maxBarSize={56} />
              ))}
              {/* Zero-height cap on every stack, so the month's total label sits on top even
                  when the top-most department has nothing that month. */}
              <Bar dataKey="__top" stackId="a" fill="transparent" legendType="none" maxBarSize={56} isAnimationActive={false}>
                <LabelList dataKey="__top" content={p => <StackLabel {...p} totals={totals} metric={metric} />} />
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        )}
      </Panel>

      <div className="grid grid-cols-1 xl:grid-cols-5 gap-4">
        <div className="xl:col-span-2"><Panel title="By department" subtitle={`Whole period, ranked by ${METRICS[metric].toLowerCase()} — click a bar to filter the page`}>
          {!deptTotals.length ? <p className="text-xs text-muted py-6 text-center">No data</p> : (
            <ResponsiveContainer width="100%" height={Math.max(160, Math.min(deptTotals.length, 15) * 30 + 20)}>
              <BarChart data={deptTotals.slice(0, 15)} layout="vertical" margin={{ top: 0, right: 90, left: 0, bottom: 0 }}>
                <CartesianGrid stroke={GRID_STROKE} horizontal={false} />
                <XAxis type="number" hide />
                <YAxis type="category" dataKey="dept" width={150} tick={AXIS_TICK} axisLine={false} tickLine={false} tickFormatter={v => truncateLabel(v, 24)} />
                <Tooltip {...TOOLTIP_STYLE} formatter={(v, _n, p) => [`${fmtInt(p.payload.itemCount)} items · ${fmtInt(p.payload.quantity)} qty · ${fmtMoney(p.payload.amount)}`, p.payload.dept]} />
                <Bar dataKey={metric} radius={[0, 4, 4, 0]} fill={TEAL} maxBarSize={20} onClick={d => setDept(cur => (cur === d.dept ? null : d.dept))} style={{ cursor: 'pointer' }}>
                  <LabelList
                    dataKey={metric} position="right"
                    formatter={v => nb(metric === 'amount' ? shortMoney(v) : fmtInt(Math.round(v * 100) / 100))}
                    style={{ fill: 'var(--tbl-fg)', fontSize: 10, fontWeight: 700 }}
                  />
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          )}
        </Panel></div>
        <div className="xl:col-span-3"><Panel title="Detail" subtitle={`${fmtInt(tableRows.length)} month × department lines`}>
          <DrillTable
            maxHeight={420} minWidth={0}
            rows={tableRows}
            columns={[
              { key: 'm', label: 'Month', align: 'left', format: fmtMonth },
              { key: 'dept', label: 'Department', align: 'left', bold: false, format: v => truncateLabel(v, 30) },
              ...(cfg.category ? [] : [{ key: 'category', label: 'Type', align: 'left' }]),
              { key: 'itemCount', label: 'Items', format: fmtInt },
              { key: 'quantity', label: 'Qty', format: v => fmtInt(Math.round(v * 100) / 100) },
              { key: 'amount', label: 'Amount', format: v => fmtMoney(v) },
            ]}
          />
        </Panel></div>
      </div>
    </>
  )
}

export default function ActivityPage({ cfg }) {
  return (
    <div className="space-y-4">
      <PageHeader category="Asset Management" title={cfg.title} subtitle={cfg.subtitle} />
      <AssetData need={['activity']} periodScoped>
        {data => <Body cfg={cfg} data={data} />}
      </AssetData>
    </div>
  )
}
