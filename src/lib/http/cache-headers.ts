export const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

/** Sets `NO_STORE_HEADERS` on a response (any status) and returns it. */
export function withNoStore<T extends Response>(res: T): T {
  for (const [k, v] of Object.entries(NO_STORE_HEADERS)) res.headers.set(k, v);
  return res;
}
