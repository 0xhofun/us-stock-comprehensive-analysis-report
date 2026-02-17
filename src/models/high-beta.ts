import type { CompanyData, HistoricalPriceSeries } from '../data/types.js';

export interface HighBetaModelInputs {
  analysisDate?: string;
  horizonYears?: number;
  positionLimitPct?: number;
  maxDrawdownTolerancePct?: number;
  betaOverride?: number;
}

export interface HighBetaScenario {
  name: 'bull' | 'base' | 'bear';
  probability: number;
  revenueGrowth: number;
  fcfMargin: number;
  expectedCumulativeReturn: number;
  thesis: string;
}

export interface HighBetaRiskItem {
  dimension: string;
  level: 'low' | 'medium' | 'high';
  evidence: string;
}

export interface HighBetaChecklistItem {
  question: string;
  passed: boolean;
  reason: string;
}

export interface HighBetaAnalysis {
  symbol: string;
  companyName: string;
  analysisDate: string;
  price: number;
  beta: number;
  distanceFrom52WeekHigh: number;
  distanceFrom52WeekLow: number;
  momentum1M: number;
  momentum3M: number;
  realizedVol30D: number;
  realizedVol90D: number;
  maxDrawdown1Y: number;
  ocf: number;
  capex: number;
  fcf: number;
  fcfMargin: number;
  netDebt: number;
  netDebtToOCF: number;
  cashRunwayYears: number;
  qualityFlag: 'reported' | 'estimated' | 'fallback';
  setupScore: number;
  suggestedMaxPositionPct: number;
  scenarios: HighBetaScenario[];
  risks: HighBetaRiskItem[];
  checklist: HighBetaChecklistItem[];
  entryPlan: {
    tranche1Price: number;
    tranche2Price: number;
    tranche3Price: number;
    stopLossPrice: number;
  };
  monitorCalendar: string[];
  bottomLine: string;
}

export class HighBetaModel {
  private data: CompanyData;
  private history: HistoricalPriceSeries;
  private inputs: Required<HighBetaModelInputs>;

  constructor(data: CompanyData, history: HistoricalPriceSeries, inputs: HighBetaModelInputs = {}) {
    this.data = data;
    this.history = history;
    this.inputs = {
      analysisDate: inputs.analysisDate || new Date().toISOString().split('T')[0],
      horizonYears: inputs.horizonYears || 3,
      positionLimitPct: inputs.positionLimitPct || 0.12,
      maxDrawdownTolerancePct: inputs.maxDrawdownTolerancePct || 0.30,
      betaOverride: inputs.betaOverride || 0,
      ...inputs,
    };
  }

