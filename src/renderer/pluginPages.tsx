import type { ReactNode } from 'react';
import { RestaurantMgmtPage } from './pages/RestaurantMgmtPage';
import { ManufacturingPage } from './pages/ManufacturingPage';
import { ClinicPage } from './pages/ClinicPage';
import { FarmPage } from './pages/FarmPage';
import { ExchangePage } from './pages/ExchangePage';

/**
 * Screens contributed by business-type modules, keyed by the `page` field of their manifest's nav items (src/main/plugins/<id>/index.ts).
 * The renderer is one static bundle, so a module registers its page components here; the sidebar shows them only while the module is enabled.
 * Restaurant ships its management page (step 0.19); factory ships its manufacturing page (step 0.20).
 */
export const PLUGIN_PAGES: Record<string, () => ReactNode> = { restaurantMgmt: () => <RestaurantMgmtPage />, manufacturing: () => <ManufacturingPage />, clinic: () => <ClinicPage />, farm: () => <FarmPage />, exchange: () => <ExchangePage /> };
