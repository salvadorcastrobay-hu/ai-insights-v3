/**
 * Precalienta al arrancar el servidor las RPC de las páginas con filtros por
 * defecto (el caso más común), así la primera visita después de un deploy o
 * restart no espera 10–30 s. Corre en segundo plano, de a una página por vez,
 * y nunca tira excepción. Se apaga con RPC_WARMUP=0.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.RPC_WARMUP === "0") return;
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return;

  setTimeout(() => {
    void warmDefaultPages();
  }, 5_000);
}

async function warmDefaultPages() {
  const started = Date.now();
  try {
    const [{ parseFiltersFromSearchParams }, { buildOverviewData }, { buildRegionalGtmDataRpc }, { buildCompetitiveIntelligenceDataRpc }] =
      await Promise.all([
        import("@/lib/data/search-params-filters"),
        import("@/lib/data/overview-data"),
        import("@/lib/data/regional-gtm-data"),
        import("@/lib/data/competitive-intelligence-data"),
      ]);
    const base = parseFiltersFromSearchParams({});
    const steps: Array<[string, () => Promise<unknown>]> = [
      ["overview", () => buildOverviewData({ ...base, validated: true })],
      ["regional-gtm", () => buildRegionalGtmDataRpc(base)],
      ["competitive-intelligence", () => buildCompetitiveIntelligenceDataRpc(base)],
    ];
    for (const [name, run] of steps) {
      const t = Date.now();
      try {
        await run();
        console.info(`[warmup] ${name} ok en ${Date.now() - t} ms`);
      } catch (err) {
        console.warn(`[warmup] ${name} falló:`, err instanceof Error ? err.message : err);
      }
    }
    console.info(`[warmup] listo en ${Date.now() - started} ms`);
  } catch (err) {
    console.warn("[warmup] abortado:", err instanceof Error ? err.message : err);
  }
}
