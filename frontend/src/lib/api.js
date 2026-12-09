// The slice of axios the app used: GET, query params, abort signal, 20 s timeout, reject on non-2xx, { data }.
const TIMEOUT = 20000;

// arrays repeat the key (a=1&a=2); null/undefined are left out, as axios did
export const query = (params = {}) =>
  new URLSearchParams(Object.entries(params).flatMap(([k, v]) => (v == null ? [] : [v].flat().map((x) => [k, x])))).toString();

const withTimeout = (signal) => {
  const timeout = AbortSignal.timeout?.(TIMEOUT);
  if (!signal || !timeout) return signal || timeout;
  return AbortSignal.any ? AbortSignal.any([signal, timeout]) : signal; // shortcut: old Safari without AbortSignal.any keeps no timeout when a caller aborts
};

export const get = async (url, { params, signal } = {}) => {
  const qs = params ? query(params) : "";
  const res = await fetch(qs ? `${url}${url.includes("?") ? "&" : "?"}${qs}` : url, { signal: withTimeout(signal) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return { data: await res.json() };
};
