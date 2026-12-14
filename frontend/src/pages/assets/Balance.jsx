import { useMemo, useState } from 'react'
import { PieChart, Pie, Cell, Tooltip, ResponsiveContainer } from 'recharts'
import {
  NAVY, TEAL, ORANGE, SERIES_COLORS, TOOLTIP_STYLE,
  fmtMoney, fmtInt, truncateLabel, sumBy,
  Kpi, Panel, PageHeader, DrillTable, Notice,
} from '../procurement/shared.jsx'
import { AssetData, Toggle, classLabel } from './shared.jsx'

const r2 = v => Math.round((v || 0) * 100) / 100
const MEASURES = [
  ['quantity', 'Total quantity', v => fmtInt(r2(v))],
  ['itemCount', 'Total # of items', fmtInt],
  ['amount', 'Total value', v => fmtMoney(v)],
]

function BalancePie({ title, rows, k, fmt, colorOf }) {
  const total = sumBy(rows, r => r[k])
  const data = rows.filter(r => r[k] > 0)
  return (
    <div className="flex flex-col items-center">
      <p className="text-[10px] uppercase tracking-widest font-extrabold text-muted">{title}</p>
      <div className="relative w-full" style={{ height: 220 }}>
        <ResponsiveContainer width="100%" height="100%">
          <PieChart>
            <Pie data={data.length ? data : [{ cls: 'none', [k]: 1 }]} dataKey={k} nameKey="cls"
              innerRadius={62} outerRadius={92} paddingAngle={data.length > 1 ? 2 : 0} stroke="none"
              labelLine={false}
              label={({ percent, cx, cy, midAngle, innerRadius, outerRadius }) => {
                if (!data.length || percent < 0.07) return null
                const rad = (innerRadius + outerRadius) / 2
                const x = cx + rad * Math.cos(-midAngle * Math.PI / 180)
                const y = cy + rad * Math.sin(-midAngle * Math.PI / 180)
                return <text x={x} y={y} textAnchor="middle" dominantBaseline="central" style={{ fill: '#fff', fontSize: 10, fontWeight: 800 }}>{Math.round(percent * 100)}%</text>
              }}
            >
              {(data.length ? data : [{ cls: 'none' }]).map(r => <Cell key={r.cls} fill={data.length ? colorOf(r.cls) : 'var(--tbl-line)'} />)}
            </Pie>
            {data.length > 0 && <Tooltip {...TOOLTIP_STYLE} formatter={(v, n) => [`${fmt(v)} (${total ? Math.round(v / total * 100) : 0}%)`, n]} />}
          </PieChart>
        </ResponsiveContainer>
        <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
          <p className="text-lg font-black text-ink tabular-nums leading-none">{fmt(total)}</p>
          <p className="text-[10px] text-muted mt-1">{title.replace('Total ', '')}</p>
        </div>
      </div>
    </div>
  )
}

function Body({ cfg, data }) {
  const isAsset = cfg.category === 'Asset'
  const [scope, setScope] = useState('all')
  const all = useMemo(() => data.balances.filter(r => r.category === cfg.category), [data.balances, cfg.category])
  const rows = scope === 'store' ? all.filter(r => r.custodyStatus === 'InStore') : all

  // One slice per asset/item class.
  const byClass = useMemo(() => {
    const m = new Map()
    rows.forEach(r => {
      const k = classLabel(r)
      const g = m.get(k) || { cls: k, itemCount: 0, quantity: 0, amount: 0, InStore: 0, Issued: 0 }
      g.itemCount += r.itemCount || 0; g.quantity += r.quantity || 0; g.amount += r.amount || 0
      g[r.custodyStatus] = (g[r.custodyStatus] || 0) + (r.quantity || 0)
      m.set(k, g)
    })
    return [...m.values()].sort((a, b) => b.quantity - a.quantity)
  }, [rows])
  const colorOf = cls => SERIES_COLORS[byClass.findIndex(c => c.cls === cls) % SERIES_COLORS.length]

  const totals = { itemCount: sumBy(rows, r => r.itemCount), quantity: sumBy(rows, r => r.quantity), amount: sumBy(rows, r => r.amount) }
  const issuedQty = sumBy(all.filter(r => r.custodyStatus === 'Issued'), r => r.quantity)
  const unvalued = byClass.filter(c => c.quantity > 0 && !c.amount)

  return (
    <>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <Kpi label="Total quantity" value={fmtInt(r2(totals.quantity))} sub={isAsset && scope === 'all' ? `${fmtInt(r2(issuedQty))} issued to staff` : 'In store'} accent={NAVY} />
        <Kpi label="Total # of items" value={fmtInt(totals.itemCount)} sub={`${byClass.length} classes`} accent={TEAL} />
        <Kpi label="Total value" value={fmtMoney(totals.amount)} sub="Excl. VAT" accent={ORANGE} />
      </div>

      {unvalued.length > 0 && (
        <Notice tone="warn" title={`${unvalued.length} of ${byClass.length} classes have quantity but no value`}>
          {unvalued.map(c => c.cls).join(', ')} — Business Central has no unit cost for this stock, so the value pie only reflects
          items received with a cost. The value will fill in as costs are recorded in the ERP.
        </Notice>
      )}

      <Panel
        title={`${cfg.category} balance by class`}
        subtitle="Each ring splits the same balance by class — by quantity, by number of items, and by value"
        right={isAsset && <Toggle value={scope} onChange={setScope} options={[['all', 'All assets'], ['store', 'In store only']]} />}
      >
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {MEASURES.map(([k, title, fmt]) => <BalancePie key={k} title={title} rows={byClass} k={k} fmt={fmt} colorOf={colorOf} />)}
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 justify-center mt-3">
          {byClass.map(c => (
            <span key={c.cls} className="text-[11px] text-muted inline-flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full" style={{ background: colorOf(c.cls) }} />{truncateLabel(c.cls, 30)}
            </span>
          ))}
        </div>
      </Panel>

      <Panel title="Balance by class">
        <DrillTable
          rows={byClass}
          minWidth={0}
          columns={[
            { key: 'cls', label: 'Class', align: 'left' },
            ...(isAsset && scope === 'all' ? [
              { key: 'InStore', label: 'Qty in store', format: v => fmtInt(r2(v)) },
              { key: 'Issued', label: 'Qty issued', format: v => fmtInt(r2(v)) },
            ] : []),
            { key: 'quantity', label: 'Total qty', format: v => fmtInt(r2(v)) },
            { key: 'itemCount', label: 'Items', format: fmtInt },
            { key: 'amount', label: 'Value', format: v => fmtMoney(v) },
          ]}
        />
      </Panel>
    </>
  )
}

export default function Balance({ cfg }) {
  return (
    <div className="space-y-4">
      <PageHeader category="Asset Management" title={cfg.title} subtitle={cfg.subtitle} />
      <AssetData need={['balances']}>
        {data => <Body cfg={cfg} data={data} />}
      </AssetData>
    </div>
  )
}
