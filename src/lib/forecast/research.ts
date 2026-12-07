// Institutional-style research layer for /forecast. Every number here is computed from
// real price history passed in; anything that cannot be computed is returned as null.
import { runShortTermForecast, type EngineResult, type OHLCV } from "./engine12";
import type { EnsembleResult } from "./ensemble";
import type { Catalyst } from "./catalysts";

const TD = 252;
const logRets = (c: number[]) => c.slice(1).map((v, i) => Math.log(v / c[i]));
const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / Math.max(1, a.length);
const sd = (a: number[]) => { const m = mean(a); return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / Math.max(1, a.length - 1)); };
const smaN = (c: number[], n: number) => c.length >= n ? mean(c.slice(-n)) : null;

export interface SplitEvent { date: string; ratio: string }
export interface DataQuality { adjusted: boolean; splitsInWindow: SplitEvent[]; unexplainedGaps: string[] }
/** Yahoo daily OHLC is split/bonus-adjusted; we additionally flag any >35% one-day move that no split explains. */
export function dataQuality(bars: OHLCV[], splits: SplitEvent[]): DataQuality {
  const first = bars[0]?.date ?? "";
  const inWin = splits.filter((s) => s.date >= first);
  const gaps: string[] = [];
  for (let i = 1; i < bars.length; i++) {
    const r = bars[i].close / bars[i - 1].close - 1;
    if (Math.abs(r) > 0.35 && !inWin.some((s) => s.date === bars[i].date)) gaps.push(bars[i].date);
  }
  return { adjusted: true, splitsInWindow: inWin, unexplainedGaps: gaps };
}

export interface RiskStats { vol30: number | null; vol90: number | null; vol252: number | null; beta: number | null; correlation: number | null; benchmark: string; sma20: number | null; sma50: number | null; sma200: number | null; high52: number | null; low52: number | null; pos52: number | null; trend: string }
export function annualVol(bars: OHLCV[], n: number) { const r = logRets(bars.map((b) => b.close)).slice(-n); return r.length >= n * 0.9 ? sd(r) * Math.sqrt(TD) * 100 : null; }
export function riskStats(bars: OHLCV[], bench: OHLCV[] | null, benchmark: string): RiskStats {
  const c = bars.map((b) => b.close);
  let beta: number | null = null, correlation: number | null = null;
  if (bench && bench.length > 60) {
    const bm = new Map(bench.map((b) => [b.date, b.close]));
    const pairs: Array<[number, number]> = [];
    const recent = bars.slice(-(TD + 1));
    for (let i = 1; i < recent.length; i++) {
      const a0 = bm.get(recent[i - 1].date), a1 = bm.get(recent[i].date);
      if (a0 && a1) pairs.push([Math.log(recent[i].close / recent[i - 1].close), Math.log(a1 / a0)]);
    }
    if (pairs.length >= 120) {
      const x = pairs.map((p) => p[1]), y = pairs.map((p) => p[0]); const mx = mean(x), my = mean(y);
      const cov = pairs.reduce((s, [yy, xx]) => s + (xx - mx) * (yy - my), 0) / (pairs.length - 1);
      beta = cov / sd(x) ** 2; correlation = cov / (sd(x) * sd(y));
    }
  }
  const last = c.at(-1) ?? 0; const yr = c.slice(-TD);
  const high52 = yr.length ? Math.max(...yr) : null, low52 = yr.length ? Math.min(...yr) : null;
  const sma20 = smaN(c, 20), sma50 = smaN(c, 50), sma200 = smaN(c, 200);
  const trend = sma50 == null || sma200 == null ? "Insufficient history for 200-day trend" : last > sma50 && sma50 > sma200 ? "Uptrend: price > 50-DMA > 200-DMA" : last < sma50 && sma50 < sma200 ? "Downtrend: price < 50-DMA < 200-DMA" : "Mixed: moving averages not aligned";
  return { vol30: annualVol(bars, 30), vol90: annualVol(bars, 90), vol252: annualVol(bars, TD), beta, correlation, benchmark, sma20, sma50, sma200, high52, low52, pos52: high52 != null && low52 != null && high52 > low52 ? (last - low52) / (high52 - low52) * 100 : null, trend };
}

export function benchmarkFor(sector: string | undefined, kind: string): { symbol: string; label: string } {
  const s = (sector ?? "").toLowerCase();
  if (kind === "index") return { symbol: "^NSEI", label: "Nifty 50" };
  if (/bank|financ/.test(s)) return { symbol: "^NSEBANK", label: "Nifty Bank" };
  if (/information technology|\bit\b|software/.test(s)) return { symbol: "^CNXIT", label: "Nifty IT" };
  return { symbol: "^NSEI", label: "Nifty 50" };
}

