// Central Axios instance using environment base URL.
// Priority: REACT_APP_API_URL (new) then legacy REACT_APP_API_BASE_URL then fallback to deployed URL.
import axios from 'axios';

// No VITE_API_URL: call the same site (the Vite dev server forwards /api to the local API).
// Never fall back to the old live server.
const defaultURL = '';

const baseURL = import.meta.env.VITE_API_URL || import.meta.env.VITE_API_BASE_URL || defaultURL;

const api = axios.create({ baseURL });

// Same host as baseURL, just ws(s):// and /ws instead of http(s):// — the
// backend is a separate Render service from the website's own host, so
// deriving the WS URL from window.location (as some older call sites did)
// silently points at the wrong host in production.
export const getWsUrl = () => (baseURL || window.location.origin).replace(/^http/, 'ws').replace(/\/$/, '') + '/ws';

// Attach appropriate token automatically (employee/admin token OR customer token) if present.
api.interceptors.request.use((config) => {
  const token = localStorage.getItem('token') || localStorage.getItem('customerToken');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

export default api;
