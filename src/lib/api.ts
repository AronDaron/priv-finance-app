// src/lib/api.ts
// Jedyna warstwa dostępu do danych dla komponentów React.
//
// Dual-backend:
//   - brak window.electronAPI  → localStorage (dev: przeglądarka/Vite)
//   - window.electronAPI       → SQLite przez IPC (produkcja: Electron .exe)
//
// ZASADA: Żaden komponent React nie wywołuje window.electronAPI bezpośrednio.
//         Wszystkie operacje przechodzą przez ten plik.

import type {
  PortfolioAsset,
  Transaction,
  AIReport,
  NewPortfolioAsset,
  NewTransaction,
  SupportedCurrency,
  NewAIReport,
  OHLCCandle,
  StockQuote,
  SearchResult,
  FundamentalData,
  TechnicalIndicators,
  DividendEntry,
  HistoryPeriod,
  Portfolio,
  CashAccount,
  CashTransaction,
  NewCashTransaction,
  NewsItem,
  NewsRegion,
  GlobalAnalysis,
  RegionId,
  ChatMessage,
  BondValueResult,
  ScreenerExchangeResult,
  RemoteModelsResult,
  AIProgress,
  ActiveAIConfig,
  AdvisorCandidatesResult,
  AdvisorFilters,
} from './types'
import { FX_TICKERS, AI_SETTING_KEYS, DEFAULT_OPENROUTER_MODELS, OPENROUTER_BASE_URL } from './types'

export type { ChatMessage }

// ─── Kursy walut → PLN ────────────────────────────────────────────────────────

/** Pobiera kursy wszystkich obsługiwanych walut względem PLN.
 *  Zawsze zawiera PLN → 1. Dla walut których nie można pobrać — fallback 1. */
export async function getFxRates(): Promise<Map<SupportedCurrency, number>> {
  const rates = new Map<SupportedCurrency, number>([['PLN', 1]])
  await Promise.all(
    (Object.entries(FX_TICKERS) as [SupportedCurrency, string][]).map(async ([cur, ticker]) => {
      try {
        const q = await getQuote(ticker)
        rates.set(cur, q.price ?? 1)
      } catch {
        rates.set(cur, 1)
      }
    })
  )
  return rates
}

// ─── Deklaracja typów dla window.electronAPI ─────────────────────────────────
// TypeScript renderer nie importuje typów Electrona — deklarujemy ręcznie.

declare global {
  interface Window {
    electronAPI?: {
      version: string
      portfolioHistory(portfolioId?: number, period?: string): Promise<{ date: string; value: number }[]>
      portfolios: {
        getAll(): Promise<Portfolio[]>
        create(name: string): Promise<Portfolio>
        rename(id: number, name: string): Promise<{ success: boolean }>
        delete(id: number): Promise<{ success: boolean }>
        updateTags(id: number, tags: string[]): Promise<{ success: boolean }>
      }
      cash: {
        getAccounts(portfolioId?: number): Promise<CashAccount[]>
        addTransaction(data: NewCashTransaction): Promise<CashTransaction>
        getTransactions(portfolioId?: number): Promise<CashTransaction[]>
        deleteTransaction(id: number): Promise<{ success: boolean }>
      }
      assets: {
        getAll(portfolioId?: number): Promise<PortfolioAsset[]>
        add(asset: NewPortfolioAsset): Promise<PortfolioAsset>
        update(id: number, updates: Partial<NewPortfolioAsset>): Promise<PortfolioAsset | null>
        delete(id: number): Promise<{ success: boolean }>
      }
      transactions: {
        getAll(): Promise<Transaction[]>
        getByTicker(ticker: string): Promise<Transaction[]>
        add(tx: NewTransaction): Promise<Transaction>
        update(id: number, updates: Partial<NewTransaction>): Promise<Transaction | null>
        delete(id: number): Promise<{ success: boolean }>
      }
      reports: {
        getAll(): Promise<AIReport[]>
        getLatestByTicker(ticker: string): Promise<AIReport | null>
        add(report: NewAIReport): Promise<AIReport>
      }
      settings: {
        get(key: string): Promise<string | null>
        set(key: string, value: string): Promise<{ success: boolean }>
        getAll(): Promise<Record<string, string>>
      }
      finance: {
        quote(ticker: string): Promise<StockQuote>
        history(ticker: string, period: HistoryPeriod): Promise<OHLCCandle[]>
        search(query: string): Promise<SearchResult[]>
        fundamentals(ticker: string): Promise<FundamentalData>
        dividends(ticker: string): Promise<DividendEntry[]>
        technicals(ticker: string, period: HistoryPeriod): Promise<TechnicalIndicators>
        assetMeta(ticker: string): Promise<{ region: string; assetType: string; sector: string | null }>
        globalMarket(): Promise<GlobalAnalysis>
      }
      ai: {
        analyzeStock(ticker: string, requestId?: string): Promise<AIReport>
        analyzePortfolio(requestId?: string): Promise<AIReport>
        chat(messages: ChatMessage[], requestId?: string): Promise<string>
        cancel(requestId: string): Promise<{ success: boolean }>
        listModels(baseUrl: string, apiKey: string): Promise<RemoteModelsResult>
        getConfig(): Promise<ActiveAIConfig>
        onProgress(callback: (progress: AIProgress) => void): () => void
      }
      news: {
        fetchRegion(region: string): Promise<NewsItem[]>
      }
      globalAI: {
        analyzeRegion(regionId: string, newsHeadlines: string[], requestId?: string): Promise<{ text: string; model: string }>
      }
      bonds: {
        getBatchValues(assetIds: number[]): Promise<Array<{ id: number } & BondValueResult & { error?: string }>>
        syncNbpRate(): Promise<{ success: boolean }>
        updateCpi(year: number, value: number): Promise<{ success: boolean }>
        fetchYear1Rate(ticker: string): Promise<number | null>
      }
      screener: {
        fetch(args: { exchange: string; lookbackDays?: number; forceRefresh?: boolean }): Promise<ScreenerExchangeResult>
      }
      advisor: {
        fetchCandidates(args: { exchange: string; forceRefresh?: boolean }): Promise<AdvisorCandidatesResult>
        analyze(args: {
          exchange: string
          query: string
          tickers?: string[]
          filters?: AdvisorFilters
          requestId?: string
        }): Promise<AIReport>
      }
    }
  }
}

