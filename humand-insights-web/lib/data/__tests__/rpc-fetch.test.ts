import assert from "node:assert/strict";
import { test } from "node:test";

import { cacheableRpcName, createRpcFetch } from "../rpc-fetch";

const URL_RPC = "https://x.supabase.co/rest/v1/rpc/rpc_sample_stats";
const post = (body: string) => ({ method: "POST", body });

function fakeFetch(opts: { delayMs?: number; status?: number } = {}) {
  const state = { calls: 0, active: 0, peak: 0 };
  const fn = async () => {
    state.calls++;
    state.active++;
    state.peak = Math.max(state.peak, state.active);
    await new Promise((r) => setTimeout(r, opts.delayMs ?? 5));
    state.active--;
    return new Response(JSON.stringify({ n: state.calls }), {
      status: opts.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fn, state };
}

test("cacheableRpcName: solo POST a RPC de lectura", () => {
  assert.equal(cacheableRpcName(URL_RPC, post("{}")), "rpc_sample_stats");
  assert.equal(cacheableRpcName("https://x/rest/v1/rpc/get_kpis", post("{}")), "get_kpis");
  assert.equal(cacheableRpcName("https://x/rest/v1/rpc/refresh_insights_mv", post("{}")), null);
  assert.equal(cacheableRpcName("https://x/rest/v1/rpc/otra_funcion", post("{}")), null);
  assert.equal(cacheableRpcName("https://x/rest/v1/tabla", post("{}")), null);
  assert.equal(cacheableRpcName(URL_RPC, { method: "GET" }), null);
});

test("la segunda llamada idéntica sale de la caché", async () => {
  const { fn, state } = fakeFetch();
  const f = createRpcFetch({ baseFetch: fn });
  const a = await (await f(URL_RPC, post('{"f":1}'))).json();
  const b = await (await f(URL_RPC, post('{"f":1}'))).json();
  assert.deepEqual(a, b);
  assert.equal(state.calls, 1);
});

test("argumentos distintos no comparten caché", async () => {
  const { fn, state } = fakeFetch();
  const f = createRpcFetch({ baseFetch: fn });
  await f(URL_RPC, post('{"f":1}'));
  await f(URL_RPC, post('{"f":2}'));
  assert.equal(state.calls, 2);
});

test("llamadas idénticas en vuelo comparten una sola ida", async () => {
  const { fn, state } = fakeFetch({ delayMs: 30 });
  const f = createRpcFetch({ baseFetch: fn, ttlMs: 0 });
  const rs = await Promise.all(Array.from({ length: 6 }, () => f(URL_RPC, post("{}"))));
  assert.equal(state.calls, 1);
  assert.equal((await rs[5].json()).n, 1);
});

test("el TTL vence y vuelve a consultar", async () => {
  const { fn, state } = fakeFetch();
  let t = 1000;
  const f = createRpcFetch({ baseFetch: fn, ttlMs: 100, now: () => t });
  await f(URL_RPC, post("{}"));
  t += 50;
  await f(URL_RPC, post("{}"));
  assert.equal(state.calls, 1);
  t += 100;
  await f(URL_RPC, post("{}"));
  assert.equal(state.calls, 2);
});

test("no cachea respuestas de error", async () => {
  const { fn, state } = fakeFetch({ status: 500 });
  const f = createRpcFetch({ baseFetch: fn });
  assert.equal((await f(URL_RPC, post("{}"))).status, 500);
  assert.equal((await f(URL_RPC, post("{}"))).status, 500);
  assert.equal(state.calls, 2);
});

test("no cachea cuando la llamada falla y se recupera después", async () => {
  let calls = 0;
  const f = createRpcFetch({
    baseFetch: async () => {
      calls++;
      if (calls === 1) throw new Error("fetch failed");
      return new Response("[]", { status: 200 });
    },
  });
  await assert.rejects(() => f(URL_RPC, post("{}")), /fetch failed/);
  assert.equal((await f(URL_RPC, post("{}"))).status, 200);
  assert.equal(calls, 2);
});

test("respeta el máximo de concurrencia", async () => {
  const { fn, state } = fakeFetch({ delayMs: 10 });
  const f = createRpcFetch({ baseFetch: fn, maxConcurrent: 3, ttlMs: 0 });
  await Promise.all(Array.from({ length: 20 }, (_, i) => f(URL_RPC, post(`{"i":${i}}`))));
  assert.equal(state.calls, 20);
  assert.ok(state.peak <= 3, `pico ${state.peak}`);
});

test("desaloja la entrada más vieja al llegar al máximo", async () => {
  const { fn, state } = fakeFetch();
  const f = createRpcFetch({ baseFetch: fn, maxEntries: 2 });
  await f(URL_RPC, post('{"i":1}'));
  await f(URL_RPC, post('{"i":2}'));
  await f(URL_RPC, post('{"i":3}')); // desaloja i=1
  await f(URL_RPC, post('{"i":2}'));
  assert.equal(state.calls, 3);
  await f(URL_RPC, post('{"i":1}'));
  assert.equal(state.calls, 4);
});

test("las requests que no son RPC pasan directo sin caché", async () => {
  const { fn, state } = fakeFetch();
  const f = createRpcFetch({ baseFetch: fn });
  await f("https://x/rest/v1/tabla", post("{}"));
  await f("https://x/rest/v1/tabla", post("{}"));
  assert.equal(state.calls, 2);
});

test("SWR: vencida dentro de la ventana se sirve al instante y se refresca atrás", async () => {
  const { fn, state } = fakeFetch({ delayMs: 20 });
  let t = 1000;
  const f = createRpcFetch({ baseFetch: fn, ttlMs: 100, staleMs: 1000, now: () => t });
  assert.equal((await (await f(URL_RPC, post("{}"))).json()).n, 1);
  t += 200; // vencida pero dentro de la ventana
  const t0 = Date.now();
  const stale = await (await f(URL_RPC, post("{}"))).json();
  assert.equal(stale.n, 1, "devuelve el valor viejo");
  assert.ok(Date.now() - t0 < 15, "sin esperar a la base");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(state.calls, 2, "refrescó en segundo plano");
  assert.equal((await (await f(URL_RPC, post("{}"))).json()).n, 2, "ahora sirve el valor nuevo");
});

test("SWR: fuera de la ventana espera el dato fresco", async () => {
  const { fn } = fakeFetch();
  let t = 1000;
  const f = createRpcFetch({ baseFetch: fn, ttlMs: 100, staleMs: 100, now: () => t });
  await f(URL_RPC, post("{}"));
  t += 500;
  assert.equal((await (await f(URL_RPC, post("{}"))).json()).n, 2);
});

test("SWR: si el refresco falla, sigue sirviendo lo vencido y no lanza", async () => {
  let calls = 0;
  let t = 1000;
  const f = createRpcFetch({
    ttlMs: 100,
    staleMs: 1000,
    now: () => t,
    baseFetch: async () => {
      calls++;
      if (calls > 1) throw new Error("fetch failed");
      return new Response('{"ok":1}', { status: 200 });
    },
  });
  await f(URL_RPC, post("{}"));
  t += 200;
  assert.deepEqual(await (await f(URL_RPC, post("{}"))).json(), { ok: 1 });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(await (await f(URL_RPC, post("{}"))).json(), { ok: 1 });
});
