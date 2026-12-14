import { useMemo, useState } from 'react'
import { BarChart, Bar, Cell, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, LabelList } from 'recharts'
import {
  NAVY, TEAL, ORANGE, BLUE, AXIS_TICK, GRID_STROKE, TOOLTIP_STYLE,
  fmtMoney, fmtInt, truncateLabel, sumBy, nb,
  Kpi, Panel, PageHeader, DrillTable, Notice,
} from '../procurement/shared.jsx'
import { AssetData, classLabel } from './shared.jsx'

const TOP_N = 50
const assetName = r => [r.description, r.model].filter(Boolean).join(' — ') || r.className || '(Unnamed)'

function Body({ data }) {
  const [cls, setCls] = useState('')
  const classes = useMemo(() => [...new Set(data.topAssets.map(classLabel))].sort(), [data.topAssets])
  // BC ranks the whole list; when a class is picked, re-rank within it so it's still a top 50.
  const rows = useMemo(() => data.topAssets
    .filter(r => !cls || classLabel(r) === cls)
    .slice(0, TOP_N)
    .map((r, i) => ({ ...r, pos: i + 1, name: assetName(r), cls: classLabel(r) })), [data.topAssets, cls])

  const valued = rows.filter(r => r.amount > 0)
  const total = sumBy(rows, r => r.amount)
  const chartRows = valued.slice(0, 20)

  return (
    <>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Kpi label={`Value of top ${rows.length}`} value={fmtMoney(total)} sub="Total cost, excl. VAT" accent={NAVY} />
        <Kpi label="Tagged units" value={fmtInt(sumBy(rows, r => r.itemCount))} sub={`Across the top ${rows.length} lines`} accent={TEAL} />
        <Kpi label="Highest value" value={fmtMoney(rows[0]?.amount)} sub={truncateLabel(rows[0]?.name, 34)} accent={ORANGE} />
        <Kpi label="Asset lines in BC" value={fmtInt(data.topAssets.length)} sub={`${fmtInt(data.topAssets.filter(r => r.amount > 0).length)} carry a cost`} accent={BLUE} />
      </div>

      {rows.length > 0 && valued.length < rows.length && (
        <Notice tone="warn" title={`${rows.length - valued.length} of the top ${rows.length} assets have no cost recorded`}>
          Business Central only has a value for assets that came in through a GRN or a fixed-asset card with an acquisition cost.
          Assets carried over without a cost show as 0 and are ranked last — they will move up as costs are entered in the ERP.
        </Notice>
      )}

      <Panel
        title="Highest-value assets"
        subtitle={`Top ${chartRows.length} by total cost`}
        right={
          <select value={cls} onChange={e => setCls(e.target.value)}
            className="bg-white border border-border rounded-xl px-3 py-1.5 text-[11px] font-bold text-ink outline-none focus:border-navy">
            <option value="">All asset classes</option>
            {classes.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
        }
      >
        {!chartRows.length ? <p className="text-xs text-muted py-10 text-center">No asset in this list has a cost yet.</p> : (
          <ResponsiveContainer width="100%" height={chartRows.length * 28 + 30}>
            <BarChart data={chartRows} layout="vertical" margin={{ top: 0, right: 80, left: 0, bottom: 0 }}>
              <CartesianGrid stroke={GRID_STROKE} horizontal={false} />
              <XAxis type="number" hide />
              <YAxis type="category" dataKey="name" width={230} tick={AXIS_TICK} axisLine={false} tickLine={false}
                tickFormatter={(v, i) => `${chartRows[i]?.pos ?? ''}. ${truncateLabel(v, 34)}`} />
              <Tooltip {...TOOLTIP_STYLE} formatter={(v, _n, p) => [`${fmtMoney(v)} · ${fmtInt(p.payload.itemCount)} units · qty ${fmtInt(p.payload.quantity)}`, p.payload.cls]} />
              <Bar dataKey="amount" radius={[0, 4, 4, 0]} maxBarSize={18}>
                {chartRows.map((r, i) => <Cell key={i} fill={i < 3 ? ORANGE : TEAL} />)}
                <LabelList dataKey="amount" position="right" formatter={v => nb(fmtMoney(v, '').trim())} style={{ fill: 'var(--tbl-fg)', fontSize: 10, fontWeight: 700 }} />
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        )}
      </Panel>

      <Panel title={`Asset list — top ${rows.length}, highest to lowest`}>
        <DrillTable
          maxHeight={620}
          rows={rows}
          columns={[
            { key: 'pos', label: '#', align: 'left' },
            { key: 'cls', label: 'Class', align: 'left', bold: false, format: v => truncateLabel(v, 26) },
            { key: 'description', label: 'Description', align: 'left', bold: true, wrap: true },
            { key: 'model', label: 'Model', align: 'left', bold: false, format: v => v || '—' },
            { key: 'unitOfMeasure', label: 'UoM', align: 'left', bold: false, format: v => v || '—' },
            { key: 'itemCount', label: 'Units', format: fmtInt },
            { key: 'quantity', label: 'Qty', format: fmtInt },
            { key: 'amount', label: 'Amount', format: v => fmtMoney(v), color: r => (r.amount > 0 ? 'var(--tbl-fg)' : 'var(--tbl-fg-muted)') },
          ]}
        />
      </Panel>
    </>
  )
}

export default function TopAssets({ cfg }) {
  return (
    <div className="space-y-4">
      <PageHeader category="Asset Management" title={cfg.title} subtitle={cfg.subtitle} />
      <AssetData need={['topAssets']}>
        {data => <Body data={data} />}
      </AssetData>
    </div>
  )
}
