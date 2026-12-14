import { useMemo, useState } from 'react'
import { BarChart, Bar, Cell, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, LabelList } from 'recharts'
import {
  NAVY, TEAL, ORANGE, RED, BLUE, GREEN, AXIS_TICK, GRID_STROKE, TOOLTIP_STYLE,
  fmtMoney, fmtInt, truncateLabel, sumBy, nb,
  Panel, PageHeader, DrillTable, Notice,
} from '../procurement/shared.jsx'
import { AssetData, Toggle, classLabel, periodLabel } from './shared.jsx'

const r2 = v => Math.round((v || 0) * 100) / 100
const FIELDS = ['beginning', 'purchased', 'returned', 'issued', 'disposed', 'ending']

function sumFields(rows) {
  const t = {}
  FIELDS.forEach(f => { t[`${f}Qty`] = sumBy(rows, r => r[`${f}Qty`]); t[`${f}Value`] = sumBy(rows, r => r[`${f}Value`]) })
  return t
}

// Beginning → +purchased → +returned → −issued (−disposed) → ending, as floating bars.
function waterfall(t, unit, showDisposed) {
  const steps = [
    ['Beginning', t[`beginning${unit}`], 'total', NAVY],
    ['+ Purchased', t[`purchased${unit}`], 'up', TEAL],
    ['+ Returned', t[`returned${unit}`], 'up', BLUE],
    ['− Issued', -t[`issued${unit}`], 'down', ORANGE],
    ...(showDisposed ? [['− Disposed', -t[`disposed${unit}`], 'down', RED]] : []),
  ]
  let run = 0
  const out = steps.map(([name, v, kind, color]) => {
    if (kind === 'total') { run = v; return { name, base: Math.min(0, v), bar: Math.abs(v), v, color } }
    const from = run; run += v
    return { name, base: Math.min(from, run), bar: Math.abs(v), v, color }
  })
  const end = t[`ending${unit}`]
  out.push({ name: 'Ending', base: Math.min(0, end), bar: Math.abs(end), v: end, color: GREEN })
  return out
}

