import type { PluginManifest } from './types';
import { restaurantPlugin } from './restaurant';
import { factoryPlugin } from './factory';
import { clinicPlugin } from './clinic';
import { farmPlugin } from './farm';
import { exchangePlugin } from './exchange';

/** Every plugin compiled into this build, in menu order. Adding a business type = one folder + one line here + its migrations/plugins/<id>/ folder. */
export const BUILTIN_PLUGINS: readonly PluginManifest<any>[] = [restaurantPlugin, factoryPlugin, clinicPlugin, farmPlugin, exchangePlugin];
