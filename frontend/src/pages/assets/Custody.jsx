import { useMemo, useState } from 'react'
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer, LabelList } from 'recharts'
import {
  NAVY, TEAL, ORANGE, AXIS_TICK, GRID_STROKE, TOOLTIP_STYLE,
  fmtMoney, fmtInt, truncateLabel, sumBy, legendFormatter, nb,
  Panel, PageHeader, DrillTable,
} from '../procurement/shared.jsx'
import { AssetData, Toggle, classLabel } from './shared.jsx'

const STATUS = { InStore: ['In store', TEAL], Issued: ['Issued to staff', ORANGE] }
const r2 = v => Math.round((v || 0) * 100) / 100
// Locations straight from Business Central's Location table (code + name).
const NO_LOC = '(No location)'
const locKey = r => r.locationCode || NO_LOC
const locLabel = r => r.locationName || r.locationCode || NO_LOC

function LocationCard({ name, code, g, selected, onClick }) {
  return (
    <button
      onClick={onClick}
      className="text-left p-4 rounded-xl border transition-colors"
      style={{
        borderColor: selected ? NAVY : 'var(--tbl-line)',
        background: selected ? 'rgba(15,85,101,.08)' : 'var(--tbl-row-even)',
      }}
    >
      <p className="text-[10px] uppercase tracking-widest font-extrabold text-muted">{name}</p>
      {code && code.toLowerCase() !== name.toLowerCase() && <p className="text-[9px] text-muted font-bold">{code}</p>}
      <p className="text-xl font-black text-ink tabular-nums mt-1">{fmtInt(r2(g.quantity))} <span className="text-[11px] font-bold text-muted">qty</span></p>
      <p className="text-[11px] text-muted mt-0.5">{fmtInt(g.itemCount)} items · {fmtMoney(g.amount)}</p>
      {g.Issued > 0 && <p className="text-[10px] text-muted mt-0.5">{fmtInt(r2(g.InStore))} in store · {fmtInt(r2(g.Issued))} issued</p>}
    </button>
  )
}

