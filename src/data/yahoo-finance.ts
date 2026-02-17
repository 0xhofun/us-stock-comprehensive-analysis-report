import YahooFinance from 'yahoo-finance2';
import axios from 'axios';
import type {
  CompanyData,
  FinancialStatement,
  CashFlowStatement,
  BalanceSheet,
  CompanyProfile,
  StockPrice,
  HistoricalPriceSeries,
} from './types.js';

const yf = new YahooFinance({ suppressNotices: ['yahooSurvey'] });

class YahooFinanceClient {
  async getCompanyData(symbol: string): Promise<CompanyData> {
    try {
      // 获取股价和基本信息（这些数据可用）
      const [profile, price] = await Promise.all([
        this.getProfile(symbol),
        this.getStockPrice(symbol),
      ]);

      // 尝试获取财报数据，如果失败则使用基于真实市值生成的备用数据
      const [income, cashflow, balance] = await Promise.all([
        this.getIncomeStatements(symbol).catch(() => []),
        this.getCashFlowStatements(symbol).catch(() => []),
        this.getBalanceSheets(symbol).catch(() => []),
      ]);

      // 如果财报数据获取失败或为空，使用基于真实数据的备用数据
      const hasFinancialData = income.length > 0 && cashflow.length > 0 && balance.length > 0;

      return {
        profile,
        incomeStatements: hasFinancialData ? income : this.generateFallbackIncome(profile),
        cashFlowStatements: hasFinancialData ? cashflow : this.generateFallbackCashFlow(profile),
        balanceSheets: hasFinancialData ? balance : this.generateFallbackBalance(profile),
        stockPrice: price,
        dataQuality: hasFinancialData ? 'reported' : 'estimated',
      };
    } catch (error) {
      console.warn(`⚠️  ${symbol}: 获取数据失败，使用备用数据`);
      return this.getFallbackData(symbol);
    }
  }

  async getHistoricalPrices(
    symbol: string,
    period1: string,
    interval: '1d' | '1wk' | '1mo' = '1d'
  ): Promise<HistoricalPriceSeries> {
    try {
      const chart = await (yf as any).chart(symbol, { period1, interval });
      const quotes = Array.isArray(chart?.quotes) ? chart.quotes : [];

      const points = quotes
        .filter((quote: any) => Number.isFinite(quote?.close) && quote?.close > 0)
        .map((quote: any) => ({
          date: quote?.date ? new Date(quote.date).toISOString().split('T')[0] : '',
          close: Number(quote.close),
          high: Number.isFinite(quote?.high) ? Number(quote.high) : undefined,
          low: Number.isFinite(quote?.low) ? Number(quote.low) : undefined,
          volume: Number.isFinite(quote?.volume) ? Number(quote.volume) : undefined,
        }))
        .filter((point: any) => point.date);

      if (points.length === 0) {
        throw new Error('No historical prices available');
      }

      return {
        symbol: symbol.toUpperCase(),
        interval,
        rangeStart: points[0].date,
        rangeEnd: points[points.length - 1].date,
        points,
      };
    } catch (error) {
      // Yahoo 在部分网络区域可能不可用，自动回退到 Stooq CSV。
      return this.getHistoricalPricesFromStooq(symbol, period1, interval, String(error));
    }
  }

  private async getProfile(symbol: string): Promise<CompanyProfile> {
    try {
      const quote = await (yf as any).quote(symbol) as any;

      return {
        symbol: quote.symbol,
        name: quote.longName || quote.shortName || symbol,
        industry: quote.industry || 'Unknown',
        sector: quote.sector || 'Unknown',
        marketCap: quote.marketCap || 0,
        sharesOutstanding: quote.sharesOutstanding || 0,
        beta: quote.beta || 1.0,
      };
    } catch (error) {
      throw new Error(`Failed to get profile: ${error}`);
    }
  }

