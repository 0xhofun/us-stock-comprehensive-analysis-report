import { Command } from 'commander';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { yahooFinanceClient } from '../../data/yahoo-finance.js';
import { HighBetaModel } from '../../models/high-beta.js';
import { calculateBeta } from '../../utils/market.js';
import * as fmt from '../../utils/format.js';

function parsePercentInput(raw: string): number {
  const value = parseFloat(raw);
  if (Number.isNaN(value)) return 0;
  return value > 1 ? value / 100 : value;
}

function levelBadge(level: 'low' | 'medium' | 'high'): string {
  if (level === 'high') return '高';
  if (level === 'medium') return '中';
  return '低';
}

export const highBetaCommand = new Command('high-beta')
  .description('高Beta美股重仓决策分析（可输出 Markdown）')
  .argument('<symbol>', '股票代码 (如: NVDA)')
  .option('--horizon <years>', '分析持有期（年）', '3')
  .option('--position-limit <pct>', '单票仓位上限 (支持 0.12 或 12)', '0.12')
  .option('--max-drawdown <pct>', '单票可承受最大回撤 (支持 0.30 或 30)', '0.30')
  .option('--strict', '仅当财务数据为 reported 时输出结果')
  .option('--json', '输出 JSON 格式')
  .option('-o, --out <path>', '输出 Markdown 文件路径')
  .action(async (symbol: string, options: {
    horizon: string;
    positionLimit: string;
    maxDrawdown: string;
    strict?: boolean;
    json?: boolean;
    out?: string;
  }) => {
    try {
      const upperSymbol = symbol.toUpperCase();
      const data = await yahooFinanceClient.getCompanyData(upperSymbol);
      const history = await yahooFinanceClient.getHistoricalPrices(upperSymbol, '2024-01-01', '1d');
      const benchmark = await yahooFinanceClient.getHistoricalPrices('SPY', '2024-01-01', '1d');

      // 当 quote/profile 走兜底时，优先用历史行情重建当前价与52周区间，避免随机噪声。
      if (history.points.length > 30 && data.dataQuality !== 'reported') {
        const closes = history.points.map(p => p.close);
        const current = closes[closes.length - 1];
        const rolling = closes.slice(-252);
        data.stockPrice.current = current;
        data.stockPrice.fiftyTwoWeekHigh = Math.max(...rolling);
        data.stockPrice.fiftyTwoWeekLow = Math.min(...rolling);
      }
      const computedBeta = calculateBeta(history.points, benchmark.points);

      if (options.strict && data.dataQuality !== 'reported') {
        throw new Error(`strict 模式要求 reported 数据，当前为 ${data.dataQuality || 'fallback'}`);
      }

      const model = new HighBetaModel(data, history, {
        horizonYears: parseInt(options.horizon, 10),
        positionLimitPct: parsePercentInput(options.positionLimit),
        maxDrawdownTolerancePct: parsePercentInput(options.maxDrawdown),
        betaOverride: computedBeta,
      });
      const result = model.analyze();

      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }

      const markdown = [
        `# ${result.companyName} (${result.symbol}) 高Beta重仓决策分析`,
        '',
        `- 分析日期: ${result.analysisDate}`,
        `- 当前价格: ${fmt.formatPrice(result.price)}`,
        `- Beta: ${result.beta.toFixed(2)}`,
        `- 距52周高点: ${fmt.formatPercent(result.distanceFrom52WeekHigh)}`,
        `- 距52周低点: ${fmt.formatPercent(result.distanceFrom52WeekLow)}`,
        `- 数据质量: ${result.qualityFlag}`,
        '',
        '## 1) 市场行为与波动画像',
        '',
        `- 1M 动量: ${fmt.formatPercent(result.momentum1M)}`,
        `- 3M 动量: ${fmt.formatPercent(result.momentum3M)}`,
        `- 30D 实现波动率: ${fmt.formatPercent(result.realizedVol30D)}`,
        `- 90D 实现波动率: ${fmt.formatPercent(result.realizedVol90D)}`,
        `- 1Y 最大回撤: ${fmt.formatPercent(result.maxDrawdown1Y)}`,
        '',
        '## 2) 现金流与杠杆约束',
        '',
        `- OCF: ${fmt.formatCurrency(result.ocf)}`,
        `- Capex: ${fmt.formatCurrency(result.capex)}`,
        `- FCF: ${fmt.formatCurrency(result.fcf)}`,
        `- FCF Margin: ${fmt.formatPercent(result.fcfMargin)}`,
        `- Net Debt: ${fmt.formatCurrency(result.netDebt)}`,
        `- Net Debt / OCF: ${fmt.formatMultiple(result.netDebtToOCF)}`,
        `- Cash Runway (if FCF<0): ${result.cashRunwayYears.toFixed(2)} 年`,
        '',
        '## 3) 三情景推演',
        '',
        '| 情景 | 概率 | 收入增速 | FCF Margin | 累计回报预期 | 说明 |',
        '|---|---:|---:|---:|---:|---|',
        ...result.scenarios.map(s => `| ${s.name} | ${fmt.formatPercent(s.probability)} | ${fmt.formatPercent(s.revenueGrowth)} | ${fmt.formatPercent(s.fcfMargin)} | ${fmt.formatPercent(s.expectedCumulativeReturn)} | ${s.thesis} |`),
        '',
        '## 4) 风险矩阵',
        '',
        '| 维度 | 评级 | 证据 |',
        '|---|---|---|',
        ...result.risks.map(r => `| ${r.dimension} | ${levelBadge(r.level)} | ${r.evidence} |`),
        '',
        '## 5) 重仓前必答清单',
        '',
        ...result.checklist.map((item, idx) => `${idx + 1}. [${item.passed ? 'x' : ' '}] ${item.question}  (${item.reason})`),
        '',
        '## 6) 执行策略与仓位纪律',
        '',
        `- Setup Score: **${result.setupScore}/100**`,
        `- 建议最大仓位: **${fmt.formatPercent(result.suggestedMaxPositionPct)}**`,
        `- 分批价位: ${fmt.formatPrice(result.entryPlan.tranche1Price)} / ${fmt.formatPrice(result.entryPlan.tranche2Price)} / ${fmt.formatPrice(result.entryPlan.tranche3Price)}`,
        `- 风险失效线（止损触发）: ${fmt.formatPrice(result.entryPlan.stopLossPrice)}`,
        '',
        '## 7) 关键观察日历',
        '',
        ...result.monitorCalendar.map(item => `- ${item}`),
        '',
        '## 8) 底线判断',
        '',
        result.bottomLine,
        '',
        '---',
        '数据源: Yahoo Finance (price/profile/history) + 模型估算。仅供研究，不构成投资建议。',
        '',
      ].join('\n');

      if (options.out) {
        const outputPath = resolve(options.out);
        await mkdir(dirname(outputPath), { recursive: true });
        await writeFile(outputPath, markdown, 'utf-8');
        console.log(fmt.colorize(`报告已写入: ${outputPath}`, 'green'));
      } else {
        console.log(markdown);
      }
    } catch (error) {
      console.error(fmt.colorize(`错误: ${error}`, 'red'));
      process.exit(1);
    }
  });
