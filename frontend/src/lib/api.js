const req = (url, opts = {}) =>
  fetch(url, { credentials: 'include', ...opts })

export const auth = {
  me:     ()     => req('/api/auth/me'),
  login:  (u, p) => req('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: u, password: p })
  }),
  logout: ()     => req('/api/auth/logout', { method: 'POST' }),
  changePassword: (currentPassword, newPassword) => req('/api/auth/change-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ currentPassword, newPassword })
  }),
}

export const glDrilldown = {
  // `from` switches the query to a date-range Income Statement lookup instead of a
  // cumulative-since-inception Balance Sheet one — see routes/gl-drilldown.js.
  // `scope: 'all'` searches every account regardless of Income Statement/Balance Sheet
  // (the Cashflow statement's rows mix both).
  get: (accounts, asOf, from, scope) => req(`/api/gl-drilldown?accounts=${accounts.join(',')}${asOf ? `&asOf=${asOf}` : ''}${from ? `&from=${from}` : ''}${scope ? `&scope=${scope}` : ''}`),
}

export const cashflow = {
  // from/to: an arbitrary YYYY-MM-DD period (a month, a quarter, a multi-month span —
  // whatever the Cashflow page's Year/Quarter/Month filter tree resolved client-side,
  // same control Balance Sheet uses). Computed fresh server-side for whatever period
  // is picked, never baked into the main snapshot.
  get: (from, to) => req(`/api/cashflow?from=${from}&to=${to}`),
}

export const safeeBudget = {
  // months: array of 0-based PeriodTree month indices, relative to that budget year's
  // own ~12-month cycle — [] or omitted means the full year.
  overview: (months) => req(`/api/safee-budget/overview${months?.length ? `?months=${months.join(',')}` : ''}`),
  year: (budgetName, months, team, intervention) => {
    const params = new URLSearchParams({ budgetName })
    if (months?.length) params.set('months', months.join(','))
    if (team) params.set('team', team)
    if (intervention) params.set('intervention', intervention)
    return req(`/api/safee-budget/year?${params.toString()}`)
  },
  // The real BC entries behind one line's (or one intervention's, with catCode/lineCode
  // omitted) Utilized figure — click-the-number drilldown.
  drilldown: (budgetName, catCode, lineCode, months, team, intervention) => {
    const params = new URLSearchParams({ budgetName })
    if (catCode) params.set('catCode', catCode)
    if (lineCode) params.set('lineCode', lineCode)
    if (months?.length) params.set('months', months.join(','))
    if (team) params.set('team', team)
    if (intervention) params.set('intervention', intervention)
    return req(`/api/safee-budget/drilldown?${params.toString()}`)
  },
}

export const snapshots = {
  latest: ()  => req('/api/snapshots/latest'),
  dates:  ()  => req('/api/snapshots/dates'),
  byDate: d   => req(`/api/snapshots/${d}`),
  status: ()  => req('/api/snapshots/status'),
  sync:   (date) => req('/api/snapshots/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(date ? { date } : {})
  }),
}

export const superset = {
  chart: (id) => req(`/api/superset/${id}`),
}

export const ai = {
  chat: (messages) => req('/api/ai/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages })
  })
}

export const budget = {
  names:   ()     => req('/api/bc/budget-names'),
  data:    (name) => req(`/api/bc/budget/${encodeURIComponent(name)}`),
  default: ()     => req('/api/bc/budget-default'),
}

export const departmentOverrides = {
  list: () => req('/api/department-overrides'),
  set: (employeeNo, employeeName, fromSection, sectionCode) => req('/api/department-overrides', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeNo, employeeName, fromSection, sectionCode })
  }),
  remove: (employeeNo) => req(`/api/department-overrides/${encodeURIComponent(employeeNo)}`, { method: 'DELETE' }),
  history: (employeeNo) => req(`/api/department-overrides/${encodeURIComponent(employeeNo)}/history`),
}

