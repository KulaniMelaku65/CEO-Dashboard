import { useState } from 'react'
import { ASSET_PAGES } from '../pages/assets/assetConfig.js'

const ICONS = {
  overview:       <path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z" />,
  finance:        <><line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 000 7h5a3.5 3.5 0 010 7H6"/></>,
  financial:      <><line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 000 7h5a3.5 3.5 0 010 7H6"/></>,
  'financial-2':  <><line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 000 7h5a3.5 3.5 0 010 7H6"/></>,
  budget:         <><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></>,
  lending:        <><rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/></>,
  collections:    <><polyline points="23 6 13.5 15.5 8.5 10.5 1 18"/><polyline points="17 6 23 6 23 12"/></>,
  hr:             <><path d="M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2"/><circle cx="12" cy="7" r="4"/></>,
  'hr-summary':   <><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M8 13v4M12 9v8M16 6v11"/></>,
  'employee-cost':        <><line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 000 7h5a3.5 3.5 0 010 7H6"/></>,
  'employee-cost-detail':   <><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M9 21V9"/></>,
  'employee-cost-variance': <><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></>,
  'hr-page-review':         <><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M9 9v9"/></>,
  'department-overrides':   <><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 00-3-3.87"/><path d="M16 3.13a4 4 0 010 7.75"/></>,
  risk:           <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>,
  'balance-sheet':<><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="12" y1="4" x2="12" y2="20"/><line x1="6" y1="9" x2="9" y2="9"/><line x1="15" y1="9" x2="18" y2="9"/><line x1="6" y1="13" x2="9" y2="13"/><line x1="15" y1="13" x2="18" y2="13"/></>,
  cashflow:       <><path d="M17 1l4 4-4 4"/><path d="M3 11V9a4 4 0 014-4h14"/><path d="M7 23l-4-4 4-4"/><path d="M21 13v2a4 4 0 01-4 4H3"/></>,
  tax:            <><path d="M4 4h16v4H4z"/><path d="M4 4v16l4-2 4 2 4-2 4 2V4"/></>,
  aging:          <><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></>,
  procurement:    <><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 21V5a2 2 0 00-2-2h-4a2 2 0 00-2 2v16"/></>,
  'asset-management': <><path d="M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 003 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></>,
  ...Object.fromEntries(ASSET_PAGES.map(p => [p.id, <><path d="M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 003 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></>])),
  'kpi-dashboard': <><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/><circle cx="12" cy="12" r="0.6" fill="currentColor"/></>,
  reports:        <><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></>,
  'admin-users':  <><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0116 0"/><circle cx="19" cy="5" r="2.5" fill="currentColor" stroke="none"/></>,
}

export default function Sidebar({ slides, current, onNav, user, onLogout, mobileOpen, onMobileClose }) {
  const initials = (user?.name || '?').split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase()

  const handleNav = (i) => {
    onNav(i)
    onMobileClose?.()
  }

  // A group (parent with sub-items) is collapsed by default — clicking it navigates to
  // its own page AND reveals its sub-items ("drilling in"), clicking again collapses it.
  // Explicit clicks (manualExpand) override the auto-expand-when-active default below,
  // so a group can still be collapsed even while its own page is the active one.
  const [manualExpand, setManualExpand] = useState({})

  // Build map of parentId → child slides with their index. A child is only nested
  // under its parent when that parent is itself in this user's granted slides —
  // otherwise there'd be nowhere to render it and it would silently disappear, so
  // it falls through and renders as its own top-level item instead (see below).
  const topLevelIds = new Set(slides.filter(s => !s.parentId).map(s => s.id))
  const childMap = {}
  slides.forEach((s, i) => {
    if (s.parentId && topLevelIds.has(s.parentId)) {
      if (!childMap[s.parentId]) childMap[s.parentId] = []
      childMap[s.parentId].push({ ...s, idx: i })
    }
  })

  return (
    <>
      {/* Mobile backdrop */}
      {mobileOpen && (
        <div
          className="fixed inset-0 bg-black/50 z-40 lg:hidden"
          onClick={onMobileClose}
        />
      )}

      {/* Sidebar */}
      <aside
        className={[
          'flex flex-col h-screen overflow-hidden flex-shrink-0 transition-transform duration-300',
          'fixed top-0 left-0 z-50 lg:relative lg:z-auto lg:translate-x-0',
          mobileOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0',
        ].join(' ')}
        style={{ background: '#0F5565', width: 224 }}
      >
        {/* Logo */}
        <div className="flex items-center gap-2.5 px-4 py-4 border-b border-white/10 flex-shrink-0">
          <img src="/logo.jfif" alt="Kifiya" className="w-9 h-9 rounded-lg object-contain bg-white p-0.5 flex-shrink-0" />
          <div className="flex-1 min-w-0">
            <div className="text-white font-extrabold text-sm leading-tight tracking-tight">
              KIFIYA<span style={{ color: '#EB7D23' }}>.</span>
            </div>
            <div className="text-white/40 text-[9px] uppercase tracking-widest mt-0.5">Financial Technology</div>
          </div>
          <button
            onClick={onMobileClose}
            className="lg:hidden text-white/40 hover:text-white p-1 rounded-lg transition-colors"
            aria-label="Close menu"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
              <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
            </svg>
          </button>
        </div>

        {/* Nav */}
        <div className="flex-1 overflow-y-auto py-2">
          <p className="px-4 pt-3 pb-1 text-[9px] uppercase tracking-widest text-white/30 font-bold">Analytics</p>
          <ul className="space-y-0.5 px-2">
            {slides.map(({ id, label, parentId }, i) => {
              // Child slides are rendered nested under their parent — skip top-level
              // rendering only when that parent is actually present (orphans fall through).
              if (parentId && topLevelIds.has(parentId)) return null

              const active   = i === current
              const children = childMap[id] || []
              const childActive = children.some(c => c.idx === current)
              const autoExpanded = active || childActive
              const isExpanded = manualExpand[id] !== undefined ? manualExpand[id] : autoExpanded

              return (
                <li key={id}>
                  {/* Parent / top-level item — clicking navigates to it AND toggles its
                      sub-items open/closed (a group with children "drills in" on click). */}
                  <button
                    onClick={() => {
                      handleNav(i)
                      if (children.length > 0) setManualExpand(cur => ({ ...cur, [id]: !isExpanded }))
                    }}
                    className={`w-full flex items-center gap-2.5 px-3 py-2.5 rounded-lg text-left text-[12.5px] font-semibold transition-all duration-150 ${
                      active ? 'text-white' : 'text-white/60 hover:text-white hover:bg-white/5'
                    }`}
                    style={active
                      ? { background: 'rgba(235,125,35,.2)', borderLeft: '3px solid #EB7D23' }
                      : { borderLeft: '3px solid transparent' }}
                  >
                    <svg
                      width="16" height="16" viewBox="0 0 24 24"
                      fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
                      style={{ opacity: active ? 1 : 0.7, flexShrink: 0 }}
                    >
                      {ICONS[id]}
                    </svg>
                    <span className="truncate">{label}</span>
                    {active && (
                      <span className="ml-auto text-[9px] font-extrabold px-1.5 py-0.5 rounded-full" style={{ background: 'rgba(235,125,35,.6)', color: '#fff' }}>
                        LIVE
                      </span>
                    )}
                    {children.length > 0 && (
                      <svg
                        width="11" height="11" viewBox="0 0 24 24"
                        fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"
                        className={active ? '' : 'ml-auto'}
                        style={{ opacity: 0.6, flexShrink: 0, transform: isExpanded ? 'rotate(90deg)' : 'none', transition: 'transform 150ms' }}
                      >
                        <polyline points="9 6 15 12 9 18" />
                      </svg>
                    )}
                  </button>

                  {/* Sub-items */}
                  {children.length > 0 && isExpanded && (
                    <ul className="mt-0.5 space-y-0.5 pl-4">
                      {children.map(child => {
                        const childActive = child.idx === current
                        return (
                          <li key={child.id}>
                            <button
                              onClick={() => handleNav(child.idx)}
                              className={`w-full flex items-center gap-2 px-3 py-2 rounded-lg text-left text-[11.5px] font-semibold transition-all duration-150 ${
                                childActive ? 'text-white' : 'text-white/50 hover:text-white hover:bg-white/5'
                              }`}
                              style={childActive
                                ? { background: 'rgba(31,182,166,.15)', borderLeft: '3px solid #12707F' }
                                : { borderLeft: '3px solid transparent' }}
                            >
                              <svg
                                width="13" height="13" viewBox="0 0 24 24"
                                fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
                                style={{ opacity: childActive ? 1 : 0.6, flexShrink: 0 }}
                              >
                                {ICONS[child.id] || ICONS['financial']}
                              </svg>
                              <span className="truncate">{child.label}</span>
                              {childActive && (
                                <span className="ml-auto text-[9px] font-extrabold px-1.5 py-0.5 rounded-full" style={{ background: 'rgba(31,182,166,.5)', color: '#fff' }}>
                                  LIVE
                                </span>
                              )}
                            </button>
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </li>
              )
            })}
          </ul>
        </div>

        {/* User */}
        <div className="flex items-center gap-2.5 px-4 py-3 border-t border-white/10 flex-shrink-0">
          <div className="w-8 h-8 rounded-full flex items-center justify-center font-extrabold text-xs text-white flex-shrink-0" style={{ background: '#EB7D23' }}>
            {initials}
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-white/85 text-xs font-bold truncate">{user?.name}</p>
            <p className="text-white/40 text-[10px] truncate">{user?.title || user?.role}</p>
          </div>
          <button
            onClick={onLogout}
            title="Sign out"
            className="text-white/30 hover:text-white text-lg leading-none transition-colors p-1 rounded flex-shrink-0"
          >
            ⏻
          </button>
        </div>
      </aside>
    </>
  )
}
