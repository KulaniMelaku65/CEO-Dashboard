// Registry for every Asset Management sub-page — one entry per item in the Asset Management
// System dashboard request, in the order it was asked for. Drives the sidebar (via
// lib/pages.js) and which component renders each page (assets/index.jsx).
//
// kind: 'activity'  → monthly × department chart from StoreDashActivity
//       'top'       → top 50 assets by value (StoreDashTopAssets)
//       'custody'   → custody by ERP location code/name (StoreDashCustody)
//       'balance'   → balance pies (StoreDashBalances)
//       'movement'  → beginning + purchased + returned − issued = ending (StoreDashMovements)
// category: 'Asset' | 'Inventory' | null (null = both, with a toggle on the page)
export const ASSET_PAGES = [
  { id: 'asset-po',              kind: 'activity', activity: 'PurchaseOrder', category: null,        title: 'PO for Asset & Inventory',  subtitle: 'Purchase orders by month and department: number of items, quantity and amount' },
  { id: 'asset-top50',           kind: 'top',                                 category: 'Asset',     title: 'Top 50 Assets by Value',     subtitle: 'Asset list from highest to lowest value' },
  { id: 'asset-purchased',       kind: 'activity', activity: 'Purchased',     category: 'Asset',     title: 'Assets Purchased',           subtitle: 'Number of assets received (GRN) by month and department, with amount' },
  { id: 'inventory-purchased',   kind: 'activity', activity: 'Purchased',     category: 'Inventory', title: 'Inventory Purchased',        subtitle: 'Number of inventory items received (GRN) by month and department, with amount' },
  { id: 'asset-returned',        kind: 'activity', activity: 'Returned',      category: 'Asset',     title: 'Assets Returned',            subtitle: 'Number of assets returned to store by month and department, with amount' },
  { id: 'inventory-returned',    kind: 'activity', activity: 'Returned',      category: 'Inventory', title: 'Inventory Returned',         subtitle: 'Number of inventory items returned to store by month and department, with amount' },
  { id: 'asset-issued',          kind: 'activity', activity: 'Issued',        category: 'Asset',     title: 'Assets Issued',              subtitle: 'Number of assets issued from store by month and department, with amount' },
  { id: 'inventory-issued',      kind: 'activity', activity: 'Issued',        category: 'Inventory', title: 'Inventory Issued',           subtitle: 'Number of inventory items issued from store by month and department, with amount' },
  { id: 'asset-custody',         kind: 'custody',                             category: 'Asset',     title: 'Asset Custody',              subtitle: 'Assets by ERP location (code and name), in store and issued to staff' },
  { id: 'inventory-custody',     kind: 'custody',                             category: 'Inventory', title: 'Inventory Custody',          subtitle: 'Inventory by ERP location (code and name)' },
  { id: 'asset-balance',         kind: 'balance',                             category: 'Asset',     title: 'Asset Balance',              subtitle: 'Total asset balance: quantity, number of items and value' },
  { id: 'inventory-balance',     kind: 'balance',                             category: 'Inventory', title: 'Inventory Balance',          subtitle: 'Total inventory balance: quantity, number of items and value' },
  { id: 'asset-movement',        kind: 'movement',                            category: 'Asset',     title: 'Asset Movement',             subtitle: 'Beginning balance + purchased + returned − issued = ending balance' },
  { id: 'inventory-movement',    kind: 'movement',                            category: 'Inventory', title: 'Inventory Movement',         subtitle: 'Beginning balance + purchased + returned − issued = ending balance' },
]

export const ACTIVITY_LABEL = { PurchaseOrder: 'Purchase orders', Purchased: 'Purchased', Returned: 'Returned', Issued: 'Issued' }