function Body({ cfg, data }) {
  const [loc, setLoc] = useState(null)
  const [metric, setMetric] = useState('quantity')
  const isAsset = cfg.category === 'Asset'
  const rows = useMemo(() => data.custody.filter(r => r.category === cfg.category), [data.custody, cfg.category])

  // One card per BC location, largest first; quantities split by custody status.
  const locations = useMemo(() => {
    const m = new Map()
    rows.forEach(r => {
      const k = locKey(r)
      const g = m.get(k) || { key: k, code: r.locationCode, name: locLabel(r), itemCount: 0, quantity: 0, amount: 0, InStore: 0, Issued: 0 }
      g.itemCount += r.itemCount || 0; g.quantity += r.quantity || 0; g.amount += r.amount || 0
      g[r.custodyStatus] = (g[r.custodyStatus] || 0) + (r.quantity || 0)
      m.set(k, g)
    })
    return [...m.values()].sort((a, b) => (a.key === NO_LOC) - (b.key === NO_LOC) || b.quantity - a.quantity)
  }, [rows])

  const scoped = loc ? rows.filter(r => locKey(r) === loc) : rows

  // Chart: every location, or — once a location is picked — that location's classes.
  const chartKey = loc ? classLabel : locLabel
  const byLocation = useMemo(() => {
    const m = new Map()
    scoped.forEach(r => {
      const k = chartKey(r)
      const g = m.get(k) || { loc: k, InStore: 0, Issued: 0, itemCount: 0, quantity: 0, amount: 0 }
      g[r.custodyStatus] = (g[r.custodyStatus] || 0) + (r[metric] || 0)
      g.itemCount += r.itemCount || 0; g.quantity += r.quantity || 0; g.amount += r.amount || 0
      m.set(k, g)
    })
    return [...m.values()].sort((a, b) => b[metric] - a[metric])
  }, [scoped, metric, loc])

  const tableRows = [...scoped]
    .map(r => ({ ...r, loc: locLabel(r), cls: classLabel(r), st: STATUS[r.custodyStatus]?.[0] || r.custodyStatus }))
    .sort((a, b) => b.quantity - a.quantity)
  const selected = locations.find(l => l.key === loc)

  return (
    <>
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
        {locations.map(l => (
          <LocationCard key={l.key} name={l.name} code={l.code} g={l} selected={loc === l.key}
            onClick={() => setLoc(cur => (cur === l.key ? null : l.key))} />
        ))}
      </div>

      <Panel
        title={selected ? `${selected.name} — by class` : 'By location'}
        subtitle={`${isAsset ? 'Split between stock still in the store and assets issued to employees (custody)' : 'Inventory is always held in store'}${selected ? ' · click the location card again to show all locations' : ' · click a location card to drill in'}`}
        right={<Toggle value={metric} onChange={setMetric} options={[['quantity', 'Quantity'], ['itemCount', '# of items'], ['amount', 'Amount']]} />}
      >
        {!byLocation.length ? <p className="text-xs text-muted py-10 text-center">Nothing in custody here.</p> : (
          <ResponsiveContainer width="100%" height={Math.max(180, byLocation.length * 44 + 50)}>
            <BarChart data={byLocation} layout="vertical" margin={{ top: 0, right: 90, left: 0, bottom: 0 }}>
              <CartesianGrid stroke={GRID_STROKE} horizontal={false} />
              <XAxis type="number" hide />
              <YAxis type="category" dataKey="loc" width={140} tick={AXIS_TICK} axisLine={false} tickLine={false} tickFormatter={v => truncateLabel(v, 22)} />
              <Tooltip {...TOOLTIP_STYLE} formatter={(v, n) => [metric === 'amount' ? fmtMoney(v) : fmtInt(r2(v)), n]} />
              {isAsset && <Legend iconType="circle" iconSize={8} formatter={legendFormatter} />}
              {Object.entries(STATUS).filter(([k]) => isAsset || k === 'InStore').map(([k, [label, color]], i, arr) => (
                <Bar key={k} dataKey={k} name={label} stackId="s" fill={color} maxBarSize={24} radius={i === arr.length - 1 ? [0, 4, 4, 0] : 0}>
                  {i === arr.length - 1 && (
                    <LabelList position="right" content={({ x, y, width, height, index }) => {
                      const r = byLocation[index]
                      return <text x={x + width + 6} y={y + height / 2 + 4} style={{ fill: 'var(--tbl-fg)', fontSize: 10, fontWeight: 700 }}>
                        {nb(metric === 'amount' ? fmtMoney(r.amount, '').trim() : fmtInt(r2(r[metric])))}
                      </text>
                    }} />
                  )}
                </Bar>
              ))}
            </BarChart>
          </ResponsiveContainer>
        )}
      </Panel>

      <Panel title="Custody list" subtitle={`${fmtInt(sumBy(scoped, r => r.itemCount))} items · ${fmtInt(r2(sumBy(scoped, r => r.quantity)))} qty · ${fmtMoney(sumBy(scoped, r => r.amount))}${selected ? ` · ${selected.name}` : ''}`}>
        <DrillTable
          maxHeight={480}
          rows={tableRows}
          columns={[
            { key: 'loc', label: 'Location', align: 'left' },
            { key: 'locationCode', label: 'Code', align: 'left', bold: false, format: v => v || '—' },
            ...(isAsset ? [{ key: 'st', label: 'Status', align: 'left', bold: false }] : []),
            { key: 'cls', label: 'Class', align: 'left', bold: false, format: v => truncateLabel(v, 28) },
            { key: 'itemCount', label: 'Items', format: fmtInt },
            { key: 'quantity', label: 'Qty', format: v => fmtInt(r2(v)) },
            { key: 'amount', label: 'Amount', format: v => fmtMoney(v) },
          ]}
        />
      </Panel>
    </>
  )
}

export default function Custody({ cfg }) {
  return (
    <div className="space-y-4">
      <PageHeader category="Asset Management" title={cfg.title} subtitle={cfg.subtitle} />
      <AssetData need={['custody']}>
        {data => <Body cfg={cfg} data={data} />}
      </AssetData>
    </div>
  )
}