// ── Long-term scenario Monte Carlo (GBM per scenario) ──
export interface LtScenario { key: "bull" | "base" | "bear"; drift: number; vol: number; assumption: string; points: Array<{ year: number; p16: number; p50: number; p84: number }> }
function rng(seed: number) { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return ((s >>> 0) % 1e9) / 1e9; }; }
const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(Math.max(1e-12, r()))) * Math.cos(2 * Math.PI * r());
export function longTermScenarios(bars: OHLCV[], years = [1, 3, 5, 10, 15], paths = 500): { scenarios: LtScenario[]; reason?: string } {
  if (bars.length < TD * 3) return { scenarios: [], reason: `Needs at least 3 years of daily history (have ${(bars.length / TD).toFixed(1)}y).` };
  const c = bars.map((b) => b.close); const yrs = (c.length - 1) / TD;
  const cagr = Math.pow((c.at(-1) as number) / c[0], 1 / yrs) - 1;
  const vol = (annualVol(bars, TD) ?? 0) / 100;
  const rolling: number[] = []; for (let i = TD; i < c.length; i += 21) rolling.push(c[i] / c[i - TD] - 1);
  const spread = Math.min(0.12, sd(rolling) * 0.5);
  const defs: Array<Omit<LtScenario, "points">> = [
    { key: "bull", drift: cagr + spread, vol, assumption: `Trailing ${yrs.toFixed(1)}y CAGR + ½σ of its own rolling 1-year returns (+${(spread * 100).toFixed(1)} pp), same 252-day volatility.` },
    { key: "base", drift: cagr, vol, assumption: `Trailing ${yrs.toFixed(1)}y CAGR (${(cagr * 100).toFixed(1)}%) with its own 252-day volatility (${(vol * 100).toFixed(1)}%).` },
    { key: "bear", drift: cagr - spread, vol: vol + 0.05, assumption: `Trailing CAGR − ½σ of rolling 1-year returns (−${(spread * 100).toFixed(1)} pp) and volatility bumped +5 pp.` },
  ];
  const start = c.at(-1) as number;
  const scenarios = defs.map((d, di) => {
    const r = rng(9973 * (di + 1) + Math.round(start));
    const mu = Math.log(1 + d.drift); // continuous drift so the median compounds at the stated CAGR
    const finals: number[][] = years.map(() => []);
    for (let p = 0; p < paths; p++) { let x = 0, y = 0; for (let yi = 0; yi < years.length; yi++) { const steps = years[yi] - y; x += mu * steps + d.vol * Math.sqrt(steps) * gauss(r); y = years[yi]; finals[yi].push(start * Math.exp(x)); } }
    const q = (a: number[], k: number) => { const s = [...a].sort((m, n) => m - n); return s[Math.floor(k * (s.length - 1))]; };
    return { ...d, points: years.map((year, i) => ({ year, p16: q(finals[i], 0.16), p50: q(finals[i], 0.5), p84: q(finals[i], 0.84) })) };
  });
  return { scenarios };
}

// ── Walk-forward validation (expanding window) ──
export interface WalkForward { origins: number; hitRate: number | null; avgErrorPct: number | null; reason?: string }
export function walkForward(bars: OHLCV[], step = 21, origins = 12): WalkForward {
  const need = 200 + step * origins; if (bars.length < need) return { origins: 0, hitRate: null, avgErrorPct: null, reason: `Needs ${need} sessions for ${origins} expanding-window origins.` };
  let hits = 0, err = 0, n = 0;
  for (let k = origins; k >= 1; k--) {
    const end = bars.length - k * step; const train = bars.slice(0, end); const actual = bars[end + step - 1]?.close; if (!actual) continue;
    const r = runShortTermForecast(train, "1M"); const start = train.at(-1)?.close ?? 0;
    const dirP = Math.sign(r.targetPrice - start), dirA = Math.sign(actual - start);
    if (dirP === dirA) hits++; err += Math.abs(r.targetPrice - actual) / actual * 100; n++;
  }
  return { origins: n, hitRate: n ? hits / n * 100 : null, avgErrorPct: n ? err / n : null };
}

// ── Drift monitor ──
export interface Drift { flagged: boolean; recentVol: number | null; trainingVol: number | null; recentMean: number | null; trainingMean: number | null; message: string }
export function driftMonitor(bars: OHLCV[]): Drift {
  const r = logRets(bars.map((b) => b.close)); if (r.length < 300) return { flagged: false, recentVol: null, trainingVol: null, recentMean: null, trainingMean: null, message: "Not enough history to test for distribution drift." };
  const rec = r.slice(-60), tr = r.slice(-560, -60);
  const rv = sd(rec) * Math.sqrt(TD) * 100, tv = sd(tr) * Math.sqrt(TD) * 100; const rm = mean(rec) * TD * 100, tm = mean(tr) * TD * 100;
  const z = Math.abs(mean(rec) - mean(tr)) / (sd(tr) / Math.sqrt(rec.length));
  const flagged = rv > tv * 1.5 || rv < tv * 0.5 || z > 2.5;
  return { flagged, recentVol: rv, trainingVol: tv, recentMean: rm, trainingMean: tm, message: flagged ? "Models may be less reliable right now — recent price behaviour differs from the training period." : "Recent 60-session returns are consistent with the prior ~2-year training window." };
}

