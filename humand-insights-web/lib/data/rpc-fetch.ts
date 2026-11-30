/**
 * fetch para las RPC de Supabase con tres protecciones, todas a nivel módulo
 * (compartidas por cada cliente que cree rpc.ts):
 *
 *  1. Concurrencia acotada: como mucho `maxConcurrent` RPC en vuelo; el resto
 *     espera en cola. El timeout corre desde que la RPC arranca, no mientras
 *     espera.
 *  2. Caché de respuestas exitosas con TTL. Los datos solo cambian al hacer
 *     ingest (refresh de la MV), así que unos minutos de caché son seguros.
 *  3. Dedupe de llamadas idénticas en vuelo: dos pedidos iguales comparten una
 *     sola ida a la base.
 *
 * Nunca se cachean errores, timeouts ni respuestas no-200 (los wrappers de
 * rpc.ts devuelven un fallback en esos casos y ese fallback no debe quedar
 * pegado). Solo se cachean RPC de lectura: `rpc_*` y `get_kpis`.
 */

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type RpcFetchOptions = {
  baseFetch?: FetchLike;
  maxConcurrent?: number;
  /** 0 desactiva la caché (el dedupe en vuelo sigue activo). */
  ttlMs?: number;
  maxEntries?: number;
  timeoutMs?: number;
  now?: () => number;
};

type CachedResponse = { status: number; statusText: string; headers: [string, string][]; body: string };
type Entry = { value: CachedResponse; expiresAt: number };

const RPC_PATH = "/rest/v1/rpc/";

/** Nombre de la RPC si la request es una RPC de solo lectura cacheable. */
export function cacheableRpcName(input: RequestInfo | URL, init?: RequestInit): string | null {
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (method !== "POST") return null;
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const idx = url.indexOf(RPC_PATH);
  if (idx === -1) return null;
  const name = url.slice(idx + RPC_PATH.length).split("?")[0];
  if (/refresh|insert|update|delete|upsert/i.test(name)) return null;
  return name === "get_kpis" || name.startsWith("rpc_") ? name : null;
}

export function createRpcFetch(opts: RpcFetchOptions = {}): FetchLike {
  const baseFetch: FetchLike = opts.baseFetch ?? ((i, n) => fetch(i, n));
  const maxConcurrent = Math.max(1, opts.maxConcurrent ?? 4);
  const ttlMs = opts.ttlMs ?? 5 * 60_000;
  const maxEntries = opts.maxEntries ?? 500;
  const timeoutMs = opts.timeoutMs ?? 25_000;
  const now = opts.now ?? Date.now;

  let active = 0;
  const waiters: Array<() => void> = [];
  const cache = new Map<string, Entry>();
  const inflight = new Map<string, Promise<CachedResponse>>();

  async function acquire(): Promise<void> {
    if (active < maxConcurrent) {
      active++;
      return;
    }
    await new Promise<void>((resolve) => waiters.push(resolve));
  }
  function release(): void {
    const next = waiters.shift();
    if (next) next(); // el slot pasa directo al siguiente en la cola
    else active--;
  }

  async function network(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    await acquire();
    try {
      return await baseFetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(timeoutMs) });
    } finally {
      release();
    }
  }

  function toResponse(c: CachedResponse): Response {
    return new Response(c.body, { status: c.status, statusText: c.statusText, headers: c.headers });
  }

  return async function rpcFetch(input, init) {
    const name = cacheableRpcName(input, init);
    // El body es JSON armado con orden de claves determinista (filtersToJsonb).
    const body = typeof init?.body === "string" ? init.body : null;
    if (!name || body === null || init?.signal) return network(input, init);

    const key = `${name}\u0000${body}`;

    if (ttlMs > 0) {
      const hit = cache.get(key);
      if (hit) {
        if (hit.expiresAt > now()) return toResponse(hit.value);
        cache.delete(key);
      }
    }

    let pending = inflight.get(key);
    if (!pending) {
      pending = (async () => {
        const res = await network(input, init);
        const value: CachedResponse = {
          status: res.status,
          statusText: res.statusText,
          headers: [...res.headers.entries()],
          body: await res.text(),
        };
        if (res.status === 200 && ttlMs > 0) {
          if (cache.size >= maxEntries) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined) cache.delete(oldest);
          }
          cache.set(key, { value, expiresAt: now() + ttlMs });
        }
        return value;
      })().finally(() => inflight.delete(key));
      inflight.set(key, pending);
    }
    return toResponse(await pending);
  };
}
