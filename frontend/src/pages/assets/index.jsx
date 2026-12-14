import ActivityPage from './ActivityPage.jsx'
import TopAssets from './TopAssets.jsx'
import Custody from './Custody.jsx'
import Balance from './Balance.jsx'
import Movements from './Movements.jsx'
import AssetOverview from './AssetOverview.jsx'
import { ASSET_PAGES } from './assetConfig.js'

const BY_KIND = { activity: ActivityPage, top: TopAssets, custody: Custody, balance: Balance, movement: Movements }

// Page id → component, spread into App.jsx's PAGE_COMPONENTS. Each sub-page is one of five
// generic views configured by its ASSET_PAGES entry.
export const ASSET_PAGE_COMPONENTS = {
  'asset-management': AssetOverview,
  ...Object.fromEntries(ASSET_PAGES.map(cfg => {
    const View = BY_KIND[cfg.kind]
    const Page = props => <View {...props} cfg={cfg} />
    Page.displayName = `AssetPage(${cfg.id})`
    return [cfg.id, Page]
  })),
}
