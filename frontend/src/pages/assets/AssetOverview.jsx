import { useMemo } from 'react'
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer } from 'recharts'
import {
  NAVY, TEAL, ORANGE, BLUE, AXIS_TICK, GRID_STROKE, TOOLTIP_STYLE,
  fmtMoney, fmtInt, fmtMonth, monthAxis, sumBy, legendFormatter,
  Kpi, Panel, PageHeader, Notice,
} from '../procurement/shared.jsx'
import { AssetData, periodLabel } from './shared.jsx'
import { ASSET_PAGES } from './assetConfig.js'

const r2 = v => Math.round((v || 0) * 100) / 100
const SERIES = [['PurchaseOrder', 'PO items', NAVY], ['Purchased', 'Purchased', TEAL], ['Returned', 'Returned', BLUE], ['Issued', 'Issued', ORANGE]]

function Body({ data, onNavigate }) {
  const bal = cat => {
    const rows = data.balances.filter(r => r.category === cat)
    return { qty: sumBy(rows, r => r.quantity), items: sumBy(rows, r => r.itemCount), value: sumBy(rows, r => r.amount) }
  }
  const asset = bal('Asset'), inv = bal('Inventory')
  const act = (a, c) => data.activity.filter(r => r.activity === a && (!c || r.category === c))
  const po = act('PurchaseOrder')

  const monthly = useMemo(() => {
    const ms = data.months
    const m = Object.fromEntries(ms.map(k => [k, { m: k }]))
    data.activity.forEach(r => {
      const k = (r.periodStart || '').slice(0, 7)
      if (m[k]) m[k][r.activity] = (m[k][r.activity] || 0) + (r.itemCount || 0)
    })
    return ms.map(k => m[k])
  }, [data])

  const noValueQty = sumBy(data.balances.filter(r => !r.amount), r => r.quantity)
  const totalQty = sumBy(data.balances, r => r.quantity)

  return (
    <>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Kpi label="Asset balance" value={`${fmtInt(r2(asset.qty))} qty`} sub={`${fmtInt(asset.items)} items · ${fmtMoney(asset.value)}`} accent={NAVY} onClick={() => onNavigate?.('asset-balance')} />
        <Kpi label="Inventory balance" value={`${fmtInt(r2(inv.qty))} qty`} sub={`${fmtInt(inv.items)} items · ${fmtMoney(inv.value)}`} accent={TEAL} onClick={() => onNavigate?.('inventory-balance')} />
        <Kpi label="Purchase orders" value={fmtMoney(sumBy(po, r => r.amount))} sub={`${fmtInt(sumBy(po, r => r.itemCount))} items · ${periodLabel(data)}`} accent={ORANGE} onClick={() => onNavigate?.('asset-po')} />
        <Kpi label="Assets issued" value={fmtInt(sumBy(act('Issued', 'Asset'), r => r.itemCount))} sub={`${fmtInt(sumBy(act('Returned', 'Asset'), r => r.itemCount))} returned · ${periodLabel(data)}`} accent={BLUE} onClick={() => onNavigate?.('asset-issued')} />
      </div>

      {noValueQty > 0 && (
        <Notice tone="warn" title="Costs missing in Business Central">
          {fmtInt(r2(noValueQty))} of {fmtInt(r2(totalQty))} units on hand ({Math.round(noValueQty / totalQty * 100)}%) have no cost in BC, so value figures are understated until costs are recorded.
        </Notice>
      )}

      <Panel title="Store activity by month" subtitle={`Number of items, ${periodLabel(data)}`} right={<span />}>
        <ResponsiveContainer width="100%" height={280}>
          <BarChart data={monthly} margin={{ top: 10, right: 12, left: 0, bottom: 0 }}>
            <CartesianGrid stroke={GRID_STROKE} vertical={false} />
            <XAxis {...monthAxis('m')} />
            <YAxis tick={AXIS_TICK} axisLine={false} tickLine={false} width={36} allowDecimals={false} />
            <Tooltip {...TOOLTIP_STYLE} labelFormatter={fmtMonth} formatter={(v, n) => [fmtInt(v), n]} />
            <Legend iconType="circle" iconSize={8} formatter={legendFormatter} />
            {SERIES.map(([k, label, color]) => <Bar key={k} dataKey={k} name={label} fill={color} radius={[3, 3, 0, 0]} maxBarSize={16} />)}
          </BarChart>
        </ResponsiveContainer>
      </Panel>

      <Panel title="Reports">
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-2">
          {ASSET_PAGES.map((p, i) => (
            <button key={p.id} onClick={() => onNavigate?.(p.id)}
              className="text-left px-3 py-2.5 rounded-xl border border-border hover:border-navy transition-colors">
              <p className="text-xs font-bold text-ink">{i + 1}. {p.title}</p>
              <p className="text-[10px] text-muted mt-0.5 leading-snug">{p.subtitle}</p>
            </button>
          ))}
        </div>
      </Panel>
    </>
  )
}

export default function AssetOverview({ onNavigate }) {
  return (
    <div className="space-y-4">
      <PageHeader category="Asset Management" title="Fixed Asset & Inventory Management" subtitle="Store activity, custody, balances and movement from the ERP Asset Management System" />
      <AssetData need={['activity', 'balances', 'custody']} periodScoped>
        {data => <Body data={data} onNavigate={onNavigate} />}
      </AssetData>
    </div>
  )
}
