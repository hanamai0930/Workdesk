import { coreClient } from './client';

// The HTML entry and the React shell import this same module. A cold browser
// can read preferences while it downloads and parses the larger view bundles.
// Do not choose a route or write preferences until the shell is mounted.
export const initialPreferences = coreClient.request('preferences').catch(() => null);
export const initialIdentity = document.documentElement.dataset.workdeskChannel === 'development'
  ? coreClient.loadIdentity().catch(() => null)
  : Promise.resolve(null);
