import axios from 'axios';
import type {
  CompanyData,
  FinancialStatement,
  CashFlowStatement,
  BalanceSheet,
  CompanyProfile,
  StockPrice,
  HistoricalPricePoint,
  HistoricalPriceSeries,
} from './types.js';

const ANNUAL_FORMS = new Set(['10-K', '10-K/A', '20-F', '20-F/A', '40-F', '40-F/A']);

interface StatementBundle {
  incomeStatements: FinancialStatement[];
  cashFlowStatements: CashFlowStatement[];
  balanceSheets: BalanceSheet[];
}

interface SecFactEntry {
  end?: string;
  val?: number;
  form?: string;
  fp?: string;
  filed?: string;
}

class YahooFinanceClient {
  private secTickerMapCache: Map<string, string> | null = null;
  private secCompanyFactsCache: Map<string, any> = new Map();
  private historicalCache: Map<string, HistoricalPriceSeries> = new Map();
  private readonly secUserAgent =
    process.env.SEC_USER_AGENT || 'equity-valuation-model/1.0 (research@local.dev)';

  async getCompanyData(symbol: string): Promise<CompanyData> {
    const ticker = symbol.trim().toUpperCase();
    if (!ticker) {
      throw new Error('symbol 不能为空');
    }

    const [profile, stockPrice, secStatements] = await Promise.all([
      this.getProfile(ticker),
      this.getStockPrice(ticker),
      this.getFinancialStatementsFromSec(ticker).catch(() => ({
        incomeStatements: [],
        cashFlowStatements: [],
        balanceSheets: [],
      })),
    ]);

    const finalStatements = secStatements;

    if (!this.hasCompleteStatements(finalStatements)) {
      const details = [
        `income=${finalStatements.incomeStatements.length}`,
        `cashflow=${finalStatements.cashFlowStatements.length}`,
        `balance=${finalStatements.balanceSheets.length}`,
      ].join(', ');
      throw new Error(`${ticker}: 无法获取完整真实财报数据（${details}）。已禁用 demo/fallback 财务数据。`);
    }

    if (profile.marketCap <= 0 && profile.sharesOutstanding > 0 && stockPrice.current > 0) {
      profile.marketCap = profile.sharesOutstanding * stockPrice.current;
    }

    return {
      profile,
      incomeStatements: finalStatements.incomeStatements,
      cashFlowStatements: finalStatements.cashFlowStatements,
      balanceSheets: finalStatements.balanceSheets,
      stockPrice,
      dataQuality: 'reported',
    };
  }

  async getHistoricalPrices(
    symbol: string,
    period1: string,
    interval: '1d' | '1wk' | '1mo' = '1d'
  ): Promise<HistoricalPriceSeries> {
    const ticker = symbol.trim().toUpperCase();
    const cacheKey = `${ticker}|${period1}|${interval}`;
    const cached = this.historicalCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    try {
      const points = await this.getHistoricalPricesFromYahooChart(ticker, period1, interval);

      if (points.length === 0) {
        throw new Error('No historical prices available');
      }

      const result: HistoricalPriceSeries = {
        symbol: ticker,
        interval,
        rangeStart: points[0].date,
        rangeEnd: points[points.length - 1].date,
        points,
      };
      this.historicalCache.set(cacheKey, result);
      return result;
    } catch (error) {
      const fallback = await this.getHistoricalPricesFromStooq(ticker, period1, interval, String(error));
      this.historicalCache.set(cacheKey, fallback);
      return fallback;
    }
  }

  private async getProfile(symbol: string): Promise<CompanyProfile> {
    return this.getProfileFromSec(symbol);
  }

  private async getStockPrice(symbol: string): Promise<StockPrice> {
    try {
      const from = '2024-01-01';
      const history = await this.getHistoricalPrices(symbol, from, '1d');
      const points = history.points.slice(-252);
      if (!points.length) throw new Error('empty history');

      const closes = points.map((p) => p.close);
      const highs = points.map((p) => p.high ?? p.close);
      const lows = points.map((p) => p.low ?? p.close);
      const volumes = points.map((p) => p.volume || 0);

      return {
        current: closes[closes.length - 1] || 0,
        fiftyTwoWeekHigh: Math.max(...highs),
        fiftyTwoWeekLow: Math.min(...lows),
        averageVolume: volumes.length ? volumes.reduce((sum, v) => sum + v, 0) / volumes.length : 0,
      };
    } catch {
      return this.getStockPriceFromStooq(symbol);
    }
  }