// ─── Detekcja środowiska ──────────────────────────────────────────────────────

function isElectron(): boolean {
  return typeof window !== 'undefined' && !!window.electronAPI
}

// ─── localStorage helpers ────────────────────────────────────────────────────

const LS_KEYS = {
  ASSETS: 'fp_assets',
  TRANSACTIONS: 'fp_transactions',
  REPORTS: 'fp_reports',
  SETTINGS: 'fp_settings',
  PORTFOLIOS: 'fp_portfolios',
  CASH_ACCOUNTS: 'fp_cash_accounts',
  CASH_TRANSACTIONS: 'fp_cash_transactions',
} as const

function lsGet<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}

function lsSet(key: string, value: unknown): void {
  localStorage.setItem(key, JSON.stringify(value))
}

function nextId(items: Array<{ id: number }>): number {
  return items.length === 0 ? 1 : Math.max(...items.map((i) => i.id)) + 1
}

function nowIso(): string {
  return new Date().toISOString()
}

// ─── API: portfolios ──────────────────────────────────────────────────────────

function lsEnsureDefaultPortfolio(): Portfolio[] {
  const portfolios = lsGet<Portfolio[]>(LS_KEYS.PORTFOLIOS, [])
  if (portfolios.length === 0) {
    const defaultPortfolio: Portfolio = { id: 1, name: 'Główny portfel', created_at: nowIso() }
    lsSet(LS_KEYS.PORTFOLIOS, [defaultPortfolio])
    return [defaultPortfolio]
  }
  return portfolios
}

export async function getPortfolios(): Promise<Portfolio[]> {
  if (isElectron()) {
    const raw = await window.electronAPI!.portfolios.getAll()
    return raw.map(p => ({ ...p, tags: (p as unknown as { tags: string | null }).tags ? JSON.parse((p as unknown as { tags: string | null }).tags as string) : [] }))
  }
  return lsEnsureDefaultPortfolio()
}

export async function updatePortfolioTags(id: number, tags: string[]): Promise<void> {
  if (isElectron()) { await window.electronAPI!.portfolios.updateTags(id, tags); return }
  const portfolios = lsGet<Portfolio[]>(LS_KEYS.PORTFOLIOS, [])
  lsSet(LS_KEYS.PORTFOLIOS, portfolios.map(p => p.id === id ? { ...p, tags } : p))
}

export async function createPortfolio(name: string): Promise<Portfolio> {
  if (isElectron()) return window.electronAPI!.portfolios.create(name)
  const portfolios = lsEnsureDefaultPortfolio()
  const newPortfolio: Portfolio = { id: nextId(portfolios), name, created_at: nowIso() }
  lsSet(LS_KEYS.PORTFOLIOS, [...portfolios, newPortfolio])
  return newPortfolio
}

export async function renamePortfolio(id: number, name: string): Promise<void> {
  if (isElectron()) { await window.electronAPI!.portfolios.rename(id, name); return }
  const portfolios = lsGet<Portfolio[]>(LS_KEYS.PORTFOLIOS, [])
  lsSet(LS_KEYS.PORTFOLIOS, portfolios.map(p => p.id === id ? { ...p, name } : p))
}

export async function deletePortfolio(id: number): Promise<void> {
  if (isElectron()) { await window.electronAPI!.portfolios.delete(id); return }
  const portfolios = lsGet<Portfolio[]>(LS_KEYS.PORTFOLIOS, [])
  lsSet(LS_KEYS.PORTFOLIOS, portfolios.filter(p => p.id !== id))
  const assets = lsGet<PortfolioAsset[]>(LS_KEYS.ASSETS, [])
  lsSet(LS_KEYS.ASSETS, assets.filter(a => a.portfolio_id !== id))
  const cashAccounts = lsGet<CashAccount[]>(LS_KEYS.CASH_ACCOUNTS, [])
  lsSet(LS_KEYS.CASH_ACCOUNTS, cashAccounts.filter(c => c.portfolio_id !== id))
  const cashTxs = lsGet<CashTransaction[]>(LS_KEYS.CASH_TRANSACTIONS, [])
  lsSet(LS_KEYS.CASH_TRANSACTIONS, cashTxs.filter(c => c.portfolio_id !== id))
}

