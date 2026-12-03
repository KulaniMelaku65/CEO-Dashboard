import { useMemo, useState } from 'react'
import { BarChart, Bar, Cell, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer, LabelList } from 'recharts'
import {
  NAVY, TEAL, ORANGE, RED, DTEAL, BLUE, AXIS_TICK, GRID_STROKE, TOOLTIP_STYLE,
  fmtMoney, fmtInt, fmtDay, fmtDayShort, fmtMonth, monthAxis, truncateLabel, sumBy, groupBy, daysBetween, legendFormatter,
  Kpi, Panel, PageHeader, DrillTable, ProcData, ForeignNote, nb,
} from './shared.jsx'

const STATUS_COLORS = { Released: TEAL, Open: BLUE, 'Pending Approval': ORANGE }
// Same header order as the Requisition Summary page.
const STATUSES = [['Open', BLUE], ['Pending Approval', ORANGE], ['Released', TEAL]]
const REJECTED = 'Rejected'
const PURPLE = '#7A2E8A'
const VALUE_LABEL = { fill: 'var(--tbl-fg)', fontSize: 10, fontWeight: 700 }
const shortMoney = v => (v ? fmtMoney(v, '').trim() : '')

// Raised -> released SLA buckets, in calendar days (same as the Requisition Summary).
const SLA_BUCKETS = [
  { label: 'Same day', max: 0 },
  { label: '1 day', max: 1 },
  { label: '2-3 days', max: 3 },
  { label: '4-7 days', max: 7 },
  { label: '8-14 days', max: 14 },
  { label: '15-30 days', max: 30 },
  { label: '30+ days', max: Infinity },
]
const median = xs => {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
}
const dayOf = t => (t ? t.slice(0, 10) : null)

// Raised -> released for one document type, from the cycle-time rows (raised = the
// document's own date, sent = first sent for approval, appr = final approval).
function slaOf(rows) {
  const done = rows.filter(r => r.raised && r.appr).map(r => ({
    ...r, rel: dayOf(r.appr),
    sla: Math.max(0, daysBetween(r.raised, dayOf(r.appr))),
    wait: r.sent ? Math.max(0, daysBetween(dayOf(r.sent), dayOf(r.appr))) : null,
  }))
  const waits = done.filter(r => r.wait != null)
  return {
    rows: done,
    avg: done.length ? sumBy(done, r => r.sla) / done.length : 0,
    median: median(done.map(r => r.sla)),
    waitAvg: waits.length ? sumBy(waits, r => r.wait) / waits.length : 0,
    buckets: SLA_BUCKETS.map((b, i) => {
      const prev = SLA_BUCKETS[i - 1]?.max ?? -1
      return { bucket: b.label, n: done.filter(r => r.sla > prev && r.sla <= b.max).length }
    }),
  }
}

function SlaPanel({ title, subtitle, sla, noun, docLabel, payeeKey, note }) {
  return (
    <Panel title={title} subtitle={subtitle}>
      {!sla.rows.length ? (
        <p className="text-xs text-muted py-6 text-center">No {noun} were released in this period.</p>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
          <div>
            <div className="flex flex-wrap gap-x-6 gap-y-1 mb-2 text-[11px] text-muted">
              <span>Average <strong className="text-ink">{sla.avg.toFixed(1)} days</strong></span>
              <span>Median <strong className="text-ink">{sla.median} days</strong></span>
              <span>Of which waiting on approval <strong className="text-ink">{sla.waitAvg.toFixed(1)} days</strong> on average (sent → released)</span>
            </div>
            <ResponsiveContainer width="100%" height={230}>
              <BarChart data={sla.buckets} margin={{ top: 20, right: 8, left: 0, bottom: 0 }}>
                <CartesianGrid stroke={GRID_STROKE} vertical={false} />
                <XAxis dataKey="bucket" tick={AXIS_TICK} axisLine={false} tickLine={false} interval={0} />
                <YAxis tick={AXIS_TICK} axisLine={false} tickLine={false} width={32} allowDecimals={false} />
                <Tooltip {...TOOLTIP_STYLE} formatter={v => [fmtInt(v), noun[0].toUpperCase() + noun.slice(1)]} />
                <Bar dataKey="n" radius={[4, 4, 0, 0]}>
                  {sla.buckets.map((b, i) => <Cell key={b.bucket} fill={i <= 3 ? TEAL : i <= 4 ? ORANGE : RED} />)}
                  <LabelList dataKey="n" position="top" formatter={v => (v ? fmtInt(v) : '')} style={{ ...VALUE_LABEL, fontSize: 11 }} />
                </Bar>
              </BarChart>
            </ResponsiveContainer>
            {note && <p className="text-[10px] text-muted mt-2 leading-snug">{note}</p>}
          </div>
          <DrillTable
            maxHeight={290}
            minWidth={0}
            rows={[...sla.rows].sort((a, b) => b.sla - a.sla).slice(0, 100)}
            columns={[
              { key: 'no', label: docLabel, align: 'left' },
              { key: payeeKey, label: 'Payee', align: 'left', format: v => truncateLabel(v, 22) },
              { key: 'raised', label: 'Raised', format: fmtDayShort },
              { key: 'rel', label: 'Released', format: fmtDayShort },
              { key: 'sla', label: 'Days', color: r => (r.sla > 14 ? RED : r.sla > 7 ? ORANGE : 'var(--tbl-fg)') },
            ]}
          />
        </div>
      )}
    </Panel>
  )
}

