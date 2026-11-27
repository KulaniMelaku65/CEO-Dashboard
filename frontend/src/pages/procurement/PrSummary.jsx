import { useMemo, useState } from 'react'
import { BarChart, Bar, Cell, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer, LabelList } from 'recharts'
import {
  NAVY, TEAL, ORANGE, RED, DTEAL, BLUE, AXIS_TICK, GRID_STROKE, TOOLTIP_STYLE,
  fmtMoney, fmtInt, fmtDay, fmtMonth, monthAxis, truncateLabel, sumBy, groupBy, daysBetween, legendFormatter,
  Kpi, Panel, Notice, PageHeader, DrillTable, ProcData, ForeignNote,
} from './shared.jsx'

const STATUSES = [['Open', BLUE], ['Pending Approval', ORANGE], ['Released', TEAL], ['Cancel', RED]]
const STATUS_COLOR = Object.fromEntries(STATUSES)
const REJECTED = 'Rejected'
const PURPLE = '#7A2E8A'

// Raised -> released SLA buckets, in calendar days.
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

function Body({ proc, data }) {
  const [status, setStatus] = useState(null)
  const [search, setSearch] = useState('')
  const dimNames = data?.dimensionNames || {}
  const buName = c => (c ? dimNames[c] || c : '(none)')
  const asOf = proc.asOfDate || new Date().toISOString().slice(0, 10)

  const all = proc.requisitions.rows
  const etbAll = useMemo(() => all.filter(r => r.cur === 'ETB'), [all])
  // "Rejected" isn't a Business Central status (a rejected requisition drops back to Open),
  // so it's a pseudo-status here: any requisition whose approval was rejected at least once.
  const matches = (r, st) => (st === REJECTED ? r.rej > 0 : r.st === st)
  const scoped = useMemo(() => (status ? all.filter(r => matches(r, status)) : all), [all, status])
  const scopedEtb = scoped.filter(r => r.cur === 'ETB')

  const count = st => all.filter(r => matches(r, st)).length
  const rejected = all.filter(r => r.rej > 0)
  const approvalsLoaded = proc.requisitions.approvalsLoaded !== false

  // SLA: calendar days from raising a requisition (its document date) to it being released
  // (the final approval, from BC's approval entries) - released requisitions only.
  const slaRows = all.filter(r => r.st === 'Released' && r.d && r.rel).map(r => ({
    ...r, sla: Math.max(0, daysBetween(r.d, r.rel)), appr: r.sent ? Math.max(0, daysBetween(r.sent, r.rel)) : null,
  }))
  const slaAvg = slaRows.length ? sumBy(slaRows, r => r.sla) / slaRows.length : 0
  const slaMedian = median(slaRows.map(r => r.sla))
  const apprRows = slaRows.filter(r => r.appr != null)
  const apprAvg = apprRows.length ? sumBy(apprRows, r => r.appr) / apprRows.length : 0
  const slaByBucket = SLA_BUCKETS.map((b, i) => {
    const prev = SLA_BUCKETS[i - 1]?.max ?? -1
    return { bucket: b.label, n: slaRows.filter(r => r.sla > prev && r.sla <= b.max).length }
  })
  const noAmount = all.filter(r => !r.amt)
  const open = all.filter(r => r.st === 'Open' && r.d)
  const avgOpenAge = open.length ? sumBy(open, r => daysBetween(r.d, asOf)) / open.length : 0

  // Requester × status matrix
  const matrix = useMemo(() => {
    const m = new Map()
    all.forEach(r => {
      const row = m.get(r.u) || { u: r.u || '(unassigned)', total: 0, value: 0 }
      STATUSES.forEach(([s]) => { row[s] = row[s] || 0 })
      row[r.st] = (row[r.st] || 0) + 1
      row.total++
      if (r.cur === 'ETB') row.value += r.amt
      m.set(r.u, row)
    })
    return [...m.values()].sort((a, b) => b.total - a.total)
  }, [all])

  const byMonth = useMemo(() => {
    const months = [...new Set(all.filter(r => r.d).map(r => r.d.slice(0, 7)))].sort()
    return months.map(m => {
      const rs = all.filter(r => r.d && r.d.slice(0, 7) === m)
      const row = { m, amt: sumBy(rs.filter(r => r.cur === 'ETB'), r => r.amt) }
      STATUSES.forEach(([s]) => { row[s] = rs.filter(r => r.st === s).length })
      return row
    })
  }, [all])
  const byBU = groupBy(scopedEtb, r => r.bu, r => r.amt).sort((a, b) => b.total - a.total).slice(0, 10)

  const totalEtb = sumBy(etbAll, r => r.amt)
  const biggest = etbAll.reduce((m, r) => (r.amt > (m?.amt || 0) ? r : m), null)
  const biggestShare = biggest && totalEtb ? (biggest.amt / totalEtb) * 100 : 0
  const placeholder = all.filter(r => /^default supplier$/i.test(r.v))

  const q = search.trim().toLowerCase()
  const tableRows = scoped
    .filter(r => !q || r.no.toLowerCase().includes(q) || r.v.toLowerCase().includes(q) || r.desc.toLowerCase().includes(q) || r.u.toLowerCase().includes(q))
    .sort((a, b) => (b.cur === 'ETB' ? b.amt : 0) - (a.cur === 'ETB' ? a.amt : 0))
    .slice(0, 40)

  return (
    <div className="space-y-4">
      <Notice tone="info" title="What a requisition is here">
        The feed is Business Central's <strong>purchase quotes</strong> (its document type is "Quote"), used as purchase requisitions. Counts include every requisition;
        values are ETB only.
      </Notice>
      {biggestShare > 50 && (
        <Notice tone="warn" title={`One requisition is ${biggestShare.toFixed(0)}% of all requisition value`}>
          <strong>{biggest.no}</strong> ({biggest.v}, {fmtMoney(biggest.amt)}, {biggest.st.toLowerCase()}) — "{truncateLabel(biggest.desc, 70)}". Without it the remaining ETB
          requisitions total {fmtMoney(totalEtb - biggest.amt)}. Worth confirming that amount is right.
        </Notice>
      )}
      {placeholder.length / all.length > 0.2 && (
        <Notice tone="info" title={`${fmtInt(placeholder.length)} of ${fmtInt(all.length)} requisitions are addressed to "Default Supplier"`}>
          That's a placeholder vendor, so vendor-level analysis of requisitions isn't meaningful for those; the real supplier is chosen later.
        </Notice>
      )}
      <ForeignNote rows={all} label="requisitions" />

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <Kpi label="Requisitions" value={fmtInt(scoped.length)} sub={status ? `${status} only` : `${fmtMoney(sumBy(etbAll, r => r.amt))}`} accent={NAVY} />
        {STATUSES.slice(0, 3).map(([s, c]) => (
          <Kpi
            key={s}
            label={s}
            value={fmtInt(count(s))}
            sub={fmtMoney(sumBy(all.filter(r => r.st === s && r.cur === 'ETB'), r => r.amt))}
            accent={c === TEAL ? DTEAL : c}
            onClick={() => setStatus(cur => (cur === s ? null : s))}
            selected={status === s}
          />
        ))}
        <Kpi
          label="Rejected"
          value={approvalsLoaded ? fmtInt(rejected.length) : '—'}
          sub={approvalsLoaded
            ? `${fmtMoney(sumBy(rejected.filter(r => r.cur === 'ETB'), r => r.amt))} · ${fmtInt(rejected.filter(r => r.st === 'Released').length)} later released`
            : 'Approval entries unavailable'}
          accent={PURPLE}
          onClick={approvalsLoaded ? () => setStatus(cur => (cur === REJECTED ? null : REJECTED)) : undefined}
          selected={status === REJECTED}
        />
        <Kpi
          label="SLA — raised to released"
          value={slaRows.length ? `${slaAvg.toFixed(1)} days` : '—'}
          sub={slaRows.length ? `Median ${slaMedian} · ${fmtInt(slaRows.length)} released · calendar days` : 'No released requisitions in this period'}
          accent={TEAL}
        />
        <Kpi label="No amount entered" value={fmtInt(noAmount.length)} sub={`${((noAmount.length / all.length) * 100).toFixed(0)}% of requisitions`} accent={RED} />
        <Kpi label="Open — average age" value={`${Math.round(avgOpenAge)} days`} sub={`${fmtInt(open.length)} open`} accent={BLUE} />
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <Panel title="Requisitions by month" subtitle="By document date, stacked by status · label = ETB value raised that month">
          <ResponsiveContainer width="100%" height={260}>
            <BarChart data={byMonth} margin={{ top: 22, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid stroke={GRID_STROKE} vertical={false} />
              <XAxis {...monthAxis('m')} />
              <YAxis tick={AXIS_TICK} axisLine={false} tickLine={false} width={32} allowDecimals={false} />
              <Tooltip {...TOOLTIP_STYLE} labelFormatter={fmtMonth} />
              <Legend iconType="circle" iconSize={8} formatter={legendFormatter} />
              {STATUSES.map(([s, c], i) => (
                <Bar key={s} dataKey={s} stackId="a" fill={c}>
                  {/* Value label once per month, on the top segment of the stack. */}
                  {i === STATUSES.length - 1 && (
                    <LabelList dataKey="amt" position="top" formatter={v => (v ? fmtMoney(v, '').trim() : '')} style={{ fill: 'var(--tbl-fg)', fontSize: 10, fontWeight: 700 }} />
                  )}
                </Bar>
              ))}
            </BarChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title="Value by business unit" subtitle={`ETB · ${status ? status : 'all statuses'} · top 10`}>
          <ResponsiveContainer width="100%" height={260}>
            <BarChart data={byBU.map(b => ({ ...b, name: buName(b.key) }))} layout="vertical" margin={{ top: 4, right: 24, left: 0, bottom: 0 }}>
              <CartesianGrid stroke={GRID_STROKE} horizontal={false} />
              <XAxis type="number" tick={AXIS_TICK} axisLine={false} tickLine={false} tickFormatter={v => fmtMoney(v, '').trim()} />
              <YAxis type="category" dataKey="name" width={150} interval={0} tick={AXIS_TICK} axisLine={false} tickLine={false} tickFormatter={v => truncateLabel(v, 22)} />
              <Tooltip {...TOOLTIP_STYLE} formatter={(v, _n, p) => [`${fmtMoney(v)} · ${p.payload.n} requisitions`, 'Value']} />
              <Bar dataKey="total" fill={TEAL} radius={[0, 4, 4, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </Panel>
      </div>

      <Panel
        title="Requisition SLA — raised to released"
        subtitle={`Calendar days from the requisition's document date to its final approval (release) · ${fmtInt(slaRows.length)} released requisitions in this period`}
      >
        {!approvalsLoaded ? (
          <p className="text-xs text-muted py-6 text-center">Business Central's approval entries couldn't be read, so release dates aren't available.</p>
        ) : !slaRows.length ? (
          <p className="text-xs text-muted py-6 text-center">No requisitions were released in this period.</p>
        ) : (
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
            <div>
              <div className="flex flex-wrap gap-x-6 gap-y-1 mb-2 text-[11px] text-muted">
                <span>Average <strong className="text-ink">{slaAvg.toFixed(1)} days</strong></span>
                <span>Median <strong className="text-ink">{slaMedian} days</strong></span>
                <span>Of which waiting on approval <strong className="text-ink">{apprAvg.toFixed(1)} days</strong> on average (sent → released)</span>
              </div>
              <ResponsiveContainer width="100%" height={230}>
                <BarChart data={slaByBucket} margin={{ top: 20, right: 8, left: 0, bottom: 0 }}>
                  <CartesianGrid stroke={GRID_STROKE} vertical={false} />
                  <XAxis dataKey="bucket" tick={AXIS_TICK} axisLine={false} tickLine={false} interval={0} />
                  <YAxis tick={AXIS_TICK} axisLine={false} tickLine={false} width={28} allowDecimals={false} />
                  <Tooltip {...TOOLTIP_STYLE} formatter={v => [v, 'Requisitions']} />
                  <Bar dataKey="n" radius={[4, 4, 0, 0]}>
                    {slaByBucket.map((b, i) => <Cell key={b.bucket} fill={i <= 3 ? TEAL : i <= 4 ? ORANGE : RED} />)}
                    <LabelList dataKey="n" position="top" style={{ fill: 'var(--tbl-fg)', fontSize: 11, fontWeight: 700 }} />
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
            <DrillTable
              maxHeight={270}
              minWidth={0}
              rows={[...slaRows].sort((a, b) => b.sla - a.sla)}
              columns={[
                { key: 'no', label: 'PR', align: 'left' },
                { key: 'desc', label: 'Description', align: 'left', format: v => truncateLabel(v, 30) },
                { key: 'd', label: 'Raised', format: fmtDay },
                { key: 'rel', label: 'Released', format: fmtDay },
                { key: 'sla', label: 'Days', color: r => (r.sla > 14 ? RED : r.sla > 7 ? ORANGE : 'var(--tbl-fg)') },
              ]}
            />
          </div>
        )}
      </Panel>

      <Panel title="Requester × status" subtitle="Requisitions per assigned user; value is ETB only. There is no project field on this feed — business unit is the closest dimension.">
        <DrillTable
          maxHeight={360}
          rows={matrix}
          columns={[
            { key: 'u', label: 'Requester', align: 'left' },
            ...STATUSES.map(([s, c]) => ({ key: s, label: s, format: v => (v ? v : '—'), color: r => (r[s] ? c : '#6B7780') })),
            { key: 'total', label: 'Total' },
            { key: 'value', label: 'Value (ETB)', format: v => Math.round(v).toLocaleString() },
          ]}
        />
      </Panel>

      <Panel
        title={`Largest requisitions${status ? ` — ${status}` : ''}`}
        subtitle={`${fmtInt(scoped.length)} requisitions · showing the 40 largest`}
        right={
          <div className="flex items-center gap-2">
            {status && <button onClick={() => setStatus(null)} className="text-[11px] font-bold px-3 py-1.5 rounded-lg border border-border text-muted hover:text-ink">Clear filter</button>}
            <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search PR, payee, requester" className="text-xs border border-border rounded-xl px-3 py-2 text-ink outline-none focus:border-navy w-52 bg-transparent" />
          </div>
        }
      >
        <DrillTable
          maxHeight={420}
          rows={tableRows}
          emptyLabel="No requisitions match."
          columns={[
            { key: 'no', label: 'PR', align: 'left' },
            { key: 'v', label: 'Payee', align: 'left', format: v => truncateLabel(v, 22) },
            { key: 'u', label: 'Requester' },
            { key: 'st', label: 'Status', color: r => STATUS_COLOR[r.st] || 'var(--tbl-fg)', format: (v, r) => (r.rej ? `${v} · rejected ${r.rej}×` : v) },
            { key: 'd', label: 'Doc date', format: fmtDay },
            { key: 'bu', label: 'Business unit', align: 'left', format: v => truncateLabel(buName(v), 22) },
            { key: 'desc', label: 'Description', align: 'left', format: v => truncateLabel(v, 30) },
            { key: 'amt', label: 'Amount', format: (v, r) => (v ? `${r.cur} ${Math.round(v).toLocaleString()}` : '—') },
          ]}
        />
      </Panel>
    </div>
  )
}

export default function PrSummary({ data }) {
  return (
    <div className="space-y-4">
      <PageHeader category="PR Tracking" title="Purchase Requisition Summary" subtitle="Requisitions by status, requester and business unit" asOf={data?.asOf} />
      <ProcData data={data} need="requisitions">{proc => <Body proc={proc} data={data} />}</ProcData>
    </div>
  )
}
