import { coWaterLevels, coWellPermits } from './co/dwr.js';
import { coWellPermitsBrowser } from './co/dwr-browser.js';
import { ksWizardBrowser, ksWwc5Arcgis } from './ks/kgs-more.js';
import { ncDwrBrowser } from './nc/dwr-browser.js';
import { okGmap, okGmapHub, okViewer } from './ok/owrb-more.js';
import { txArcgis, txViewer } from './tx/twdb-more.js';
import { ksWizard, ksWwc5 } from './ks/kgs.js';
import { ncDwrLevels } from './nc/dwr.js';
import { okLevels, okWells } from './ok/owrb.js';
import { txGwdb, txSdr } from './tx/twdb.js';
import type { SourceAdapter } from './types.js';
import { usgsWaterData } from './us/usgs-waterdata.js';
import { waterQualityPortal } from './us/wqp.js';

/**
 * Explicit registration (no file-system discovery) so builds are predictable (specs/06).
 * Every source is attempted with every method it offers (API, file download, browser), and all of
 * them run; overlapping records are linked in duplicates.csv for later cleaning.
 */
export const ADAPTERS: SourceAdapter[] = [
  // National (all counties)
  usgsWaterData,        // api
  waterQualityPortal,   // api
  // Texas
  txGwdb,               // download
  txSdr,                // download
  txArcgis,             // api
  txViewer,             // browser
  // Colorado
  coWellPermits,        // api
  coWaterLevels,        // api
  coWellPermitsBrowser, // browser
  // Kansas
  ksWwc5,               // download
  ksWizard,             // html (web form over HTTP)
  ksWwc5Arcgis,         // api
  ksWizardBrowser,      // browser
  // Oklahoma
  okWells,              // api
  okLevels,             // api
  okGmap,               // api
  okGmapHub,            // download
  okViewer,             // browser
  // North Carolina
  ncDwrLevels,          // download
  ncDwrBrowser,         // browser
];

export function getAdapter(id: string): SourceAdapter | undefined {
  return ADAPTERS.find((a) => a.id === id);
}

/** Optional fixed token for the local web UI / data API (otherwise a random token per server start). */
export const API_TOKEN_KEY = 'WS_API_TOKEN';

/** Every credential key any adapter declares (plus the server's API token), with who uses it. */
export function credentialCatalog(adapters = ADAPTERS) {
  const map = new Map<string, { key: string; required: boolean; description: string; howToObtain: string; adapters: string[] }>();
  map.set(API_TOKEN_KEY, { key: API_TOKEN_KEY, required: false, description: 'Fixed token for the local web UI and data API (scripts send it as X-WS-Token)', howToObtain: 'Choose any long random string, e.g. well-scraper creds set WS_API_TOKEN', adapters: ['(local server)'] });
  for (const a of adapters) {
    for (const c of a.credentials) {
      const e = map.get(c.key) ?? { ...c, adapters: [] };
      e.required ||= c.required;
      e.adapters.push(a.id);
      map.set(c.key, e);
    }
  }
  return [...map.values()];
}
