import { useMemo, useState } from 'react'
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, LabelList } from 'recharts'
import {
  NAVY, TEAL, ORANGE, RED, DTEAL, BLUE, AXIS_TICK, GRID_STROKE, TOOLTIP_STYLE,
  fmtMoney, fmtInt, fmtDayShort, truncateLabel, sumBy, daysBetween, nb, APPROVAL_CHECKS, poApprovalCheck,
  Kpi, Panel, Notice, PageHeader, DrillTable, ProcData, ForeignNote,
} from './shared.jsx'

const PURPLE = '#7A2E8A'
const VALUE_LABEL = { fill: 'var(--tbl-fg)', fontSize: 10, fontWeight: 700 }
const STEP_STYLE = {
  Approved: { mark: '✓', color: TEAL },
  Open:     { mark: '●', color: ORANGE },
  Created:  { mark: '○', color: 'var(--tbl-fg-muted)' },
  Rejected: { mark: '✕', color: RED },
  Canceled: { mark: '–', color: 'var(--tbl-fg-muted)' },
}
const CHECK_COLOR = { noRecord: RED, incomplete: RED, self: PURPLE, reopened: PURPLE, waiting: ORANGE, rejected: RED, notSent: 'var(--tbl-fg-muted)', approved: TEAL }

// One PO's approval chain in sequence: ✓ approved, ● open (must act now), ○ created (not
// reached yet), ✕ rejected, – canceled.
function Chain({ steps }) {
  if (!steps?.length) return <span className="text-muted">No approval entries</span>
  return (
    <span className="inline-flex flex-wrap items-center gap-x-1 gap-y-0.5">
      {steps.map((s, i) => {
        const st = STEP_STYLE[s.st] || STEP_STYLE.Created
        return (
          <span key={i} className="whitespace-nowrap" title={`Step ${s.s}: ${s.u} — ${s.st}${s.at ? ` (${s.at})` : ''}`}>
            {i > 0 && <span className="text-muted mr-1">→</span>}
            <span style={{ color: st.color, fontWeight: 700 }}>{st.mark}</span> <span style={{ color: s.st === 'Open' ? ORANGE : undefined }}>{s.u}</span>
          </span>
        )
      })}
    </span>
  )
}