// ─── API: cash ────────────────────────────────────────────────────────────────

export async function getCashAccounts(portfolioId?: number): Promise<CashAccount[]> {
  if (isElectron()) return window.electronAPI!.cash.getAccounts(portfolioId)
  const accounts = lsGet<CashAccount[]>(LS_KEYS.CASH_ACCOUNTS, [])
  return portfolioId !== undefined ? accounts.filter(a => a.portfolio_id === portfolioId) : accounts
}

export async function addCashTransaction(data: NewCashTransaction): Promise<CashTransaction> {
  if (isElectron()) return window.electronAPI!.cash.addTransaction(data)
  const txs = lsGet<CashTransaction[]>(LS_KEYS.CASH_TRANSACTIONS, [])
  const newTx: CashTransaction = { ...data, id: nextId(txs), created_at: nowIso() }
  lsSet(LS_KEYS.CASH_TRANSACTIONS, [...txs, newTx])
  // Zaktualizuj saldo
  const accounts = lsGet<CashAccount[]>(LS_KEYS.CASH_ACCOUNTS, [])
  const idx = accounts.findIndex(a => a.portfolio_id === data.portfolio_id && a.currency === data.currency)
  const delta = data.type === 'deposit' ? data.amount : -data.amount
  if (idx >= 0) {
    const newBalance = accounts[idx].balance + delta
    if (Math.abs(newBalance) < 0.001) {
      lsSet(LS_KEYS.CASH_ACCOUNTS, accounts.filter((_, i) => i !== idx))
    } else {
      accounts[idx] = { ...accounts[idx], balance: newBalance }
      lsSet(LS_KEYS.CASH_ACCOUNTS, accounts)
    }
  } else {
    const newAccount: CashAccount = {
      id: nextId(accounts),
      portfolio_id: data.portfolio_id,
      currency: data.currency as 'PLN' | 'USD' | 'EUR',
      balance: delta,
      created_at: nowIso()
    }
    lsSet(LS_KEYS.CASH_ACCOUNTS, [...accounts, newAccount])
  }
  return newTx
}

export async function getCashTransactions(portfolioId?: number): Promise<CashTransaction[]> {
  if (isElectron()) return window.electronAPI!.cash.getTransactions(portfolioId)
  const txs = lsGet<CashTransaction[]>(LS_KEYS.CASH_TRANSACTIONS, [])
  return portfolioId !== undefined ? txs.filter(t => t.portfolio_id === portfolioId) : txs
}

export async function deleteCashTransaction(id: number): Promise<void> {
  if (isElectron()) { await window.electronAPI!.cash.deleteTransaction(id); return }
  const txs = lsGet<CashTransaction[]>(LS_KEYS.CASH_TRANSACTIONS, [])
  const tx = txs.find(t => t.id === id)
  if (!tx) return
  lsSet(LS_KEYS.CASH_TRANSACTIONS, txs.filter(t => t.id !== id))
  // Odwróć efekt na saldo
  const accounts = lsGet<CashAccount[]>(LS_KEYS.CASH_ACCOUNTS, [])
  const delta = tx.type === 'deposit' ? -tx.amount : tx.amount
  const idx = accounts.findIndex(a => a.portfolio_id === tx.portfolio_id && a.currency === tx.currency)
  if (idx >= 0) {
    accounts[idx].balance += delta
    // Usuń konto gdy saldo = 0
    const updated = Math.abs(accounts[idx].balance) < 0.001
      ? accounts.filter((_, i) => i !== idx)
      : accounts
    lsSet(LS_KEYS.CASH_ACCOUNTS, updated)
  }
}

// ─── API: portfolio_assets ────────────────────────────────────────────────────

export async function getAssets(portfolioId?: number): Promise<PortfolioAsset[]> {
  if (isElectron()) {
    return window.electronAPI!.assets.getAll(portfolioId)
  }
  const assets = lsGet<PortfolioAsset[]>(LS_KEYS.ASSETS, [])
  return portfolioId !== undefined ? assets.filter(a => a.portfolio_id === portfolioId) : assets
}

export async function addAsset(asset: NewPortfolioAsset): Promise<PortfolioAsset> {
  if (isElectron()) {
    return window.electronAPI!.assets.add(asset)
  }
  const assets = lsGet<PortfolioAsset[]>(LS_KEYS.ASSETS, [])
  const targetPfId = asset.portfolio_id ?? 1
  const existing = assets.find((a) => a.ticker === asset.ticker && (a.portfolio_id ?? 1) === targetPfId && a.name === asset.name)
  if (existing) {
    const totalQty = existing.quantity + asset.quantity
    const avgPrice =
      (existing.quantity * existing.purchase_price + asset.quantity * asset.purchase_price) /
      totalQty
    const updated = { ...existing, quantity: totalQty, purchase_price: avgPrice }
    lsSet(LS_KEYS.ASSETS, assets.map((a) => (a.id === existing.id ? updated : a)))
    return updated
  }
  const newAsset: PortfolioAsset = {
    ...asset,
    id: nextId(assets),
    created_at: nowIso()
  }
  lsSet(LS_KEYS.ASSETS, [...assets, newAsset])
  return newAsset
}

