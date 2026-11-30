/**
 * Benchmark de los caminos de datos del dashboard contra la base real (solo
 * lectura). Mide tiempo por camino y devuelve un resumen para comparar
 * antes/después de optimizar.
 *
 *   railway run -s ai-insights-v3 -- npx tsx scripts/bench-pages.ts [camino ...]
 *
 * Caminos: loadInsights, overview, regional, exec-rpc, competitive-rpc
 */
import { EMPTY_FILTERS } from "@/lib/data/filters";
import { buildOverviewData } from "@/lib/data/overview-data";
import { buildRegionalGtmDataRpc } from "@/lib/data/regional-gtm-data";
import { buildExecutiveSummaryDataRpc } from "@/lib/data/executive-summary-data";
import { buildCompetitiveIntelligenceDataRpc } from "@/lib/data/competitive-intelligence-data";
import { loadInsights, loadTotalTranscriptsCount } from "@/lib/supabase/queries";

const PV = process.env.NEXT_PUBLIC_PROMPT_VERSION ?? "v3.2";

const PATHS: Record<string, () => Promise<unknown>> = {
  loadInsights: async () => (await loadInsights(PV)).length,
  overview: () => buildOverviewData(EMPTY_FILTERS),
  regional: () => buildRegionalGtmDataRpc(EMPTY_FILTERS),
  "exec-rpc": async () => buildExecutiveSummaryDataRpc(EMPTY_FILTERS, await loadTotalTranscriptsCount()),
  "competitive-rpc": () => buildCompetitiveIntelligenceDataRpc(EMPTY_FILTERS),
};

async function main() {
  const wanted = process.argv.slice(2);
  const names = wanted.length ? wanted : Object.keys(PATHS);
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...a: unknown[]) => {
    warnings.push(a.map(String).join(" ").slice(0, 120));
  };
  for (const name of names) {
    const fn = PATHS[name];
    if (!fn) {
      console.log(name, "→ desconocido");
      continue;
    }
    const runs: { ms: number; json: string; warn: number }[] = [];
    let failed: string | null = null;
    for (let i = 0; i < 2; i++) {
      warnings.length = 0;
      const t = Date.now();
      try {
        const out = await fn();
        runs.push({ ms: Date.now() - t, json: JSON.stringify(out) ?? "", warn: warnings.length });
      } catch (e) {
        failed = (e as Error).message.slice(0, 120);
        break;
      }
    }
    if (failed) {
      console.log(`${name.padEnd(16)} ERROR ${failed}`);
      continue;
    }
    const [cold, warm] = runs;
    const same = cold.json === warm.json ? "IGUAL" : "DISTINTO";
    const x = warm.ms > 0 ? Math.round(cold.ms / warm.ms) : cold.ms;
    console.log(
      `${name.padEnd(16)} frío ${String(cold.ms).padStart(6)} ms | caché ${String(warm.ms).padStart(5)} ms | x${x} | ${same} | payload=${cold.json.length}B | warns=${cold.warn}/${warm.warn}`,
    );
  }
  console.warn = origWarn;
  process.exit(0);
}

void main();
