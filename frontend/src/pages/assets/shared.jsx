import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { assets as assetsApi } from '../../lib/api.js'
import { Notice, fmtMonth, procYearOptions, ALL_YEARS } from '../procurement/shared.jsx'
import { PeriodTree } from '../../components/PeriodFilterBar.jsx'

// ── One shared store for every Asset Management page ─────────────────────────────
// All dashboard pages are mounted at once (App.jsx just fades between them), so each
// asset page subscribing to its own fetch would fire 15 identical requests. Instead they
// all read this module-level store: one selected period, one in-flight request per period,
// and the backend caches each period's BC response for ~20 minutes on top of that.

const pad = n => String(n).padStart(2, '0')
const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const MONTH_FULL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

// Same filter as the Procurement pages: a Year, then optionally any mix of quarters /
// months inside it (PeriodTree). months = 0-based month indices; [] = the whole year
// (year to date for the current year).
const currentYear = () => new Date().getFullYear()
const defaultPeriod = () => ({ year: currentYear(), months: [] })

// The one date range sent to BC (its dateFilter takes a single from..to range): the whole
// year, or first → last selected month. A non-contiguous pick (e.g. Jan + Mar) is fetched as
// that span and the monthly activity rows are then narrowed to the exact months client-side.
export function periodRange(p) {
  const now = new Date()
  // "All years": from the earliest year the Year list offers (same floor as Procurement) to today.
  if (p.year === ALL_YEARS) return { from: `${Math.min(...procYearOptions())}-01-01`, to: iso(now) }
  if (!p.months.length) {
    return { from: `${p.year}-01-01`, to: p.year === now.getFullYear() ? iso(now) : `${p.year}-12-31` }
  }
  const lo = Math.min(...p.months), hi = Math.max(...p.months)
  return { from: `${p.year}-${pad(lo + 1)}-01`, to: `${p.year}-${pad(hi + 1)}-${pad(new Date(p.year, hi + 1, 0).getDate())}` }
}

const state = {
  period: defaultPeriod(),
  byKey: {},       // periodKey → { status: 'loading'|'ok'|'error', data, error }
}
const listeners = new Set()
let snapshot = { ...state }
const emit = () => { snapshot = { period: state.period, byKey: { ...state.byKey } }; listeners.forEach(l => l()) }
const subscribe = l => { listeners.add(l); return () => listeners.delete(l) }
const getSnapshot = () => snapshot

const periodKey = p => { const r = periodRange(p); return `${r.from}|${r.to}` }