export async function updateAsset(
  id: number,
  updates: Partial<NewPortfolioAsset>
): Promise<PortfolioAsset | null> {
  if (isElectron()) {
    return window.electronAPI!.assets.update(id, updates)
  }
  const assets = lsGet<PortfolioAsset[]>(LS_KEYS.ASSETS, [])
  const idx = assets.findIndex((a) => a.id === id)
  if (idx === -1) return null
  assets[idx] = { ...assets[idx], ...updates }
  lsSet(LS_KEYS.ASSETS, assets)
  return assets[idx]
}

export async function deleteAsset(id: number): Promise<void> {
  if (isElectron()) {
    await window.electronAPI!.assets.delete(id)
    return
  }
  const assets = lsGet<PortfolioAsset[]>(LS_KEYS.ASSETS, [])
  const asset = assets.find(a => a.id === id)
  lsSet(LS_KEYS.ASSETS, assets.filter((a) => a.id !== id))
  if (asset) {
    const txs = lsGet<Transaction[]>(LS_KEYS.TRANSACTIONS, [])
    lsSet(LS_KEYS.TRANSACTIONS, txs.filter(t => t.ticker !== asset.ticker))
  }
}

// ─── API: transactions ────────────────────────────────────────────────────────

export async function getTransactions(): Promise<Transaction[]> {
  if (isElectron()) {
    return window.electronAPI!.transactions.getAll()
  }
  return lsGet<Transaction[]>(LS_KEYS.TRANSACTIONS, [])
}

export async function getTransactionsByTicker(ticker: string): Promise<Transaction[]> {
  if (isElectron()) {
    return window.electronAPI!.transactions.getByTicker(ticker)
  }
  const txs = lsGet<Transaction[]>(LS_KEYS.TRANSACTIONS, [])
  return txs.filter((t) => t.ticker === ticker)
}

export async function addTransaction(tx: NewTransaction): Promise<Transaction> {
  if (isElectron()) {
    return window.electronAPI!.transactions.add(tx)
  }
  const txs = lsGet<Transaction[]>(LS_KEYS.TRANSACTIONS, [])
  const newTx: Transaction = { ...tx, id: nextId(txs) }
  lsSet(LS_KEYS.TRANSACTIONS, [...txs, newTx])
  return newTx
}

export async function updateTransaction(
  id: number,
  updates: Partial<NewTransaction>
): Promise<Transaction | null> {
  if (isElectron()) {
    return window.electronAPI!.transactions.update(id, updates)
  }
  const txs = lsGet<Transaction[]>(LS_KEYS.TRANSACTIONS, [])
  const idx = txs.findIndex((t) => t.id === id)
  if (idx === -1) return null
  const oldTicker = txs[idx].ticker
  txs[idx] = { ...txs[idx], ...updates }
  lsSet(LS_KEYS.TRANSACTIONS, txs)

  // Sync portfolio asset: recalculate quantity and average purchase price
  const allTxs = txs.filter(t => t.ticker === oldTicker)
  const buyTxs = allTxs.filter(t => t.type === 'buy')
  const sellTxs = allTxs.filter(t => t.type === 'sell')
  const totalQty = buyTxs.reduce((s, t) => s + t.quantity, 0) - sellTxs.reduce((s, t) => s + t.quantity, 0)
  const totalBuyQty = buyTxs.reduce((s, t) => s + t.quantity, 0)
  const avgPrice = totalBuyQty > 0 ? buyTxs.reduce((s, t) => s + t.quantity * t.price, 0) / totalBuyQty : 0
  const assets = lsGet<PortfolioAsset[]>(LS_KEYS.ASSETS, [])
  const asset = assets.find(a => a.ticker === oldTicker)
  if (asset) {
    if (totalQty <= 0.000001) {
      lsSet(LS_KEYS.ASSETS, assets.filter(a => a.id !== asset.id))
    } else {
      lsSet(LS_KEYS.ASSETS, assets.map(a => a.id === asset.id ? { ...a, quantity: totalQty, purchase_price: avgPrice } : a))
    }
  }

  return txs[idx]
}

export async function deleteTransaction(id: number): Promise<void> {
  if (isElectron()) {
    await window.electronAPI!.transactions.delete(id)
    return
  }
  const txs = lsGet<Transaction[]>(LS_KEYS.TRANSACTIONS, [])
  const tx = txs.find(t => t.id === id)
  lsSet(LS_KEYS.TRANSACTIONS, txs.filter((t) => t.id !== id))
  if (tx) {
    const assets = lsGet<PortfolioAsset[]>(LS_KEYS.ASSETS, [])
    const asset = assets.find(a => a.ticker === tx.ticker)
    if (asset) {
      const delta = tx.type === 'buy' ? -tx.quantity : tx.quantity
      const newQty = asset.quantity + delta
      if (newQty <= 0.000001) {
        lsSet(LS_KEYS.ASSETS, assets.filter(a => a.id !== asset.id))
      } else {
        lsSet(LS_KEYS.ASSETS, assets.map(a => a.id === asset.id ? { ...a, quantity: newQty } : a))
      }
    }
  }
}

// ─── API: ai_reports ──────────────────────────────────────────────────────────

export async function getReports(): Promise<AIReport[]> {
  if (isElectron()) {
    return window.electronAPI!.reports.getAll()
  }
  return lsGet<AIReport[]>(LS_KEYS.REPORTS, [])
}

