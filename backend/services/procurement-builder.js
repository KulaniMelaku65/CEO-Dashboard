const { bc } = require('./bc-client');

// Same reasoning/pattern as snapshot-builder.js's _bcDynamicCache: an override-triggered
// fast rebuild (department/budget-source reassignment) reuses the last fetch for each of
// these 13 endpoints instead of repeating them — an override can't have changed BC data.
const _procCache = new Map();
function cachedBc(name, bypassCache, query = '') {
  const key = name + query;
  if (!bypassCache && _procCache.has(key)) return Promise.resolve(_procCache.get(key));
  return bc(name, query).then(rows => { _procCache.set(key, rows); return rows; });
}

// Supporting feeds — not reports of their own, so they're not in ENDPOINT_NAMES (that list
// drives each report's status). Both are best-effort: on failure the pages just lose the
// extra detail (rejections/SLA, invoice currency) rather than the whole report.
//  - approvals: BC's approval entries for the three procurement documents — requisitions
//    (purchase quotes), purchase orders, and purchase payment vouchers (PPV…, the voucher
//    "Generate Payment" creates). The documents' own status fields only say Open/Pending/
//    Released — a rejected request drops back to Open — so rejections and when each was
//    sent/approved (the cycle-time and SLA figures) only exist here.
//  - orderLinks: each purchase order's `quoteNumber` — the requisition it was made from —
//    which links PR → PO for the end-to-end cycle.
//  - ppv: purchase payment vouchers. Foreign-currency purchases are paid through these
//    rather than posted as foreign-currency purchase invoices, so they're also the source
//    of foreign-currency spend. The feed has no PO number, so PO → voucher can't be linked.
//  - invoiceCurrency: one vendor-ledger entry per posted purchase invoice, which carries
//    the invoice's currency + its ETB (LCY) equivalent. The spend feed's `amount` is in the
//    invoice's own currency and has no currency field, so this is the only way to tell a
//    foreign-currency invoice apart and convert it.
const SUPPORT_FEEDS = {
  // Two fetches — BC's OData rejects startswith() combined with `or` in one filter.
  approvals:       ['essApprovalEntries', "?$filter=documentType eq 'Quote' or documentType eq 'Order'&$select=entryNo,documentNo,sequenceNo,status,approverId,senderId,dateTimeSentForApproval,lastDateTimeModified"],
  ppvApprovals:    ['essApprovalEntries', "?$filter=startswith(documentNo,'PPV')&$select=entryNo,documentNo,sequenceNo,status,approverId,senderId,dateTimeSentForApproval,lastDateTimeModified"],
  orderLinks:      ['purchaseDocuments', "?$filter=documentType eq 'Order'&$select=number,quoteNumber"],
  ppv:             ['KFT_Direct_Pay_Vouchers', "?$filter=startswith(voucherNo,'PPV')"],
  // Archived requisitions: BC archives a requisition (purchase quote) to Purchase Header
  // Archive when it's made into a PO, so it leaves KFT_Purchase_Requisitions. Needed for
  // released-REQ totals and PO-vs-requisition variance. Best-effort: absent = live-only view.
  reqArchive:      ['KFT_Purchase_Requisitions_Archive', ''],
  invoiceCurrency: ['VendorLedgerEntries', "?$filter=Document_Type eq 'Invoice'&$select=Document_No,Currency_Code,Amount,Amount_LCY"],
};

// Every Procurement endpoint is best-effort: one 404/empty page must not take down the rest
// of the snapshot (or the other procurement pages). `endpoints` reports each one's status so
// the UI can say exactly which sources are connected, empty, or missing instead of silently
// rendering blank charts.
const ENDPOINT_NAMES = {
  poSummary:    'KFT_PO_Summary',
  poAging:      'KFT_PO_Aging',
  poVariance:   'KFT_PO_Variance',
  commitments:  'KFT_PO_Commitments',
  spend:        'KFT_Procrument_Spend',
  requisitions: 'KFT_Purchase_Requisitions',
  pendingPr:    'KFT_Pending_PR_Approvals',
  budget:       'KFT_Procrument_Budget',
  doa:          'KFT_Procrument_DOA_Breach',
  auditTrail:   'KFT_Procrument_Audit_Trail',
  // Spelled exactly as published in Business Central ("Contact", not "Contract"; and
  // "Procurement" here vs "Procrument" on the older feeds) — a mismatch is a 404.
  offContract:  'KFT_Off_Contact_Purchases',
  cycleTime:    'KFT_Procurement_Cycle_Time',
  vendorDelivery: 'KFT_Vendor_Delivery_Performance',
};

