import { useMemo, useState } from 'react'
import { BarChart, Bar, LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend, LabelList } from 'recharts'
import {
  NAVY, TEAL, ORANGE, RED, DTEAL, BLUE, AXIS_TICK, GRID_STROKE, TOOLTIP_STYLE,
  fmtInt, fmtDay, fmtDayShort, fmtMonth, monthAxis, truncateLabel, sumBy, legendFormatter,
  Kpi, Panel, Notice, PageHeader, DrillTable, ProcData,
} from './shared.jsx'

const PURPLE = '#7A2E8A'
const STAGES = [
  { key: 'pr', label: 'Purchase requisition', short: 'PR', color: BLUE },
  { key: 'po', label: 'Purchase order', short: 'PO', color: TEAL },
  { key: 'pv', label: 'Purchase payment voucher', short: 'PPV', color: ORANGE },
]

// Calendar days between two ISO timestamps/dates (fractional — an approval done the same
// afternoon is 0.2 days, not 0).
const dd = (a, b) => (a && b ? (new Date(b) - new Date(a)) / 86400000 : null)
const fmtD = v => (v == null || isNaN(v) ? '—' : `${v.toFixed(1)}`)
const fmtDays = v => (v == null || isNaN(v) ? '—' : `${v.toFixed(1)} days`)
const avg = xs => (xs.length ? sumBy(xs, x => x) / xs.length : null)
const median = xs => {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
}
const dayOf = t => (t ? t.slice(0, 10) : null)

// Approval-stage figures for one document type. "Approval time" is first sent for approval
// → final approval, so it includes any time spent rejected and resubmitted.
function stageStats(rows, now) {
  const approved = rows.filter(r => r.sent && r.appr).map(r => ({ ...r, days: Math.max(0, dd(r.sent, r.appr)) }))
  const days = approved.map(r => r.days)
  const pending = rows.filter(r => r.pend).map(r => ({ ...r, wait: Math.max(0, dd(r.waitFrom, now)) }))
  const toSend = rows.filter(r => r.raised && r.sent).map(r => Math.max(0, dd(r.raised, dayOf(r.sent))))
  return {
    docs: rows.length, approved, avg: avg(days), median: median(days), max: days.length ? Math.max(...days) : null,
    within3: days.filter(d => d <= 3).length, pending, pendAvg: avg(pending.map(p => p.wait)),
    rejected: rows.filter(r => r.rej > 0).length, raiseToSend: avg(toSend),
    noApproval: rows.filter(r => !r.sent).length,
  }
}