export const budgetSourceOverrides = {
  list: () => req('/api/budget-source-overrides'),
  set: (employeeNo, employeeName, fromSource, budgetSource) => req('/api/budget-source-overrides', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeNo, employeeName, fromSource, budgetSource })
  }),
  remove: (employeeNo) => req(`/api/budget-source-overrides/${encodeURIComponent(employeeNo)}`, { method: 'DELETE' }),
  history: (employeeNo) => req(`/api/budget-source-overrides/${encodeURIComponent(employeeNo)}/history`),
}

export const payrollCurrencyCorrections = {
  list: () => req('/api/payroll-currency-corrections'),
  set: (voucherNo, employeeNo, employeeName, correctCurrency, note) => req('/api/payroll-currency-corrections', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ voucherNo, employeeNo, employeeName, correctCurrency, note })
  }),
  remove: (voucherNo) => req(`/api/payroll-currency-corrections/${encodeURIComponent(voucherNo)}`, { method: 'DELETE' }),
}

export const kpi = {
  departments: () => req('/api/kpi/departments'),
  dictionary:  (department) => req(`/api/kpi/dictionary${department ? `?department=${encodeURIComponent(department)}` : ''}`),
  createDictionaryRow: (fields) => req('/api/kpi/dictionary', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fields)
  }),
  updateDictionaryRow: (id, patch) => req(`/api/kpi/dictionary/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch)
  }),
  removeDictionaryRow: (id) => req(`/api/kpi/dictionary/${id}`, { method: 'DELETE' }),
  approveDictionaryChange: (id) => req(`/api/kpi/dictionary/${id}/approve-change`, { method: 'POST' }),
  rejectDictionaryChange:  (id) => req(`/api/kpi/dictionary/${id}/reject-change`, { method: 'POST' }),
  submissions: (department, period) => req(`/api/kpi/submissions?department=${encodeURIComponent(department)}&period=${period}`),
  saveDraft: (departmentId, period, values) => req('/api/kpi/submissions', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ departmentId, period, values })
  }),
  submit: (departmentId, period) => req('/api/kpi/submissions/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ departmentId, period })
  }),
  approve: (id) => req(`/api/kpi/submissions/${id}/approve`, { method: 'POST' }),
  reject:  (id) => req(`/api/kpi/submissions/${id}/reject`, { method: 'POST' }),
  reopen:  (id) => req(`/api/kpi/submissions/${id}/reopen`, { method: 'POST' }),
  overview:  (period) => req(`/api/kpi/overview${period ? `?period=${period}` : ''}`),
  department: (id, period) => req(`/api/kpi/department/${id}${period ? `?period=${period}` : ''}`),
  reminders: (period) => req(`/api/kpi/reminders${period ? `?period=${period}` : ''}`),
  audit: (entity, id) => req(`/api/kpi/audit${entity ? `?entity=${entity}&id=${id}` : ''}`),
}

export const aiSettings = {
  list: () => req('/api/ai-settings'),
  setKey: (provider, apiKey, model) => req(`/api/ai-settings/${provider}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey, model })
  }),
  removeKey: (provider) => req(`/api/ai-settings/${provider}`, { method: 'DELETE' }),
  setActive: (provider) => req(`/api/ai-settings/active/${provider}`, { method: 'PUT' }),
}

export const adminUsers = {
  list:   () => req('/api/admin/users'),
  create: (user) => req('/api/admin/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(user)
  }),
  update: (id, patch) => req(`/api/admin/users/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch)
  }),
  resetPassword: (id) => req(`/api/admin/users/${id}/reset-password`, { method: 'POST' }),
  remove: (id) => req(`/api/admin/users/${id}`, { method: 'DELETE' }),
}

export const assets = {
  // Asset & Inventory (store) dashboard — the five StoreDash* BC feeds in one call,
  // cached server-side ~20 min. from/to (YYYY-MM-DD) scope only activity + movements;
  // omitted means BC's default of the last 12 months.
  get: (from, to, refresh) => {
    const p = new URLSearchParams()
    if (from && to) { p.set('from', from); p.set('to', to) }
    if (refresh) p.set('refresh', '1')
    const qs = p.toString()
    return req(`/api/assets${qs ? `?${qs}` : ''}`)
  },
}