  analyze(): HighBetaAnalysis {
    const profile = this.data.profile;
    const price = this.data.stockPrice.current;
    const beta = this.inputs.betaOverride > 0 ? this.inputs.betaOverride : (profile.beta || 1.0);
    const qualityFlag = this.data.dataQuality || 'fallback';

    const closeSeries = this.history.points.map(p => p.close).filter(v => Number.isFinite(v) && v > 0);
    const returnSeries = toReturns(closeSeries);
    const momentum1M = trailingReturn(closeSeries, 21);
    const momentum3M = trailingReturn(closeSeries, 63);
    const realizedVol30D = annualizedVol(returnSeries.slice(-30));
    const realizedVol90D = annualizedVol(returnSeries.slice(-90));
    const maxDrawdown1Y = maxDrawdown(closeSeries);

    const distanceFrom52WeekHigh = safeRatio(price - this.data.stockPrice.fiftyTwoWeekHigh, this.data.stockPrice.fiftyTwoWeekHigh);
    const distanceFrom52WeekLow = safeRatio(price - this.data.stockPrice.fiftyTwoWeekLow, this.data.stockPrice.fiftyTwoWeekLow);

    const latestIncome = this.data.incomeStatements[this.data.incomeStatements.length - 1];
    const latestCashflow = this.data.cashFlowStatements[this.data.cashFlowStatements.length - 1];
    const latestBalance = this.data.balanceSheets[this.data.balanceSheets.length - 1];

    const ocf = latestCashflow?.operatingCashFlow || 0;
    const capex = Math.abs(latestCashflow?.capitalExpenditure || 0);
    const fcf = latestCashflow?.freeCashFlow || (ocf - capex);
    const revenue = latestIncome?.revenue || 0;
    const fcfMargin = safeRatio(fcf, revenue);

    const debt = latestBalance?.totalDebt || 0;
    const cash = latestBalance?.cashAndEquivalents || 0;
    const netDebt = Math.max(debt - cash, 0);
    const netDebtToOCF = safeRatio(netDebt, Math.max(ocf, 1));
    const cashRunwayYears = fcf < 0 ? safeRatio(cash, Math.abs(fcf)) : 9.9;

    const scenarios = this.buildScenarios();
    const risks = this.buildRiskMatrix({
      beta,
      qualityFlag,
      fcf,
      netDebtToOCF,
      realizedVol90D,
      maxDrawdown1Y,
      momentum3M,
    });
    const setupScore = this.calculateSetupScore({
      beta,
      realizedVol90D,
      maxDrawdown1Y,
      momentum3M,
      fcfMargin,
      netDebtToOCF,
      qualityFlag,
    });
    const suggestedMaxPositionPct = round(
      Math.min(this.inputs.positionLimitPct, this.inputs.positionLimitPct * (setupScore / 100)),
      4
    );

    const checklist = this.buildChecklist({
      beta,
      fcf,
      netDebtToOCF,
      realizedVol90D,
      maxDrawdown1Y,
      qualityFlag,
      suggestedMaxPositionPct,
    });

    const entryPlan = {
      tranche1Price: round(price, 2),
      tranche2Price: round(price * 0.9, 2),
      tranche3Price: round(price * 0.8, 2),
      stopLossPrice: round(price * (1 - this.inputs.maxDrawdownTolerancePct), 2),
    };

    const monitorCalendar = [
      '下次财报: 跟踪 earnings release + 指引更新',
      '每周检查: 3M 动量与 90D 实现波动率',
      '每月检查: FCF/债务/评级变化（如有新披露）',
      '触发器: 单日大跌 >12% 或 1个月回撤 >25% 时复盘仓位',
    ];

    const bottomLine = buildBottomLine({
      setupScore,
      qualityFlag,
      scenarios,
      suggestedMaxPositionPct,
      maxDrawdownTolerancePct: this.inputs.maxDrawdownTolerancePct,
    });

    return {
      symbol: profile.symbol,
      companyName: profile.name,
      analysisDate: this.inputs.analysisDate,
      price,
      beta,
      distanceFrom52WeekHigh,
      distanceFrom52WeekLow,
      momentum1M,
      momentum3M,
      realizedVol30D,
      realizedVol90D,
      maxDrawdown1Y,
      ocf,
      capex,
      fcf,
      fcfMargin,
      netDebt,
      netDebtToOCF,
      cashRunwayYears,
      qualityFlag,
      setupScore,
      suggestedMaxPositionPct,
      scenarios,
      risks,
      checklist,
      entryPlan,
      monitorCalendar,
      bottomLine,
    };
  }

  private buildScenarios(): HighBetaScenario[] {
    const history = this.data.incomeStatements;
    const first = history[0]?.revenue || 0;
    const last = history[history.length - 1]?.revenue || 0;
    const revenueCagr = estimateCagr(first, last, Math.max(history.length - 1, 1));

    const ocfMargins = history.map((income, idx) => {
      const cf = this.data.cashFlowStatements[idx];
      return cf ? safeRatio(cf.operatingCashFlow, income.revenue || 1) : 0;
    });
    const capexRatios = history.map((income, idx) => {
      const cf = this.data.cashFlowStatements[idx];
      return cf ? safeRatio(Math.abs(cf.capitalExpenditure), income.revenue || 1) : 0;
    });
    const ocfMargin = average(ocfMargins);
    const capexRatio = average(capexRatios);
    const baseFcfMargin = ocfMargin - capexRatio;

    const bullGrowth = clamp(revenueCagr + 0.12, -0.1, 0.7);
    const baseGrowth = clamp(revenueCagr, -0.15, 0.45);
    const bearGrowth = clamp(revenueCagr - 0.12, -0.35, 0.25);

    return [
      {
        name: 'bull',
        probability: 0.25,
        revenueGrowth: bullGrowth,
        fcfMargin: clamp(baseFcfMargin + 0.05, -0.4, 0.35),
        expectedCumulativeReturn: clamp((bullGrowth * this.inputs.horizonYears * 1.8) + 0.3, -0.6, 2.5),
        thesis: '高 beta 叙事延续，增长兑现且资本市场风险偏好上行',
      },
      {
        name: 'base',
        probability: 0.5,
        revenueGrowth: baseGrowth,
        fcfMargin: clamp(baseFcfMargin, -0.5, 0.3),
        expectedCumulativeReturn: clamp((baseGrowth * this.inputs.horizonYears * 1.2), -0.7, 1.6),
        thesis: '增长与估值波动并存，靠业绩而非纯估值扩张驱动',
      },
      {
        name: 'bear',
        probability: 0.25,
        revenueGrowth: bearGrowth,
        fcfMargin: clamp(baseFcfMargin - 0.06, -0.6, 0.25),
        expectedCumulativeReturn: clamp((bearGrowth * this.inputs.horizonYears * 1.4) - 0.2, -0.9, 0.8),
        thesis: '风险偏好回落 + 融资压力上升，估值与盈利预期双杀',
      },
    ];
  }

