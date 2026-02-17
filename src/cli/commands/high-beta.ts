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

function parseNumberInput(raw: string): number {
  const value = parseFloat(raw);
  return Number.isFinite(value) ? value : 0;
}

function section3Title(symbol: string, keyClient: string): string {
  if (keyClient) {
    return `三${keyClient} 合同——最大的单点依赖`;
  }
  if (symbol === 'ORCL') {
    return '三OpenAI 合同——最大的单点依赖';
  }
  return '三单点依赖评估（关键客户/合同）';
}

export const highBetaCommand = new Command('high-beta')
  .description('高Beta美股重仓决策分析（ORCL同款章节结构，可输出 Markdown）')
  .argument('<symbol>', '股票代码 (如: NVDA)')
  .option('--horizon <years>', '分析持有期（年）', '3')
  .option('--position-limit <pct>', '单票仓位上限 (支持 0.12 或 12)', '0.12')
  .option('--max-drawdown <pct>', '单票可承受最大回撤 (支持 0.30 或 30)', '0.30')
  .option('--key-client <name>', '关键客户/合同对手方名称 (如: OpenAI)', '')
  .option('--contract-years <years>', '关键合同年限', '5')
  .option('--contract-total-b <amount>', '关键合同总额（单位：十亿美元）', '0')
  .option('--contract-annual-b <amount>', '关键合同年均金额（单位：十亿美元）', '0')
  .option('--interest-rate <rate>', '债务平均利率假设（支持 0.055 或 5.5）', '0.055')
  .option('--json', '输出 JSON 格式')
  .option('-o, --out <path>', '输出 Markdown 文件路径')
  .action(async (symbol: string, options: {
    horizon: string;
    positionLimit: string;
    maxDrawdown: string;
    keyClient: string;
    contractYears: string;
    contractTotalB: string;
    contractAnnualB: string;
    interestRate: string;
    json?: boolean;
    out?: string;
  }) => {
    try {
      const upperSymbol = symbol.toUpperCase();
      const data = await yahooFinanceClient.getCompanyData(upperSymbol);
      const history = await yahooFinanceClient.getHistoricalPrices(upperSymbol, '2024-01-01', '1d');
      const benchmark = await yahooFinanceClient.getHistoricalPrices('SPY', '2024-01-01', '1d');
      const computedBeta = calculateBeta(history.points, benchmark.points);

      const model = new HighBetaModel(data, history, {
        horizonYears: parseInt(options.horizon, 10),
        positionLimitPct: parsePercentInput(options.positionLimit),
        maxDrawdownTolerancePct: parsePercentInput(options.maxDrawdown),
        betaOverride: computedBeta,
      });
      const result = model.analyze();

      const latestBalance = data.balanceSheets[data.balanceSheets.length - 1];
      const latestIncome = data.incomeStatements[data.incomeStatements.length - 1];
      const totalDebt = latestBalance?.totalDebt || 0;
      const interestRate = parsePercentInput(options.interestRate);
      const estimatedInterest = totalDebt * (interestRate || 0.055);
      const interestToOCF = result.ocf > 0 ? estimatedInterest / result.ocf : 0;
      const keyClient = (options.keyClient || '').trim();
      const contractYears = Math.max(1, parseInt(options.contractYears, 10) || 5);
      const contractTotalB = parseNumberInput(options.contractTotalB);
      const contractAnnualB = parseNumberInput(options.contractAnnualB);
      const contractAnnual = contractAnnualB > 0
        ? contractAnnualB * 1e9
        : (contractTotalB > 0 ? (contractTotalB * 1e9) / contractYears : 0);
      const counterpartyPressure = contractAnnual > 0 && result.ocf > 0
        ? contractAnnual / result.ocf
        : 0;
      const shares = Math.max(data.profile.sharesOutstanding || 0, 1);
      const netIncome = latestIncome?.netIncome || 0;
      const epsBase = netIncome / shares;
      const eps5 = epsBase / 1.05;
      const eps10 = epsBase / 1.1;
      const peBase = epsBase > 0 ? result.price / epsBase : 0;
      const pe5 = eps5 > 0 ? result.price / eps5 : 0;
      const pe10 = eps10 > 0 ? result.price / eps10 : 0;

      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }

      const markdown = [
        '# INVESTMENT RESEARCH REPORT',
        `${result.companyName} (${result.symbol}) 重仓决策分析框架`,
        '',
        `机构级财务视角 | Ticker: ${result.symbol} | ${fmt.formatPrice(result.price)} | 距52周高点 ${fmt.formatPercent(result.distanceFrom52WeekHigh)}`,
        `日期：${result.analysisDate} | 分析框架：现金流 · 债务 · 客户依赖 · 稀释 · 会计质量`,
        '',
        '一现金流压力测试',
        '',
        '当前状况（TTM）',
        '| 指标 | 数值 | 备注 |',
        '|---|---:|---|',
        `| 经营现金流（OCF） | ${fmt.formatCurrency(result.ocf)} | 数据质量：${result.qualityFlag} |`,
        `| 资本支出（Capex） | ${fmt.formatCurrency(result.capex)} | Capex / OCF = ${fmt.formatPercent(result.capex / Math.max(result.ocf, 1))} |`,
        `| 自由现金流（FCF） | ${fmt.formatCurrency(result.fcf)} | FCF Margin = ${fmt.formatPercent(result.fcfMargin)} |`,
        `| 90D 实现波动率 | ${fmt.formatPercent(result.realizedVol90D)} | 1Y 最大回撤 ${fmt.formatPercent(result.maxDrawdown1Y)} |`,
        '',
        '关键问题',
        `- 若增长不及预期且 Capex 维持高位，FCF 修复将明显延后。`,
        `- 基础情景累计回报预期 ${fmt.formatPercent(result.scenarios.find(s => s.name === 'base')?.expectedCumulativeReturn || 0)}，但 bear 情景下可能为 ${fmt.formatPercent(result.scenarios.find(s => s.name === 'bear')?.expectedCumulativeReturn || 0)}。`,
        `- 当前建议仓位上限 ${fmt.formatPercent(result.suggestedMaxPositionPct)}，低于纪律上限 ${fmt.formatPercent(parsePercentInput(options.positionLimit))}。`,
        '',
        '二债务结构与偿还压力',
        '',
        '| 项目 | 数值 | 备注 |',
        '|---|---:|---|',
        `| 总债务 | ${fmt.formatCurrency(totalDebt)} | 来自最新资产负债表 |`,
        `| 净债务 | ${fmt.formatCurrency(result.netDebt)} | 总债务 - 现金 |`,
        `| 净债务 / OCF | ${fmt.formatMultiple(result.netDebtToOCF)} | 偿债压力核心指标 |`,
        `| 估算利息支出 | ${fmt.formatCurrency(estimatedInterest)} | 假设平均利率 ${(interestRate * 100).toFixed(2)}% |`,
        `| 利息 / OCF | ${fmt.formatPercent(interestToOCF)} | 比例越高越脆弱 |`,
        '',
        '- 判断：若未来 2-3 个季度 OCF 未同步扩张，融资成本上升会压缩估值弹性。',
        '',
        section3Title(result.symbol, keyClient),
        '',
        '| 项目 | 数据 |',
        '|---|---|',
        `| 关键客户/对手方 | ${keyClient || (result.symbol === 'ORCL' ? 'OpenAI（可手动覆盖）' : '未指定')} |`,
        `| 合同总额（可选） | ${contractTotalB > 0 ? `$${contractTotalB.toFixed(1)}B` : '未提供'} |`,
        `| 合同年限（可选） | ${contractYears} 年 |`,
        `| 年均合同金额（可选） | ${contractAnnual > 0 ? fmt.formatCurrency(contractAnnual) : '未提供'} |`,
        `| 年均合同金额 / OCF | ${contractAnnual > 0 ? fmt.formatPercent(counterpartyPressure) : '未提供'} |`,
        '',
        '- 判断：单点依赖并非来自“合同金额本身”，而是来自“对手方支付能力 + 条款可执行性 + 替代需求弹性”。',
        '',
        '四收入增长要求——维持模型运转的最低门槛',
        '',
        '| 情景 | 概率 | 收入增速 | FCF Margin | 累计回报预期 | 说明 |',
        '|---|---:|---:|---:|---:|---|',
        ...result.scenarios.map(s => `| ${s.name} | ${fmt.formatPercent(s.probability)} | ${fmt.formatPercent(s.revenueGrowth)} | ${fmt.formatPercent(s.fcfMargin)} | ${fmt.formatPercent(s.expectedCumulativeReturn)} | ${s.thesis} |`),
        '',
        '- 增长门槛判断：要支撑高 beta 估值，通常需要持续高于行业中位数的增长 + 现金流质量同步改善。',
        '',
        '五股权稀释与 EPS 影响',
        '',
        '| 指标 | 稀释前 | 5% 稀释后 | 10% 稀释后 |',
        '|---|---|---|',
        `| EPS（按最新净利润估算） | ${epsBase > 0 ? epsBase.toFixed(2) : 'N/A'} | ${eps5 > 0 ? eps5.toFixed(2) : 'N/A'} | ${eps10 > 0 ? eps10.toFixed(2) : 'N/A'} |`,
        `| P/E（基于当前价格） | ${peBase > 0 ? peBase.toFixed(1) : 'N/A'}x | ${pe5 > 0 ? pe5.toFixed(1) : 'N/A'}x | ${pe10 > 0 ? pe10.toFixed(1) : 'N/A'}x |`,
        '',
        '- 判断：高 beta 标的若再融资依赖股权工具，估值与每股收益会形成双重压力。',
        '',
        '六隐藏风险——会计质量与模型可置信度',
        '',
        `- 数据质量标记：${result.qualityFlag}`,
        `- 当前模式下，模型对长期结论的置信度：${result.qualityFlag === 'reported' ? '较高' : '中等偏低（需用最新10-Q/10-K复核）'}`,
        `- 若出现“Capex 抬升 + FCF 恶化 + 融资成本上升”共振，应立即下调仓位假设。`,
        '',
        '七综合评估矩阵',
        '',
        '| 维度 | 评级 | 证据 |',
        '|---|---|---|',
        ...result.risks.map(r => `| ${r.dimension} | ${levelBadge(r.level)} | ${r.evidence} |`),
        '',
        '八重仓决策清单',
        '',
        ...result.checklist.map((item, idx) => `${idx + 1}. ${item.question}\n- ${item.passed ? '是' : '否'}：${item.reason}`),
        '',
        '九建仓策略建议',
        '',
        `- 分批建仓：${fmt.formatPrice(result.entryPlan.tranche1Price)}（首仓） / ${fmt.formatPrice(result.entryPlan.tranche2Price)}（二次） / ${fmt.formatPrice(result.entryPlan.tranche3Price)}（三次）`,
        `- 仓位上限：建议 ${fmt.formatPercent(result.suggestedMaxPositionPct)}（纪律上限 ${fmt.formatPercent(parsePercentInput(options.positionLimit))}）`,
        `- 止损触发：跌破 ${fmt.formatPrice(result.entryPlan.stopLossPrice)} 或关键基本面拐点失效`,
        `- Setup Score：${result.setupScore}/100`,
        '',
        '关键日历',
        '',
        ...result.monitorCalendar.map(item => `- ${item}`),
        '',
        '十底线判断',
        '',
        `结论：${result.bottomLine}`,
        '',
        '免责声明',
        '以上仅为基于公开数据与模型假设的分析框架，不构成任何投资建议。所有结论应结合你的风险承受能力与最新披露文件独立决策。',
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