export async function getLatestReportByTicker(ticker: string): Promise<AIReport | null> {
  if (isElectron()) {
    return window.electronAPI!.reports.getLatestByTicker(ticker)
  }
  const reports = lsGet<AIReport[]>(LS_KEYS.REPORTS, [])
  const filtered = reports
    .filter((r) => r.ticker === ticker)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
  return filtered[0] ?? null
}

export async function addReport(report: NewAIReport): Promise<AIReport> {
  if (isElectron()) {
    return window.electronAPI!.reports.add(report)
  }
  const reports = lsGet<AIReport[]>(LS_KEYS.REPORTS, [])
  const newReport: AIReport = {
    ...report,
    id: nextId(reports),
    created_at: nowIso()
  }
  lsSet(LS_KEYS.REPORTS, [...reports, newReport])
  return newReport
}

// ─── API: settings ────────────────────────────────────────────────────────────

export async function getSetting(key: string): Promise<string | null> {
  if (isElectron()) {
    return window.electronAPI!.settings.get(key)
  }
  const settings = lsGet<Record<string, string>>(LS_KEYS.SETTINGS, {})
  return settings[key] ?? null
}

export async function setSetting(key: string, value: string): Promise<void> {
  if (isElectron()) {
    await window.electronAPI!.settings.set(key, value)
    return
  }
  const settings = lsGet<Record<string, string>>(LS_KEYS.SETTINGS, {})
  lsSet(LS_KEYS.SETTINGS, { ...settings, [key]: value })
}

export async function getAllSettings(): Promise<Record<string, string>> {
  if (isElectron()) {
    return window.electronAPI!.settings.getAll()
  }
  return lsGet<Record<string, string>>(LS_KEYS.SETTINGS, {})
}

// ─── Helper: info o środowisku ────────────────────────────────────────────────

export function getEnvironmentInfo(): { backend: 'electron' | 'localStorage'; version?: string } {
  if (isElectron()) {
    return { backend: 'electron', version: window.electronAPI!.version }
  }
  return { backend: 'localStorage' }
}

// ─── Finance API (dane rynkowe) ───────────────────────────────────────────────
// Tryb dev (przeglądarka): fetch do Vite dev server z pluginem financeDevApiPlugin
// Tryb produkcja (Electron): IPC → main process → yahoo-finance2

async function devApiFetch<T>(endpoint: string, params: Record<string, string>): Promise<T> {
  const url = new URL(`/api${endpoint}`, window.location.origin)
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v))
  const res = await fetch(url.toString())
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText })) as { error: string }
    throw new Error(body.error ?? res.statusText)
  }
  return res.json() as Promise<T>
}

export async function getQuote(ticker: string): Promise<StockQuote> {
  if (isElectron()) return window.electronAPI!.finance.quote(ticker)
  return devApiFetch('/quote', { ticker })
}

export async function getHistory(ticker: string, period: HistoryPeriod): Promise<OHLCCandle[]> {
  if (isElectron()) return window.electronAPI!.finance.history(ticker, period)
  return devApiFetch('/history', { ticker, period })
}

export async function searchTickers(query: string): Promise<SearchResult[]> {
  if (isElectron()) return window.electronAPI!.finance.search(query)
  return devApiFetch('/search', { query })
}

export async function getFundamentals(ticker: string): Promise<FundamentalData> {
  if (isElectron()) return window.electronAPI!.finance.fundamentals(ticker)
  return devApiFetch('/fundamentals', { ticker })
}

export async function getDividends(ticker: string): Promise<DividendEntry[]> {
  if (isElectron()) return window.electronAPI!.finance.dividends(ticker)
  return devApiFetch('/dividends', { ticker })
}

export async function getTechnicals(ticker: string, period: HistoryPeriod): Promise<TechnicalIndicators> {
  if (isElectron()) return window.electronAPI!.finance.technicals(ticker, period)
  return devApiFetch('/technicals', { ticker, period })
}

// ─── AI API ───────────────────────────────────────────────────────────────────

