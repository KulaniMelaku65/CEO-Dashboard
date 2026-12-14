import { useMemo } from 'react'
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, LabelList } from 'recharts'
import {
  NAVY, TEAL, ORANGE, RED, BLUE, AXIS_TICK, GRID_STROKE, TOOLTIP_STYLE,
  fmtMoney, fmtInt, fmtDay, truncateLabel, sumBy, groupBy, daysBetween,
  Kpi, Panel, Notice, PageHeader, DrillTable, ProcData, ForeignNote,
} from './shared.jsx'

// Same buckets as Pending PR Approvals, so the two pages compare like for like.
const BUCKETS = [
  { label: '0-7 days', max: 7 },
  { label: '8-14 days', max: 14 },
  { label: '15-30 days', max: 30 },
  { label: '31-60 days', max: 60 },
  { label: '60+ days', max: Infinity },
]
const PENDING = 'Pending Approval'
const day = t => (t ? String(t).slice(0, 10) : null)

// Every PO currently in "Pending Approval" — deliberately the FULL list, not scoped to the
// Procurement year/period filter: a PO raised last year that is still waiting is exactly the
// one this page must show. So it reads the unfiltered snapshot rather than ProcData's scoped copy.
function Body({ data }) {
  const proc = data.procurement
  const dimNames = data?.dimensionNames || {}
  const buName = c => (c ? dimNames[c] || c : '(none)')
  const asOf = proc.asOfDate || new Date().toISOString().slice(0, 10)
  const approvalsLoaded = proc.po?.approvalsLoaded !== false

  const rows = useMemo(() => {
    // The cycle feed carries when the PO's current approval round started (waitFrom).
    const cycle = new Map((proc.cycle?.po || []).map(c => [c.no, c]))
    return (proc.po?.rows || []).filter(r => r.st === PENDING).map(r => {
      const c = cycle.get(r.no) || {}
      // Waiting since: the current approval round's start → when it was first sent → the order date.
      const since = day(c.waitFrom) || r.sent || r.od
      const basis = c.waitFrom ? 'round' : r.sent ? 'sent' : 'order'
      return { ...r, since, basis, age: since ? Math.max(0, daysBetween(since, asOf)) : 0, waitOn: r.pw || '' }
    })
  }, [proc, asOf])

  const etb = rows.filter(r => r.cur === 'ETB')
  const avgAge = rows.length ? sumBy(rows, r => r.age) / rows.length : 0
  const oldest = rows.reduce((m, r) => Math.max(m, r.age), 0)
  const over14 = rows.filter(r => r.age > 14)
  const fromOrderDate = rows.filter(r => r.basis === 'order').length

  const byAge = BUCKETS.map((b, i) => {
    const prev = BUCKETS[i - 1]?.max ?? -1
    const inB = rows.filter(r => r.age > prev && r.age <= b.max)
    return { bucket: b.label, n: inB.length, amt: sumBy(inB.filter(r => r.cur === 'ETB'), r => r.amt) }
  })
  const byApprover = groupBy(rows, r => r.waitOn || '(not yet sent)').sort((a, b) => b.n - a.n).slice(0, 10)
  const byBU = groupBy(rows, r => buName(r.bu)).sort((a, b) => b.n - a.n).slice(0, 10)
  const sorted = useMemo(() => [...rows].sort((a, b) => b.age - a.age || b.amt - a.amt), [rows])

  return (
    <div className="space-y-4">
      {!approvalsLoaded && (
        <Notice tone="warn" title="Approval entries weren't loaded in this snapshot">
          Without them the page can't tell who each PO is waiting on or when its approval round started, so waits are counted from the order date.
        </Notice>
      )}
      <ForeignNote rows={rows} label="POs" />

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        <Kpi label="Pending approval" value={fmtInt(rows.length)} sub="All POs, any year" accent={ORANGE} />
        <Kpi label="Value (ETB)" value={fmtMoney(sumBy(etb, r => r.amt))} sub="Excl. VAT" accent={NAVY} />
        <Kpi label="Average wait" value={`${Math.round(avgAge)} days`} sub={`Oldest ${oldest} days · calendar days`} accent={BLUE} />
        <Kpi label="Waiting over 14 calendar days" value={fmtInt(over14.length)} sub={fmtMoney(sumBy(over14.filter(r => r.cur === 'ETB'), r => r.amt))} accent={RED} />
        <Kpi label="Approvers holding POs" value={fmtInt(new Set(rows.map(r => r.waitOn).filter(Boolean)).size)} accent={NAVY} />
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        <Panel title="How long they've been waiting" subtitle="Calendar days since the PO's current approval round started">
          <ResponsiveContainer width="100%" height={250}>
            <BarChart data={byAge} margin={{ top: 20, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid stroke={GRID_STROKE} vertical={false} />
              <XAxis dataKey="bucket" tick={AXIS_TICK} axisLine={false} tickLine={false} interval={0} />
              <YAxis tick={AXIS_TICK} axisLine={false} tickLine={false} width={28} allowDecimals={false} />
              <Tooltip {...TOOLTIP_STYLE} formatter={(v, _n, p) => [`${v} POs · ${fmtMoney(p.payload.amt)}`, 'Pending']} />
              <Bar dataKey="n" fill={ORANGE} radius={[4, 4, 0, 0]}>
                <LabelList dataKey="n" position="top" style={{ fill: 'var(--tbl-fg)', fontSize: 11, fontWeight: 700 }} />
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title="Waiting on" subtitle="Pending POs per approver whose turn it is">
          <ResponsiveContainer width="100%" height={250}>
            <BarChart data={byApprover} layout="vertical" margin={{ top: 4, right: 24, left: 0, bottom: 0 }}>
              <CartesianGrid stroke={GRID_STROKE} horizontal={false} />
              <XAxis type="number" tick={AXIS_TICK} axisLine={false} tickLine={false} allowDecimals={false} />
              <YAxis type="category" dataKey="key" width={110} interval={0} tick={AXIS_TICK} axisLine={false} tickLine={false} tickFormatter={v => truncateLabel(v, 16)} />
              <Tooltip {...TOOLTIP_STYLE} formatter={v => [v, 'POs']} />
              <Bar dataKey="n" fill={TEAL} radius={[0, 4, 4, 0]}>
                <LabelList dataKey="n" position="right" style={{ fill: 'var(--tbl-fg)', fontSize: 10, fontWeight: 700 }} />
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title="By business unit" subtitle="Pending POs">
          <ResponsiveContainer width="100%" height={250}>
            <BarChart data={byBU} layout="vertical" margin={{ top: 4, right: 24, left: 0, bottom: 0 }}>
              <CartesianGrid stroke={GRID_STROKE} horizontal={false} />
              <XAxis type="number" tick={AXIS_TICK} axisLine={false} tickLine={false} allowDecimals={false} />
              <YAxis type="category" dataKey="key" width={130} interval={0} tick={AXIS_TICK} axisLine={false} tickLine={false} tickFormatter={v => truncateLabel(v, 20)} />
              <Tooltip {...TOOLTIP_STYLE} formatter={v => [v, 'POs']} />
              <Bar dataKey="n" fill={BLUE} radius={[0, 4, 4, 0]}>
                <LabelList dataKey="n" position="right" style={{ fill: 'var(--tbl-fg)', fontSize: 10, fontWeight: 700 }} />
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </Panel>
      </div>

      <Panel
        title="All pending POs"
        subtitle={`${fmtInt(rows.length)} awaiting approval · longest wait first${fromOrderDate ? ` · ${fromOrderDate} not yet sent for approval, counted from the order date` : ''}`}
      >
        <DrillTable
          maxHeight={640}
          rows={sorted}
          emptyLabel="No POs are waiting for approval."
          columns={[
            { key: 'no', label: 'PO', align: 'left' },
            { key: 'pr', label: 'From PR', align: 'left', bold: false, format: v => v || '—' },
            { key: 'v', label: 'Vendor', align: 'left', bold: false, format: v => truncateLabel(v, 28) },
            { key: 'waitOn', label: 'Waiting on', align: 'left', bold: false, format: v => v || '—' },
            { key: 'bu', label: 'Business unit', align: 'left', bold: false, format: v => truncateLabel(buName(v), 22) },
            { key: 'od', label: 'Order date', format: fmtDay },
            { key: 'since', label: 'Waiting since', format: fmtDay },
            { key: 'age', label: 'Waiting (calendar days)', color: r => (r.age > 30 ? RED : r.age > 14 ? ORANGE : 'var(--tbl-fg)') },
            { key: 'amt', label: 'Amount', format: (v, r) => (v ? `${r.cur} ${Math.round(v).toLocaleString()}` : '—') },
          ]}
        />
      </Panel>
    </div>
  )
}

export default function PoPending({ data }) {
  return (
    <div className="space-y-4">
      <PageHeader category="PO Tracking" title="Pending PO Approvals" subtitle="Purchase orders waiting for approval" asOf={data?.asOf} />
      <ProcData data={data} need="poSummary" noPeriodFilter>{() => <Body data={data} />}</ProcData>
    </div>
  )
}
