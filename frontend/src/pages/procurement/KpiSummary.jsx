import { PROCUREMENT_REPORTS, getReportStatus, STATUS_TONE_COLORS } from './reportConfig.js'
import {
  NAVY, TEAL, ORANGE, RED, DTEAL, BLUE,
  fmtMoney, fmtInt, sumBy, daysBetween, APPROVAL_CHECKS, poApprovalCheck,
  Kpi, Panel, Notice, PageHeader, DrillTable, ProcData,
} from './shared.jsx'

function Body({ proc }) {
  const asOf = proc.asOfDate || new Date().toISOString().slice(0, 10)
  const etb = proc.po.rows.filter(r => r.cur === 'ETB')
  const pending = etb.filter(r => r.st === 'Pending Approval')
  const open = etb.filter(r => !r.rec && r.od)
  const avgAge = open.length ? sumBy(open, r => daysBetween(r.od, asOf)) / open.length : 0
  const spend = sumBy(proc.spend.rows, r => r.amt)
  const spendThisYear = sumBy(proc.spend.rows.filter(r => r.d.startsWith(asOf.slice(0, 4))), r => r.amt)
  const c = proc.commitments
  const latestProg = [...proc.budget.budgets].filter(b => b.currency === 'USD').sort((a, b) => b.name.localeCompare(a.name))[0]
  const prs = proc.requisitions.rows
  const openPrs = prs.filter(r => r.st === 'Open' && r.d)
  const openPrAge = openPrs.length ? sumBy(openPrs, r => daysBetween(r.d, asOf)) / openPrs.length : 0
  const oc = proc.offContract
  // PR → PO conversion: of the requisitions released in the period, how many became a PO.
  // A requisition made into a PO is archived in BC (requisitions.archived, with `pos`).
  const archiveLoaded = !!proc.requisitions.archiveLoaded
  const relArch = (proc.requisitions.archived || []).filter(r => r.st === 'Released')
  const relLive = prs.filter(r => r.st === 'Released')
  const converted = relArch.filter(r => r.pos?.length)
  const relTotal = relArch.length + relLive.length
  // DOA: approval exceptions from the approval entries (see poApprovalCheck in shared.jsx).
  const hasSteps = etb.some(r => Array.isArray(r.steps))
  const approvalExceptions = etb.filter(r => APPROVAL_CHECKS[poApprovalCheck(r)].exception)

  const statusRows = PROCUREMENT_REPORTS.filter(r => !r.derived).map(r => {
    const s = getReportStatus(r, proc)
    return { title: r.title, category: r.category, status: s.label, tone: s.tone }
  })

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
        <Kpi label="Purchase orders (ETB)" value={fmtInt(etb.length)} sub={fmtMoney(sumBy(etb, r => r.amt))} accent={DTEAL} />
        <Kpi label="Open POs — average age" value={`${Math.round(avgAge)} days`} sub={`${fmtInt(open.length)} open`} accent={NAVY} />
        <Kpi label="Pending approval" value={fmtInt(pending.length)} sub={fmtMoney(sumBy(pending, r => r.amt))} accent={ORANGE} />
        <Kpi label="Invoiced spend" value={fmtMoney(spend)} sub={`${fmtMoney(spendThisYear)} in ${asOf.slice(0, 4)}`} accent={BLUE} />
        <Kpi label="Committed (programme budgets)" value={fmtMoney(c.totals.lcy)} sub={fmtMoney(c.totals.usd, 'USD')} accent={TEAL} />
        {latestProg && <Kpi label={`Budget ${latestProg.name} utilisation`} value={latestProg.utilizationPct == null ? '—' : `${latestProg.utilizationPct.toFixed(1)}%`} sub={`${fmtMoney(latestProg.committed, 'USD')} of ${fmtMoney(latestProg.allocated, 'USD')}`} accent={NAVY} />}
        <Kpi
          label="Received against POs"
          value={fmtMoney(proc.variance.totals.received)}
          sub={proc.variance.totals.received === 0 && proc.variance.totals.invoiced === 0 ? 'Nothing received or invoiced yet' : `${fmtMoney(proc.variance.totals.invoiced)} invoiced`}
          accent={proc.variance.totals.received === 0 ? RED : DTEAL}
        />
        <Kpi
          label="DOA approval exceptions"
          value={hasSteps ? fmtInt(approvalExceptions.length) : '—'}
          sub={!hasSteps ? 'Added on the next sync' : approvalExceptions.length ? fmtMoney(sumBy(approvalExceptions, r => r.amt)) : 'Every released PO fully approved'}
          accent={!hasSteps ? NAVY : approvalExceptions.length ? RED : DTEAL}
        />
        <Kpi
          label="PR → PO conversion"
          value={archiveLoaded && relTotal ? `${Math.round((converted.length / relTotal) * 100)}%` : '—'}
          sub={archiveLoaded ? `${fmtInt(converted.length)} of ${fmtInt(relTotal)} released requisitions became POs` : 'Needs the requisition archive feed'}
          accent={TEAL}
        />
        <Kpi label="Purchase requisitions (live)" value={fmtInt(prs.length)} sub={`${fmtMoney(sumBy(prs.filter(r => r.cur === 'ETB'), r => r.amt))}`} accent={NAVY} />
        <Kpi label="Pending PR approvals" value={fmtInt(proc.pendingPr.count)} sub={`${fmtMoney(sumBy(proc.pendingPr.rows.filter(r => r.cur === 'ETB'), r => r.amt))}`} accent={ORANGE} />
        <Kpi label="Open PRs — average age" value={`${Math.round(openPrAge)} days`} sub={`${fmtInt(openPrs.length)} open`} accent={BLUE} />
        <Kpi
          label="Outside contract"
          value={oc.totals.offContractPct == null ? '—' : `${oc.totals.offContractPct.toFixed(0)}%`}
          sub={oc.onContractLines === 0 ? 'No PO line references a contract' : `${fmtMoney(oc.totals.offContract)}`}
          accent={oc.totals.offContractPct > 50 ? RED : DTEAL}
        />
      </div>

      {(proc.variance.totals.linesWithReceipt === 0 || (proc.endpoints.cycleTime && (!proc.endpoints.cycleTime.ok || proc.endpoints.cycleTime.rows === 0)) || !archiveLoaded) && (
      <Notice tone="info" title="Not yet measurable">
        <ul className="list-disc pl-4 space-y-0.5">
          {proc.endpoints.cycleTime?.ok && proc.endpoints.cycleTime.rows === 0 && (
            <li>The cycle-time feed (<strong>{proc.endpoints.cycleTime.name}</strong>) is connected but returns 0 rows.</li>
          )}
          {proc.endpoints.cycleTime && !proc.endpoints.cycleTime.ok && (
            <li>The cycle-time feed (<strong>{proc.endpoints.cycleTime.name}</strong>) could not be read: {proc.endpoints.cycleTime.error}</li>
          )}
          {!archiveLoaded && (
            <li>The requisition archive (<strong>KFT_Purchase_Requisitions_Archive</strong>) couldn't be read, so requisitions already made into POs — and the PR → PO conversion rate — aren't available in this sync.</li>
          )}
          {proc.variance.totals.linesWithReceipt === 0 && <li>No receipts are posted against any PO, so there's no receipt date to measure the PO → receipt part of the cycle. PR and PO approval times are on the Procurement Cycle Time page.</li>}
        </ul>
      </Notice>
      )}

      <Panel title="Data connections" subtitle="Live status of every Procurement report's Business Central feed">
        <DrillTable
          rows={statusRows}
          columns={[
            { key: 'title', label: 'Report', align: 'left' },
            { key: 'category', label: 'Category' },
            { key: 'status', label: 'Status', format: (v, r) => <span className="text-[10px] font-bold px-2.5 py-1 rounded-full" style={{ background: STATUS_TONE_COLORS[r.tone].bg, color: STATUS_TONE_COLORS[r.tone].fg }}>{v}</span> },
          ]}
        />
      </Panel>
    </div>
  )
}

export default function KpiSummary({ data }) {
  return (
    <div className="space-y-4">
      <PageHeader category="Procurement KPIs" title="Procurement KPI Summary" subtitle="Headline figures across the connected procurement feeds" asOf={data?.asOf} />
      <ProcData data={data} need="poSummary">{proc => <Body proc={proc} />}</ProcData>
    </div>
  )
}