async function devApiPost<T>(endpoint: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`/api${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText })) as { error: string }
    throw new Error(err.error ?? res.statusText)
  }
  return res.json() as Promise<T>
}

export async function getAssetMeta(ticker: string): Promise<{ region: string; assetType: string; sector: string | null }> {
  if (isElectron()) return window.electronAPI!.finance.assetMeta(ticker)
  return devApiFetch('/asset-meta', { ticker })
}

export async function getPortfolioHistory(portfolioId?: number, period: string = '1y'): Promise<{ date: string; value: number }[]> {
  if (isElectron()) return window.electronAPI!.portfolioHistory(portfolioId, period)
  const allAssets = lsGet<PortfolioAsset[]>(LS_KEYS.ASSETS, [])
  const assets = portfolioId !== undefined ? allAssets.filter(a => a.portfolio_id === portfolioId) : allAssets
  if (assets.length === 0) return []
  const allCashTxs = lsGet<CashTransaction[]>(LS_KEYS.CASH_TRANSACTIONS, [])
  const cashTransactions = portfolioId !== undefined
    ? allCashTxs.filter(t => t.portfolio_id === portfolioId)
    : allCashTxs
  return devApiPost('/portfolio-history', { assets: JSON.stringify(assets), cashTransactions: JSON.stringify(cashTransactions), period, marginCache: JSON.stringify(getCachedBondMargins()) })
}

// ─── Konfiguracja providera AI ────────────────────────────────────────────────

/** Unikalny identyfikator żądania — pozwala je potem anulować i wiązać z postępem. */
export function newAIRequestId(): string {
  return 'ai_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8)
}

/**
 * Ustawienia AI przekazywane do trybu dev. Electron czyta je z SQLite po stronie
 * main process — w przeglądarce nie ma SQLite, więc przesyłamy je z localStorage,
 * a dev-api-plugin składa z nich tę samą konfigurację co Electron.
 */
async function getAISettingsPayload(): Promise<string> {
  const all = await getAllSettings()
  const picked: Record<string, string> = {}
  for (const key of AI_SETTING_KEYS) {
    if (all[key] != null) picked[key] = all[key]
  }
  return JSON.stringify(picked)
}

export async function listAIModels(baseUrl: string, apiKey: string): Promise<RemoteModelsResult> {
  if (isElectron()) return window.electronAPI!.ai.listModels(baseUrl, apiKey)
  return devApiPost<RemoteModelsResult>('/ai/list-models', { baseUrl, apiKey })
}

export async function getActiveAIConfig(): Promise<ActiveAIConfig | null> {
  if (isElectron()) return window.electronAPI!.ai.getConfig()
  const all = await getAllSettings()
  const provider = all.ai_provider === 'local' ? 'local' : 'openrouter'
  const localModel = all.local_ai_model ?? ''
  const managerModel = all.local_ai_model_manager || localModel
  // Ta sama logika co buildAIConfig() w aiProvider.ts: puste = domyślne, model portfela = główny gdy nie wybrano
  const orModel = (all.openrouter_model ?? '').trim()
  const orMain = orModel || DEFAULT_OPENROUTER_MODELS.worker
  const orManager = (all.openrouter_model_manager ?? '').trim() || (orModel ? orModel : DEFAULT_OPENROUTER_MODELS.manager)
  const models = provider === 'local'
    ? { worker: localModel, manager: managerModel, world: localModel, chat: localModel, advisor: managerModel }
    : { worker: orMain, manager: orManager, world: orMain, chat: orMain, advisor: orManager }
  return {
    provider,
    models,
    baseUrl: provider === 'local' ? (all.local_ai_url ?? '') : OPENROUTER_BASE_URL,
    webSearch: provider === 'local' && all.local_ai_web_search === '1',
  }
}

export async function cancelAIRequest(requestId: string): Promise<void> {
  if (isElectron()) { await window.electronAPI!.ai.cancel(requestId); return }
  // Dev: brak kanału anulowania — żądanie dobiegnie końca po stronie serwera Vite.
}

/** Subskrypcja postępu generowania. Zwraca funkcję odsubskrybowania. */
export function subscribeAIProgress(callback: (p: AIProgress) => void): () => void {
  if (isElectron()) return window.electronAPI!.ai.onProgress(callback)
  return () => { /* dev: postęp niedostępny */ }
}

// ─── Analizy AI ───────────────────────────────────────────────────────────────

export async function analyzeStock(ticker: string, requestId?: string): Promise<AIReport> {
  if (isElectron()) return window.electronAPI!.ai.analyzeStock(ticker, requestId)
  const assets = await getAssets()
  const asset = assets.find(a => a.ticker === ticker)
  const goldGrams = asset?.gold_grams != null ? String(asset.gold_grams) : ''
  const newsHeadlines = devNewsCacheSearch(ticker, 8)
  const result = await devApiPost<{ report_text: string; model: string; ticker: string }>(
    '/ai/analyze-stock', {
      ticker,
      aiSettings: await getAISettingsPayload(),
      gold_grams: goldGrams,
      news_headlines: JSON.stringify(newsHeadlines),
    }
  )
  return addReport({ ticker, model: result.model, report_text: result.report_text })
}

export async function analyzePortfolio(requestId?: string): Promise<AIReport> {
  if (isElectron()) return window.electronAPI!.ai.analyzePortfolio(requestId)
  const [allAssets, cash, portfolios] = await Promise.all([getAssets(), getCashAccounts(), getPortfolios()])
  const assets = allAssets.filter(a => a.asset_type !== 'bond')
  const bondAssets = allAssets.filter(a => a.asset_type === 'bond')
  const result = await devApiPost<{ report_text: string; model: string }>(
    '/ai/analyze-portfolio', {
      assets: JSON.stringify(assets),
      bondAssets: JSON.stringify(bondAssets),
      cashAccounts: JSON.stringify(cash),
      portfolios: JSON.stringify(portfolios),
      marginCache: JSON.stringify(getCachedBondMargins()),
      aiSettings: await getAISettingsPayload(),
    }
  )
  return addReport({ ticker: '__PORTFOLIO__', model: result.model, report_text: result.report_text })
}

// ─── News (RSS) ───────────────────────────────────────────────────────────────

const DEV_NEWS_CACHE_KEY = 'dev_news_cache'
const DEV_NEWS_CACHE_MAX = 400

function devNewsCacheAppend(items: NewsItem[]): void {
  try {
    const existing: NewsItem[] = JSON.parse(localStorage.getItem(DEV_NEWS_CACHE_KEY) ?? '[]')
    const existingLinks = new Set(existing.map(n => n.link))
    const fresh = items.filter(n => !existingLinks.has(n.link))
    const merged = [...fresh, ...existing].slice(0, DEV_NEWS_CACHE_MAX)
    localStorage.setItem(DEV_NEWS_CACHE_KEY, JSON.stringify(merged))
  } catch { /* pomiń */ }
}

/**
 * Archiwum newsów trybu dev dla czatu AI — odpowiednik tabeli news_archive w Electronie.
 * Filtrowanie po słowach kluczowych robi dev-api-plugin tą samą funkcją co dla Electrona (matchNews).
 */
function devNewsCacheForAI(): Array<{ title: string; description: string | null; source: string; pub_date: string | null }> {
  try {
    const items: NewsItem[] = JSON.parse(localStorage.getItem(DEV_NEWS_CACHE_KEY) ?? '[]')
    return items.map(n => ({
      title: n.title,
      description: n.description ? n.description.slice(0, 200) : null,
      source: n.source,
      pub_date: n.pubDate ?? null,
    }))
  } catch { return [] }
}

export function devNewsCacheSearch(ticker: string, limit = 8): string[] {
  try {
    const items: NewsItem[] = JSON.parse(localStorage.getItem(DEV_NEWS_CACHE_KEY) ?? '[]')
    const base = ticker.split('.')[0].toLowerCase()
    return items
      .filter(n => {
        const hay = `${n.title} ${n.description ?? ''}`.toLowerCase()
        return hay.includes(base)
      })
      .slice(0, limit)
      .map(n => `[${n.pubDate?.slice(0, 10) ?? '?'}] ${n.source ?? ''}: ${n.title}`)
  } catch { return [] }
}

export async function fetchNews(region: NewsRegion): Promise<NewsItem[]> {
  if (isElectron()) return window.electronAPI!.news.fetchRegion(region)
  const items = await devApiFetch<NewsItem[]>('/news', { region })
  devNewsCacheAppend(items)
  return items
}

// ─── Global Market Analysis ───────────────────────────────────────────────────

export async function fetchGlobalAnalysis(): Promise<GlobalAnalysis> {
  if (isElectron()) return window.electronAPI!.finance.globalMarket()
  return devApiFetch<GlobalAnalysis>('/global-market', {})
}

export async function analyzeRegionAI(regionId: RegionId, newsHeadlines: string[], requestId?: string): Promise<{ text: string; model: string }> {
  if (isElectron()) return window.electronAPI!.globalAI.analyzeRegion(regionId, newsHeadlines, requestId)
  return devApiPost<{ text: string; model: string }>('/ai/analyze-region', {
    regionId,
    newsHeadlines: JSON.stringify(newsHeadlines),
    aiSettings: await getAISettingsPayload(),
  })
}

// ─── AI Chat (RAG Agent) ──────────────────────────────────────────────────────

export async function chatPortfolio(messages: ChatMessage[], requestId?: string): Promise<string> {
  if (isElectron()) return window.electronAPI!.ai.chat(messages, requestId)
  // Komplet danych jak w Electronie — kontekst buduje ten sam portfolioContext.ts po stronie pluginu
  const [assets, reports, cash, cashTransactions, transactions, portfolios] = await Promise.all([
    getAssets(), getReports(), getCashAccounts(), getCashTransactions(), getTransactions(), getPortfolios(),
  ])
  // Do czatu trafia 10 najnowszych raportów spółek — nie ma sensu wysyłać całej historii
  const recentReports = reports
    .filter(r => !r.ticker.startsWith('__'))
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, 10)
  return devApiPost<string>('/ai/chat', {
    messages: JSON.stringify(messages),
    assets: JSON.stringify(assets),               // wszystkie, łącznie z obligacjami
    portfolios: JSON.stringify(portfolios),
    transactions: JSON.stringify(transactions),
    cashAccounts: JSON.stringify(cash),
    cashTransactions: JSON.stringify(cashTransactions),
    reports: JSON.stringify(recentReports),
    newsCache: JSON.stringify(devNewsCacheForAI()),
    marginCache: JSON.stringify(getCachedBondMargins()),
    aiSettings: await getAISettingsPayload(),
  })
}

// ─── API: obligacje skarbowe ──────────────────────────────────────────────────

export interface BondValuesResult {
  values: Map<number, BondValueResult>
  pending: Map<number, string>  // id → miesiąc CPI np. '2026-01'
}

export async function getBondValues(
  bondAssets: PortfolioAsset[]
): Promise<BondValuesResult> {
  const empty: BondValuesResult = { values: new Map(), pending: new Map() }
  if (bondAssets.length === 0) return empty

  const assetIds = bondAssets.map(a => a.id)

  const parseResults = (results: Array<{ id: number } & Partial<BondValueResult> & { error?: string }>): BondValuesResult => {
    const values = new Map<number, BondValueResult>()
    const pending = new Map<number, string>()
    for (const r of results) {
      if (!r.error) {
        values.set(r.id, r as unknown as BondValueResult)
      } else if (r.error.includes('PENDING_GUS_DATA:')) {
        const month = r.error.split('PENDING_GUS_DATA:')[1]
        pending.set(r.id, month)
      }
    }
    return { values, pending }
  }

  if (isElectron()) {
    const results = await window.electronAPI!.bonds.getBatchValues(assetIds)
    return parseResults(results)
  }

  await refreshDevBondMargins(bondAssets)

  // Dev mode: wyślij dane asset do /api/bonds/batch-values
  const results = await devApiPost<Array<{ id: number } & BondValueResult & { error?: string }>>(
    '/bonds/batch-values',
    {
      assetIds: JSON.stringify(assetIds),
      assets: JSON.stringify(bondAssets),
      marginCache: JSON.stringify(getCachedBondMargins()),
    }
  )
  return parseResults(results)
}

export async function syncBondNbpRate(): Promise<void> {
  if (isElectron()) {
    await window.electronAPI!.bonds.syncNbpRate()
  }
  // Dev mode: wywołaj endpoint (opcjonalne — NBP API dostępne bezpośrednio z Node.js w pluginie)
  await devApiPost('/bonds/sync-nbp', {}).catch(() => {})
}

const LS_BOND_RATES = 'fp_bond_rates'
const LS_BOND_MARGINS = 'fp_bond_margins'

export async function fetchBondYear1Rate(ticker: string): Promise<number | null> {
  const t = ticker.toUpperCase()

  // Electron: cache SQLite + pobieranie ze strony obsługiwane w main process
  if (isElectron()) {
    return window.electronAPI!.bonds.fetchYear1Rate(t)
  }

  // Dev: zawsze najpierw źródło; cache localStorage tylko gdy strona MF nie odpowiada
  const cachedRate = lsGet<Record<string, number>>(LS_BOND_RATES, {})[t] ?? null
  try {
    const result = await devApiPost<{ rate: number | null; margin: number | null }>('/bonds/fetch-rate', { ticker: t })
    if (result.rate !== null) {
      lsSet(LS_BOND_RATES, { ...lsGet<Record<string, number>>(LS_BOND_RATES, {}), [t]: result.rate })
    }
    if (result.margin !== null) {
      lsSet(LS_BOND_MARGINS, { ...lsGet<Record<string, number>>(LS_BOND_MARGINS, {}), [t]: result.margin })
    }
    return result.rate ?? cachedRate
  } catch {
    return cachedRate
  }
}

// Dev: raz na sesję odśwież marże posiadanych obligacji (w Electronie robi to start aplikacji)
const refreshedMargins = new Set<string>()

async function refreshDevBondMargins(bonds: PortfolioAsset[]): Promise<void> {
  const tickers = [...new Set(bonds.map(b => b.ticker))].filter(t => !refreshedMargins.has(t))
  await Promise.all(tickers.map(async ticker => {
    refreshedMargins.add(ticker)
    const rate = await fetchBondYear1Rate(ticker)
    if (rate === null) return
    // 14,5% to stopa kredytu PKO BP wzięta za oprocentowanie obligacji — żadna emisja jej nie miała
    for (const bond of bonds.filter(b => b.ticker === ticker && b.bond_year1_rate === 14.5)) {
      bond.bond_year1_rate = rate
      await updateAsset(bond.id, { bond_year1_rate: rate })
    }
  }))
}

export function getCachedBondMargins(): Record<string, number> {
  return lsGet<Record<string, number>>(LS_BOND_MARGINS, {})
}

// ─── Scoring (Stock Screener) ─────────────────────────────────────────────────

export async function fetchScoringExchange(
  exchange: string,
  lookbackDays = 30,
  forceRefresh = false
): Promise<ScreenerExchangeResult> {
  if (isElectron()) {
    return window.electronAPI!.screener.fetch({ exchange, lookbackDays, forceRefresh })
  }
  return devApiPost<ScreenerExchangeResult>('/screener/fetch', { exchange, lookbackDays, forceRefresh })
}

// ─── Doradca dywidendowy ──────────────────────────────────────────────────────

export async function fetchAdvisorCandidates(
  exchange: string,
  forceRefresh = false
): Promise<AdvisorCandidatesResult> {
  if (isElectron()) return window.electronAPI!.advisor.fetchCandidates({ exchange, forceRefresh })
  return devApiPost<AdvisorCandidatesResult>('/advisor/candidates', {
    exchange,
    forceRefresh: String(forceRefresh),
  })
}

export async function analyzeAdvisor(
  exchange: string,
  query: string,
  tickers: string[],
  filters: AdvisorFilters,
  requestId?: string
): Promise<AIReport> {
  if (isElectron()) {
    return window.electronAPI!.advisor.analyze({ exchange, query, tickers, filters, requestId })
  }
  const [assets, cash, portfolios] = await Promise.all([getAssets(), getCashAccounts(), getPortfolios()])
  const result = await devApiPost<{ report_text: string; model: string }>('/advisor/analyze', {
    exchange,
    query,
    tickers: JSON.stringify(tickers),
    filters: JSON.stringify(filters),
    portfolioTickers: JSON.stringify(assets.map(a => a.ticker)),
    // Pełny portfel — Doradca ocenia rekomendacje względem tego, co użytkownik już ma
    assets: JSON.stringify(assets),
    portfolios: JSON.stringify(portfolios),
    cashAccounts: JSON.stringify(cash),
    marginCache: JSON.stringify(getCachedBondMargins()),
    aiSettings: await getAISettingsPayload(),
  })
  return addReport({
    ticker: `__ADVISOR_${exchange}__`,
    model: result.model,
    report_text: result.report_text,
  })
}