  private async getFinancialStatementsFromSec(symbol: string): Promise<StatementBundle> {
    const cik = await this.getSecCik(symbol);
    if (!cik) {
      throw new Error(`SEC ticker map 未找到 ${symbol}`);
    }

    const facts = await this.getSecCompanyFacts(cik);

    const revenueSeries = this.secSeriesFromTags(facts, [
      'RevenueFromContractWithCustomerExcludingAssessedTax',
      'SalesRevenueNet',
      'Revenues',
    ]);
    const grossProfitSeries = this.secSeriesFromTags(facts, ['GrossProfit']);
    const operatingIncomeSeries = this.secSeriesFromTags(facts, ['OperatingIncomeLoss']);
    const netIncomeSeries = this.secSeriesFromTags(facts, ['NetIncomeLoss']);
    const ebitdaSeries = this.secSeriesFromTags(facts, ['EarningsBeforeInterestTaxesDepreciationAndAmortization']);
    const depreciationSeries = this.secSeriesFromTags(facts, ['DepreciationDepletionAndAmortization']);
    const amortizationSeries = this.secSeriesFromTags(facts, ['AmortizationOfIntangibleAssets']);

    const ocfSeries = this.secSeriesFromTags(facts, ['NetCashProvidedByUsedInOperatingActivities']);
    const capexSeries = this.secSeriesFromTags(facts, [
      'PaymentsToAcquirePropertyPlantAndEquipment',
      'CapitalExpendituresIncurredButNotYetPaid',
      'PaymentsToAcquireProductiveAssets',
      'PaymentsToAcquirePropertyPlantAndEquipmentAndIntangibleAssets',
    ]);
    const sbcSeries = this.secSeriesFromTags(facts, ['ShareBasedCompensation']);
    const changeWcSeries = this.secSeriesFromTags(facts, ['IncreaseDecreaseInOperatingCapital']);

    const assetsSeries = this.secSeriesFromTags(facts, ['Assets']);
    const liabilitiesSeries = this.secSeriesFromTags(facts, ['Liabilities']);
    const equitySeries = this.secSeriesFromTags(facts, [
      'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest',
      'StockholdersEquity',
    ]);
    const longDebtSeries = this.secSeriesFromTags(facts, [
      'LongTermDebtAndCapitalLeaseObligations',
      'LongTermDebtNoncurrent',
      'LongTermDebt',
    ]);
    const shortDebtSeries = this.secSeriesFromTags(facts, ['ShortTermBorrowings', 'DebtCurrent', 'LongTermDebtCurrent']);
    const cashSeries = this.secSeriesFromTags(facts, ['CashAndCashEquivalentsAtCarryingValue']);
    const currentAssetsSeries = this.secSeriesFromTags(facts, ['AssetsCurrent']);
    const currentLiabilitiesSeries = this.secSeriesFromTags(facts, ['LiabilitiesCurrent']);

    const incomeStatements: FinancialStatement[] = this.sortedDates(revenueSeries)
      .map((date) => {
        const revenue = revenueSeries.get(date) || 0;
        const operatingIncome = operatingIncomeSeries.get(date) || 0;
        const depreciation = depreciationSeries.get(date) || 0;
        const amortization = amortizationSeries.get(date) || 0;
        return {
          date,
          revenue,
          grossProfit: grossProfitSeries.get(date) || 0,
          operatingIncome,
          netIncome: netIncomeSeries.get(date) || 0,
          ebitda: ebitdaSeries.get(date) || (operatingIncome + depreciation + amortization),
          depreciation,
          amortization,
        };
      })
      .filter((row) => row.revenue > 0);

    const cashFlowStatements: CashFlowStatement[] = this.sortedDates(ocfSeries)
      .map((date) => {
        const operatingCashFlow = ocfSeries.get(date) || 0;
        const capexRaw = capexSeries.get(date) || 0;
        const capitalExpenditure = capexRaw > 0 ? -capexRaw : capexRaw;
        return {
          date,
          operatingCashFlow,
          capitalExpenditure,
          freeCashFlow: operatingCashFlow + capitalExpenditure,
          depreciation: depreciationSeries.get(date) || 0,
          stockBasedCompensation: sbcSeries.get(date) || 0,
          changeInWorkingCapital: changeWcSeries.get(date) || 0,
        };
      })
      .filter((row) => row.operatingCashFlow !== 0 || row.capitalExpenditure !== 0);

    const balanceSheets: BalanceSheet[] = this.sortedDates(assetsSeries)
      .map((date) => {
        const totalAssets = assetsSeries.get(date) || 0;
        return {
          date,
          totalAssets,
          totalLiabilities: liabilitiesSeries.get(date) || 0,
          totalEquity: equitySeries.get(date) || 0,
          totalDebt: (longDebtSeries.get(date) || 0) + (shortDebtSeries.get(date) || 0),
          cashAndEquivalents: cashSeries.get(date) || 0,
          workingCapital: (currentAssetsSeries.get(date) || 0) - (currentLiabilitiesSeries.get(date) || 0),
        };
      })
      .filter((row) => row.totalAssets > 0);

    return {
      incomeStatements: this.takeLatest(incomeStatements, 6),
      cashFlowStatements: this.takeLatest(cashFlowStatements, 6),
      balanceSheets: this.takeLatest(balanceSheets, 6),
    };
  }

