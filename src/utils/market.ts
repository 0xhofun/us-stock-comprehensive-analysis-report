import type { HistoricalPricePoint } from '../data/types.js';

export function calculateBeta(
  assetPoints: HistoricalPricePoint[],
  benchmarkPoints: HistoricalPricePoint[]
): number {
  const assetMap = toReturnMap(assetPoints);
  const benchMap = toReturnMap(benchmarkPoints);

  const paired: Array<[number, number]> = [];
  for (const [date, assetRet] of assetMap.entries()) {
    const benchRet = benchMap.get(date);
    if (benchRet === undefined) continue;
    paired.push([assetRet, benchRet]);
  }

  if (paired.length < 30) return 1.0;

  const assetReturns = paired.map(p => p[0]);
  const benchmarkReturns = paired.map(p => p[1]);
  const covariance = cov(assetReturns, benchmarkReturns);
  const benchmarkVariance = variance(benchmarkReturns);
  if (!Number.isFinite(covariance) || !Number.isFinite(benchmarkVariance) || benchmarkVariance <= 0) {
    return 1.0;
  }
  return covariance / benchmarkVariance;
}

function toReturnMap(points: HistoricalPricePoint[]): Map<string, number> {
  const sorted = [...points].sort((a, b) => a.date.localeCompare(b.date));
  const map = new Map<string, number>();
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1].close;
    const curr = sorted[i].close;
    if (prev <= 0 || !Number.isFinite(curr)) continue;
    const ret = (curr / prev) - 1;
    map.set(sorted[i].date, ret);
  }
  return map;
}

function variance(values: number[]): number {
  if (!values.length) return 0;
  const m = mean(values);
  return mean(values.map(v => (v - m) ** 2));
}

function cov(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  const am = mean(a);
  const bm = mean(b);
  const total = a.reduce((sum, value, idx) => sum + ((value - am) * (b[idx] - bm)), 0);
  return total / a.length;
}

function mean(values: number[]): number {
  if (!values.length) return 0;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

