import { useMemo } from 'react'
import { BarChart, Bar, Cell, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer, LabelList } from 'recharts'
import {
  NAVY, TEAL, ORANGE, RED, DTEAL, BLUE, AXIS_TICK, GRID_STROKE, TOOLTIP_STYLE,
  fmtMoney, fmtInt, truncateLabel, sumBy, legendFormatter,
  Kpi, Panel, Notice, PageHeader, DrillTable, ProcData, nb,
} from './shared.jsx'

function Body({ proc, data }) {
  const v = proc.variance
  const t = v.totals
  const dimNames = data?.dimensionNames || {}
  const buName = c => (c ? dimNames[c] || c : '(none)')
  const vat = t.outstandingInclVat - t.ordered
  const nothingMoved = t.linesWithReceipt === 0 && t.linesWithInvoice === 0

  // Released requisitions vs released purchase orders (ETB; requisitions by document date,
  // POs by order date, in the selected period). A requisition made into a PO is archived in
  // Business Central (KFT_Purchase_Requisitions_Archive), so the REQ side is live released
  // requisitions + archived ones. Without the archive feed it falls back to live only.
  const archiveLoaded = !!proc.requisitions?.archiveLoaded
  const archived = proc.requisitions?.archived || []
  const relLive = (proc.requisitions?.rows || []).filter(r => r.st === 'Released' && r.cur === 'ETB')
  const relArch = archived.filter(r => r.st === 'Released' && r.cur === 'ETB')
  const relReq = [...relLive, ...relArch]
  const relPo = (proc.po?.rows || []).filter(r => r.st === 'Released' && r.cur === 'ETB')
  const reqVal = sumBy(relReq, r => r.amt)
  const poVal = sumBy(relPo, r => r.amt)
  const reqVsPo = [
    { stage: 'Released REQ', value: reqVal, n: relReq.length, unit: 'requisitions', fill: BLUE },
    { stage: 'Released PO', value: poVal, n: relPo.length, unit: 'POs', fill: TEAL },
    { stage: 'Difference (PO − REQ)', value: poVal - reqVal, n: null, fill: poVal - reqVal >= 0 ? ORANGE : RED },
  ].map(d => ({ ...d, label: d.n == null ? fmtMoney(d.value) : `${fmtMoney(d.value)} · ${fmtInt(d.n)}` }))

  // Each released PO against the requisition it was made from (PO's quote number → archived
  // requisition). A requisition amount equal to the PO's VAT-inclusive amount means the
  // requisition was entered including VAT — flagged separately from a real price change.
  const archivedAll = proc.archivedReqAll || archived
  const prByNo = useMemo(() => new Map(archivedAll.map(r => [r.no, r])), [archivedAll])
  const linked = relPo.filter(r => r.pr && prByNo.get(r.pr)?.amt && prByNo.get(r.pr).cur === 'ETB').map(r => {
    const pr = prByNo.get(r.pr)
    const diff = r.amt - pr.amt
    const vatOnly = Math.abs(pr.amt - r.vat) <= 1 && Math.abs(diff) > 1
    return { ...r, prAmt: pr.amt, diff, pct: pr.amt ? (diff / pr.amt) * 100 : null, note: Math.abs(diff) <= 1 ? 'Same' : vatOnly ? 'Requisition included VAT' : diff > 0 ? 'PO above requisition' : 'PO below requisition' }
  })
  const differ = linked.filter(r => r.note !== 'Same')
  const vatOnly = differ.filter(r => r.note === 'Requisition included VAT')
  const real = differ.filter(r => r.note !== 'Requisition included VAT')
  const above = real.filter(r => r.diff > 0)
  const linkedPr = sumBy(linked, r => r.prAmt)
  const linkedPo = sumBy(linked, r => r.amt)

  // Ordered → Received → Invoiced is the PO / receipt / invoice chain this report is about.
  const chain = [
    { stage: 'Ordered', value: t.ordered, fill: TEAL },
    { stage: 'Received', value: t.received, fill: BLUE },
    { stage: 'Invoiced', value: t.invoiced, fill: ORANGE },
  ]

  return (
    <div className="space-y-4">
      {nothingMoved && (
        <Notice tone="warn" title="No receipts or invoices have been posted against any of these purchase orders">
          Across {fmtInt(v.etbLines)} ETB PO lines, Business Central shows <strong>0</strong> quantity received and <strong>0</strong> quantity invoiced,
          so every line is 100% outstanding and the variance to receipt and invoice equals the full order value. Either goods/services haven't been received
          in the system yet, or receiving is being recorded outside these POs — worth confirming with whoever posts receipts.
        </Notice>
      )}
      {v.foreign?.length > 0 && (
        <Notice tone="info" title={`${v.foreign.reduce((s, f) => s + f.lines, 0)} foreign-currency PO lines are excluded from the ETB totals`}>
          No exchange rate is available on this endpoint. Native ordered totals: {v.foreign.map(f => `${f.currency} ${Math.round(f.ordered).toLocaleString()}`).join(' · ')}.
        </Notice>
      )}

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        <Kpi label="Ordered (ex-VAT)" value={fmtMoney(t.ordered)} sub={`${fmtInt(v.etbLines)} lines`} accent={DTEAL} />
        <Kpi label="Received" value={fmtMoney(t.received)} sub={`${fmtInt(t.linesWithReceipt)} lines with receipts`} accent={BLUE} />
        <Kpi label="Invoiced" value={fmtMoney(t.invoiced)} sub={`${fmtInt(t.linesWithInvoice)} lines with invoices`} accent={ORANGE} />
        <Kpi label="Received, not invoiced" value={fmtMoney(t.receivedNotInvoiced)} accent={NAVY} />
        <Kpi label="Outstanding (incl. VAT)" value={fmtMoney(t.outstandingInclVat)} sub={`incl. ${fmtMoney(vat)} VAT`} accent={RED} />
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <Panel title="PO → receipt → invoice" subtitle="Ordered value against what has been received and invoiced">
          <ResponsiveContainer width="100%" height={260}>
            <BarChart data={chain} margin={{ top: 22, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid stroke={GRID_STROKE} vertical={false} />
              <XAxis dataKey="stage" tick={AXIS_TICK} axisLine={false} tickLine={false} />
              <YAxis tick={AXIS_TICK} axisLine={false} tickLine={false} width={52} tickFormatter={x => fmtMoney(x, '').trim()} />
              <Tooltip {...TOOLTIP_STYLE} formatter={x => [fmtMoney(x), 'Value']} />
              <Bar dataKey="value" radius={[4, 4, 0, 0]}>
                {chain.map(c => <Cell key={c.stage} fill={c.fill} />)}
                <LabelList dataKey="value" position="top" formatter={x => fmtMoney(x)} style={{ fill: 'var(--tbl-fg)', fontSize: 11, fontWeight: 700 }} />
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title="Ordered vs outstanding by business unit" subtitle="Outstanding includes VAT, ordered does not">
          <ResponsiveContainer width="100%" height={260}>
            <BarChart data={v.byBU.slice(0, 8).map(b => ({ ...b, name: buName(b.bu) }))} layout="vertical" margin={{ top: 4, right: 24, left: 0, bottom: 0 }}>
              <Legend verticalAlign="top" align="right" iconType="circle" iconSize={8} formatter={legendFormatter} wrapperStyle={{ paddingBottom: 6 }} />
              <CartesianGrid stroke={GRID_STROKE} horizontal={false} />
              <XAxis type="number" tick={AXIS_TICK} axisLine={false} tickLine={false} tickFormatter={x => fmtMoney(x, '').trim()} />
              <YAxis type="category" dataKey="name" width={140} interval={0} tick={AXIS_TICK} axisLine={false} tickLine={false} tickFormatter={x => truncateLabel(x, 20)} />
              <Tooltip {...TOOLTIP_STYLE} formatter={(x, n) => [fmtMoney(x), n]} />
              <Bar dataKey="ordered" name="Ordered" fill={TEAL} radius={[0, 3, 3, 0]} />
              <Bar dataKey="outstanding" name="Outstanding" fill={ORANGE} radius={[0, 3, 3, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </Panel>
      </div>

      <Panel
        title="REQ and PO variance — released value"
        subtitle={`ETB · released requisitions (by document date${archiveLoaded ? ', including those archived after becoming POs' : ''}) against released purchase orders (by order date) in the selected period · label = value · number of documents`}
      >
        <div className="grid grid-cols-1 xl:grid-cols-5 gap-5 items-start">
          <div className="xl:col-span-3">
            <ResponsiveContainer width="100%" height={260}>
              <BarChart data={reqVsPo} margin={{ top: 22, right: 8, left: 0, bottom: 0 }}>
                <CartesianGrid stroke={GRID_STROKE} vertical={false} />
                <XAxis dataKey="stage" tick={AXIS_TICK} axisLine={false} tickLine={false} />
                <YAxis tick={AXIS_TICK} axisLine={false} tickLine={false} width={52} tickFormatter={x => fmtMoney(x, '').trim()} />
                <Tooltip {...TOOLTIP_STYLE} formatter={(x, _n, p) => [p.payload.n == null ? fmtMoney(x) : `${fmtMoney(x)} · ${fmtInt(p.payload.n)} ${p.payload.unit}`, 'Value']} />
                <Bar dataKey="value" radius={[4, 4, 0, 0]}>
                  {reqVsPo.map(c => <Cell key={c.stage} fill={c.fill} />)}
                  <LabelList dataKey="label" position="top" formatter={nb} style={{ fill: 'var(--tbl-fg)', fontSize: 11, fontWeight: 700 }} />
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
          <div className="xl:col-span-2">
            {archiveLoaded ? (
              <Notice tone="info" title="How the requisition side is counted">
                Business Central archives a requisition once it is made into a purchase order, so the released requisition value is the
                <strong> live</strong> released requisitions ({fmtInt(relLive.length)} · {fmtMoney(sumBy(relLive, r => r.amt))}) plus the
                <strong> archived</strong> ones ({fmtInt(relArch.length)} · {fmtMoney(sumBy(relArch, r => r.amt))}). A requisition raised late in one period can
                become a PO in the next, so the two sides of a single month needn't match — the PO-by-PO comparison below is exact.
              </Notice>
            ) : (
              <Notice tone="warn" title="Requisitions already made into POs aren't included yet">
                Business Central archives a requisition once it is made into a purchase order, and the archive feed
                (<strong>KFT_Purchase_Requisitions_Archive</strong>) couldn't be read in this sync, so the requisition side only holds released requisitions
                not yet converted. It fills in automatically once the feed is readable.
              </Notice>
            )}
          </div>
        </div>
      </Panel>

      {archiveLoaded && (
        <Panel
          title="Each PO against its requisition"
          subtitle={`Released ETB purchase orders in the period that were made from a requisition with an amount · ${fmtInt(linked.length)} POs`}
        >
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 mb-4">
            <Kpi label="Requisition value" value={fmtMoney(linkedPr)} sub={`${fmtInt(linked.length)} POs`} accent={BLUE} />
            <Kpi label="PO value" value={fmtMoney(linkedPo)} accent={TEAL} />
            <Kpi label="Variance (PO − REQ)" value={fmtMoney(linkedPo - linkedPr)} sub={linkedPr ? `${(((linkedPo - linkedPr) / linkedPr) * 100).toFixed(1)}% of requisition value` : undefined} accent={linkedPo - linkedPr > 0 ? ORANGE : DTEAL} />
            <Kpi label="POs that differ" value={fmtInt(real.length)} sub={`${fmtInt(above.length)} above · ${fmtInt(real.length - above.length)} below the requisition`} accent={real.length ? RED : DTEAL} />
            <Kpi label="Requisition included VAT" value={fmtInt(vatOnly.length)} sub="PO matches it ex-VAT — not a price change" accent={NAVY} />
          </div>
          <DrillTable
            maxHeight={380}
            minWidth={0}
            rows={[...differ].sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff)).slice(0, 60)}
            emptyLabel="Every PO matches its requisition amount."
            columns={[
              { key: 'no', label: 'PO', align: 'left' },
              { key: 'pr', label: 'Requisition', align: 'left', bold: false },
              { key: 'v', label: 'Vendor', align: 'left', format: (x, r) => truncateLabel(x || r.vn, 26) },
              { key: 'prAmt', label: 'Requisition', format: x => Math.round(x).toLocaleString() },
              { key: 'amt', label: 'PO', format: x => Math.round(x).toLocaleString() },
              { key: 'diff', label: 'Difference', format: x => `${x > 0 ? '+' : ''}${Math.round(x).toLocaleString()}`, color: r => (r.note === 'Requisition included VAT' ? 'var(--tbl-fg-muted)' : r.diff > 0 ? RED : TEAL) },
              { key: 'pct', label: '%', format: x => (x == null ? '—' : `${x > 0 ? '+' : ''}${x.toFixed(0)}%`), color: r => (r.note === 'Requisition included VAT' ? 'var(--tbl-fg-muted)' : r.diff > 0 ? RED : TEAL) },
              { key: 'note', label: 'Note', align: 'left', bold: false },
            ]}
          />
          <p className="text-[10px] text-muted mt-2 leading-snug">
            Largest differences first · PO amounts are ex-VAT. "Requisition included VAT" = the requisition amount equals the PO's VAT-inclusive amount.
          </p>
        </Panel>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <Panel title="By vendor" subtitle="Top 15 by ordered value · ETB">
          <DrillTable
            maxHeight={360}
            minWidth={0}
            rows={v.byVendor}
            columns={[
              { key: 'v', label: 'Vendor', align: 'left', wrap: true, format: x => truncateLabel(x, 40) },
              { key: 'lines', label: 'Lines' },
              { key: 'ordered', label: 'Ordered', format: x => fmtMoney(x, '', 2).trim() },
              { key: 'outstanding', label: 'Outstanding', format: x => fmtMoney(x, '', 2).trim() },
            ]}
          />
        </Panel>
        <Panel title="Largest PO lines" subtitle="Top 25 by ordered value · ETB">
          <DrillTable
            maxHeight={360}
            minWidth={0}
            rows={v.topLines}
            columns={[
              { key: 'po', label: 'PO', align: 'left' },
              { key: 'desc', label: 'Description', align: 'left', bold: false, wrap: true, format: x => truncateLabel(x, 40) },
              { key: 'qty', label: 'Qty' },
              { key: 'qr', label: 'Recvd' },
              { key: 'qi', label: 'Invcd' },
              { key: 'amt', label: 'Ordered', format: x => fmtMoney(x, '', 2).trim() },
            ]}
          />
        </Panel>
      </div>
    </div>
  )
}

export default function PoVariance({ data }) {
  return (
    <div className="space-y-4">
      <PageHeader category="PO Tracking" title="PO Variance Analysis" subtitle="PO vs receipt vs invoice" asOf={data?.asOf} />
      <ProcData data={data} need="poVariance">{proc => <Body proc={proc} data={data} />}</ProcData>
    </div>
  )
}
