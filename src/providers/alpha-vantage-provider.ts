import { logger } from "../logger";
import { CashFlowRecord, IncomeStatementRecord, MarketDataProvider, NormalizedTickerBatch, ProviderProfile, ProviderRatios } from "../types";
import fs from "fs";
import path from "path";

type AlphaVantageRecord = Record<string, unknown>;

export class AlphaVantageProvider implements MarketDataProvider {
  readonly id = "alpha-vantage";

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private lastRequestTime = 0;

  constructor(apiKey: string, baseUrl = "https://www.alphavantage.co/query") {
    if (!apiKey) {
      throw new Error("Alpha Vantage provider requires an API key.");
    }

    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
  }

  private getApiKey(): string {
    return this.apiKey;
  }

  private async delay(ms: number): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, ms));
  }

  private async enforceRateLimit(): Promise<void> {
    const now = Date.now();
    const timePassed = now - this.lastRequestTime;
    const requiredDelay = 800; // 75 calls/min → 60,000 / 75 = 800ms

    if (timePassed < requiredDelay) {
      await this.delay(requiredDelay - timePassed);
    }

    this.lastRequestTime = Date.now();
  }

  private parseJson(text: string): unknown | null {
    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      logger.error("Failed to parse Alpha Vantage JSON response.", error);
      return null;
    }
  }

  private isThrottleResponse(text: string, parsed: unknown): boolean {
    const lowerText = text.toLowerCase();
    if (lowerText.includes("rate limit") || lowerText.includes("thank you for using alpha vantage")) {
      return true;
    }

    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as AlphaVantageRecord;
      const note = typeof record.Note === "string" ? record.Note.toLowerCase() : "";
      if (note.includes("api call frequency") || note.includes("premium endpoint")) {
        return true;
      }
    }

    return false;
  }

  private async fetchJson(url: string, retries = 3): Promise<unknown> {
    logger.debug(`Fetching Alpha Vantage URL: ${url}`);
    await this.enforceRateLimit();

    const response = await fetch(url);
    const text = await response.text();
    logger.debug(`Received HTTP ${response.status} for Alpha Vantage URL: ${url}`);

    try {
      const urlObj = new URL(url);
      const params = urlObj.searchParams;
      const fn = params.get("function") || "unknown";
      const symbol = params.get("symbol") || "unknown";

      if (process.env.DEBUG_STOCK_SCANNER === "1" || process.env.DEBUG_STOCK_SCANNER === "true") {
        const dir = path.join(process.cwd(), "logs", "alpha_responses");
        await fs.promises.mkdir(dir, { recursive: true });
        const fileName = `${fn}_${symbol}_${Date.now()}.json`;
        const filePath = path.join(dir, fileName);
        await fs.promises.writeFile(filePath, text, { encoding: "utf8" });
        logger.debug(`Wrote Alpha Vantage raw response to ${filePath}`);
      }

      const parsed = this.parseJson(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        try {
          (parsed as any).__rawFilePath = filePath;
        } catch (e) {
          // ignore
        }
      }

      if ((response.status === 429 || this.isThrottleResponse(text, parsed)) && retries > 0) {
        logger.warn(`Alpha Vantage throttled request for ${url}. Retrying after delay.`);
        await this.delay(5000);
        return this.fetchJson(url, retries - 1);
      }

      return parsed;
    } catch (err) {
      logger.error("Failed to persist Alpha Vantage response to disk", err);
      const parsed = this.parseJson(text);
      if ((response.status === 429 || this.isThrottleResponse(text, parsed)) && retries > 0) {
        logger.warn(`Alpha Vantage throttled request for ${url}. Retrying after delay.`);
        await this.delay(5000);
        return this.fetchJson(url, retries - 1);
      }
      return parsed;
    }
  }

  private toRecord(value: unknown): AlphaVantageRecord | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return value as AlphaVantageRecord;
  }

  private toObjectArray(value: unknown): AlphaVantageRecord[] {
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is AlphaVantageRecord => typeof item === "object" && item !== null && !Array.isArray(item));
  }

  private getString(record: AlphaVantageRecord | null, key: string): string | undefined {
    if (!record) return undefined;
    const value = record[key];
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  private getNumber(record: AlphaVantageRecord | null, key: string): number | undefined {
    if (!record) return undefined;
    const value = record[key];
    if (value === undefined || value === null) return undefined;
    const parsed = Number.parseFloat(String(value));
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  private getBoolean(record: AlphaVantageRecord | null, key: string): boolean | undefined {
    if (!record) return undefined;
    const value = record[key];
    if (typeof value === "boolean") return value;
    if (typeof value === "number") return value !== 0;
    if (typeof value !== "string") return undefined;

    const normalized = value.trim().toLowerCase();
    if (["true", "1", "yes", "y"].includes(normalized)) return true;
    if (["false", "0", "no", "n"].includes(normalized)) return false;
    return undefined;
  }

  private mapAnnualIncomeRecord(record: AlphaVantageRecord): IncomeStatementRecord {
    return {
      date: this.getString(record, "fiscalDateEnding"),
      revenue: this.getNumber(record, "totalRevenue"),
      netIncome: this.getNumber(record, "netIncome")
    };
  }

  private mapQuarterlyIncomeRecord(record: AlphaVantageRecord): IncomeStatementRecord {
    return {
      date: this.getString(record, "fiscalDateEnding"),
      revenue: this.getNumber(record, "totalRevenue"),
      grossProfit: this.getNumber(record, "grossProfit"),
      netIncome: this.getNumber(record, "netIncome")
    };
  }

  private mapCashFlowRecord(record: AlphaVantageRecord): CashFlowRecord {
    return {
      operatingCashFlow: this.getNumber(record, "operatingCashflow") ?? this.getNumber(record, "operatingCashFlow"),
      capitalExpenditure: this.getNumber(record, "capitalExpenditures") ?? this.getNumber(record, "capitalExpenditure")
    };
  }

  async fetchTickerDataBatch(ticker: string): Promise<NormalizedTickerBatch> {
    const apiKey = this.getApiKey();
    const encodedTicker = encodeURIComponent(ticker);

    const incomeRaw = await this.fetchJson(`${this.baseUrl}?function=INCOME_STATEMENT&symbol=${encodedTicker}&apikey=${apiKey}`);
    const cashFlowRaw = await this.fetchJson(`${this.baseUrl}?function=CASH_FLOW&symbol=${encodedTicker}&apikey=${apiKey}`);
    const overviewRaw = await this.fetchJson(`${this.baseUrl}?function=OVERVIEW&symbol=${encodedTicker}&apikey=${apiKey}`);
    // Fetch earnings estimates (next quarters/years) to support projected revenue deltas
    const earningsEstimatesRaw = await this.fetchJson(`${this.baseUrl}?function=EARNINGS_ESTIMATES&symbol=${encodedTicker}&apikey=${apiKey}`);

    // Debug logging: report whether earnings estimates were parsed and saved
    try {
      const hasEstimates = earningsEstimatesRaw && typeof earningsEstimatesRaw === "object" && (earningsEstimatesRaw as any).estimates && Array.isArray((earningsEstimatesRaw as any).estimates);
      logger.debug("Earnings estimates fetched", { ticker, hasEstimates: !!hasEstimates });

      // If parsed object lacks estimates, attempt to show the top 50 lines of the saved file for inspection (do not read full file)
      if (!hasEstimates) {
        try {
          const dir = path.join(process.cwd(), "logs", "alpha_responses");
          const files = await fs.promises.readdir(dir);
          const matches = files.filter(f => f.startsWith(`EARNINGS_ESTIMATES_${ticker}_`)).sort();
          const file = matches.length ? matches[matches.length - 1] : null;
          if (file) {
            const fp = path.join(dir, file);
            const text = await fs.promises.readFile(fp, { encoding: "utf8" });
            const topLines = text.split(/\r?\n/).slice(0, 50).join("\n");
            logger.debug("Top 50 lines of saved EARNINGS_ESTIMATES response", { ticker, file: fp, topLines });
          } else {
            logger.debug("No saved EARNINGS_ESTIMATES file found for ticker", { ticker });
          }
        } catch (e) {
          logger.error("Failed to read saved EARNINGS_ESTIMATES file for debugging", e);
        }
      }
    } catch (e) {
      logger.error("Error while logging earnings estimates debug info", e);
    }

    const incomeRecord = this.toRecord(incomeRaw);
    const cashFlowRecord = this.toRecord(cashFlowRaw);
    const overviewRecord = this.toRecord(overviewRaw);

    const incomeAnnual = this.toObjectArray(incomeRecord?.annualReports).slice(0, 4).map(record => this.mapAnnualIncomeRecord(record));
    const incomeQuarterly = this.toObjectArray(incomeRecord?.quarterlyReports).slice(0, 10).map(record => this.mapQuarterlyIncomeRecord(record));
    const cashFlow = this.toObjectArray(cashFlowRecord?.annualReports).slice(0, 2).map(record => this.mapCashFlowRecord(record));

    const marketCap = this.getNumber(overviewRecord, "MarketCapitalization");

    const profile: ProviderProfile | null = overviewRecord
      ? {
          companyName: this.getString(overviewRecord, "Name"),
          ceo: this.getString(overviewRecord, "CEO"),
          country: this.getString(overviewRecord, "Country"),
          isAdr: this.getBoolean(overviewRecord, "IsADR") ?? this.getBoolean(overviewRecord, "isADR"),
          ipoDate: this.getString(overviewRecord, "IPODate") ?? this.getString(overviewRecord, "ipodate"),
          marketCap
        }
      : null;

    const ratios: ProviderRatios | null = overviewRecord
      ? {
          priceToSalesRatioTTM: this.getNumber(overviewRecord, "PriceToSalesRatioTTM"),
          // Prefer Alpha Vantage's TrailingPE, fall back to PERatio if TrailingPE is absent
          priceToEarningsRatioTTM: this.getNumber(overviewRecord, "TrailingPE") ?? this.getNumber(overviewRecord, "PERatio"),
          // PEG ratio available as "PEGRatio" in Alpha Vantage overview
          pegRatio: this.getNumber(overviewRecord, "PEGRatio")
        }
      : null;

    return {
      incomeAnnual,
      incomeQuarterly,
      cashFlow,
      profile,
      ratios,
      priceChange: null,
      providerOptional: {
        symbol: this.getString(overviewRecord, "Symbol"),
        exchange: this.getString(overviewRecord, "Exchange"),
        sector: this.getString(overviewRecord, "Sector"),
        industry: this.getString(overviewRecord, "Industry"),
        currency: this.getString(overviewRecord, "Currency"),
        latestQuarter: this.getString(overviewRecord, "LatestQuarter"),
        beta: this.getNumber(overviewRecord, "Beta"),
        sharesOutstanding: this.getNumber(overviewRecord, "SharesOutstanding"),
        dividendYield: this.getNumber(overviewRecord, "DividendYield"),
        epsTTM: this.getNumber(overviewRecord, "DilutedEPSTTM") ?? this.getNumber(overviewRecord, "EPS"),
        revenueTTM: this.getNumber(overviewRecord, "RevenueTTM"),
        grossProfitTTM: this.getNumber(overviewRecord, "GrossProfitTTM"),
      // Include raw earnings estimates under providerOptional for downstream metrics
      earningsEstimatesRaw: earningsEstimatesRaw
      }
    };
  }
}