  private buildRiskMatrix(input: {
    beta: number;
    qualityFlag: 'reported' | 'estimated' | 'fallback';
    fcf: number;
    netDebtToOCF: number;
    realizedVol90D: number;
    maxDrawdown1Y: number;
    momentum3M: number;
  }): HighBetaRiskItem[] {
    const volatilityRisk = input.realizedVol90D > 0.7 ? 'high' : input.realizedVol90D > 0.45 ? 'medium' : 'low';
    const financingRisk = (input.fcf < 0 && input.netDebtToOCF > 4.5) ? 'high' : (input.fcf < 0 || input.netDebtToOCF > 3) ? 'medium' : 'low';
    const trendRisk = (input.maxDrawdown1Y > 0.6 || input.momentum3M < -0.3) ? 'high' : (input.maxDrawdown1Y > 0.4 || input.momentum3M < -0.15) ? 'medium' : 'low';
    const dataRisk = input.qualityFlag === 'reported' ? 'low' : input.qualityFlag === 'estimated' ? 'medium' : 'high';
    const betaRisk = input.beta >= 2.0 ? 'high' : input.beta >= 1.4 ? 'medium' : 'low';

    return [
      { dimension: '波动风险', level: volatilityRisk, evidence: `90D 实现波动率 ${pct(input.realizedVol90D)}` },
      { dimension: '融资风险', level: financingRisk, evidence: `FCF ${input.fcf >= 0 ? '为正' : '为负'} / NetDebt-OCF ${round(input.netDebtToOCF, 2)}x` },
      { dimension: '趋势回撤风险', level: trendRisk, evidence: `1Y 最大回撤 ${pct(input.maxDrawdown1Y)} / 3M 动量 ${pct(input.momentum3M)}` },
      { dimension: '高Beta放大效应', level: betaRisk, evidence: `Beta ${round(input.beta, 2)}，市场波动时弹性更高` },
      { dimension: '数据可信度风险', level: dataRisk, evidence: `财务数据质量标记: ${input.qualityFlag}` },
    ];
  }

  private buildChecklist(input: {
    beta: number;
    fcf: number;
    netDebtToOCF: number;
    realizedVol90D: number;
    maxDrawdown1Y: number;
    qualityFlag: 'reported' | 'estimated' | 'fallback';
    suggestedMaxPositionPct: number;
  }): HighBetaChecklistItem[] {
    return [
      {
        question: '你是否能接受高Beta带来的高波动（含短期大幅回撤）？',
        passed: input.beta >= 1.4,
        reason: `当前 Beta=${round(input.beta, 2)}，符合高 beta 特征`,
      },
      {
        question: '公司现金流是否支持持续投入而不显著恶化资产负债表？',
        passed: input.fcf > 0 || input.netDebtToOCF < 3.5,
        reason: `FCF ${input.fcf > 0 ? '为正' : '为负'}；NetDebt/OCF=${round(input.netDebtToOCF, 2)}x`,
      },
      {
        question: '当前波动是否在你的风险预算内？',
        passed: input.realizedVol90D <= 0.75,
        reason: `90D 实现波动率 ${pct(input.realizedVol90D)}`,
      },
      {
        question: '历史最大回撤是否超过你的心理阈值？',
        passed: input.maxDrawdown1Y <= this.inputs.maxDrawdownTolerancePct,
        reason: `1Y 最大回撤 ${pct(input.maxDrawdown1Y)} vs 阈值 ${pct(this.inputs.maxDrawdownTolerancePct)}`,
      },
      {
        question: '本次数据是否足够可靠可用于重仓决策？',
        passed: input.qualityFlag === 'reported',
        reason: `数据质量=${input.qualityFlag}`,
      },
      {
        question: '建议仓位上限是否符合你的组合纪律？',
        passed: input.suggestedMaxPositionPct <= this.inputs.positionLimitPct,
        reason: `建议上限 ${pct(input.suggestedMaxPositionPct)} / 纪律上限 ${pct(this.inputs.positionLimitPct)}`,
      },
    ];
  }