// DOA compliance from Business Central's approval entries: each PO's workflow writes one
// entry per required approver, so whether every step was approved — by people other than
// the requestor — is the check (see poApprovalCheck in shared.jsx). No approval-limit setup
// is involved: the limits live in the approval workflows' amount conditions.
function Body({ proc }) {
  const [view, setView] = useState('exceptions')
  const asOf = proc.asOfDate || new Date().toISOString().slice(0, 10)
  const all = proc.po.rows
  const hasSteps = all.some(r => Array.isArray(r.steps))
  const etb = useMemo(() => all.filter(r => r.cur === 'ETB'), [all])

  const rows = useMemo(() => etb.map(r => {
    const open = (r.steps || []).find(s => s.st === 'Open')
    return { ...r, check: poApprovalCheck(r), wait: open?.at ? Math.max(0, daysBetween(open.at, asOf)) : null }
  }), [etb, asOf])
  const by = k => rows.filter(r => r.check === k)
  const exceptions = rows.filter(r => APPROVAL_CHECKS[r.check].exception)
  const waiting = by('waiting')
  const approvedRows = by('approved')

  const approvers = useMemo(() => {
    const m = new Map()
    const get = u => { if (!m.has(u)) m.set(u, { u, n: 0, nFinal: 0, total: 0, rejected: 0, waiting: 0, oldest: 0 }); return m.get(u) }
    rows.forEach(r => {
      ;(r.apr || []).forEach(u => { const a = get(u); a.n++; a.total += r.amt; if (u === r.fa) a.nFinal++ })
      ;(r.rb || []).forEach(u => { get(u).rejected++ })
      if (r.check === 'waiting') (r.pw || '').split(', ').filter(Boolean).forEach(u => { const a = get(u); a.waiting++; a.oldest = Math.max(a.oldest, r.wait || 0) })
    })
    return [...m.values()].sort((a, b) => b.total - a.total)
  }, [rows])
  const waitingByApprover = approvers.filter(a => a.waiting).map(a => ({
    ...a, value: sumBy(waiting.filter(r => (r.pw || '').split(', ').includes(a.u)), r => r.amt),
  })).sort((a, b) => b.waiting - a.waiting).map(a => ({ ...a, label: `${a.waiting} · ${fmtMoney(a.value)}` }))

  const requestors = useMemo(() => {
    const m = new Map()
    rows.forEach(r => {
      const k = r.ap || '(none)'
      const a = m.get(k) || { u: k, n: 0, total: 0, waiting: 0, rejected: 0, exceptions: 0 }
      a.n++; a.total += r.amt
      if (r.check === 'waiting') a.waiting++
      if (r.rej) a.rejected++
      if (APPROVAL_CHECKS[r.check].exception) a.exceptions++
      m.set(k, a)
    })
    return [...m.values()].sort((a, b) => b.total - a.total)
  }, [rows])

  const VIEWS = {
    exceptions: [exceptions, 'Approval exceptions'],
    waiting: [waiting, 'Waiting on an approver now'],
    rejected: [by('rejected'), 'Rejected — back with the requestor'],
    all: [rows, 'All purchase orders'],
  }
  const toggle = v => setView(cur => (cur === v ? 'exceptions' : v))
  const [viewRows, viewTitle] = VIEWS[view]
  const listRows = [...viewRows].sort((a, b) => (view === 'waiting' ? (b.wait || 0) - (a.wait || 0) : b.amt - a.amt)).slice(0, 60)
  const exceptionBreakdown = Object.entries(APPROVAL_CHECKS).filter(([, c]) => c.exception).map(([k, c]) => `${c.label}: ${fmtInt(by(k).length)}`).join(' · ')

  return (
    <div className="space-y-4">
      {!hasSteps && (
        <Notice tone="warn" title="Approval chains aren't in this snapshot yet">
          Each PO's approval chain is read from Business Central's approval entries and is added on the next sync. Refresh to run one.
        </Notice>
      )}
      <Notice tone="info" title="How delegation of authority is checked">
        The approval limits live in Business Central's approval workflows: when a PO is sent for approval, the workflow creates one approval entry for every
        approver its amount requires, in sequence. So each PO's entries are its required chain — <strong style={{ color: TEAL }}>✓ Approved</strong>,{' '}
        <strong style={{ color: ORANGE }}>● Open</strong> (that approver must approve or reject now), <strong>○ Created</strong> (not reached yet; it opens once the
        earlier approvers sign off), <strong style={{ color: RED }}>✕ Rejected</strong>. A PO is compliant when it was released with every step approved, by
        people other than its requestor. <strong>Requestor</strong> = the user assigned to the PO.
      </Notice>
      <ForeignNote rows={all} />

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        <Kpi label="Purchase orders" value={fmtInt(rows.length)} sub={fmtMoney(sumBy(rows, r => r.amt))} accent={NAVY} />
        <Kpi label="Fully approved" value={fmtInt(approvedRows.length)} sub={`${rows.length ? Math.round((approvedRows.length / rows.length) * 100) : 0}% · every step approved`} accent={DTEAL} />
        <Kpi
          label="Approval exceptions"
          value={fmtInt(exceptions.length)}
          sub={exceptions.length ? fmtMoney(sumBy(exceptions, r => r.amt)) : 'None — every released PO fully approved'}
          accent={exceptions.length ? RED : TEAL}
          onClick={() => toggle('exceptions')}
          selected={view === 'exceptions'}
        />
        <Kpi
          label="Waiting on an approver"
          value={fmtInt(waiting.length)}
          sub={waiting.length ? `${fmtMoney(sumBy(waiting, r => r.amt))} · longest ${Math.max(...waiting.map(r => r.wait || 0))} days` : 'Nothing pending'}
          accent={ORANGE}
          onClick={() => toggle('waiting')}
          selected={view === 'waiting'}
        />
        <Kpi
          label="Rejected — with requestor"
          value={fmtInt(by('rejected').length)}
          sub={`${fmtInt(rows.filter(r => r.rej).length)} POs rejected at least once`}
          accent={PURPLE}
          onClick={() => toggle('rejected')}
          selected={view === 'rejected'}
        />
        <Kpi label="Approvers" value={fmtInt(approvers.filter(a => a.n).length)} sub={`${fmtInt(new Set(approvedRows.map(r => r.fa)).size)} as final approver`} accent={BLUE} />
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <Panel title="Approvers by value approved" subtitle="Top 10 · value of the POs each user approved (a PO counts for every approver in its chain)">
          <ResponsiveContainer width="100%" height={260}>
            <BarChart data={approvers.filter(a => a.n).slice(0, 10)} layout="vertical" margin={{ top: 4, right: 64, left: 0, bottom: 0 }}>
              <CartesianGrid stroke={GRID_STROKE} horizontal={false} />
              <XAxis type="number" tick={AXIS_TICK} axisLine={false} tickLine={false} tickFormatter={v => fmtMoney(v, '').trim()} />
              <YAxis type="category" dataKey="u" width={110} interval={0} tick={AXIS_TICK} axisLine={false} tickLine={false} />
              <Tooltip {...TOOLTIP_STYLE} formatter={(v, _n, p) => [`${fmtMoney(v)} · ${p.payload.n} POs · final approver on ${p.payload.nFinal}`, 'Approved']} />
              <Bar dataKey="total" fill={TEAL} radius={[0, 4, 4, 0]}>
                <LabelList dataKey="total" position="right" formatter={v => nb(fmtMoney(v))} style={VALUE_LABEL} />
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title="Waiting on approver now" subtitle="POs whose current (Open) step is with each approver · label = POs · value">
          {!waitingByApprover.length ? (
            <p className="text-xs text-muted py-6 text-center">Nothing is waiting on an approver.</p>
          ) : (
            <ResponsiveContainer width="100%" height={260}>
              <BarChart data={waitingByApprover} layout="vertical" margin={{ top: 4, right: 96, left: 0, bottom: 0 }}>
                <CartesianGrid stroke={GRID_STROKE} horizontal={false} />
                <XAxis type="number" tick={AXIS_TICK} axisLine={false} tickLine={false} allowDecimals={false} />
                <YAxis type="category" dataKey="u" width={110} interval={0} tick={AXIS_TICK} axisLine={false} tickLine={false} />
                <Tooltip {...TOOLTIP_STYLE} formatter={(v, _n, p) => [`${v} POs · ${fmtMoney(p.payload.value)} · oldest ${p.payload.oldest} days`, 'Waiting']} />
                <Bar dataKey="waiting" fill={ORANGE} radius={[0, 4, 4, 0]}>
                  <LabelList dataKey="label" position="right" formatter={nb} style={VALUE_LABEL} />
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          )}
        </Panel>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-5 gap-4">
        <div className="xl:col-span-3">
          <Panel title="Approvers" subtitle="POs = approved at any step · Final = as last approver · Rejected = POs they rejected · Waiting = POs open with them now (oldest, in days)">
            <DrillTable
              maxHeight={360}
              minWidth={0}
              rows={approvers}
              emptyLabel="No approvals in this period."
              columns={[
                { key: 'u', label: 'Approver', align: 'left' },
                { key: 'n', label: 'POs' },
                { key: 'nFinal', label: 'Final' },
                { key: 'total', label: 'Value', format: v => fmtMoney(v, '').trim() },
                { key: 'rejected', label: 'Rejected', color: r => (r.rejected ? PURPLE : 'var(--tbl-fg)') },
                { key: 'waiting', label: 'Waiting', format: (v, r) => (v ? `${v} (${r.oldest}d)` : '—'), color: r => (r.waiting ? ORANGE : 'var(--tbl-fg)') },
              ]}
            />
          </Panel>
        </div>
        <div className="xl:col-span-2">
          <Panel title="Requestors" subtitle="User assigned to each PO · Rej. = POs rejected at least once · Flagged = approval exceptions">
            <DrillTable
              maxHeight={360}
              minWidth={0}
              rows={requestors}
              columns={[
                { key: 'u', label: 'Requestor', align: 'left' },
                { key: 'n', label: 'POs' },
                { key: 'total', label: 'Value', format: v => fmtMoney(v, '').trim() },
                { key: 'waiting', label: 'Waiting' },
                { key: 'rejected', label: 'Rej.' },
                { key: 'exceptions', label: 'Flagged', format: v => (v ? v : '—'), color: r => (r.exceptions ? RED : 'var(--tbl-fg)') },
              ]}
            />
          </Panel>
        </div>
      </div>

      <Panel
        title={viewTitle}
        subtitle={view === 'exceptions'
          ? `${exceptionBreakdown} · click a tile above to switch list`
          : `${fmtInt(viewRows.length)} POs · showing ${view === 'waiting' ? 'the longest waits' : 'the largest'} first · click a tile above to switch list`}
        right={
          <div className="flex gap-1">
            {[['exceptions', 'Exceptions'], ['waiting', 'Waiting'], ['rejected', 'Rejected'], ['all', 'All']].map(([k, l]) => (
              <button
                key={k}
                onClick={() => setView(k)}
                className={`text-[11px] font-bold px-2.5 py-1 rounded-lg border transition-colors ${view === k ? 'bg-navy text-white border-navy' : 'border-border text-muted hover:text-ink'}`}
              >
                {l}
              </button>
            ))}
          </div>
        }
      >
        <DrillTable
          maxHeight={460}
          minWidth={0}
          rows={listRows}
          emptyLabel={view === 'exceptions' ? 'No exceptions — every released PO was approved by its full chain, and no one approved their own PO.' : 'No purchase orders match.'}
          columns={[
            { key: 'no', label: 'PO', align: 'left' },
            { key: 'v', label: 'Vendor', align: 'left', format: (v, r) => truncateLabel(v || r.vn, 22) },
            { key: 'ap', label: 'Requestor', align: 'left', bold: false },
            { key: 'steps', label: 'Approval chain', align: 'left', bold: false, wrap: true, format: v => <Chain steps={v} /> },
            { key: 'od', label: 'Ordered', format: fmtDayShort },
            { key: 'amt', label: 'Amount (ETB)', format: v => Math.round(v).toLocaleString() },
            { key: 'check', label: 'Result', format: (v, r) => (v === 'waiting' && r.wait != null ? `Waiting ${r.wait}d` : APPROVAL_CHECKS[v].label), color: r => CHECK_COLOR[r.check] },
          ]}
        />
        <p className="text-[10px] text-muted mt-2 leading-snug">
          ✓ approved · ● open — must approve or reject now · ○ created — not reached yet · ✕ rejected · – canceled. Hover a name for the step number and date.
        </p>
      </Panel>
    </div>
  )
}

export default function DoaBreach({ data }) {
  return (
    <div className="space-y-4">
      <PageHeader category="Compliance" title="Procurement DOA Breach Report" subtitle="Purchase orders against their approval workflow — was every required approver's sign-off given?" asOf={data?.asOf} />
      <ProcData data={data} need="doa">{proc => <Body proc={proc} />}</ProcData>
    </div>
  )
}