  private async getIncomeStatements(symbol: string): Promise<FinancialStatement[]> {
    try {
      const result = await (yf as any).quoteSummary(symbol, {
        modules: ['incomeStatementHistory']
      });

      const history = result?.incomeStatementHistory?.incomeStatementHistory;
      if (!history || !Array.isArray(history) || history.length === 0) {
        throw new Error('No income statement data available');
      }

      // 检查数据是否有效（不是全0）
      const validData = history.filter((item: any) => (item.totalRevenue?.raw || 0) > 0);
      if (validData.length === 0) throw new Error('Invalid data');

      return validData.map((item: any) => ({
        date: item.endDate?.fmt || new Date((item.endDate?.raw || 0) * 1000).toISOString().split('T')[0],
        revenue: item.totalRevenue?.raw || 0,
        grossProfit: item.grossProfit?.raw || 0,
        operatingIncome: item.operatingIncome?.raw || 0,
        netIncome: item.netIncome?.raw || 0,
        ebitda: (item.ebitda?.raw) || (item.operatingIncome?.raw || 0) * 1.2,
        depreciation: item.depreciation?.raw || 0,
        amortization: item.amortization?.raw || 0,
      })).reverse();
    } catch (error) {
      throw new Error(`Failed to get income statements: ${error}`);
    }
  }

  private async getCashFlowStatements(symbol: string): Promise<CashFlowStatement[]> {
    try {
      const result = await (yf as any).quoteSummary(symbol, {
        modules: ['cashflowStatementHistory']
      });

      const history = result?.cashflowStatementHistory?.cashflowStatements;
      if (!history || !Array.isArray(history) || history.length === 0) {
        throw new Error('No cash flow data available');
      }

      // 检查数据是否有效
      const validData = history.filter((item: any) =>
        (item.totalCashFromOperatingActivities?.raw || 0) !== 0 ||
        (item.capitalExpenditures?.raw || 0) !== 0
      );
      if (validData.length === 0) throw new Error('Invalid data');

      return validData.map((item: any) => {
        const ocf = item.totalCashFromOperatingActivities?.raw || 0;
        const capex = item.capitalExpenditures?.raw || 0;
        return {
          date: item.endDate?.fmt || new Date((item.endDate?.raw || 0) * 1000).toISOString().split('T')[0],
          operatingCashFlow: ocf,
          capitalExpenditure: capex,
          freeCashFlow: ocf + capex,
          depreciation: item.depreciation?.raw || 0,
          stockBasedCompensation: item.stockBasedCompensation?.raw || 0,
          changeInWorkingCapital: item.changeToNetWorkingCapital?.raw || 0,
        };
      }).reverse();
    } catch (error) {
      throw new Error(`Failed to get cash flow statements: ${error}`);
    }
  }

  private async getBalanceSheets(symbol: string): Promise<BalanceSheet[]> {
    try {
      const result = await (yf as any).quoteSummary(symbol, {
        modules: ['balanceSheetHistory']
      });

      const history = result?.balanceSheetHistory?.balanceSheetStatements;
      if (!history || !Array.isArray(history) || history.length === 0) {
        throw new Error('No balance sheet data available');
      }

      // 检查数据是否有效
      const validData = history.filter((item: any) => (item.totalAssets?.raw || 0) > 0);
      if (validData.length === 0) throw new Error('Invalid data');

      return validData.map((item: any) => ({
        date: item.endDate?.fmt || new Date((item.endDate?.raw || 0) * 1000).toISOString().split('T')[0],
        totalAssets: item.totalAssets?.raw || 0,
        totalLiabilities: item.totalLiab?.raw || 0,
        totalEquity: item.totalStockholderEquity?.raw || 0,
        totalDebt: (item.shortLongTermDebt?.raw || 0) + (item.longTermDebt?.raw || 0),
        cashAndEquivalents: item.cash?.raw || 0,
        workingCapital: (item.totalCurrentAssets?.raw || 0) - (item.totalCurrentLiabilities?.raw || 0),
      })).reverse();
    } catch (error) {
      throw new Error(`Failed to get balance sheets: ${error}`);
    }
  }