function load(p, refresh = false) {
  const key = periodKey(p)
  const cur = state.byKey[key]
  if (!refresh && cur && cur.status !== 'error') return
  state.byKey[key] = { status: 'loading', data: cur?.data || null }
  emit()
  const { from, to } = periodRange(p)
  assetsApi.get(from, to, refresh)
    .then(async r => {
      const j = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`)
      state.byKey[key] = { status: 'ok', data: j }
    })
    .catch(e => { state.byKey[key] = { status: 'error', error: e.message, data: cur?.data || null } })
    .finally(emit)
}

export function setPeriod(p) {
  state.period = p
  emit()
  load(p)
}

export function useAssetData() {
  const snap = useSyncExternalStore(subscribe, getSnapshot)
  const p = snap.period
  useEffect(() => { load(p) }, [p])
  const entry = snap.byKey[periodKey(p)] || { status: 'loading' }
  return { period: p, ...entry, refresh: () => load(p, true) }
}

// Narrow a BC response to exactly the selected months and attach the month axis + label
// every period-scoped page uses.
function scopeToPeriod(data, p) {
  const ym = i => `${p.year}-${pad(i + 1)}`
  const { from, to } = periodRange(p)
  // All years: start the month axis at the first month with any activity, not at the
  // range floor, so the charts don't open with a run of empty years.
  const firstActive = p.year === ALL_YEARS
    ? data.activity.map(r => (r.periodStart || '').slice(0, 7)).filter(Boolean).sort()[0]
    : null
  const months = p.months.length
    ? [...p.months].sort((a, b) => a - b).map(ym)
    : monthsBetween(firstActive ? `${firstActive}-01` : from, to)
  const set = new Set(months)
  const lo = Math.min(...(p.months.length ? p.months : [0])), hi = Math.max(...(p.months.length ? p.months : [0]))
  const contiguous = !p.months.length || hi - lo + 1 === p.months.length
  const text = p.year === ALL_YEARS
    ? `All years (${fmtMonth(months[0])} – ${fmtMonth(months[months.length - 1])})`
    : !p.months.length
    ? (p.year === currentYear() ? `${p.year} year to date` : `${p.year}`)
    : contiguous
      ? (lo === hi ? fmtMonth(ym(lo)) : `${fmtMonth(ym(lo))} – ${fmtMonth(ym(hi))}`)
      : months.map(fmtMonth).join(', ')
  return {
    ...data,
    activity: data.activity.filter(r => set.has((r.periodStart || '').slice(0, 7))),
    months,
    periodText: text,
    contiguous,
    spanText: `${fmtMonth(from.slice(0, 7))} – ${fmtMonth(to.slice(0, 7))}`,
  }
}

export function PeriodPicker() {
  const { period } = useAssetData()
  const mData = useMemo(() => MONTH_FULL.map(m => ({ label: `${m} ${period.year}` })), [period.year])
  const isDefault = period.year === currentYear() && !period.months.length
  return (
    <div className="flex flex-wrap items-end gap-2.5 justify-end">
      <div className="flex flex-col gap-1" style={{ minWidth: 100 }}>
        <span className="text-[10px] font-extrabold text-muted uppercase tracking-wider">Year</span>
        <select
          value={period.year}
          onChange={e => setPeriod({ year: e.target.value === ALL_YEARS ? ALL_YEARS : Number(e.target.value), months: [] })}
          className="bg-white border border-border rounded-xl px-3 py-2 text-xs font-bold text-ink outline-none focus:border-navy"
        >
          <option value={ALL_YEARS}>All years</option>
          {procYearOptions().map(y => <option key={y} value={y}>{y}</option>)}
        </select>
      </div>
      {period.year !== ALL_YEARS && <PeriodTree mData={mData} selected={period.months} onChange={months => setPeriod({ ...period, months })} />}
      {!isDefault && (
        <button
          onClick={() => setPeriod(defaultPeriod())}
          className="text-[11px] font-bold px-3 py-2 rounded-xl border border-border text-muted hover:text-ink hover:border-navy transition-colors"
        >
          Clear filters
        </button>
      )}
    </div>
  )
}

// ── Gate: loading / error / partial-failure states, then the page body ──────────
// `need` lists the dataset keys the page reads; only their errors are shown.
export function AssetData({ need, children, periodScoped }) {
  const { status, data, error, refresh, period } = useAssetData()
  const view = useMemo(() => (data && periodScoped ? scopeToPeriod(data, period) : data), [data, period, periodScoped])

  const header = (
    <div className="flex flex-wrap items-end gap-3 justify-between">
      <p className="text-[10px] text-muted">
        {data ? <>Business Central · Asset Management System{data.fetchedAt ? ` · as of ${new Date(data.fetchedAt).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}` : ''}
          {status === 'loading' && ' · refreshing…'}</> : null}
        {data && (
          <button onClick={refresh} className="ml-2 font-bold underline decoration-dotted hover:text-ink" disabled={status === 'loading'}>Refresh</button>
        )}
      </p>
      {periodScoped ? <PeriodPicker /> : <span className="text-[10px] text-muted">Balance as of today (not affected by the period filter)</span>}
    </div>
  )

  if (!data) {
    if (status === 'error') {
      return (
        <>
          {header}
          <Notice tone="bad" title="Could not load the Asset Management data">
            {error}. The figures come live from Business Central, so the server must be able to reach the ERP (VPN/LAN).{' '}
            <button onClick={refresh} className="font-bold underline">Try again</button>
          </Notice>
        </>
      )
    }
    return (
      <>
        {header}
        <div className="flex items-center gap-3 py-16 justify-center text-xs text-muted">
          <span className="w-4 h-4 rounded-full border-2 border-border border-t-navy animate-spin" />
          Loading from Business Central — this can take a few seconds…
        </div>
      </>
    )
  }

  const errs = (need || []).filter(k => data.errors?.[k])
  return (
    <>
      {header}
      {status === 'error' && (
        <Notice tone="warn" title="Refresh failed — showing the last figures loaded">{error}</Notice>
      )}
      {errs.map(k => (
        <Notice key={k} tone="bad" title={`The ${k} feed failed`}>{data.errors[k]}</Notice>
      ))}
      {children(view)}
    </>
  )
}

// ── Helpers ──────────────────────────────────────────────────────────────────────
export const deptLabel = r => r.departmentName || r.departmentCode || '(No department)'
export const classLabel = r => r.className || r.classCode || '(Unclassified)'

// Every month from..to as 'YYYY-MM', so months with no activity still show as a gap.
export function monthsBetween(from, to) {
  if (!from || !to) return []
  const out = []
  let y = Number(from.slice(0, 4)), m = Number(from.slice(5, 7))
  const ey = Number(to.slice(0, 4)), em = Number(to.slice(5, 7))
  while (y < ey || (y === ey && m <= em)) {
    out.push(`${y}-${pad(m)}`)
    if (++m > 12) { m = 1; y++ }
    if (out.length > 60) break
  }
  return out
}

export const periodLabel = data =>
  data?.periodText || (data?.periodFrom && data?.periodTo ? `${fmtMonth(data.periodFrom.slice(0, 7))} – ${fmtMonth(data.periodTo.slice(0, 7))}` : '')

// Two-option or three-option pill toggle used for metric / category switches.
export function Toggle({ value, onChange, options }) {
  return (
    <div className="inline-flex rounded-xl border border-border overflow-hidden">
      {options.map(([v, label]) => (
        <button
          key={v}
          onClick={() => onChange(v)}
          className={`px-3 py-1.5 text-[11px] font-bold transition-colors ${value === v ? 'text-white' : 'text-muted hover:text-ink'}`}
          style={value === v ? { background: '#0F5565' } : undefined}
        >
          {label}
        </button>
      ))}
    </div>
  )
}