const BC_BLANK_DATE = /^0001-/;
const cleanDate = d => (d && !BC_BLANK_DATE.test(d) ? d : null);
// A blank currency code in Business Central means the local currency (ETB).
const normCur = c => (c && c.trim() ? c.trim() : 'ETB');
const round2 = n => Math.round((n || 0) * 100) / 100;
const monthOf = d => (d || '').slice(0, 7);

// The 20.1 budget is the corporate operating budget (no FX in its allocation rows); the
// 10.x budgets are the SAFEE programme budgets, whose `amount` is USD (commitment rows
// carry both — amountLCY/amount ≈ 126, the ETB/USD rate — and their allocations only carry
// `amount`). Budgets are never summed across currencies; each is reported in its own.
const budgetCurrency = name => (/^10\./.test(name) ? 'USD' : 'ETB');

function groupSum(rows, keyFn, valFns) {
  const m = new Map();
  rows.forEach(r => {
    const k = keyFn(r);
    if (!m.has(k)) m.set(k, { key: k, n: 0, ...Object.fromEntries(Object.keys(valFns).map(f => [f, 0])) });
    const g = m.get(k);
    g.n++;
    Object.entries(valFns).forEach(([f, fn]) => { g[f] += fn(r) || 0; });
  });
  return [...m.values()];
}