function Body({ cfg, data }) {
  const isAsset = cfg.category === 'Asset'
  const [unit, setUnit] = useState('Qty')
  const rows = useMemo(() => data.movements.filter(r => r.category === cfg.category), [data.movements, cfg.category])
  // Inventory items carry no class in BC, so a by-class roll-up would be one "(Unclassified)" row.
  const hasClasses = rows.some(r => r.className || r.classCode)
  const [view, setView] = useState(hasClasses ? 'class' : 'item')
  const [search, setSearch] = useState('')
  const [hideIdle, setHideIdle] = useState(true)
  const showDisposed = isAsset && rows.some(r => r.disposedQty || r.disposedValue)
  const totals = useMemo(() => sumFields(rows), [rows])
  const fall = waterfall(totals, unit, showDisposed)
  const fmtV = v => (unit === 'Value' ? fmtMoney(v) : fmtInt(r2(v)))

  const lines = useMemo(() => {
    const base = view === 'class'
      ? [...rows.reduce((m, r) => {
          const k = classLabel(r)
          if (!m.has(k)) m.set(k, { name: k, lines: [] })
          m.get(k).lines.push(r)
          return m
        }, new Map()).values()].map(g => ({ name: g.name, n: g.lines.length, ...sumFields(g.lines) }))
      : rows.map(r => ({ ...r, name: [r.itemNo, r.description].filter(Boolean).join(' · ') || '(No description)', cls: classLabel(r) }))
    const q = search.trim().toLowerCase()
    return base
      .filter(r => !hideIdle || view === 'class' || r.purchasedQty || r.returnedQty || r.issuedQty || r.disposedQty)
      .filter(r => !q || `${r.name} ${r.cls || ''} ${r.model || ''}`.toLowerCase().includes(q))
      .sort((a, b) => (b[`ending${unit}`] - a[`ending${unit}`]) || (b.endingQty - a.endingQty))
  }, [rows, view, search, hideIdle, unit])

  const ties = Math.abs(totals.beginningQty + totals.purchasedQty + totals.returnedQty - totals.issuedQty - totals.disposedQty - totals.endingQty) < 0.01
  const col = (f, label, sign = '') => ({
    key: `${f}${unit}`, label,
    format: v => (v ? `${sign}${fmtV(v)}` : '—'),
    color: f === 'ending' ? undefined : r => (!r[`${f}${unit}`] ? 'var(--tbl-fg-muted)' : 'var(--tbl-fg)'),
  })

  return (
    <>
      {!data.contiguous && (
        <Notice tone="info" title="Movement is shown for the full span of the selected months">
          Business Central works out movement over one continuous period, so {data.periodText} is shown as {data.spanText}.
        </Notice>
      )}
      <Panel
        title={`${cfg.category} movement — ${data.contiguous ? periodLabel(data) : data.spanText}`}
        subtitle={`Beginning ${fmtV(totals[`beginning${unit}`])} + purchased ${fmtV(totals[`purchased${unit}`])} + returned ${fmtV(totals[`returned${unit}`])} − issued ${fmtV(totals[`issued${unit}`])}${showDisposed ? ` − disposed ${fmtV(totals[`disposed${unit}`])}` : ''} = ending ${fmtV(totals[`ending${unit}`])}${unit === 'Qty' ? (ties ? ' ✓' : ' (does not tie — check BC)') : ''}`}
        right={<Toggle value={unit} onChange={setUnit} options={[['Qty', 'Quantity'], ['Value', 'Value']]} />}
      >
        <ResponsiveContainer width="100%" height={280}>
          <BarChart data={fall} margin={{ top: 24, right: 12, left: 4, bottom: 0 }}>
            <CartesianGrid stroke={GRID_STROKE} vertical={false} />
            <XAxis dataKey="name" tick={AXIS_TICK} axisLine={false} tickLine={false} interval={0} />
            <YAxis tick={AXIS_TICK} axisLine={false} tickLine={false} width={unit === 'Value' ? 60 : 44}
              tickFormatter={v => (unit === 'Value' ? fmtMoney(v, '').trim() : fmtInt(v))} />
            <Tooltip {...TOOLTIP_STYLE} formatter={(_v, _n, p) => [fmtV(p.payload.v), p.payload.name]} />
            <Bar dataKey="base" stackId="w" fill="transparent" isAnimationActive={false} />
            <Bar dataKey="bar" stackId="w" radius={[4, 4, 0, 0]} maxBarSize={70}>
              {fall.map(d => <Cell key={d.name} fill={d.color} />)}
              <LabelList dataKey="v" position="top" formatter={v => nb(unit === 'Value' ? fmtMoney(v, '').trim() : fmtInt(r2(v)))}
                style={{ fill: 'var(--tbl-fg)', fontSize: 11, fontWeight: 800 }} />
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </Panel>

      <Panel
        title="Movement list"
        subtitle={view === 'class' ? 'Rolled up by class' : `${fmtInt(lines.length)} item lines${hideIdle ? ' with movement in the period' : ''}`}
        right={
          <div className="flex flex-wrap gap-2 justify-end items-center">
            {view === 'item' && (
              <label className="text-[11px] text-muted font-bold inline-flex items-center gap-1.5">
                <input type="checkbox" checked={hideIdle} onChange={e => setHideIdle(e.target.checked)} /> Only lines that moved
              </label>
            )}
            <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search…"
              className="bg-white border border-border rounded-xl px-3 py-1.5 text-[11px] text-ink outline-none focus:border-navy" style={{ width: 150 }} />
            {hasClasses && <Toggle value={view} onChange={setView} options={[['class', 'By class'], ['item', 'By item']]} />}
          </div>
        }
      >
        <DrillTable
          maxHeight={560}
          minWidth={820}
          rows={lines}
          emptyLabel="No lines match"
          columns={[
            { key: 'name', label: view === 'class' ? 'Class' : 'Item', align: 'left', wrap: true, format: v => truncateLabel(v, 60) },
            ...(view === 'item' ? [
              { key: 'cls', label: 'Class', align: 'left', bold: false, format: v => truncateLabel(v, 22) },
              { key: 'unitOfMeasure', label: 'UoM', align: 'left', bold: false, format: v => v || '—' },
            ] : [{ key: 'n', label: 'Lines', format: fmtInt }]),
            col('beginning', 'Beginning'),
            col('purchased', '+ Purchased', '+'),
            col('returned', '+ Returned', '+'),
            col('issued', '− Issued', '−'),
            ...(showDisposed ? [col('disposed', '− Disposed', '−')] : []),
            { key: `ending${unit}`, label: '= Ending', format: v => <strong>{fmtV(v)}</strong> },
          ]}
        />
      </Panel>
    </>
  )
}

export default function Movements({ cfg }) {
  return (
    <div className="space-y-4">
      <PageHeader category="Asset Management" title={cfg.title} subtitle={cfg.subtitle} />
      <AssetData need={['movements']} periodScoped>
        {data => <Body cfg={cfg} data={data} />}
      </AssetData>
    </div>
  )
}