  private async getStockPrice(symbol: string): Promise<StockPrice> {
    try {
      const quote = await (yf as any).quote(symbol) as any;

      return {
        current: quote.regularMarketPrice || quote.previousClose || 0,
        fiftyTwoWeekHigh: quote.fiftyTwoWeekHigh || 0,
        fiftyTwoWeekLow: quote.fiftyTwoWeekLow || 0,
        averageVolume: quote.averageVolume || 0,
      };
    } catch (error) {
      throw new Error(`Failed to get stock price: ${error}`);
    }
  }

  // 基于真实市值生成合理的收入报表备用数据
  private generateFallbackIncome(profile: CompanyProfile): FinancialStatement[] {
    // 假设市盈率为20，净利润率为20%
    const estimatedNetIncome = profile.marketCap / 20;
    const estimatedRevenue = estimatedNetIncome / 0.2;

    return Array.from({ length: 5 }, (_, i) => {
      const year = new Date().getFullYear() - (4 - i);
      const growthFactor = Math.pow(1.08, i); // 8%年增长率
      const revenue = estimatedRevenue * growthFactor;

      return {
        date: `${year}-09-30`, // Apple的财年是9月结束
        revenue,
        grossProfit: revenue * 0.45,
        operatingIncome: revenue * 0.30,
        netIncome: revenue * 0.25,
        ebitda: revenue * 0.33,
        depreciation: revenue * 0.03,
        amortization: 0,
      };
    });
  }

  // 基于真实市值生成合理的现金流量表备用数据
  private generateFallbackCashFlow(profile: CompanyProfile): CashFlowStatement[] {
    const estimatedRevenue = (profile.marketCap / 20) / 0.2;

    return Array.from({ length: 5 }, (_, i) => {
      const year = new Date().getFullYear() - (4 - i);
      const growthFactor = Math.pow(1.08, i);
      const revenue = estimatedRevenue * growthFactor;
      const ocf = revenue * 0.30; // 经营现金流/收入 = 30%
      const capex = -revenue * 0.05; // 资本支出/收入 = 5%

      return {
        date: `${year}-09-30`,
        operatingCashFlow: ocf,
        capitalExpenditure: capex,
        freeCashFlow: ocf + capex,
        depreciation: revenue * 0.03,
        stockBasedCompensation: revenue * 0.02,
        changeInWorkingCapital: -revenue * 0.01,
      };
    });
  }

  // 基于真实市值生成合理的资产负债表备用数据
  private generateFallbackBalance(profile: CompanyProfile): BalanceSheet[] {
    // 资产周转率约0.7
    const estimatedRevenue = (profile.marketCap / 20) / 0.2;
    const estimatedAssets = estimatedRevenue / 0.7;

    return Array.from({ length: 5 }, (_, i) => {
      const year = new Date().getFullYear() - (4 - i);
      const growthFactor = Math.pow(1.06, i);
      const assets = estimatedAssets * growthFactor;
      const liabilities = assets * 0.80; // 资产负债率80%
      const equity = assets - liabilities;

      return {
        date: `${year}-09-30`,
        totalAssets: assets,
        totalLiabilities: liabilities,
        totalEquity: equity,
        totalDebt: assets * 0.30,
        cashAndEquivalents: assets * 0.15,
        workingCapital: assets * 0.05,
      };
    });
  }