function Body({ proc, data }) {
  const [status, setStatus] = useState(null)
  const [search, setSearch] = useState('')
  const dimNames = data?.dimensionNames || {}
  const buName = c => (c ? dimNames[c] || c : '(none)')

  const all = proc.po.rows
  const approvalsLoaded = proc.po.approvalsLoaded !== false
  // "Rejected" isn't a Business Central status (a rejected PO drops back to Open), so it's a
  // pseudo-status: any PO whose own approval was rejected at least once.
  const matches = (r, st) => (st === REJECTED ? r.rej > 0 : r.st === st)
  const etbAll = useMemo(() => all.filter(r => r.cur === 'ETB'), [all])
  const etb = useMemo(() => (status ? etbAll.filter(r => matches(r, status)) : etbAll), [etbAll, status])

  const total = sumBy(etb, r => r.amt)
  const totalVat = sumBy(etb, r => r.vat)
  const vendors = new Set(etb.map(r => r.vn)).size
  const ofStatus = st => etbAll.filter(r => matches(r, st))
  const rejected = ofStatus(REJECTED)
  const toggle = st => setStatus(cur => (cur === st ? null : st))

  // Label on top of each status bar: "ETB 12.3M · 45 POs".
  const byStatus = groupBy(etbAll, r => r.st, r => r.amt).sort((a, b) => b.total - a.total)
    .map(s => ({ ...s, label: `${fmtMoney(s.total)} · ${fmtInt(s.n)} PO${s.n !== 1 ? 's' : ''}` }))
  const byMonth = groupBy(etb.filter(r => r.od), r => r.od.slice(0, 7), r => r.amt).sort((a, b) => a.key.localeCompare(b.key))
  // POs by month, stacked by status — same layout as Requisitions by month (count, with
  // the month's ETB value on top). Counts every PO; values are ETB only.
  const poByMonth = useMemo(() => {
    const months = [...new Set(all.filter(r => r.od).map(r => r.od.slice(0, 7)))].sort()
    return months.map(m => {
      const rs = all.filter(r => r.od && r.od.slice(0, 7) === m)
      const row = { m, amt: sumBy(rs.filter(r => r.cur === 'ETB'), r => r.amt) }
      STATUSES.forEach(([s]) => { row[s] = rs.filter(r => r.st === s).length })
      return row
    })
  }, [all])

  // SLA — raised to released. PO: order date → final approval of the PO's own approval
  // (released POs only). PPV: voucher date → final approval.
  const cycle = proc.cycle
  const poSla = useMemo(() => slaOf((cycle?.po || []).filter(r => r.st === 'Released')), [cycle])
  const pvSla = useMemo(() => slaOf(cycle?.pv || []), [cycle])
  const byVendor = groupBy(etb, r => r.v || r.vn, r => r.amt).sort((a, b) => b.total - a.total).slice(0, 10)
  const byBU = groupBy(etb, r => r.bu, r => r.amt).sort((a, b) => b.total - a.total).slice(0, 10)

  const q = search.trim().toLowerCase()
  const tableRows = etb
    .filter(r => !q || r.no.toLowerCase().includes(q) || (r.v || '').toLowerCase().includes(q))
    .sort((a, b) => b.amt - a.amt)
    .slice(0, 50)

  return (
    <div className="space-y-4">
      <ForeignNote rows={all} />

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        <Kpi label="Purchase orders" value={fmtInt(etb.length)} sub={status ? `${status} only` : fmtMoney(sumBy(etbAll, r => r.amt))} accent={NAVY} />
        {STATUSES.map(([s, c]) => {
          const rows = ofStatus(s)
          return (
            <Kpi
              key={s}
              label={s}
              value={fmtInt(rows.length)}
              sub={fmtMoney(sumBy(rows, r => r.amt))}
              accent={c === TEAL ? DTEAL : c}
              onClick={() => toggle(s)}
              selected={status === s}
            />
          )
        })}
        <Kpi
          label="Rejected"
          value={approvalsLoaded ? fmtInt(rejected.length) : '—'}
          sub={approvalsLoaded
            ? `${fmtMoney(sumBy(rejected, r => r.amt))} · ${fmtInt(rejected.filter(r => r.st === 'Released').length)} later released`
            : 'Approval entries unavailable'}
          accent={PURPLE}
          onClick={approvalsLoaded ? () => toggle(REJECTED) : undefined}
          selected={status === REJECTED}
        />
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        <Kpi label="Order value (ex-VAT)" value={fmtMoney(total)} accent={DTEAL} />
        <Kpi label="Order value (incl. VAT)" value={fmtMoney(totalVat)} sub={`VAT ${fmtMoney(totalVat - total)}`} accent={NAVY} />
        <Kpi label="Average PO" value={fmtMoney(etb.length ? total / etb.length : 0)} accent={BLUE} />
        <Kpi label="Vendors" value={fmtInt(vendors)} accent={NAVY} />
        <Kpi
          label="PO SLA — raised to released"
          value={poSla.rows.length ? `${poSla.avg.toFixed(1)} days` : '—'}
          sub={poSla.rows.length ? `Median ${poSla.median} · ${fmtInt(poSla.rows.length)} released` : 'No released POs in this period'}
          accent={TEAL}
        />
        <Kpi
          label="PV SLA — raised to released"
          value={pvSla.rows.length ? `${pvSla.avg.toFixed(1)} days` : '—'}
          sub={pvSla.rows.length ? `Median ${pvSla.median} · ${fmtInt(pvSla.rows.length)} approved` : 'No approved vouchers in this period'}
          accent={ORANGE}
        />
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <Panel title="Order value by status" subtitle="Click a bar to filter the whole page to that status">
          <ResponsiveContainer width="100%" height={230}>
            <BarChart data={byStatus} margin={{ top: 24, right: 12, left: 0, bottom: 0 }}>
              <CartesianGrid stroke={GRID_STROKE} vertical={false} />
              <XAxis dataKey="key" tick={AXIS_TICK} axisLine={false} tickLine={false} />
              <YAxis tick={AXIS_TICK} axisLine={false} tickLine={false} width={52} tickFormatter={v => fmtMoney(v, '').trim()} />
              <Tooltip {...TOOLTIP_STYLE} formatter={(v, _n, p) => [`${fmtMoney(v)} · ${p.payload.n} POs`, 'Value']} />
              <Bar dataKey="total" radius={[4, 4, 0, 0]} onClick={d => toggle(d.key)} style={{ cursor: 'pointer' }}>
                {byStatus.map(s => <Cell key={s.key} fill={STATUS_COLORS[s.key] || ORANGE} fillOpacity={!status || status === REJECTED || status === s.key ? 1 : 0.3} />)}
                <LabelList dataKey="label" position="top" formatter={nb} style={{ ...VALUE_LABEL, fontSize: 11 }} />
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title="Order value by month" subtitle="By PO order date">
          <ResponsiveContainer width="100%" height={230}>
            <BarChart data={byMonth} margin={{ top: 22, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid stroke={GRID_STROKE} vertical={false} />
              <XAxis {...monthAxis('key')} />
              <YAxis tick={AXIS_TICK} axisLine={false} tickLine={false} width={52} tickFormatter={v => fmtMoney(v, '').trim()} />
              <Tooltip {...TOOLTIP_STYLE} labelFormatter={fmtMonth} formatter={(v, _n, p) => [`${fmtMoney(v)} · ${p.payload.n} POs`, 'Value']} />
              <Bar dataKey="total" fill={ORANGE} radius={[4, 4, 0, 0]}>
                <LabelList dataKey="total" position="top" formatter={shortMoney} style={VALUE_LABEL} />
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title="Top vendors by order value" subtitle={status ? `${status} POs` : 'All ETB POs'}>
          <ResponsiveContainer width="100%" height={300}>
            <BarChart data={byVendor} layout="vertical" margin={{ top: 4, right: 64, left: 0, bottom: 0 }}>
              <CartesianGrid stroke={GRID_STROKE} horizontal={false} />
              <XAxis type="number" tick={AXIS_TICK} axisLine={false} tickLine={false} tickFormatter={v => fmtMoney(v, '').trim()} />
              <YAxis type="category" dataKey="key" width={150} interval={0} tick={AXIS_TICK} axisLine={false} tickLine={false} tickFormatter={v => truncateLabel(v, 22)} />
              <Tooltip {...TOOLTIP_STYLE} formatter={(v, _n, p) => [`${fmtMoney(v)} · ${p.payload.n} POs`, 'Value']} />
              <Bar dataKey="total" fill={TEAL} radius={[0, 4, 4, 0]}>
                <LabelList dataKey="total" position="right" formatter={v => nb(fmtMoney(v))} style={VALUE_LABEL} />
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title="Top business units by order value" subtitle="Business unit names resolved from the dimension list">
          <ResponsiveContainer width="100%" height={300}>
            <BarChart data={byBU.map(b => ({ ...b, name: buName(b.key) }))} layout="vertical" margin={{ top: 4, right: 64, left: 0, bottom: 0 }}>
              <CartesianGrid stroke={GRID_STROKE} horizontal={false} />
              <XAxis type="number" tick={AXIS_TICK} axisLine={false} tickLine={false} tickFormatter={v => fmtMoney(v, '').trim()} />
              <YAxis type="category" dataKey="name" width={150} interval={0} tick={AXIS_TICK} axisLine={false} tickLine={false} tickFormatter={v => truncateLabel(v, 22)} />
              <Tooltip {...TOOLTIP_STYLE} formatter={(v, _n, p) => [`${fmtMoney(v)} · ${p.payload.n} POs`, 'Value']} />
              <Bar dataKey="total" fill={BLUE} radius={[0, 4, 4, 0]}>
                <LabelList dataKey="total" position="right" formatter={v => nb(fmtMoney(v))} style={VALUE_LABEL} />
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </Panel>
      </div>

      <Panel title="Purchase orders by month" subtitle="By order date, stacked by status · label = ETB value ordered that month">
        <ResponsiveContainer width="100%" height={270}>
          <BarChart data={poByMonth} margin={{ top: 22, right: 8, left: 0, bottom: 0 }}>
            <CartesianGrid stroke={GRID_STROKE} vertical={false} />
            <XAxis {...monthAxis('m')} />
            <YAxis tick={AXIS_TICK} axisLine={false} tickLine={false} width={36} allowDecimals={false} />
            <Tooltip {...TOOLTIP_STYLE} labelFormatter={fmtMonth} formatter={(v, n) => [fmtInt(v), n]} />
            <Legend iconType="circle" iconSize={8} formatter={legendFormatter} />
            {STATUSES.map(([s, c], i) => (
              <Bar key={s} dataKey={s} stackId="a" fill={c}>
                {/* Value label once per month, on the top segment of the stack. */}
                {i === STATUSES.length - 1 && <LabelList dataKey="amt" position="top" formatter={shortMoney} style={VALUE_LABEL} />}
              </Bar>
            ))}
          </BarChart>
        </ResponsiveContainer>
      </Panel>

      <SlaPanel
        title="PO SLA — raised to released"
        subtitle={`Calendar days from the PO's order date to its final approval (release) · ${fmtInt(poSla.rows.length)} released POs in this period`}
        sla={poSla}
        noun="purchase orders"
        docLabel="PO"
        payeeKey="v"
        note="A PO made from a requisition carries the requisition's order date, so for those POs this also covers the time between the requisition and the PO. The PO's own approval is the &quot;waiting on approval&quot; figure."
      />

      <SlaPanel
        title="PV SLA — raised to released"
        subtitle={`Calendar days from the purchase payment voucher's date to its final approval · ${fmtInt(pvSla.rows.length)} approved vouchers in this period`}
        sla={pvSla}
        noun="payment vouchers"
        docLabel="PPV"
        payeeKey="payTo"
        note="Vouchers approved outside the approval workflow have no approval entries and aren't timed."
      />

      <Panel
        title={`Largest purchase orders${status ? ` — ${status}` : ''}`}
        subtitle={`Top ${tableRows.length} of ${fmtInt(etb.length)} by value`}
        right={
          <input
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Search PO or vendor"
            className="text-xs border border-border rounded-xl px-3 py-2 text-ink outline-none focus:border-navy w-48 bg-transparent"
          />
        }
      >
        <DrillTable
          maxHeight={420}
          rows={tableRows}
          emptyLabel="No purchase orders match."
          columns={[
            { key: 'no', label: 'PO', align: 'left' },
            { key: 'v', label: 'Vendor', align: 'left', format: (v, r) => truncateLabel(v || r.vn, 34) },
            { key: 'st', label: 'Status', color: r => STATUS_COLORS[r.st] || '#FFF' },
            { key: 'od', label: 'Ordered', format: fmtDay },
            { key: 'dd', label: 'Due', format: fmtDay },
            { key: 'bu', label: 'Business unit', format: v => truncateLabel(buName(v), 22) },
            { key: 'amt', label: 'Amount (ETB)', format: v => Math.round(v).toLocaleString() },
            { key: 'vat', label: 'Incl. VAT', format: v => Math.round(v).toLocaleString() },
          ]}
        />
      </Panel>
    </div>
  )
}

export default function PoSummary({ data }) {
  return (
    <div className="space-y-4">
      <PageHeader category="PO Tracking" title="Purchase Order Summary" subtitle="POs by vendor, business unit and status" asOf={data?.asOf} />
      <ProcData data={data} need="poSummary">{proc => <Body proc={proc} data={data} />}</ProcData>
    </div>
  )
}
