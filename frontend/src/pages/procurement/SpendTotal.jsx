import { useMemo, useState } from 'react'
import { BarChart, Bar, Cell, PieChart, Pie, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend, LabelList } from 'recharts'
import {
  NAVY, TEAL, ORANGE, DTEAL, BLUE, SERIES_COLORS, AXIS_TICK, GRID_STROKE, TOOLTIP_STYLE,
  fmtMoney, fmtInt, fmtDay, fmtMonth, monthAxis, truncateLabel, sumBy, groupBy,
  Kpi, Panel, Notice, PageHeader, DrillTable, ProcData,
} from './shared.jsx'

function Chip({ label, onClear }) {
  return (
    <button onClick={onClear} className="text-[11px] font-bold px-2.5 py-1 rounded-full flex items-center gap-1.5" style={{ background: 'rgba(235,125,35,.2)', color: ORANGE }}>
      {label} <span className="opacity-70">✕</span>
    </button>
  )
}

function Body({ proc, data }) {
  const [month, setMonth] = useState(null)
  const [type, setType] = useState(null)
  const [vendor, setVendor] = useState(null)
  const dimNames = data?.dimensionNames || {}
  const buName = c => (c ? dimNames[c] || c : '(none)')

  const all = proc.spend.rows
  const vName = r => r.v?.trim() || r.vn || '(no vendor)'

  const rows = useMemo(() => all.filter(r =>
    (!month || r.d.slice(0, 7) === month) && (!type || r.t === type) && (!vendor || vName(r) === vendor)
  ), [all, month, type, vendor])

  const total = sumBy(rows, r => r.amt)
  const invoices = new Set(rows.map(r => r.doc)).size
  const vendors = new Set(rows.map(r => r.vn).filter(Boolean)).size
  const unresolved = all.filter(r => r.vn && !r.v?.trim())

  // Each chart ignores its *own* filter so the other options stay visible for switching.
  const monthBase = all.filter(r => (!type || r.t === type) && (!vendor || vName(r) === vendor))
  const byMonth = groupBy(monthBase, r => r.d.slice(0, 7), r => r.amt).sort((a, b) => a.key.localeCompare(b.key))
  const typeBase = all.filter(r => (!month || r.d.slice(0, 7) === month) && (!vendor || vName(r) === vendor))
  const byType = groupBy(typeBase, r => r.t, r => r.amt).sort((a, b) => b.total - a.total)
  const vendorBase = all.filter(r => (!month || r.d.slice(0, 7) === month) && (!type || r.t === type))
  const byVendor = groupBy(vendorBase, vName, r => r.amt).sort((a, b) => b.total - a.total).slice(0, 10)
  const byBU = groupBy(rows, r => r.bu, r => r.amt).sort((a, b) => b.total - a.total).slice(0, 10)
  const byGroup = groupBy(rows, r => r.pg || '(blank)', r => r.amt).sort((a, b) => b.total - a.total).slice(0, 8)

  const anyFilter = month || type || vendor

  // Foreign-currency invoices: `fcy` is the invoice-currency amount, `amt` its ETB
  // equivalent at the invoice's posted rate (see procurement-builder.js), so foreign
  // invoices are already inside every ETB total above — this just breaks them out.
  const foreignInv = rows.filter(r => r.cur && r.cur !== 'ETB')
  const foreignByCur = groupBy(foreignInv, r => r.cur, r => r.fcy).map(g => ({
    ...g, etb: sumBy(foreignInv.filter(r => r.cur === g.key), r => r.amt),
    invoices: new Set(foreignInv.filter(r => r.cur === g.key).map(r => r.doc)).size,
  })).sort((a, b) => b.etb - a.etb)
  // Foreign-currency POs ordered in the same period — what's coming as foreign spend once
  // they're invoiced (none have been posted as invoices in a foreign currency so far).
  const foreignPo = (proc.po?.rows || []).filter(r => r.cur && r.cur !== 'ETB' && r.amt)
  const foreignPoByCur = groupBy(foreignPo, r => r.cur, r => r.amt).map(g => ({
    ...g, invoicedPos: foreignPo.filter(r => r.cur === g.key && r.inv).length,
  })).sort((a, b) => b.total - a.total)
  // Foreign-currency purchase payments. Foreign purchases are paid through purchase
  // payment vouchers (PPV) rather than posted as foreign-currency invoices, so those are
  // the real foreign-currency spend. ETB equivalent uses each voucher's own exchange rate.
  // Scoped to the page's period and month filter (by voucher date).
  const ppvAll = proc.cycle?.pv || []
  const ppvForeign = ppvAll.filter(v => v.cur !== 'ETB' && (!month || (v.raised || '').slice(0, 7) === month))
  const KIND_LABEL = { vendor: 'Vendor', employee: 'Employee', none: 'No account' }
  const ppvByCurKind = groupBy(ppvForeign, v => `${v.cur}|${v.kind}`, v => v.amt).map(g => {
    const [cur, kind] = g.key.split('|')
    return { ...g, cur, kind: KIND_LABEL[kind] || kind, etb: sumBy(ppvForeign.filter(v => v.cur === cur && v.kind === kind), v => v.etb) }
  }).sort((a, b) => b.etb - a.etb)
  const ppvByCur = groupBy(ppvForeign, v => v.cur, v => v.amt).map(g => ({ ...g, etb: sumBy(ppvForeign.filter(v => v.cur === g.key), v => v.etb) })).sort((a, b) => b.etb - a.etb)
  const ppvByMonth = groupBy(ppvForeign, v => (v.raised || '').slice(0, 7), v => v.etb).sort((a, b) => a.key.localeCompare(b.key))
  const ppvTopPayees = groupBy(ppvForeign, v => `${v.payTo || '(no payee)'}|${v.cur}`, v => v.amt).map(g => {
    const [payTo, cur] = g.key.split('|')
    const vs = ppvForeign.filter(v => (v.payTo || '(no payee)') === payTo && v.cur === cur)
    return { ...g, payTo, cur, etb: sumBy(vs, v => v.etb), kind: KIND_LABEL[vs[0].kind] }
  }).sort((a, b) => b.etb - a.etb).slice(0, 15)
  const ppvEtbTotal = sumBy(ppvForeign, v => v.etb)
  const typeTotal = sumBy(byType, t => t.total)
  const pctOf = v => (typeTotal ? (v / typeTotal) * 100 : 0)

  return (
    <div className="space-y-4">
      <Notice tone="info" title="What this covers">
        Posted purchase-invoice lines, excluding VAT, in ETB (foreign-currency purchases are paid through payment vouchers instead, shown in the foreign-currency panel below), {fmtDay(all.reduce((m, r) => (r.d < m ? r.d : m), all[0].d))} to {fmtDay(all.reduce((m, r) => (r.d > m ? r.d : m), all[0].d))}.
        Vendor names aren't on this endpoint, so they're matched from the PO vendor list — {fmtInt(unresolved.length)} lines ({fmtMoney(sumBy(unresolved, r => r.amt))}) have
        no match and show the vendor number instead.
      </Notice>

      {anyFilter && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-bold text-muted">Filtered to:</span>
          {month && <Chip label={fmtMonth(month)} onClear={() => setMonth(null)} />}
          {type && <Chip label={type} onClear={() => setType(null)} />}
          {vendor && <Chip label={truncateLabel(vendor, 28)} onClear={() => setVendor(null)} />}
          <button onClick={() => { setMonth(null); setType(null); setVendor(null) }} className="text-[11px] font-bold text-muted hover:text-ink underline">Clear all</button>
        </div>
      )}

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <Kpi label="Total spend" value={fmtMoney(total)} accent={DTEAL} />
        <Kpi label="Invoices" value={fmtInt(invoices)} sub={`${fmtInt(rows.length)} lines`} accent={NAVY} />
        <Kpi label="Vendors" value={fmtInt(vendors)} accent={BLUE} />
        <Kpi label="Average per invoice" value={fmtMoney(invoices ? total / invoices : 0)} accent={ORANGE} />
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <Panel title="Spend by month" subtitle="Click a month to filter">
          <ResponsiveContainer width="100%" height={250}>
            <BarChart data={byMonth} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid stroke={GRID_STROKE} vertical={false} />
              <XAxis {...monthAxis('key')} />
              <YAxis tick={AXIS_TICK} axisLine={false} tickLine={false} width={52} tickFormatter={v => fmtMoney(v, '').trim()} />
              <Tooltip {...TOOLTIP_STYLE} labelFormatter={fmtMonth} formatter={(v, _n, p) => [`${fmtMoney(v)} · ${p.payload.n} lines`, 'Spend']} />
              <Bar dataKey="total" radius={[4, 4, 0, 0]} onClick={d => setMonth(m => (m === d.key ? null : d.key))} style={{ cursor: 'pointer' }}>
                {byMonth.map(m => <Cell key={m.key} fill={ORANGE} fillOpacity={!month || month === m.key ? 1 : 0.3} />)}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title="Spend by category" subtitle="Line type · click a slice to filter">
          <ResponsiveContainer width="100%" height={250}>
            <PieChart>
              <Pie
                data={byType} dataKey="total" nameKey="key" innerRadius={50} outerRadius={80} paddingAngle={2}
                onClick={d => setType(t => (t === d.key ? null : d.key))} style={{ cursor: 'pointer' }}
                labelLine={false}
                label={({ percent, cx, cy, midAngle, innerRadius, outerRadius }) => {
                  if (percent < 0.06) return null
                  const r = (innerRadius + outerRadius) / 2
                  const x = cx + r * Math.cos((-midAngle * Math.PI) / 180)
                  const y = cy + r * Math.sin((-midAngle * Math.PI) / 180)
                  return <text x={x} y={y} textAnchor="middle" dominantBaseline="central" style={{ fill: '#FFFFFF', fontSize: 11, fontWeight: 800 }}>{(percent * 100).toFixed(0)}%</text>
                }}
              >
                {byType.map((t, i) => <Cell key={t.key} fill={SERIES_COLORS[i % SERIES_COLORS.length]} fillOpacity={!type || type === t.key ? 1 : 0.3} stroke="none" />)}
              </Pie>
              <Tooltip {...TOOLTIP_STYLE} formatter={(v, name) => [fmtMoney(v), name]} />
              {/* Value + share in the legend itself, so they're visible without hovering —
                  e.g. in a screenshot of the dashboard used for reporting. */}
              <Legend
                iconType="circle" iconSize={8} layout="vertical" align="right" verticalAlign="middle"
                formatter={(name, entry) => (
                  <span style={{ color: 'var(--tbl-fg)', fontSize: 11 }}>
                    {name} <span style={{ fontWeight: 700 }}>{fmtMoney(entry.payload.total)}</span>{' '}
                    <span style={{ color: 'var(--tbl-fg-muted)' }}>({pctOf(entry.payload.total).toFixed(1)}%)</span>
                  </span>
                )}
              />
            </PieChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title="Top vendors" subtitle="Click a bar to filter">
          <ResponsiveContainer width="100%" height={300}>
            <BarChart data={byVendor} layout="vertical" margin={{ top: 4, right: 24, left: 0, bottom: 0 }}>
              <CartesianGrid stroke={GRID_STROKE} horizontal={false} />
              <XAxis type="number" tick={AXIS_TICK} axisLine={false} tickLine={false} tickFormatter={v => fmtMoney(v, '').trim()} />
              <YAxis type="category" dataKey="key" width={150} interval={0} tick={AXIS_TICK} axisLine={false} tickLine={false} tickFormatter={v => truncateLabel(v, 22)} />
              <Tooltip {...TOOLTIP_STYLE} formatter={(v, _n, p) => [`${fmtMoney(v)} · ${p.payload.n} lines`, 'Spend']} />
              <Bar dataKey="total" radius={[0, 4, 4, 0]} onClick={d => setVendor(v => (v === d.key ? null : d.key))} style={{ cursor: 'pointer' }}>
                {byVendor.map(v => <Cell key={v.key} fill={TEAL} fillOpacity={!vendor || vendor === v.key ? 1 : 0.3} />)}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title="Spend by business unit" subtitle="Top 10 · business unit names resolved from the dimension list">
          <ResponsiveContainer width="100%" height={300}>
            <BarChart data={byBU.map(b => ({ ...b, name: buName(b.key) }))} layout="vertical" margin={{ top: 4, right: 24, left: 0, bottom: 0 }}>
              <CartesianGrid stroke={GRID_STROKE} horizontal={false} />
              <XAxis type="number" tick={AXIS_TICK} axisLine={false} tickLine={false} tickFormatter={v => fmtMoney(v, '').trim()} />
              <YAxis type="category" dataKey="name" width={150} interval={0} tick={AXIS_TICK} axisLine={false} tickLine={false} tickFormatter={v => truncateLabel(v, 22)} />
              <Tooltip {...TOOLTIP_STYLE} formatter={(v, _n, p) => [`${fmtMoney(v)} · ${p.payload.n} lines`, 'Spend']} />
              <Bar dataKey="total" fill={BLUE} radius={[0, 4, 4, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </Panel>
      </div>

      <Panel
        title="Foreign-currency spend — purchase payment vouchers"
        subtitle={`Foreign-currency purchases are paid through purchase payment vouchers (PPV), not posted as foreign-currency invoices · by voucher date · ETB at each voucher's own exchange rate${month ? ` · ${fmtMonth(month)} only` : ''}`}
      >
        {!proc.cycle ? (
          <p className="text-xs text-muted py-4 text-center">Payment-voucher data isn't in this snapshot yet. It's added on the next sync.</p>
        ) : !ppvForeign.length ? (
          <p className="text-xs text-muted py-4 text-center">No foreign-currency payment vouchers in this period.</p>
        ) : (
          <>
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
              {ppvByCur.slice(0, 2).map(c => (
                <Kpi key={c.key} label={`Paid in ${c.key}`} value={`${c.key} ${fmtMoney(c.total, '').trim()}`} sub={`${fmtInt(c.n)} vouchers`} accent={c.key === 'USD' ? DTEAL : BLUE} />
              ))}
              <Kpi label="ETB equivalent" value={fmtMoney(ppvEtbTotal)} sub="At each voucher's exchange rate" accent={NAVY} />
              <Kpi
                label="Paid to vendors"
                value={fmtMoney(sumBy(ppvForeign.filter(v => v.kind === 'vendor'), v => v.etb))}
                sub={`${fmtInt(ppvForeign.filter(v => v.kind === 'vendor').length)} vouchers · rest to employee accounts (staff, consultants) or no account`}
                accent={ORANGE}
              />
            </div>
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
              <div>
                <p className="text-[11px] font-bold text-ink mb-2">By month (ETB equivalent)</p>
                <ResponsiveContainer width="100%" height={230}>
                  <BarChart data={ppvByMonth} margin={{ top: 20, right: 8, left: 0, bottom: 0 }}>
                    <CartesianGrid stroke={GRID_STROKE} vertical={false} />
                    <XAxis {...monthAxis('key')} />
                    <YAxis tick={AXIS_TICK} axisLine={false} tickLine={false} width={52} tickFormatter={v => fmtMoney(v, '').trim()} />
                    <Tooltip {...TOOLTIP_STYLE} labelFormatter={fmtMonth} formatter={(v, _n, p) => [`${fmtMoney(v)} · ${p.payload.n} vouchers`, 'ETB equivalent']} />
                    <Bar dataKey="total" fill={DTEAL} radius={[4, 4, 0, 0]}>
                      <LabelList dataKey="total" position="top" formatter={v => fmtMoney(v, '').trim()} style={{ fill: 'var(--tbl-fg)', fontSize: 10, fontWeight: 700 }} />
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
                <p className="text-[11px] font-bold text-ink mt-3 mb-2">By currency and payee type</p>
                <DrillTable
                  minWidth={0}
                  rows={ppvByCurKind}
                  columns={[
                    { key: 'cur', label: 'Currency', align: 'left' },
                    { key: 'kind', label: 'Payee type', align: 'left' },
                    { key: 'n', label: 'Vouchers' },
                    { key: 'total', label: 'Amount', format: (v, r) => `${r.cur} ${Math.round(v).toLocaleString()}` },
                    { key: 'etb', label: 'ETB equivalent', format: v => Math.round(v).toLocaleString() },
                  ]}
                />
              </div>
              <div>
                <p className="text-[11px] font-bold text-ink mb-2">Top payees</p>
                <DrillTable
                  minWidth={0}
                  maxHeight={460}
                  rows={ppvTopPayees}
                  columns={[
                    { key: 'payTo', label: 'Payee', align: 'left', format: v => truncateLabel(v, 28) },
                    { key: 'kind', label: 'Type', align: 'left' },
                    { key: 'n', label: 'Vouchers' },
                    { key: 'total', label: 'Amount', format: (v, r) => `${r.cur} ${Math.round(v).toLocaleString()}` },
                    { key: 'etb', label: 'ETB', format: v => Math.round(v).toLocaleString() },
                  ]}
                />
              </div>
            </div>
          </>
        )}
        <div className="mt-5 pt-4 border-t border-border grid grid-cols-1 lg:grid-cols-2 gap-5">
          <div>
            <p className="text-[11px] font-bold text-ink mb-2">Posted foreign-currency purchase invoices</p>
            {foreignByCur.length ? (
              <DrillTable
                minWidth={0}
                rows={foreignByCur}
                columns={[
                  { key: 'key', label: 'Currency', align: 'left' },
                  { key: 'invoices', label: 'Invoices' },
                  { key: 'total', label: 'Invoice currency', format: (v, r) => `${r.key} ${Math.round(v).toLocaleString()}` },
                  { key: 'etb', label: 'ETB equivalent', format: v => Math.round(v).toLocaleString() },
                ]}
              />
            ) : (
              <p className="text-xs text-muted leading-relaxed">
                None in this period. All {fmtInt(invoices)} posted purchase invoices are in ETB, which is why foreign-currency spend is taken from the payment vouchers above.
              </p>
            )}
          </div>
          <div>
            <p className="text-[11px] font-bold text-ink mb-2">Foreign-currency POs ordered</p>
            <DrillTable
              minWidth={0}
              rows={foreignPoByCur}
              emptyLabel="No foreign-currency POs in this period."
              columns={[
                { key: 'key', label: 'Currency', align: 'left' },
                { key: 'n', label: 'POs' },
                { key: 'total', label: 'Ordered (ex-VAT)', format: (v, r) => `${r.key} ${Math.round(v).toLocaleString()}` },
                { key: 'invoicedPos', label: 'Invoiced', format: (v, r) => `${v} of ${r.n}` },
              ]}
            />
          </div>
        </div>
      </Panel>

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        <Panel title="By posting group" subtitle="General product posting group on the invoice line">
          <DrillTable
            minWidth={0}
            rows={byGroup}
            columns={[
              { key: 'key', label: 'Group', align: 'left', wrap: true },
              { key: 'n', label: 'Lines' },
              { key: 'total', label: 'ETB', format: v => Math.round(v).toLocaleString() },
            ]}
          />
        </Panel>
        <div className="xl:col-span-2">
          <Panel title="Largest invoice lines" subtitle={`${fmtInt(rows.length)} lines · showing the 40 largest`}>
            <DrillTable
              maxHeight={340}
              rows={[...rows].sort((a, b) => b.amt - a.amt).slice(0, 40)}
              columns={[
                { key: 'd', label: 'Date', align: 'left', format: fmtDay },
                { key: 'doc', label: 'Invoice', align: 'left', bold: false },
                { key: 'v', label: 'Vendor', align: 'left', format: (v, r) => truncateLabel(v?.trim() || r.vn, 24) },
                { key: 'desc', label: 'Description', align: 'left', format: v => truncateLabel(v, 30) },
                { key: 'amt', label: 'ETB', format: (v, r) => (r.cur && r.cur !== 'ETB' ? `${Math.round(v).toLocaleString()} (${r.cur} ${Math.round(r.fcy).toLocaleString()})` : Math.round(v).toLocaleString()) },
              ]}
            />
          </Panel>
        </div>
      </div>
    </div>
  )
}

export default function SpendTotal({ data }) {
  return (
    <div className="space-y-4">
      <PageHeader category="Spend Analysis" title="Total Procurement Spend" subtitle="Spend by month, category, vendor and business unit" asOf={data?.asOf} />
      <ProcData data={data} need="spend">{proc => <Body proc={proc} data={data} />}</ProcData>
    </div>
  )
}
