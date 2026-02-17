import { Command } from 'commander';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { yahooFinanceClient } from '../../data/yahoo-finance.js';
import { HighBetaModel } from '../../models/high-beta.js';
import { calculateBeta } from '../../utils/market.js';
import * as fmt from '../../utils/format.js';

interface WatchlistConfig {
  symbols: string[];
  positionLimitPct?: number;
  maxDrawdownTolerancePct?: number;
  horizonYears?: number;
}

function parsePercentInput(raw: string): number {
  const value = parseFloat(raw);
  if (Number.isNaN(value)) return 0;
  return value > 1 ? value / 100 : value;
}

async function loadWatchlistConfig(configPath: string): Promise<WatchlistConfig> {
  const raw = await readFile(resolve(configPath), 'utf-8');
  const parsed = JSON.parse(raw) as WatchlistConfig;
  if (!Array.isArray(parsed.symbols) || parsed.symbols.length === 0) {
    throw new Error('watchlist 配置缺少 symbols 数组');
  }
  return parsed;
}

export const betaWatchlistCommand = new Command('beta-watchlist')
  .description('高Beta股票批量巡检与优先级排序')
  .option('-c, --config <path>', '配置文件路径', 'config/high-beta-watchlist.example.json')
  .option('--top <n>', '输出前 N 个标的', '10')
  .option('--position-limit <pct>', '覆盖配置的仓位上限', '')
  .option('--max-drawdown <pct>', '覆盖配置的最大回撤阈值', '')
  .option('--horizon <years>', '覆盖配置的持有期', '')
  .option('--json', '输出 JSON')
  .action(async (options: {
    config: string;
    top: string;
    positionLimit: string;
    maxDrawdown: string;
    horizon: string;
    json?: boolean;
  }) => {
    try {
      const cfg = await loadWatchlistConfig(options.config);
      const topN = Math.max(1, parseInt(options.top, 10));

      const positionLimitPct = options.positionLimit
        ? parsePercentInput(options.positionLimit)
        : (cfg.positionLimitPct ?? 0.12);
      const maxDrawdownTolerancePct = options.maxDrawdown
        ? parsePercentInput(options.maxDrawdown)
        : (cfg.maxDrawdownTolerancePct ?? 0.30);
      const horizonYears = options.horizon ? parseInt(options.horizon, 10) : (cfg.horizonYears ?? 3);

      const rows: Array<{
        symbol: string;
        setupScore: number;
        price: number;
        beta: number;
        drawdown: number;
        vol90: number;
        momentum3m: number;
        fcfMargin: number;
        netDebtToOCF: number;
        maxPos: number;
        quality: string;
      }> = [];
      const benchmark = await yahooFinanceClient.getHistoricalPrices('SPY', '2024-01-01', '1d');

      for (const rawSymbol of cfg.symbols) {
        const symbol = String(rawSymbol || '').trim().toUpperCase();
        if (!symbol) continue;

        try {
          const data = await yahooFinanceClient.getCompanyData(symbol);
          const history = await yahooFinanceClient.getHistoricalPrices(symbol, '2024-01-01', '1d');
          if (history.points.length > 30 && data.dataQuality !== 'reported') {
            const closes = history.points.map(p => p.close);
            const current = closes[closes.length - 1];
            const rolling = closes.slice(-252);
            data.stockPrice.current = current;
            data.stockPrice.fiftyTwoWeekHigh = Math.max(...rolling);
            data.stockPrice.fiftyTwoWeekLow = Math.min(...rolling);
          }
          const computedBeta = calculateBeta(history.points, benchmark.points);
          const result = new HighBetaModel(data, history, {
            horizonYears,
            positionLimitPct,
            maxDrawdownTolerancePct,
            betaOverride: computedBeta,
          }).analyze();

          rows.push({
            symbol: result.symbol,
            setupScore: result.setupScore,
            price: result.price,
            beta: result.beta,
            drawdown: result.maxDrawdown1Y,
            vol90: result.realizedVol90D,
            momentum3m: result.momentum3M,
            fcfMargin: result.fcfMargin,
            netDebtToOCF: result.netDebtToOCF,
            maxPos: result.suggestedMaxPositionPct,
            quality: result.qualityFlag,
          });
        } catch (error) {
          rows.push({
            symbol,
            setupScore: 0,
            price: 0,
            beta: 0,
            drawdown: 0,
            vol90: 0,
            momentum3m: 0,
            fcfMargin: 0,
            netDebtToOCF: 0,
            maxPos: 0,
            quality: `error: ${error}`,
          });
        }
      }

      const ranked = rows
        .sort((a, b) => b.setupScore - a.setupScore)
        .slice(0, topN);

      if (options.json) {
        console.log(JSON.stringify({
          generatedAt: new Date().toISOString(),
          config: options.config,
          total: rows.length,
          top: ranked,
        }, null, 2));
        return;
      }

      console.log(fmt.colorize(`\n${fmt.createSeparator('=')}`, 'cyan'));
      console.log(fmt.colorize('  高Beta Watchlist 排行', 'bright'));
      console.log(fmt.colorize(fmt.createSeparator('='), 'cyan'));
      console.log(`配置: ${options.config}`);
      console.log(`样本数: ${rows.length} | 输出Top: ${topN}`);
      console.log('');

      const table = ranked.map(row => [
        row.symbol,
        `${row.setupScore}`,
        fmt.formatPrice(row.price),
        row.beta.toFixed(2),
        fmt.formatPercent(row.vol90),
        fmt.formatPercent(row.momentum3m),
        fmt.formatPercent(row.drawdown),
        fmt.formatPercent(row.fcfMargin),
        fmt.formatMultiple(row.netDebtToOCF),
        fmt.formatPercent(row.maxPos),
        row.quality,
      ]);

      console.log(fmt.createMarkdownTable(
        ['Ticker', 'Score', 'Price', 'Beta', '90D Vol', '3M Mom', '1Y MDD', 'FCF Mgn', 'NetDebt/OCF', 'Max Pos', 'Quality'],
        table
      ));

      console.log('\n说明: Score 越高，表示在当前模型约束下更适合高beta组合优先跟踪。');
      console.log(fmt.colorize(`\n${fmt.createSeparator('=')}`, 'cyan'));
    } catch (error) {
      console.error(fmt.colorize(`错误: ${error}`, 'red'));
      process.exit(1);
    }
  });