  private calculateSetupScore(input: {
    beta: number;
    realizedVol90D: number;
    maxDrawdown1Y: number;
    momentum3M: number;
    fcfMargin: number;
    netDebtToOCF: number;
    qualityFlag: 'reported' | 'estimated' | 'fallback';
  }): number {
    const betaBonus = input.beta >= 1.4 ? 12 : 2;
    const volPenalty = clamp((input.realizedVol90D - 0.45) * 50, 0, 25);
    const drawdownPenalty = clamp((input.maxDrawdown1Y - 0.35) * 45, 0, 20);
    const momentumBonus = clamp(input.momentum3M * 55, -12, 12);
    const fcfPenalty = input.fcfMargin < 0 ? clamp(Math.abs(input.fcfMargin) * 60, 0, 18) : 0;
    const leveragePenalty = clamp((input.netDebtToOCF - 2.5) * 6, 0, 18);
    const qualityPenalty = input.qualityFlag === 'reported' ? 0 : input.qualityFlag === 'estimated' ? 7 : 15;

    const score = 70 + betaBonus + momentumBonus - volPenalty - drawdownPenalty - fcfPenalty - leveragePenalty - qualityPenalty;
    return Math.round(clamp(score, 5, 95));
  }
}

function buildBottomLine(input: {
  setupScore: number;
  qualityFlag: 'reported' | 'estimated' | 'fallback';
  scenarios: HighBetaScenario[];
  suggestedMaxPositionPct: number;
  maxDrawdownTolerancePct: number;
}): string {
  const base = input.scenarios.find(s => s.name === 'base');
  const riskNote = input.qualityFlag === 'reported'
    ? '当前数据可信度较高。'
    : '当前分析含估算成分，建议在最新10-Q/10-K发布后复核。';
  return `综合打分 ${input.setupScore}/100，基础情景预计累计回报 ${pct(base?.expectedCumulativeReturn || 0)}。${riskNote} 建议仓位上限 ${pct(input.suggestedMaxPositionPct)}，并将单票最大可承受回撤控制在 ${pct(input.maxDrawdownTolerancePct)} 以内。`;
}

function toReturns(closes: number[]): number[] {
  const returns: number[] = [];
  for (let i = 1; i < closes.length; i += 1) {
    const prev = closes[i - 1];
    const curr = closes[i];
    if (prev > 0 && Number.isFinite(curr)) {
      returns.push((curr / prev) - 1);
    }
  }
  return returns;
}

function trailingReturn(closes: number[], lookbackDays: number): number {
  if (closes.length <= lookbackDays) return 0;
  const end = closes[closes.length - 1];
  const start = closes[closes.length - 1 - lookbackDays];
  if (start <= 0) return 0;
  return (end / start) - 1;
}

function annualizedVol(returns: number[]): number {
  if (!returns.length) return 0;
  const sigma = stdDev(returns);
  return sigma * Math.sqrt(252);
}

function maxDrawdown(closes: number[]): number {
  if (!closes.length) return 0;
  let peak = closes[0];
  let maxDd = 0;
  for (const close of closes) {
    if (close > peak) peak = close;
    const dd = (peak - close) / peak;
    if (dd > maxDd) maxDd = dd;
  }
  return maxDd;
}

function estimateCagr(start: number, end: number, years: number): number {
  if (start <= 0 || end <= 0 || years <= 0) return 0;
  return Math.pow(end / start, 1 / years) - 1;
}

function average(values: number[]): number {
  if (!values.length) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function stdDev(values: number[]): number {
  if (!values.length) return 0;
  const mean = average(values);
  const variance = average(values.map(value => Math.pow(value - mean, 2)));
  return Math.sqrt(variance);
}

function safeRatio(num: number, den: number): number {
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return 0;
  return num / den;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round(value: number, digits: number): number {
  const base = Math.pow(10, digits);
  return Math.round(value * base) / base;
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}