  private hasCompleteStatements(bundle: StatementBundle): boolean {
    return (
      bundle.incomeStatements.length > 0 &&
      bundle.cashFlowStatements.length > 0 &&
      bundle.balanceSheets.length > 0
    );
  }

  private sortedDates(series: Map<string, number>): string[] {
    return Array.from(series.keys()).sort((a, b) => a.localeCompare(b));
  }

  private takeLatest<T extends { date: string }>(rows: T[], limit: number): T[] {
    return [...rows]
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-limit);
  }

  private async getStockPriceFromStooq(symbol: string): Promise<StockPrice> {
    const from = this.isoDateDaysAgo(420);
    const history = await this.getHistoricalPricesFromStooq(symbol, from, '1d', 'quote unavailable');
    const points = history.points.slice(-252);
    const closes = points.map((p) => p.close);
    const highs = points.map((p) => p.high ?? p.close);
    const lows = points.map((p) => p.low ?? p.close);
    const volumes = points.map((p) => p.volume || 0);

    return {
      current: closes[closes.length - 1] || 0,
      fiftyTwoWeekHigh: Math.max(...highs),
      fiftyTwoWeekLow: Math.min(...lows),
      averageVolume: volumes.length ? volumes.reduce((sum, v) => sum + v, 0) / volumes.length : 0,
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
      const response = await this.withRetry(
        async () => axios.get(url, { timeout: 15000, responseType: 'text' }),
        3,
        700
      );
      const csv = String(response.data || '');
      const lines = csv.trim().split('\n');
      if (lines.length <= 1) {
        throw new Error('empty csv');
      }

      const minDate = new Date(`${period1}T00:00:00.000Z`);
      const dailyPoints = lines.slice(1)
        .map((line) => {
          const [date, _open, high, low, close, volume] = line.split(',');
          return {
            date: (date || '').trim(),
            close: Number(close),
            high: Number(high),
            low: Number(low),
            volume: Number(volume),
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

      if (dailyPoints.length === 0) {
        throw new Error('no valid points from stooq');
      }

      const points = this.resamplePoints(dailyPoints, interval);
      return {
        symbol: symbol.toUpperCase(),
        interval,
        rangeStart: points[0].date,
        rangeEnd: points[points.length - 1].date,
        points,
      };
    } catch (stooqError) {
      throw new Error(
        `Failed to get historical prices: ${upstreamError}; stooq fallback failed: ${stooqError}`
      );
    }
  }

  private async getHistoricalPricesFromYahooChart(
    symbol: string,
    period1: string,
    interval: '1d' | '1wk' | '1mo'
  ): Promise<HistoricalPricePoint[]> {
    const startUnix = Math.floor(new Date(`${period1}T00:00:00.000Z`).getTime() / 1000);
    if (!Number.isFinite(startUnix) || startUnix <= 0) {
      throw new Error(`invalid period1: ${period1}`);
    }
    const nowUnix = Math.floor(Date.now() / 1000);
    const url = `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}`;
    const response = await this.withRetry(
      async () => axios.get(url, {
        timeout: 20000,
        params: {
          period1: startUnix,
          period2: nowUnix,
          interval,
          events: 'div|split',
          includePrePost: false,
        },
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
          Accept: 'application/json',
        },
      }),
      3,
      900
    );

    const result = response.data?.chart?.result?.[0];
    const timestamps: number[] = Array.isArray(result?.timestamp) ? result.timestamp : [];
    const quote = result?.indicators?.quote?.[0] || {};
    const closes: any[] = Array.isArray(quote?.close) ? quote.close : [];
    const highs: any[] = Array.isArray(quote?.high) ? quote.high : [];
    const lows: any[] = Array.isArray(quote?.low) ? quote.low : [];
    const volumes: any[] = Array.isArray(quote?.volume) ? quote.volume : [];

    const points: HistoricalPricePoint[] = [];
    for (let i = 0; i < timestamps.length; i += 1) {
      const close = Number(closes[i]);
      if (!Number.isFinite(close) || close <= 0) continue;
      const ts = Number(timestamps[i]);
      if (!Number.isFinite(ts) || ts <= 0) continue;

      const high = Number(highs[i]);
      const low = Number(lows[i]);
      const volume = Number(volumes[i]);
      points.push({
        date: new Date(ts * 1000).toISOString().split('T')[0],
        close,
        high: Number.isFinite(high) ? high : undefined,
        low: Number.isFinite(low) ? low : undefined,
        volume: Number.isFinite(volume) ? volume : undefined,
      });
    }

    return points;
  }

  private resamplePoints(points: HistoricalPricePoint[], interval: '1d' | '1wk' | '1mo'): HistoricalPricePoint[] {
    if (interval === '1d') {
      return points;
    }

    const buckets = new Map<string, HistoricalPricePoint[]>();
    for (const point of points) {
      const key = interval === '1wk' ? this.isoWeekKey(point.date) : point.date.slice(0, 7);
      const arr = buckets.get(key) || [];
      arr.push(point);
      buckets.set(key, arr);
    }

    return Array.from(buckets.values())
      .map((bucket) => {
        const sorted = bucket.sort((a, b) => a.date.localeCompare(b.date));
        const high = Math.max(...sorted.map((p) => p.high ?? p.close));
        const low = Math.min(...sorted.map((p) => p.low ?? p.close));
        const volume = sorted.reduce((sum, p) => sum + (p.volume || 0), 0);
        const last = sorted[sorted.length - 1];
        return {
          date: last.date,
          close: last.close,
          high,
          low,
          volume,
        };
      })
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  private isoWeekKey(dateStr: string): string {
    const dt = new Date(`${dateStr}T00:00:00.000Z`);
    if (Number.isNaN(dt.getTime())) return dateStr;
    const day = dt.getUTCDay() || 7;
    dt.setUTCDate(dt.getUTCDate() - day + 1);
    return dt.toISOString().split('T')[0];
  }

  private isoDateDaysAgo(days: number): string {
    const now = new Date();
    now.setUTCDate(now.getUTCDate() - days);
    return now.toISOString().split('T')[0];
  }

  private async getSecCik(symbol: string): Promise<string | undefined> {
    const tickerMap = await this.loadSecTickerMap();
    return tickerMap.get(symbol.toUpperCase());
  }

  private async loadSecTickerMap(): Promise<Map<string, string>> {
    if (this.secTickerMapCache) {
      return this.secTickerMapCache;
    }
    const response = await this.withRetry(
      async () => axios.get('https://www.sec.gov/files/company_tickers.json', {
        headers: { 'User-Agent': this.secUserAgent, Accept: 'application/json' },
        timeout: 20000,
      }),
      3,
      600
    );
    const raw = response.data || {};
    const map = new Map<string, string>();
    for (const value of Object.values(raw) as any[]) {
      const ticker = String(value?.ticker || '').toUpperCase();
      const cikRaw = value?.cik_str;
      if (!ticker || cikRaw === undefined || cikRaw === null) continue;
      map.set(ticker, String(cikRaw).padStart(10, '0'));
    }
    this.secTickerMapCache = map;
    return map;
  }

  private async getSecCompanyFacts(cik: string): Promise<any> {
    const cached = this.secCompanyFactsCache.get(cik);
    if (cached) return cached;
    const url = `https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`;
    const response = await this.withRetry(
      async () => axios.get(url, {
        headers: { 'User-Agent': this.secUserAgent, Accept: 'application/json' },
        timeout: 25000,
      }),
      3,
      700
    );
    this.secCompanyFactsCache.set(cik, response.data);
    return response.data;
  }

  private async getProfileFromSec(symbol: string): Promise<CompanyProfile> {
    const cik = await this.getSecCik(symbol);
    if (!cik) {
      throw new Error(`${symbol}: Yahoo 不可用且 SEC 无 ticker 映射`);
    }
    const facts = await this.getSecCompanyFacts(cik);
    const entityName = String(facts?.entityName || symbol);

    const shares = this.latestSecValue(facts, 'dei', 'EntityCommonStockSharesOutstanding', 'shares')
      || this.latestSecValue(facts, 'us-gaap', 'CommonStockSharesOutstanding', 'shares')
      || 0;

    return {
      symbol,
      name: entityName,
      industry: 'Unknown',
      sector: 'Unknown',
      marketCap: 0,
      sharesOutstanding: shares,
      beta: 1.0,
    };
  }

  private latestSecValue(
    companyFacts: any,
    taxonomy: 'us-gaap' | 'dei',
    tag: string,
    unit: 'USD' | 'shares'
  ): number {
    const entries = companyFacts?.facts?.[taxonomy]?.[tag]?.units?.[unit];
    if (!Array.isArray(entries) || !entries.length) return 0;
    const sorted = entries
      .filter((entry: any) => Number.isFinite(entry?.val))
      .sort((a: any, b: any) => String(a?.end || '').localeCompare(String(b?.end || '')));
    const latest = sorted[sorted.length - 1];
    return Number.isFinite(latest?.val) ? Number(latest.val) : 0;
  }

  private secSeriesFromTags(companyFacts: any, tags: string[]): Map<string, number> {
    const merged = new Map<string, number>();
    for (const tag of tags) {
      const entries = companyFacts?.facts?.['us-gaap']?.[tag]?.units?.USD;
      if (!Array.isArray(entries)) continue;
      const normalized = this.normalizeSecEntries(entries as SecFactEntry[]);
      for (const [date, value] of normalized.entries()) {
        if (!merged.has(date)) {
          merged.set(date, value);
        }
      }
    }
    return merged;
  }

  private normalizeSecEntries(entries: SecFactEntry[]): Map<string, number> {
    const usable = entries
      .filter((entry) => entry?.end && Number.isFinite(entry?.val))
      .map((entry) => ({
        end: String(entry.end),
        value: Number(entry.val),
        form: String(entry.form || ''),
        fp: String(entry.fp || ''),
        filed: String(entry.filed || ''),
      }));

    const annual = usable.filter((entry) => ANNUAL_FORMS.has(entry.form) || entry.fp === 'FY');
    const source = annual.length > 0 ? annual : usable;

    const byEnd = new Map<string, { value: number; filed: string }>();
    for (const entry of source) {
      const current = byEnd.get(entry.end);
      if (!current || entry.filed > current.filed) {
        byEnd.set(entry.end, { value: entry.value, filed: entry.filed });
      }
    }

    const out = new Map<string, number>();
    for (const date of Array.from(byEnd.keys()).sort((a, b) => a.localeCompare(b))) {
      out.set(date, byEnd.get(date)?.value || 0);
    }
    return out;
  }

  private async withRetry<T>(fn: () => Promise<T>, attempts = 3, baseDelayMs = 500): Promise<T> {
    let lastError: unknown;
    for (let i = 0; i < attempts; i += 1) {
      try {
        return await fn();
      } catch (error) {
        lastError = error;
        if (i === attempts - 1) {
          break;
        }
        const delay = baseDelayMs * (i + 1);
        await sleep(delay);
      }
    }
    throw lastError;
  }
}

export const yahooFinanceClient = new YahooFinanceClient();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