function Body({ proc }) {
  const cycle = proc.cycle
  const now = new Date().toISOString()
  const [slowStage, setSlowStage] = useState('po')

  // PR stage = live requisitions plus those already made into POs (deleted from BC; their
  // approval history is carried on the PO — prSent/prAppr), so the PR figures cover every
  // requisition that went through approval, not only the ones still open.
  const prRowsAll = useMemo(() => {
    const live = new Set(cycle.pr.map(r => r.no))
    const converted = new Map()
    cycle.po.forEach(po => {
      if (po.pr && po.prSent && !live.has(po.pr) && !converted.has(po.pr)) {
        converted.set(po.pr, { no: po.pr, raised: null, sent: po.prSent, appr: po.prAppr, rej: po.prRej, pend: false, waitFrom: null, desc: `Made into ${po.no}` })
      }
    })
    return [...cycle.pr, ...converted.values()]
  }, [cycle])
  const stats = useMemo(() => ({
    pr: stageStats(prRowsAll, now),
    po: stageStats(cycle.po || [], now),
    pv: stageStats(cycle.pv || [], now),
  }), [cycle, prRowsAll])

  // PR → PO timeline: one row per PO made from a requisition, for POs created in the
  // selected period. The requisition itself is deleted once it becomes a PO, so its side
  // comes from its approval entries (prSent/prAppr on the PO row). "PR sent" is when the
  // requisition was first sent for approval.
  const timeline = useMemo(() => cycle.po
    .filter(po => po.pr && po.prSent)
    .map(po => {
      const prAppr = po.prAppr ? Math.max(0, dd(po.prSent, po.prAppr)) : null
      // PO creation time isn't in BC's feeds (its order date is copied from the
      // requisition), so the hand-off is measured to when the PO was sent for approval.
      const toPo = po.prAppr && po.sent ? Math.max(0, dd(po.prAppr, po.sent)) : null
      const poAppr = po.sent && po.appr ? Math.max(0, dd(po.sent, po.appr)) : null
      const total = po.appr ? Math.max(0, dd(po.prSent, po.appr)) : null
      return {
        pr: po.pr, prRaised: dayOf(po.prSent), prAppr, prReleased: dayOf(po.prAppr), po: po.no, poRaised: po.raised,
        toPo, poAppr, poReleased: dayOf(po.appr), total, v: po.v, poPend: po.pend, prPend: !po.prAppr,
      }
    })
    .sort((a, b) => (b.total ?? -1) - (a.total ?? -1)), [cycle])
  const noPrHistory = cycle.po.filter(po => po.pr && !po.prSent).length
  const complete = timeline.filter(t => t.prAppr != null && t.toPo != null && t.poAppr != null)
  const seg = {
    prAppr: avg(complete.map(t => t.prAppr)),
    toPo: avg(complete.map(t => t.toPo)),
    poAppr: avg(complete.map(t => t.poAppr)),
  }
  const segTotal = (seg.prAppr || 0) + (seg.toPo || 0) + (seg.poAppr || 0)

  // Average approval time per month (month first sent for approval), one line per stage.
  const trend = useMemo(() => {
    const months = new Map()
    STAGES.forEach(s => stats[s.key].approved.forEach(r => {
      const m = dayOf(r.sent).slice(0, 7)
      const row = months.get(m) || { m }
      ;(row[`_${s.key}`] = row[`_${s.key}`] || []).push(r.days)
      months.set(m, row)
    }))
    return [...months.values()].sort((a, b) => a.m.localeCompare(b.m)).map(row => {
      const out = { m: row.m }
      STAGES.forEach(s => {
        const xs = row[`_${s.key}`] || []
        out[s.key] = xs.length ? Math.round(avg(xs) * 10) / 10 : null
        out[`${s.key}N`] = xs.length
      })
      return out
    })
  }, [stats])

  const pendingAll = STAGES.flatMap(s => stats[s.key].pending.map(p => ({ ...p, stage: s.short }))).sort((a, b) => b.wait - a.wait)
  const stageChart = STAGES.map(s => ({ stage: s.short, avg: stats[s.key].avg || 0, median: stats[s.key].median || 0, color: s.color }))
  const slow = [...stats[slowStage].approved].sort((a, b) => b.days - a.days).slice(0, 40)
  const missing = Object.entries(cycle.loaded || {}).filter(([, ok]) => !ok).map(([k]) => k)

  return (
    <div className="space-y-4">
      <Notice tone="info" title="How the cycle is measured">
        From Business Central's approval entries, in <strong>calendar days</strong> (weekends and holidays included). For each document, <strong>approval time</strong> runs
        from when it was first sent for approval to its final approval, so any time spent rejected and resubmitted is included. <strong>Pending</strong> documents are
        still waiting on an approver now. Requisitions link to their purchase orders through the PO's requisition number; once a requisition becomes a PO, Business Central moves its approval history onto the PO, and that part is counted as the PR stage. Payment vouchers (PPV) are timed on their own
        stage: the voucher feed has no PO number, so a voucher can't yet be traced back to its PO. Adding the source PO number to <strong>KFT_Direct_Pay_Vouchers</strong> in
        Business Central would complete the PR → PO → payment chain.
      </Notice>
      {missing.length > 0 && (
        <Notice tone="warn" title="Some sources couldn't be read in this sync">
          Missing: {missing.join(', ')}. Figures that depend on them show as empty until the next sync.
        </Notice>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {STAGES.map(s => (
          <Kpi
            key={s.key}
            label={`${s.short} approval — average`}
            value={fmtDays(stats[s.key].avg)}
            sub={`Median ${fmtD(stats[s.key].median)} · ${fmtInt(stats[s.key].approved.length)} approved · ${fmtInt(stats[s.key].rejected)} rejected`}
            accent={s.key === 'pr' ? NAVY : s.key === 'po' ? DTEAL : ORANGE}
          />
        ))}
        <Kpi
          label="Waiting for approval now"
          value={fmtInt(pendingAll.length)}
          sub={STAGES.map(s => `${s.short} ${stats[s.key].pending.length}`).join(' · ')}
          accent={RED}
        />
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-5 gap-4">
        <div className="xl:col-span-2">
        <Panel title="Approval time by stage" subtitle="Calendar days from sent for approval to final approval">
          <ResponsiveContainer width="100%" height={240}>
            <BarChart data={stageChart} margin={{ top: 20, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid stroke={GRID_STROKE} vertical={false} />
              <XAxis dataKey="stage" tick={AXIS_TICK} axisLine={false} tickLine={false} />
              <YAxis tick={AXIS_TICK} axisLine={false} tickLine={false} width={28} />
              <Tooltip {...TOOLTIP_STYLE} formatter={(v, n) => [fmtDays(v), n === 'avg' ? 'Average' : 'Median']} />
              <Legend iconType="circle" iconSize={8} formatter={v => legendFormatter(v === 'avg' ? 'Average' : 'Median')} />
              <Bar dataKey="avg" fill={TEAL} radius={[4, 4, 0, 0]}>
                <LabelList dataKey="avg" position="top" formatter={fmtD} style={{ fill: 'var(--tbl-fg)', fontSize: 11, fontWeight: 700 }} />
              </Bar>
              <Bar dataKey="median" fill={ORANGE} radius={[4, 4, 0, 0]}>
                <LabelList dataKey="median" position="top" formatter={fmtD} style={{ fill: 'var(--tbl-fg)', fontSize: 11, fontWeight: 700 }} />
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </Panel>
        </div>

        <div className="xl:col-span-3">
        <Panel title="Stage summary" subtitle="Documents raised in the selected period · calendar days">
          <DrillTable
            minWidth={0}
            rows={STAGES.map(s => ({ stage: s.label, short: s.short, ...stats[s.key] }))}
            columns={[
              { key: 'stage', label: 'Stage', align: 'left', format: (v, r) => r.short },
              { key: 'docs', label: 'Raised' },
              { key: 'raiseToSend', label: 'To send', format: fmtD },
              { key: 'avg', label: 'Avg', format: fmtD },
              { key: 'median', label: 'Median', format: fmtD },
              { key: 'within3', label: '≤3 d', format: (v, r) => (r.approved.length ? `${Math.round((v / r.approved.length) * 100)}%` : '—') },
              { key: 'rejected', label: 'Rejected', color: r => (r.rejected ? PURPLE : 'var(--tbl-fg)') },
              { key: 'pending', label: 'Pending', format: v => v.length, color: r => (r.pending.length ? RED : 'var(--tbl-fg)') },
              { key: 'pendAvg', label: 'Avg wait', format: fmtD },
            ]}
          />
          <p className="text-[10px] text-muted mt-2 leading-snug">
            PR = purchase requisition, PO = purchase order, PPV = purchase payment voucher. To send = days from the document's own date to it being sent
            for approval; Avg/Median = approval time; ≤3 d = share approved within 3 days; Pending/Avg wait = waiting on an approver now.
            {stats.pv.noApproval > 0 && ` ${fmtInt(stats.pv.noApproval)} payment vouchers have no approval entries (approved outside the workflow) and aren't timed.`}
          </p>
        </Panel>
        </div>
      </div>

      <Panel
        title="Approval time by month — REQ, PO and PPV"
        subtitle="Average calendar days from sent for approval to final approval, by the month each document was first sent"
      >
        <ResponsiveContainer width="100%" height={280}>
          <LineChart data={trend} margin={{ top: 20, right: 16, left: 0, bottom: 0 }}>
            <CartesianGrid stroke={GRID_STROKE} vertical={false} />
            <XAxis {...monthAxis('m')} />
            <YAxis tick={AXIS_TICK} axisLine={false} tickLine={false} width={36} label={{ value: 'Days', angle: -90, position: 'insideLeft', style: { fill: 'var(--chart-axis)', fontSize: 10 } }} />
            <Tooltip {...TOOLTIP_STYLE} labelFormatter={fmtMonth} formatter={(v, n, p) => [`${fmtDays(v)} · ${fmtInt(p.payload[`${p.dataKey}N`])} approved`, n]} />
            <Legend iconType="circle" iconSize={8} formatter={legendFormatter} />
            {STAGES.map(s => (
              <Line key={s.key} type="monotone" dataKey={s.key} name={s.key === 'pr' ? 'REQ' : s.short} stroke={s.color} strokeWidth={2} dot={{ r: 3 }} connectNulls>
                <LabelList dataKey={s.key} position="top" formatter={v => (v == null ? '' : fmtD(v))} style={{ fill: s.color, fontSize: 9, fontWeight: 700 }} />
              </Line>
            ))}
          </LineChart>
        </ResponsiveContainer>
      </Panel>

      <Panel
        title="PR → PO cycle"
        subtitle={`Purchase orders created in the period from a requisition · ${fmtInt(timeline.length)} PO${timeline.length !== 1 ? 's' : ''} · average over the ${fmtInt(complete.length)} with every step complete${noPrHistory ? ` · ${fmtInt(noPrHistory)} more POs reference a requisition with no approval history` : ''}`}
      >
        {complete.length > 0 && (
          <div className="mb-4">
            <div className="flex flex-wrap gap-x-6 gap-y-1 mb-2 text-[11px] text-muted">
              <span>PR approval <strong className="text-ink">{fmtDays(seg.prAppr)}</strong></span>
              <span>PR approved → PO sent for approval <strong className="text-ink">{fmtDays(seg.toPo)}</strong></span>
              <span>PO approval <strong className="text-ink">{fmtDays(seg.poAppr)}</strong></span>
              <span>Total <strong className="text-ink">{fmtDays(segTotal)}</strong></span>
              <span>Payment voucher <strong className="text-ink">not linked yet</strong> (PPV approval averages {fmtDays(stats.pv.avg)} on its own)</span>
            </div>
            <div className="flex h-8 rounded-lg overflow-hidden text-[11px] font-bold text-white">
              {[['PR approval', seg.prAppr, BLUE], ['PO prep', seg.toPo, NAVY], ['PO approval', seg.poAppr, TEAL]].map(([l, v, c]) => (
                v > 0 && (
                  <div key={l} className="flex items-center justify-center px-2 whitespace-nowrap overflow-hidden" style={{ width: `${(v / segTotal) * 100}%`, background: c }} title={`${l}: ${fmtDays(v)}`}>
                    {(v / segTotal) > 0.12 ? `${l} · ${fmtD(v)}d` : fmtD(v)}
                  </div>
                )
              ))}
            </div>
          </div>
        )}
        <DrillTable
          maxHeight={420}
          minWidth={0}
          rows={timeline}
          emptyLabel="No purchase orders have been made from requisitions raised in this period."
          columns={[
            { key: 'pr', label: 'PR', align: 'left' },
            { key: 'prRaised', label: 'PR sent', format: fmtDayShort },
            { key: 'prAppr', label: 'PR appr. (d)', format: (v, r) => (r.prPend ? '—' : fmtD(v)), color: r => (r.prAppr > 7 ? RED : 'var(--tbl-fg)') },
            { key: 'prReleased', label: 'PR released', format: fmtDayShort },
            { key: 'po', label: 'PO', align: 'left' },
            { key: 'v', label: 'Vendor', align: 'left', format: v => truncateLabel(v, 20) },
            { key: 'toPo', label: 'To PO (d)', format: fmtD },
            { key: 'poAppr', label: 'PO appr. (d)', format: (v, r) => (r.poPend ? 'pending' : fmtD(v)), color: r => (r.poAppr > 7 ? RED : 'var(--tbl-fg)') },
            { key: 'poReleased', label: 'PO released', format: fmtDayShort },
            { key: 'total', label: 'Total (d)', format: fmtD },
          ]}
        />
        <p className="text-[10px] text-muted mt-2 leading-snug">
          (d) = calendar days. PR appr. = PR sent → PR released; To PO = PR released → PO sent for approval; PO appr. = PO sent → PO released; Total = PR sent → PO released.
        </p>
      </Panel>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <Panel title="Waiting for approval now" subtitle={`${fmtInt(pendingAll.length)} documents · longest wait first · calendar days since sent`}>
          <DrillTable
            maxHeight={380}
            minWidth={0}
            rows={pendingAll}
            emptyLabel="Nothing is waiting for approval."
            columns={[
              { key: 'stage', label: 'Stage', align: 'left' },
              { key: 'no', label: 'Document', align: 'left', bold: false },
              { key: 'pw', label: 'Waiting on', align: 'left', bold: false, format: v => v || '—' },
              { key: 'waitFrom', label: 'Sent', format: v => fmtDayShort(dayOf(v)) },
              { key: 'wait', label: 'Waiting (d)', format: fmtD, color: r => (r.wait > 14 ? RED : r.wait > 7 ? ORANGE : 'var(--tbl-fg)') },
            ]}
          />
        </Panel>

        <Panel
          title="Slowest approvals"
          subtitle="Approved documents, longest approval first · final approver from the approval entries"
          right={
            <div className="flex gap-1">
              {STAGES.map(s => (
                <button
                  key={s.key}
                  onClick={() => setSlowStage(s.key)}
                  className={`text-[11px] font-bold px-2.5 py-1 rounded-lg border transition-colors ${slowStage === s.key ? 'bg-navy text-white border-navy' : 'border-border text-muted hover:text-ink'}`}
                >
                  {s.short}
                </button>
              ))}
            </div>
          }
        >
          <DrillTable
            maxHeight={380}
            minWidth={0}
            rows={slow}
            emptyLabel="No approved documents in this period."
            columns={[
              { key: 'no', label: 'Document', align: 'left' },
              { key: slowStage === 'pv' ? 'payTo' : slowStage === 'po' ? 'v' : 'desc', label: slowStage === 'pr' ? 'Description' : 'Payee', align: 'left', format: v => truncateLabel(v, 11) },
              { key: 'sent', label: 'Sent', format: v => fmtDayShort(dayOf(v)) },
              { key: 'appr', label: 'Approved', format: v => fmtDayShort(dayOf(v)) },
              { key: 'fa', label: 'Approver', align: 'left', bold: false, format: v => v || '—' },
              { key: 'rej', label: 'Rej.', format: v => (v ? `${v}×` : '—') },
              { key: 'days', label: 'Days', format: fmtD, color: r => (r.days > 14 ? RED : r.days > 7 ? ORANGE : 'var(--tbl-fg)') },
            ]}
          />
        </Panel>
      </div>
    </div>
  )
}

export default function CycleTime({ data }) {
  return (
    <div className="space-y-4">
      <PageHeader category="Efficiency" title="Procurement Cycle Time" subtitle="Days in approval for requisitions, purchase orders and payment vouchers" asOf={data?.asOf} />
      {!data?.procurement?.cycle ? (
        <Notice tone="warn" title="Cycle-time data isn't in this snapshot yet">
          It's added on the next Business Central sync. Refresh to run one.
        </Notice>
      ) : (
        <ProcData data={data} need={[]}>{proc => <Body proc={proc} />}</ProcData>
      )}
    </div>
  )
}