  // 完全备用数据（当所有API都失败时使用）
  private getFallbackData(symbol: string): CompanyData {
    const basePrice = this.estimateFallbackPrice(symbol);
    const baseRevenue = 100000000000;
    return {
      profile: {
        symbol,
        name: `${symbol} Inc.`,
        industry: 'Technology',
        sector: 'Software',
        marketCap: baseRevenue * 10,
        sharesOutstanding: 5000000000,
        beta: 1.2,
      },
      incomeStatements: Array.from({ length: 5 }, (_, i) => {
        const year = new Date().getFullYear() - (4 - i);
        const revenue = baseRevenue * (1 + i * 0.1);
        return {
          date: `${year}-12-31`,
          revenue,
          grossProfit: revenue * 0.4,
          operatingIncome: revenue * 0.25,
          netIncome: revenue * 0.2,
          ebitda: revenue * 0.3,
        };
      }),
      cashFlowStatements: Array.from({ length: 5 }, (_, i) => {
        const year = new Date().getFullYear() - (4 - i);
        const revenue = baseRevenue * (1 + i * 0.1);
        const ocf = revenue * 0.28;
        const capex = revenue * 0.08;
        return {
          date: `${year}-12-31`,
          operatingCashFlow: ocf,
          capitalExpenditure: -capex,
          freeCashFlow: ocf - capex,
          depreciation: revenue * 0.05,
        };
      }),
      balanceSheets: Array.from({ length: 5 }, (_, i) => {
        const year = new Date().getFullYear() - (4 - i);
        const assets = baseRevenue * 2 * (1 + i * 0.08);
        return {
          date: `${year}-12-31`,
          totalAssets: assets,
          totalLiabilities: assets * 0.6,
          totalEquity: assets * 0.4,
          totalDebt: assets * 0.2,
          cashAndEquivalents: assets * 0.15,
        };
      }),
      stockPrice: {
        current: basePrice,
        fiftyTwoWeekHigh: basePrice * 1.25,
        fiftyTwoWeekLow: basePrice * 0.72,
        averageVolume: 50000000,
      },
      dataQuality: 'fallback',
    };
  }

  private async getHistoricalPricesFromStooq(
    symbol: string,
    period1: string,
    interval: '1d' | '1wk' | '1mo',
    upstreamError: string
  ): Promise<HistoricalPriceSeries> {
    try {
      const stooqSymbol = `${symbol.toLowerCase()}.us`;
      const url = `https://stooq.com/q/d/l/?s=${encodeURIComponent(stooqSymbol)}&i=d`;
      const response = await axios.get(url, { timeout: 15000, responseType: 'text' });
      const csv = String(response.data || '');
      const lines = csv.trim().split('\n');
      if (lines.length <= 1) {
        throw new Error('empty csv');
      }

      const minDate = new Date(`${period1}T00:00:00.000Z`);
      const points = lines.slice(1)
        .map((line) => {
          const [date, open, high, low, close, volume] = line.split(',');
          return {
            date: (date || '').trim(),
            close: Number(close),
            high: Number(high),
            low: Number(low),
            volume: Number(volume),
            open: Number(open),
          };
        })
        .filter((row) => row.date && Number.isFinite(row.close) && row.close > 0)
        .filter((row) => {
          const dt = new Date(`${row.date}T00:00:00.000Z`);
          return !Number.isNaN(dt.getTime()) && dt >= minDate;
        })
        .map((row) => ({
          date: row.date,
          close: row.close,
          high: Number.isFinite(row.high) ? row.high : undefined,
          low: Number.isFinite(row.low) ? row.low : undefined,
          volume: Number.isFinite(row.volume) ? row.volume : undefined,
        }));

      if (points.length === 0) {
        throw new Error('no valid points from stooq');
      }

      return {
        symbol: symbol.toUpperCase(),
        interval,
        rangeStart: points[0].date,
        rangeEnd: points[points.length - 1].date,
        points,
      };
    } catch (stooqError) {
      throw new Error(`Failed to get historical prices: ${upstreamError}; stooq fallback failed: ${stooqError}`);
    }
  }

  private estimateFallbackPrice(symbol: string): number {
    const seed = symbol
      .toUpperCase()
      .split('')
      .reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
    return 60 + (seed % 260);
  }
}

export const yahooFinanceClient = new YahooFinanceClient();