async function buildProcurement(asOfDate, bypassCache = true) {
  const endpoints = {};
  const fetched = {};
  await Promise.all(Object.entries(ENDPOINT_NAMES).map(async ([key, name]) => {
    try {
      const rows = await cachedBc(name, bypassCache);
      fetched[key] = rows;
      endpoints[key] = { name, ok: true, rows: rows.length };
    } catch (e) {
      fetched[key] = [];
      endpoints[key] = { name, ok: false, rows: 0, error: /404/.test(e.message) ? 'Not found (404) — endpoint is not published in Business Central under this name' : e.message.slice(0, 120) };
    }
  }));
  await Promise.all(Object.entries(SUPPORT_FEEDS).map(async ([key, [name, query]]) => {
    try { fetched[key] = await cachedBc(name, bypassCache, query); }
    catch (e) { fetched[key] = []; console.warn(`[procurement] ${name} unavailable: ${e.message.slice(0, 120)}`); }
  }));

  // `procYear` is shipped as the suggested/default year only — every entity below
  // carries its FULL multi-year history (not filtered to one year here), so the
  // frontend's Filter by Period + Year control (ProcData in shared.jsx) can scope to
  // whichever year/quarter/month is selected, defaulting to this one, without needing a
  // new snapshot sync to look at a different year.
  const procYear = String(asOfDate || new Date().toISOString().slice(0, 10)).slice(0, 4);

  const poSummary = fetched.poSummary;
  const doaByPo = new Map(fetched.doa.map(r => [r.poNo, r]));
  const agingByPo = new Map(fetched.poAging.map(r => [r.poNo, r]));
  const poCurrency = new Map(poSummary.map(r => [r.poNo, normCur(r.currencyCode)]));
  const poOrderDate = new Map(poSummary.map(r => [r.poNo, cleanDate(r.orderDate)]));
  const vendorName = new Map(poSummary.map(r => [r.vendorNo, r.vendorName]));
  fetched.doa.forEach(r => { if (!vendorName.has(r.vendorNo)) vendorName.set(r.vendorNo, r.vendorName); });

  // One row per PO, joined across Summary + Aging + DOA (all three are keyed by poNo and
  // describe the same 1:1 set of purchase orders). Compact keys — the frontend aggregates
  // these client-side so filters/drilldowns stay interactive without new server round-trips.
  const pos = poSummary.map(r => {
    const a = agingByPo.get(r.poNo);
    const d = doaByPo.get(r.poNo);
    return {
      no: r.poNo, vn: r.vendorNo, v: r.vendorName, st: r.status,
      od: cleanDate(r.orderDate), dd: cleanDate(r.dueDate), erd: cleanDate(a?.expectedReceiptDate),
      cur: normCur(r.currencyCode), amt: round2(r.amount), vat: round2(r.amountInclVAT),
      bu: r.globalDim2 || '', dim1: r.globalDim1 || '',
      rec: !!r.completelyReceived, inv: !!r.partiallyInvoiced, rni: round2(a?.amtRcdNotInvoicedLCY),
      // The DOA feed's approverId is the PO's assigned user (the requestor), not who approved
      // it — the actual approvers come from the approval entries (apr/steps below).
      ap: d?.approverId || '', asg: d?.assignedUserId || '',
    };
  });

  // PO variance (PO vs receipt vs invoice) — aggregated here rather than shipped line-by-line
  // (2k+ lines) since the page only needs totals, a by-BU/vendor split and the largest lines.
  // Lines carry no currency of their own, so it's looked up from the parent PO; foreign-
  // currency lines are reported separately and never summed into the ETB totals.
  const varLines = fetched.poVariance.map(l => {
    const cur = poCurrency.get(l.poNo) || 'ETB';
    const recAmt = l.quantity ? l.amount * (l.quantityReceived / l.quantity) : 0;
    const invAmt = l.quantity ? l.amount * (l.quantityInvoiced / l.quantity) : 0;
    return { ...l, cur, recAmt, invAmt };
  });
  const varEtb = varLines.filter(l => l.cur === 'ETB');
  const varForeign = varLines.filter(l => l.cur !== 'ETB');
  const variance = {
    lines: varLines.length,
    etbLines: varEtb.length,
    totals: {
      ordered: round2(varEtb.reduce((s, l) => s + l.amount, 0)),
      received: round2(varEtb.reduce((s, l) => s + l.recAmt, 0)),
      invoiced: round2(varEtb.reduce((s, l) => s + l.invAmt, 0)),
      receivedNotInvoiced: round2(varEtb.reduce((s, l) => s + (l.amtRcdNotInvoiced || 0), 0)),
      outstandingInclVat: round2(varEtb.reduce((s, l) => s + l.outstandingAmount, 0)),
      linesWithReceipt: varEtb.filter(l => l.quantityReceived > 0).length,
      linesWithInvoice: varEtb.filter(l => l.quantityInvoiced > 0).length,
    },
    foreign: groupSum(varForeign, l => l.cur, { ordered: l => l.amount }).map(g => ({ currency: g.key, lines: g.n, ordered: round2(g.ordered) })),
    byBU: groupSum(varEtb, l => l.globalDim2 || '', { ordered: l => l.amount, outstanding: l => l.outstandingAmount })
      .map(g => ({ bu: g.key, lines: g.n, ordered: round2(g.ordered), outstanding: round2(g.outstanding) }))
      .sort((a, b) => b.ordered - a.ordered).slice(0, 15),
    byVendor: groupSum(varEtb, l => l.vendorNo, { ordered: l => l.amount, outstanding: l => l.outstandingAmount })
      .map(g => ({ vn: g.key, v: vendorName.get(g.key) || g.key, lines: g.n, ordered: round2(g.ordered), outstanding: round2(g.outstanding) }))
      .sort((a, b) => b.ordered - a.ordered).slice(0, 15),
    topLines: [...varEtb].sort((a, b) => b.amount - a.amount).slice(0, 25).map(l => ({
      po: l.poNo, ln: l.lineNo, no: l.no, desc: l.description, vn: l.vendorNo, v: vendorName.get(l.vendorNo) || l.vendorNo,
      qty: l.quantity, qr: l.quantityReceived, qi: l.quantityInvoiced, amt: round2(l.amount), out: round2(l.outstandingAmount), bu: l.globalDim2 || '',
    })),
    // Compact per-line rows (date comes from the parent PO — lines carry none of their
    // own) so the frontend can re-derive every total/byBU/byVendor/topLine above for
    // whatever period a Filter by Period control selects, the same way it already does
    // for PO Summary/Spend/Requisitions from their own raw rows.
    rows: varEtb.map(l => ({
      po: l.poNo, date: poOrderDate.get(l.poNo) || null, ln: l.lineNo, no: l.no, desc: l.description,
      vn: l.vendorNo, v: vendorName.get(l.vendorNo) || l.vendorNo, bu: l.globalDim2 || '',
      qty: l.quantity, qr: l.quantityReceived, qi: l.quantityInvoiced,
      amt: round2(l.amount), recAmt: round2(l.recAmt), invAmt: round2(l.invAmt),
      rni: round2(l.amtRcdNotInvoiced || 0), out: round2(l.outstandingAmount),
    })),
  };

  // Commitment ledger entries (amountLCY is the ETB figure and is negative by BC convention
  // for a commitment; `amount` is the USD-equivalent). Shown as positive "committed".
  const com = fetched.commitments;
  const commitments = {
    entries: com.length,
    totals: { lcy: round2(-com.reduce((s, r) => s + r.amountLCY, 0)), usd: round2(-com.reduce((s, r) => s + r.amount, 0)) },
    dateFrom: com.map(r => r.date).sort()[0] || null,
    dateTo: com.map(r => r.date).sort().slice(-1)[0] || null,
    byMonth: groupSum(com, r => monthOf(r.date), { lcy: r => -r.amountLCY, usd: r => -r.amount })
      .map(g => ({ m: g.key, n: g.n, lcy: round2(g.lcy), usd: round2(g.usd) })).sort((a, b) => a.m.localeCompare(b.m)),
    byBU: groupSum(com, r => r.globalDim2 || '', { lcy: r => -r.amountLCY, usd: r => -r.amount })
      .map(g => ({ bu: g.key, n: g.n, lcy: round2(g.lcy), usd: round2(g.usd) })).sort((a, b) => b.lcy - a.lcy).slice(0, 15),
    byBudget: groupSum(com, r => r.budgetName, { lcy: r => -r.amountLCY, usd: r => -r.amount })
      .map(g => ({ budget: g.key, n: g.n, lcy: round2(g.lcy), usd: round2(g.usd) })),
    topDocs: groupSum(com, r => r.sourceDocNo || r.documentNo, { lcy: r => -r.amountLCY, usd: r => -r.amount })
      .map(g => ({ doc: g.key, n: g.n, lcy: round2(g.lcy), usd: round2(g.usd) }))
      .sort((a, b) => b.lcy - a.lcy).slice(0, 25),
    // Compact per-entry rows, sign-flipped to positive "committed" like every aggregate
    // above — lets the frontend re-derive totals/byMonth/byBU/byBudget/topDocs for
    // whatever period a Filter by Period control selects.
    rows: com.map(r => ({
      date: r.date, bu: r.globalDim2 || '', budget: r.budgetName,
      doc: r.sourceDocNo || r.documentNo, lcy: round2(-r.amountLCY), usd: round2(-r.amount),
    })),
  };

  // Procurement spend — posted purchase-invoice lines, ex-VAT (`amount`). Zero-amount
  // placeholder lines (blank type/vendor) are dropped. Vendor names aren't on this endpoint,
  // so they're resolved from the PO list (covers ~96% of spend by value); anything else
  // falls back to the vendor number in the UI.
  // `amount` is in the invoice's own currency; `cur` + `lcy` (the ETB equivalent, at the
  // invoice's own posted rate) come from that invoice's vendor-ledger entry. Invoices with
  // no ledger match (pre-go-live opening entries) are ETB.
  const invFx = new Map();
  fetched.invoiceCurrency.forEach(v => {
    const cur = normCur(v.Currency_Code);
    invFx.set(v.Document_No, { cur, rate: cur === 'ETB' || !v.Amount ? 1 : v.Amount_LCY / v.Amount });
  });
  const spendRows = fetched.spend.filter(r => r.amount !== 0 || r.vendorNo).map(r => {
    const fx = invFx.get(r.documentNo) || { cur: 'ETB', rate: 1 };
    return {
      d: r.postingDate, doc: r.documentNo, vn: r.vendorNo, v: vendorName.get(r.vendorNo) || '',
      t: (r.type || '').trim() || 'Other', pg: r.genProdPostingGroup || '', gl: r.no || '',
      desc: r.description || '', cur: fx.cur, fcy: round2(r.amount), amt: round2(r.amount * fx.rate), bu: r.globalDim2 || '',
    };
  });

  // Budget vs commitments per budget name, each in its own currency (see budgetCurrency).
  const bud = fetched.budget;
  const budgets = [...new Set(bud.map(r => r.budgetName))].sort().map(name => {
    const rows = bud.filter(r => r.budgetName === name);
    const alloc = rows.filter(r => r.transactionType === 'Allocation');
    const comm = rows.filter(r => r.transactionType === 'Commitment');
    const cur = budgetCurrency(name);
    const allocated = alloc.reduce((s, r) => s + r.amount, 0);
    const committed = -comm.reduce((s, r) => s + r.amount, 0);
    const months = new Map();
    alloc.forEach(r => { const k = monthOf(r.date); months.set(k, { m: k, allocated: 0, committed: 0, ...months.get(k) }); months.get(k).allocated += r.amount; });
    comm.forEach(r => { const k = monthOf(r.date); months.set(k, { m: k, allocated: 0, committed: 0, ...months.get(k) }); months.get(k).committed -= r.amount; });
    const dimKey = cur === 'USD' ? (r => r.budgetDim2 || '(none)') : (r => r.globalDim2 || '(none)');
    const byDim = groupSum(rows, dimKey, {
      allocated: r => (r.transactionType === 'Allocation' ? r.amount : 0),
      committed: r => (r.transactionType === 'Commitment' ? -r.amount : 0),
    }).map(g => ({ unit: g.key, allocated: round2(g.allocated), committed: round2(g.committed) }))
      .sort((a, b) => b.allocated - a.allocated).slice(0, 15);
    return {
      name, currency: cur,
      allocated: round2(allocated), committed: round2(committed),
      committedLcy: round2(-comm.reduce((s, r) => s + r.amountLCY, 0)),
      utilizationPct: allocated > 0 ? round2((committed / allocated) * 100) : null,
      entries: rows.length,
      dateFrom: alloc.map(r => r.date).sort()[0] || null,
      dateTo: alloc.map(r => r.date).sort().slice(-1)[0] || null,
      dimLabel: cur === 'USD' ? 'Intervention (budget dim 2)' : 'Business unit',
      byDim,
      monthly: [...months.values()].map(x => ({ m: x.m, allocated: round2(x.allocated), committed: round2(x.committed) })).sort((a, b) => a.m.localeCompare(b.m)),
    };
  });

  // Purchase requisitions. These are Business Central purchase *quotes* (the feed's document
  // type is "Quote"), used here as requisitions. Compact rows — a couple of hundred — so the
  // page can filter client-side. The pending-approval feed has no currency field of its own,
  // so it's looked up from the matching requisition.
  const trim = s => (s || '').trim();
  // Each approval entry: `approverId` = the user who approves that step, `senderId` = the
  // user who sent the document for approval (e.g. PO_001112: sent by MSHIFERAW, approved in
  // sequence by AKOONTZ, MTRUNEH, HABDULMALIK, KMUSSA). Note the PO/DOA feed's own
  // `approverId` is NOT this — it's the PO's assigned user (the requestor).
  // Normalised once here: `by` = approver of the step, `from` = who sent it.
  const normApproval = a => ({ ...a, by: trim(a.approverId), from: trim(a.senderId) });
  fetched.approvals = fetched.approvals.map(normApproval);
  fetched.ppvApprovals = fetched.ppvApprovals.map(normApproval);
  const apByDoc = new Map();
  [...fetched.approvals, ...fetched.ppvApprovals].forEach(a => { if (!apByDoc.has(a.documentNo)) apByDoc.set(a.documentNo, []); apByDoc.get(a.documentNo).push(a); });
  const day = t => (t && !BC_BLANK_DATE.test(t) ? t.slice(0, 10) : null);
  const ts = t => (t && !BC_BLANK_DATE.test(t) ? t.slice(0, 19) : null);

  // Approval rounds for a document. BC approvals here are sequential: approver 1, then 2,
  // then 3…, each entry's "sent" time being when the previous approver acted. So one
  // request = a run of entries (in entry-number order) with rising sequence numbers; the
  // sequence dropping back means the document was resubmitted (after a rejection or a
  // cancellation) and a new round began. Each round: start (first entry sent), end (last
  // entry acted on), and outcome.
  const roundsOf = no => {
    const list = [...(apByDoc.get(no) || [])].sort((a, b) => a.entryNo - b.entryNo);
    const rounds = [];
    let cur = null;
    list.forEach(a => {
      if (!cur || a.sequenceNo <= cur.lastSeq) { cur = { entries: [], lastSeq: 0 }; rounds.push(cur); }
      cur.entries.push(a); cur.lastSeq = a.sequenceNo;
    });
    return rounds.map(r => {
      const e = r.entries;
      const has = st => e.some(a => a.status === st);
      const outcome = has('Rejected') ? 'rejected'
        : (has('Open') || has('Created')) ? 'pending'
        : e.every(a => a.status === 'Approved') ? 'approved'
        : 'canceled';
      return {
        start: e.map(a => ts(a.dateTimeSentForApproval)).filter(Boolean).sort()[0] || null,
        end: e.map(a => ts(a.lastDateTimeModified)).filter(Boolean).sort().pop() || null,
        outcome,
        // Approvers who approved, in sequence order; who rejected; who it's waiting on.
        approvedBy: e.filter(a => a.status === 'Approved' && a.by).sort((a, b) => a.sequenceNo - b.sequenceNo).map(a => a.by),
        rejectedBy: e.filter(a => a.status === 'Rejected' && a.by).map(a => a.by),
        // Open = the approver who must approve or reject now; Created = not reached yet
        // (it turns Open once every earlier step in the sequence has approved).
        waitingOn: e.filter(a => a.status === 'Open' && a.by).map(a => a.by),
        // Every step of the round in sequence order: the chain the workflow required.
        steps: [...e].sort((a, b) => a.sequenceNo - b.sequenceNo || a.entryNo - b.entryNo)
          .map(a => ({ s: a.sequenceNo, u: a.by, st: a.status, at: day(a.lastDateTimeModified) })),
        from: e.find(a => a.from)?.from || '',
      };
    });
  };
  // Timing over a run of rounds:
  //   sent  = first sent for approval (start of the approval stage)
  //   appr  = final approval, when the last round was fully approved
  //   pend  = the last round is still waiting on an approver; `waitFrom` = when it started
  //   rej   = rounds that ended in a rejection
  //   apr   = approvers of the final approved round, in sequence order; fa = final approver
  //   pw    = who a pending round is waiting on; rb = who rejected (any round)
  //   snd   = who sent the latest round for approval
  const timingOf = rounds => {
    if (!rounds.length) return { sent: null, appr: null, pend: false, waitFrom: null, rej: 0, apr: [], fa: '', pw: '', rb: [], snd: '', steps: [], rounds: 0 };
    const last = rounds[rounds.length - 1];
    const apr = last.outcome === 'approved' ? [...new Set(last.approvedBy)] : [];
    return {
      sent: rounds[0].start,
      appr: last.outcome === 'approved' ? last.end : null,
      pend: last.outcome === 'pending', waitFrom: last.outcome === 'pending' ? last.start : null,
      rej: rounds.filter(r => r.outcome === 'rejected').length,
      apr, fa: apr[apr.length - 1] || '',
      pw: last.outcome === 'pending' ? [...new Set(last.waitingOn)].join(', ') : '',
      rb: [...new Set(rounds.flatMap(r => r.rejectedBy))],
      snd: last.from,
      steps: last.steps, rounds: rounds.length,
    };
  };
  const approvalTiming = no => timingOf(roundsOf(no));
  // When BC makes a requisition into a PO it copies the requisition's approval entries onto
  // the PO (and deletes the requisition), so a PO made from a PR carries the PR's approval
  // rounds first, then its own. Split there: PR = every round up to and including the first
  // approved one, PO = the rounds after it. A PO with only one approval run is taken as
  // its own approval (the PR side is then unknown — approved outside the workflow).
  const poTiming = (no, fromPr) => {
    const rounds = roundsOf(no);
    const firstOk = rounds.findIndex(r => r.outcome === 'approved');
    if (fromPr && firstOk >= 0 && firstOk < rounds.length - 1) {
      return { pr: timingOf(rounds.slice(0, firstOk + 1)), po: timingOf(rounds.slice(firstOk + 1)) };
    }
    return { pr: null, po: timingOf(rounds) };
  };

  // Per requisition: `rej` = rounds rejected, `sent` = first sent for approval (day),
  // `rel` = final approval (day, only for requisitions now Released) — the raised→released
  // SLA endpoint.
  const approvalInfo = (no, status) => {
    const t = approvalTiming(no);
    return { rej: t.rej, sent: day(t.sent), rel: status === 'Released' ? day(t.appr) : null };
  };
  const prRows = fetched.requisitions.map(r => ({
    no: r.prNo, d: cleanDate(r.documentDate), od: cleanDate(r.orderDate), st: r.status,
    u: r.assignedUserId || '', v: trim(r.payToName), bu: r.globalDim2 || '', dim1: r.globalDim1 || '',
    cur: normCur(r.currencyCode), amt: round2(r.amount), desc: trim(r.postingDescription),
    ...approvalInfo(r.prNo, r.status),
  }));
  const prCurrency = new Map(prRows.map(r => [r.no, r.cur]));
  // Archived requisitions (made into POs), latest archived version of each. Same compact
  // shape as prRows plus `pos` = the PO(s) made from it. Their approval history moved onto
  // the PO, so `rel` (released) comes from the PR part of that PO's approval rounds.
  const posOfPr = new Map();
  fetched.orderLinks.filter(o => o.quoteNumber).forEach(o => { if (!posOfPr.has(o.quoteNumber)) posOfPr.set(o.quoteNumber, []); posOfPr.get(o.quoteNumber).push(o.number); });
  const latestArchive = new Map();
  fetched.reqArchive.forEach(r => { const cur = latestArchive.get(r.prNo); if (!cur || (r.versionNo || 0) > (cur.versionNo || 0)) latestArchive.set(r.prNo, r); });
  const liveNos = new Set(prRows.map(r => r.no));
  const archivedPrRows = [...latestArchive.values()].filter(r => !liveNos.has(r.prNo)).map(r => {
    const pos = posOfPr.get(r.prNo) || [];
    const prAppr = pos.length ? poTiming(pos[0], true).pr?.appr : null;
    return {
      no: r.prNo, d: cleanDate(r.documentDate), od: cleanDate(r.orderDate), arch: cleanDate(r.dateArchived), st: r.status,
      u: r.assignedUserId || '', v: trim(r.payToName), bu: r.globalDim2 || '', dim1: r.globalDim1 || '',
      cur: normCur(r.currencyCode), amt: round2(r.amount), desc: trim(r.postingDescription),
      pos, rel: r.status === 'Released' ? day(prAppr) : null,
    };
  });
  const pendingRows = fetched.pendingPr.map(r => ({
    no: r.prNo, d: cleanDate(r.documentDate), u: r.assignedUserId || '', v: trim(r.payToName),
    bu: r.globalDim2 || '', dim1: r.globalDim1 || '', cur: prCurrency.get(r.prNo) || 'ETB',
    amt: round2(r.amount), desc: trim(r.postingDescription),
  }));

  // Procurement cycle — the three approval stages, one compact row per document. Each row:
  // raised (document's own date), sent/appr/pend/waitFrom/rej (approvalTiming above).
  // POs carry `pr` (the requisition they were made from) for the PR → PO timeline.
  const prOfPo = new Map(fetched.orderLinks.filter(o => o.quoteNumber).map(o => [o.number, o.quoteNumber]));
  const payeeKind = a => (!a ? 'none' : /^KFTV/i.test(a) ? 'vendor' : 'employee');
  const cycle = {
    loaded: { approvals: fetched.approvals.length > 0, ppvApprovals: fetched.ppvApprovals.length > 0, orderLinks: fetched.orderLinks.length > 0, ppv: fetched.ppv.length > 0 },
    pr: prRows.map(r => ({ no: r.no, raised: r.d, st: r.st, desc: r.desc, ...approvalTiming(r.no) })),
    // A requisition is deleted from BC once it's made into a PO, and its approval rounds
    // are copied onto the PO — poTiming splits them back into the PR part (prSent/prAppr)
    // and the PO's own approval.
    po: pos.map(r => {
      const pr = prOfPo.get(r.no) || '';
      const t = poTiming(r.no, !!pr);
      return {
        no: r.no, pr, raised: r.od, st: r.st, v: r.v, cur: r.cur, amt: r.amt, ...t.po,
        prSent: t.pr?.sent || null, prAppr: t.pr?.appr || null, prRej: t.pr?.rej || 0,
      };
    }),
    pv: fetched.ppv.map(v => {
      const cur = normCur(v.currencyCode);
      const amt = round2(v.totalPaymentAmount);
      return {
        no: v.voucherNo, raised: cleanDate(v.voucherDate), st: v.status, payTo: trim(v.payTo), acct: v.accountNo || '',
        kind: payeeKind(v.accountNo), cur, rate: cur === 'ETB' ? 1 : v.exchangeRate || 0, amt,
        etb: round2(cur === 'ETB' ? amt : amt * (v.exchangeRate || 0)), desc: trim(v.paymentNarration).slice(0, 80),
        ...approvalTiming(v.voucherNo),
      };
    }),
  };

  // Purchases outside contract. A PO line counts as "on contract" only if it references a
  // blanket order (the framework-agreement document in Business Central); every other line is
  // off-contract. Order date and vendor name come from the parent PO. Foreign-currency lines
  // are reported separately, never summed.
  const offLines = fetched.offContract;
  const offEtb = offLines.filter(l => normCur(l.currencyCode) === 'ETB');
  const onContract = l => !!(l.blanketOrderNo && l.blanketOrderNo.trim());
  const offOnly = offEtb.filter(l => !onContract(l));
  const vendorAgg = new Map();
  offOnly.forEach(l => {
    const a = vendorAgg.get(l.vendorNo) || { vn: l.vendorNo, v: vendorName.get(l.vendorNo) || l.vendorNo, poSet: new Set(), lines: 0, value: 0 };
    a.poSet.add(l.poNo); a.lines++; a.value += l.lineAmount || 0;
    vendorAgg.set(l.vendorNo, a);
  });
  const offValue = offOnly.reduce((s, l) => s + (l.lineAmount || 0), 0);
  const onValue = offEtb.filter(onContract).reduce((s, l) => s + (l.lineAmount || 0), 0);
  const offContract = {
    lines: offLines.length,
    pos: new Set(offLines.map(l => l.poNo)).size,
    etbLines: offEtb.length,
    etbPos: new Set(offEtb.map(l => l.poNo)).size,
    onContractLines: offEtb.filter(onContract).length,
    zeroValueLines: offEtb.filter(l => !l.lineAmount).length,
    totals: {
      value: round2(offValue + onValue),
      offContract: round2(offValue),
      onContract: round2(onValue),
      offContractPct: offValue + onValue > 0 ? round2((offValue / (offValue + onValue)) * 100) : null,
    },
    foreign: groupSum(offLines.filter(l => normCur(l.currencyCode) !== 'ETB'), l => normCur(l.currencyCode), { value: l => l.lineAmount })
      .map(g => ({ currency: g.key, lines: g.n, value: round2(g.value) })),
    byVendor: [...vendorAgg.values()].map(a => ({ vn: a.vn, v: a.v, pos: a.poSet.size, lines: a.lines, value: round2(a.value) }))
      .sort((a, b) => b.value - a.value).slice(0, 25),
    vendors: vendorAgg.size,
    byBU: groupSum(offOnly, l => l.globalDim2 || '', { value: l => l.lineAmount })
      .map(g => ({ bu: g.key, lines: g.n, value: round2(g.value) })).sort((a, b) => b.value - a.value).slice(0, 15),
    byMonth: groupSum(offOnly.filter(l => poOrderDate.get(l.poNo)), l => monthOf(poOrderDate.get(l.poNo)), { value: l => l.lineAmount })
      .map(g => ({ m: g.key, lines: g.n, value: round2(g.value) })).sort((a, b) => a.m.localeCompare(b.m)),
    // Compact rows (off-contract lines, with an onContract flag and date from the parent
    // PO) so the frontend can re-derive every total/byVendor/byBU/byMonth above for
    // whatever period a Filter by Period control selects.
    rows: offEtb.map(l => ({
      po: l.poNo, date: poOrderDate.get(l.poNo) || null, vn: l.vendorNo, v: vendorName.get(l.vendorNo) || l.vendorNo,
      bu: l.globalDim2 || '', value: l.lineAmount || 0, onContract: onContract(l),
    })),
  };

  // Vendor delivery: one row per posted purchase receipt. Promised/requested receipt dates
  // exist on the feed but are blank on every row today, so only the expected date can be
  // compared with the posting date — counted here so the page can say so rather than assume.
  const receipts = fetched.vendorDelivery;
  const vendorDelivery = {
    count: receipts.length,
    withPromisedDate: receipts.filter(r => cleanDate(r.promisedReceiptDate)).length,
    withRequestedDate: receipts.filter(r => cleanDate(r.requestedReceiptDate)).length,
    withOrderNo: receipts.filter(r => r.orderNo && r.orderNo.trim()).length,
    rows: receipts.map(r => ({
      no: r.receiptNo, vn: r.vendorNo, v: trim(r.vendorName), pd: cleanDate(r.postingDate),
      od: cleanDate(r.orderDate), exp: cleanDate(r.expectedReceiptDate), bu: r.globalDim2 || '',
    })),
  };

  return {
    asOfDate,
    procYear,
    endpoints,
    vendorDelivery,
    // `rej` = the PO's own approval rounds that ended in a rejection (rounds copied over from
    // the requisition it was made from are excluded — see poTiming). Like requisitions,
    // "Rejected" isn't a BC status: a rejected PO drops back to Open.
    // Approval chain per PO, from BC's approval entries — the PO's own approval (rounds copied
    // over from the requisition are excluded, see poTiming). The workflow creates one entry per
    // required approver when the PO is sent, so the latest round's `steps` ARE the required
    // chain: Approved = signed off, Open = that approver must approve/reject now, Created = not
    // reached yet (turns Open once the earlier sequence approves), Rejected/Canceled.
    // apr/fa = approvers of the final approved round / the last of them; pw = who it's waiting
    // on (Open); rb = who rejected it in any round; snd = who sent the latest round.
    po: {
      rows: pos.map(r => {
        const t = poTiming(r.no, !!prOfPo.get(r.no)).po;
        return {
          ...r, pr: prOfPo.get(r.no) || '', rej: t.rej, apr: t.apr, fa: t.fa, pw: t.pw, rb: t.rb, snd: t.snd, steps: t.steps, rounds: t.rounds,
          sent: t.sent ? t.sent.slice(0, 10) : null, appr: t.appr ? t.appr.slice(0, 10) : null,
        };
      }),
      approvalsLoaded: fetched.approvals.length > 0,
    },
    variance,
    commitments,
    spend: { rows: spendRows, currencyLoaded: fetched.invoiceCurrency.length > 0 },
    budget: { budgets },
    requisitions: {
      count: prRows.length, rows: prRows, approvalsLoaded: fetched.approvals.length > 0,
      // Requisitions already made into POs (see archivedPrRows). archiveLoaded=false when the
      // archive feed isn't published/readable — pages then fall back to live-only figures.
      archived: archivedPrRows, archiveLoaded: fetched.reqArchive.length > 0,
    },
    cycle,
    pendingPr: { count: pendingRows.length, rows: pendingRows },
    offContract,
  };
}

module.exports = { buildProcurement };