// ── Macro / sector levers (qualitative only; no rate or inflation figures are invented) ──
export function sectorMacroLever(sector: string | undefined, name: string): string | null {
  const s = `${sector ?? ""} ${name}`.toLowerCase();
  if (/bank|financ|nbfc|insur/.test(s)) return "Credit growth, deposit costs and NIM trends are the key macro levers.";
  if (/information technology|software|\bit\b|tech/.test(s)) return "US/European tech spending and INR/USD are the key macro levers.";
  if (/pharma|health/.test(s)) return "US generic pricing, USFDA actions and INR/USD are the key macro levers.";
  if (/auto/.test(s)) return "Rural demand, fuel/commodity costs and interest rates on vehicle loans are the key levers.";
  if (/metal|steel|mining/.test(s)) return "Global commodity prices and China demand are the key macro levers.";
  if (/oil|gas|energy|power/.test(s)) return "Crude prices, regulated tariffs and government policy are the key levers.";
  if (/fmcg|consumer/.test(s)) return "Rural consumption, food inflation and input costs are the key levers.";
  if (/realty|construction|cement|infra/.test(s)) return "Interest rates, government capex and housing demand are the key levers.";
  if (/gold/.test(s)) return "Real interest rates, USD strength and INR/USD drive gold-linked NAVs.";
  return null;
}
export function fxSensitivity(sector: string | undefined, name: string): string | null {
  const s = `${sector ?? ""} ${name}`.toLowerCase();
  if (/nasdaq|s&p|us |hang seng|international|global|world|mon100|mafang/.test(s)) return "Holdings are foreign-currency denominated: INR depreciation adds to INR returns, appreciation subtracts. Not modelled in the price projection.";
  if (/information technology|software|\bit\b|pharma/.test(s)) return "Export-heavy revenue: a weaker INR typically supports margins, a stronger INR pressures them. Qualitative flag only — not modelled.";
  if (/oil|gas|refin/.test(s)) return "Import-linked costs: INR depreciation raises input costs. Qualitative flag only — not modelled.";
  return null;
}

// ── Invalidation + Quick Take ──
export function invalidationLevel(e: EnsembleResult, r: EngineResult, price: number): { level: number; side: "below" | "above" } {
  const end = e.fan.at(-1);
  if (r.signal.includes("SELL") || e.target < price * 0.99) return { level: Math.max(r.resistanceLevels.r2, end?.high68 ?? r.resistanceLevels.r2), side: "above" };
  return { level: Math.min(price * 0.995, Math.max(r.supportLevels.s2, end?.low68 ?? r.supportLevels.s2)), side: "below" };
}
export interface QuickTake { view: string; drivers: string[]; changeView: string }
export function buildQuickTake(a: { horizonLabel: string; e: EnsembleResult; r: EngineResult; price: number; risk: RiskStats; drift: Drift; catalysts: Catalyst[]; inval: { level: number; side: string }; valuationReason?: string; fmt: (n: number) => string }): QuickTake {
  const { e, r, price } = a; const up = (e.target / price - 1) * 100;
  const stance = e.signal.includes("BUY") ? "Buy bias" : e.signal.includes("SELL") ? "Sell bias" : up > 1 ? "Hold, with upside bias" : up < -1 ? "Hold, with downside bias" : "Hold";
  const view = `${a.horizonLabel} model view: ${stance} — ensemble target ${a.fmt(e.target)} (${up >= 0 ? "+" : ""}${up.toFixed(1)}%), bull/base/bear ${e.probabilities.bull}/${e.probabilities.base}/${e.probabilities.bear}.`;
  const drivers: string[] = [];
  const top = [...r.factors].filter((f) => f.enabled !== false && f.contribution != null).sort((x, y) => Math.abs(y.contribution ?? 0) - Math.abs(x.contribution ?? 0)).slice(0, 2);
  for (const f of top) drivers.push(`${f.label} (${f.signal}): ${f.detail}`);
  if (a.risk.beta != null && Math.abs(a.risk.beta - 1) > 0.25) drivers.push(`Beta ${a.risk.beta.toFixed(2)} vs ${a.risk.benchmark} — ${a.risk.beta > 1 ? "amplifies" : "dampens"} market moves.`);
  if (a.drift.flagged) drivers.push("Recent volatility/returns diverge from the training window, widening uncertainty.");
  const cat = a.catalysts[0];
  const changeView = `A daily close ${a.inval.side} ${a.fmt(a.inval.level)} would invalidate the base case${cat ? `; the ${cat.type} on ${cat.date} is the next dated event that could flip the call` : ""}.`;
  return { view, drivers: drivers.slice(0, 3), changeView };
}
