/** Loads deal contents for the surfaces that sell deals. */
import axios from 'axios';
import api from '@/lib/api';
import type { DealDefinition } from '@shared/deals';

/** The waiter app signs in with its own token (see server-standalone), on its own origin. */
const SERVER_APP_TOKEN_KEY = 'flocafe:server-app-token';

function dealsRequest() {
  if (typeof window !== 'undefined' && window.location.pathname.startsWith('/server-standalone')) {
    const token = localStorage.getItem(SERVER_APP_TOKEN_KEY);
    return axios.get(`${window.location.origin}/api/deals`, {
      timeout: 10000,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  }
  return api.get('/deals');
}

let cache: { at: number; deals: Promise<DealDefinition[]> } | null = null;
const CACHE_MS = 30_000;

/** Every deal's contents; cached briefly so opening several deals stays quick. */
export function loadDeals(force = false): Promise<DealDefinition[]> {
  if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache.deals;
  const deals = dealsRequest()
    .then(({ data }) => (data.deals ?? []) as DealDefinition[])
    .catch((error) => {
      cache = null;
      throw error;
    });
  cache = { at: Date.now(), deals };
  return deals;
}

export function clearDealCache(): void {
  cache = null;
}
