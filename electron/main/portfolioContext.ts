// electron/main/portfolioContext.ts
// Wspólny kontekst portfela dla AI — JEDNO miejsce, z którego korzystają Electron (index.ts)
// i tryb dev (dev-api-plugin.ts). Wcześniej czat miał dwie osobne implementacje, a tryb dev
// dostawał mniej danych (bez transakcji, tagów kont, dat zakupu, newsów i wyceny obligacji).
// Różni się tylko ŹRÓDŁO danych (SQLite vs localStorage przesłany w body) — format i logika są wspólne.
//
// Korzystają: czat (buildChatContext), Doradca (describePortfolioForAdvisor),
// analiza portfela (portfolioLabel — przypisanie pozycji do konta IKE/IKZE/zwykłego).
//
// WAŻNE: bez importów Electron / better-sqlite3 — plik ładuje też dev-api-plugin (Vite).
// Reguły projektu: złoto fizyczne liczone przez ozPerCoin, obligacje NIGDY nie idą do Yahoo Finance.

import type { FundamentalData, GlobalMarketData, MarketRegime } from '../../src/lib/types'
import { gramsToTroyOz } from '../../src/lib/types'
import {
  fetchQuote, fetchHistory, fetchFundamentals, searchTickers, fetchGlobalMarketData, fetchAssetMeta,
} from './finance'
import { detectMarketRegime, buildRegimeSummary } from './globalScore'

// ─── Typy wejściowe (wspólny mianownik SQLite i localStorage) ─────────────────

export interface CtxAsset {
  id: number
  ticker: string
  name: string
  quantity: number
  purchase_price: number
  currency: string
  purchase_date?: string | null
  portfolio_id?: number | null
  gold_grams?: number | null
  asset_type?: string | null
  bond_type?: string | null
  bond_year1_rate?: number | null
  bond_maturity_date?: string | null
}

export interface CtxPortfolio { id: number; name: string; tags: string[] }

export interface CtxTransaction {
  ticker: string
  type: string
  quantity: number
  price: number
  currency: string
  date: string
  fee?: number | null
  fee_type?: string | null
}

export interface CtxCashAccount { portfolio_id: number; currency: string; balance: number }

export interface CtxCashTransaction {
  portfolio_id: number
  type: string
  amount: number
  currency: string
  purchase_rate?: number | null
}

export interface CtxNews { title: string; description?: string | null; source?: string | null; pub_date?: string | null }
export interface CtxReport { ticker: string; report_text: string; created_at: string }

export interface CtxBondValue {
  totalValue: number
  bondYearNum: number
  currentYearRate: number
  maturityDate: string
  isMatured: boolean
}

export interface CtxQuote { price: number; currency: string; changePercent: number; name?: string }
export interface CtxMeta { region: string; assetType: string; sector: string | null }

/** Pozycja bez portfolio_id należy do portfela domyślnego (tak działa addAsset w SQLite i localStorage). */
const DEFAULT_PORTFOLIO_ID = 1

export function isBond(a: Pick<CtxAsset, 'asset_type'>): boolean {
  return a.asset_type === 'bond'
}

/** Tagi portfela: w SQLite JSON w kolumnie TEXT, w localStorage gotowa tablica. */
export function parseTags(raw: unknown): string[] {
  const clean = (v: unknown[]) => v.filter((t): t is string => typeof t === 'string')
  if (Array.isArray(raw)) return clean(raw)
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const v = JSON.parse(raw)
      return Array.isArray(v) ? clean(v) : []
    } catch {
      return []
    }
  }
  return []
}

/** Etykieta konta, np. „Moje IKE [IKE, Długoterminowy]" — model musi wiedzieć, na którym koncie jest pozycja. */
export function portfolioLabel(portfolioId: number | null | undefined, portfolios: CtxPortfolio[]): string {
  const id = portfolioId ?? DEFAULT_PORTFOLIO_ID
  const p = portfolios.find(x => x.id === id)
  if (!p) return `portfel #${id}`
  return p.tags.length > 0 ? `${p.name} [${p.tags.join(', ')}]` : p.name
}

// ─── Kursy walut ──────────────────────────────────────────────────────────────

/** [waluta, ticker Yahoo, wartość awaryjna gdy Yahoo nie odpowie] */
const FX_PAIRS: Array<[string, string, number]> = [
  ['USD', 'USDPLN=X', 4.0], ['EUR', 'EURPLN=X', 4.3], ['CHF', 'CHFPLN=X', 4.5], ['GBP', 'GBPPLN=X', 5.1],
  ['JPY', 'JPYPLN=X', 0.027], ['NOK', 'NOKPLN=X', 0.37], ['SEK', 'SEKPLN=X', 0.38],
]

/** Waluta ekspozycji: LSE notuje w pensach (GBp/GBX), ale ryzyko walutowe to funt. */
export function exposureCurrency(currency: string): string {
  return currency === 'GBp' || currency === 'GBX' ? 'GBP' : currency
}

/** Dopisuje kurs pensów: 1 GBp = 1/100 GBP. */
export function withPenceRates(fx: Map<string, number>): Map<string, number> {
  const gbp = fx.get('GBP')
  if (gbp) {
    fx.set('GBp', gbp / 100)
    fx.set('GBX', gbp / 100)
  }
  return fx
}

/** Przelicznik na PLN. Nieznana waluta = 1 (lepsze niż wyjątek, ale ensureFxRates dociąga brakujące). */
export function plnConverter(fx: Map<string, number>): (amount: number, currency: string) => number {
  return (amount, currency) => amount * (fx.get(currency) ?? fx.get(exposureCurrency(currency)) ?? 1)
}

/** Dociąga brakujące kursy → PLN. Waluty spoza listy (np. CAD, HKD) pobierane jako {CUR}PLN=X. */
export async function ensureFxRates(fx: Map<string, number>, currencies: Iterable<string>): Promise<void> {
  const missing = [...new Set([...currencies].map(c => exposureCurrency(c ?? '')))].filter(c => c && !fx.has(c))
  await Promise.all(missing.map(async cur => {
    const known = FX_PAIRS.find(p => p[0] === cur)
    try {
      const q = await fetchQuote(known?.[1] ?? `${cur}PLN=X`)
      if (q.price > 0) { fx.set(cur, q.price); return }
    } catch { /* wartość awaryjna niżej */ }
    if (known) fx.set(cur, known[2])
  }))
  withPenceRates(fx)
}

export async function fetchFxRates(currencies: Iterable<string> = []): Promise<Map<string, number>> {
  const fx = new Map<string, number>([['PLN', 1]])
  await ensureFxRates(fx, [...FX_PAIRS.map(p => p[0]), ...currencies])
  return fx
}

// ─── Notowania i metadane pozycji ─────────────────────────────────────────────

/** Bieżące notowania. Brak kursu (błąd lub cena 0) = brak wpisu w mapie. */
export async function fetchQuotes(tickers: string[]): Promise<Map<string, CtxQuote>> {
  const out = new Map<string, CtxQuote>()
  await Promise.all([...new Set(tickers)].map(async t => {
    try {
      const q = await fetchQuote(t)
      if (q.price > 0) out.set(t, { price: q.price, currency: q.currency, changePercent: q.changePercent, name: q.name })
    } catch { /* pozycja zostanie wyceniona po cenie zakupu i oznaczona */ }
  }))
  return out
}

// Sektor i region spółki zmieniają się rzadko — cache oszczędza zapytania przy każdej wiadomości czatu.
const META_TTL_MS = 6 * 60 * 60 * 1000
const _metaCache = new Map<string, { meta: CtxMeta; expiresAt: number }>()

export async function fetchHoldingsMeta(tickers: string[]): Promise<Map<string, CtxMeta>> {
  const out = new Map<string, CtxMeta>()
  const now = Date.now()
  await Promise.all([...new Set(tickers)].map(async t => {
    const hit = _metaCache.get(t)
    if (hit && hit.expiresAt > now) { out.set(t, hit.meta); return }
    const meta = await fetchAssetMeta(t) // nie rzuca — przy błędzie zwraca wartości domyślne
    _metaCache.set(t, { meta, expiresAt: now + META_TTL_MS })
    out.set(t, meta)
  }))
  return out
}

// ─── Wycena pozycji ───────────────────────────────────────────────────────────

export interface Holding {
  asset: CtxAsset
  /** Klasa aktywów do struktury portfela: Akcje, ETF, Metale szlachetne, Obligacje skarbowe… */
  assetClass: string
  region: string
  /** false = brak kursu z Yahoo (akcje) lub brak danych CPI (obligacje) — wycena przybliżona */
  priced: boolean
  /** Cena 1 sztuki w unitCurrency — dla złota fizycznego cena 1 MONETY, nie uncji */
  unitPrice: number
  unitCurrency: string
  valuePLN: number
  costPLN: number
  pnlPct: number | null
  changePercent: number | null
  /** Waluta ryzyka: złoto → USD, obligacje → PLN, GBp → GBP */
  exposureCurrency: string
  bond: CtxBondValue | null
  meta: CtxMeta | null
}

const METAL_TICKERS = new Set(['GC=F', 'SI=F', 'PL=F', 'PA=F'])

function assetClassOf(a: CtxAsset, meta: CtxMeta | null): string {
  if (isBond(a)) return 'Obligacje skarbowe'
  if ((a.gold_grams ?? 0) > 0 || METAL_TICKERS.has(a.ticker)) return 'Metale szlachetne'
  switch (meta?.assetType) {
    case 'ETF': return 'ETF'
    case 'Fundusz': return 'Fundusze'
    case 'Krypto': return 'Kryptowaluty'
    case 'Złoto':
    case 'Srebro': return 'Metale szlachetne'
    case 'Ropa':
    case 'Surowiec': return 'Surowce'
    default: return 'Akcje'
  }
}

function regionOf(a: CtxAsset, meta: CtxMeta | null): string {
  // fetchAssetMeta zalicza GPW do „Europa" — dla polskiego inwestora Polska to osobna ekspozycja
  if (isBond(a) || a.ticker.toUpperCase().endsWith('.WA')) return 'Polska'
  return meta?.region ?? 'Inne'
}

/** Wycena wszystkich pozycji w PLN. Czysta funkcja — dane wejściowe pobiera wywołujący. */
export function valueHoldings(p: {
  assets: CtxAsset[]
  quotes: Map<string, CtxQuote>
  fx: Map<string, number>
  bondValues: Map<number, CtxBondValue>
  meta?: Map<string, CtxMeta>
}): Holding[] {
  const toPln = plnConverter(p.fx)
  return p.assets.map(a => {
    const meta = p.meta?.get(a.ticker) ?? null

    if (isBond(a)) {
      // Wycena deterministyczna (calculateBondValue); bez danych CPI zostaje nominał
      const bond = p.bondValues.get(a.id) ?? null
      const costPLN = a.quantity * 100
      const valuePLN = bond?.totalValue ?? costPLN
      return {
        asset: a, assetClass: 'Obligacje skarbowe', region: 'Polska', priced: bond != null,
        unitPrice: a.quantity > 0 ? valuePLN / a.quantity : 100, unitCurrency: 'PLN',
        valuePLN, costPLN, pnlPct: costPLN > 0 ? ((valuePLN - costPLN) / costPLN) * 100 : null,
        changePercent: null, exposureCurrency: 'PLN', bond, meta: null,
      }
    }

    const q = p.quotes.get(a.ticker)
    // Złoto fizyczne: notowanie to USD za uncję troy → cena 1 monety = spot × (gramy / 31.1035)
    const oz = a.gold_grams ? gramsToTroyOz(a.gold_grams) : null
    const unitPrice = q ? (oz ? q.price * oz : q.price) : a.purchase_price
    const unitCurrency = q ? (oz ? 'USD' : q.currency) : a.currency
    const valuePLN = toPln(unitPrice, unitCurrency) * a.quantity
    const costPLN = toPln(a.purchase_price, a.currency) * a.quantity
    return {
      asset: a, assetClass: assetClassOf(a, meta), region: regionOf(a, meta), priced: q != null,
      unitPrice, unitCurrency, valuePLN, costPLN,
      pnlPct: costPLN > 0 ? ((valuePLN - costPLN) / costPLN) * 100 : null,
      changePercent: q?.changePercent ?? null, exposureCurrency: exposureCurrency(unitCurrency),
      bond: null, meta,
    }
  })
}

export interface CashPosition { account: CtxCashAccount; valuePLN: number }

export function valueCash(cashAccounts: CtxCashAccount[], fx: Map<string, number>): CashPosition[] {
  const toPln = plnConverter(fx)
  return cashAccounts
    .filter(c => c.balance !== 0)
    .map(c => ({ account: c, valuePLN: toPln(c.balance, c.currency) }))
}

// ─── Struktura portfela ───────────────────────────────────────────────────────

export interface ShareRow { label: string; valuePLN: number; pct: number }

export interface AccountSummary {
  portfolioId: number
  label: string
  holdingsPLN: number
  cashPLN: number
  totalPLN: number
}

export interface PortfolioStructure {
  holdingsPLN: number
  cashPLN: number
  totalPLN: number
  byClass: ShareRow[]
  byCurrency: ShareRow[]
  /** Tylko akcje/ETF/fundusze — udział liczony od całego majątku */
  bySector: ShareRow[]
  /** Bez gotówki — udział liczony od całego majątku */
  byRegion: ShareRow[]
  byAccount: AccountSummary[]
}

function addTo(m: Map<string, number>, key: string, v: number): void {
  m.set(key, (m.get(key) ?? 0) + v)
}

function toShares(m: Map<string, number>, total: number): ShareRow[] {
  return [...m.entries()]
    .filter(([, v]) => v > 0)
    .map(([label, valuePLN]) => ({ label, valuePLN, pct: total > 0 ? (valuePLN / total) * 100 : 0 }))
    .sort((a, b) => b.valuePLN - a.valuePLN)
}

const EQUITY_CLASSES = new Set(['Akcje', 'ETF', 'Fundusze'])

/** Struktura liczona deterministycznie w kodzie — model nie musi (i nie powinien) jej szacować. */
export function computeStructure(holdings: Holding[], cash: CashPosition[], portfolios: CtxPortfolio[]): PortfolioStructure {
  const holdingsPLN = holdings.reduce((s, h) => s + h.valuePLN, 0)
  const cashPLN = cash.reduce((s, c) => s + c.valuePLN, 0)
  const totalPLN = holdingsPLN + cashPLN

  const byClass = new Map<string, number>()
  const byCurrency = new Map<string, number>()
  const bySector = new Map<string, number>()
  const byRegion = new Map<string, number>()
  const accounts = new Map<number, { holdingsPLN: number; cashPLN: number }>()
  const account = (id: number | null | undefined) => {
    const key = id ?? DEFAULT_PORTFOLIO_ID
    if (!accounts.has(key)) accounts.set(key, { holdingsPLN: 0, cashPLN: 0 })
    return accounts.get(key)!
  }

  for (const h of holdings) {
    addTo(byClass, h.assetClass, h.valuePLN)
    addTo(byCurrency, h.exposureCurrency, h.valuePLN)
    addTo(byRegion, h.region, h.valuePLN)
    if (EQUITY_CLASSES.has(h.assetClass)) {
      addTo(bySector, h.meta?.sector ?? (h.assetClass === 'ETF' ? 'ETF' : 'brak danych o sektorze'), h.valuePLN)
    }
    account(h.asset.portfolio_id).holdingsPLN += h.valuePLN
  }
  for (const c of cash) {
    addTo(byClass, 'Gotówka', c.valuePLN)
    addTo(byCurrency, exposureCurrency(c.account.currency), c.valuePLN)
    account(c.account.portfolio_id).cashPLN += c.valuePLN
  }

  // Kolejność kont jak w aplikacji; konta puste też są widoczne — model wie, że istnieją
  const ids = [...new Set([...portfolios.map(p => p.id), ...accounts.keys()])]
  const byAccount = ids.map(id => {
    const a = accounts.get(id) ?? { holdingsPLN: 0, cashPLN: 0 }
    return { portfolioId: id, label: portfolioLabel(id, portfolios), ...a, totalPLN: a.holdingsPLN + a.cashPLN }
  })

  return {
    holdingsPLN, cashPLN, totalPLN,
    byClass: toShares(byClass, totalPLN),
    byCurrency: toShares(byCurrency, totalPLN),
    bySector: toShares(bySector, totalPLN),
    byRegion: toShares(byRegion, totalPLN),
    byAccount,
  }
}

function formatShares(rows: ShareRow[], max = 8): string {
  if (rows.length === 0) return 'brak'
  const shown = rows.slice(0, max).map(r => `${r.label} ${r.pct.toFixed(1)}%`)
  return shown.join(' | ') + (rows.length > max ? ` | +${rows.length - max} innych` : '')
}

export function formatStructureLines(s: PortfolioStructure, indent = '  '): string[] {
  return [
    `${indent}Klasy aktywów: ${formatShares(s.byClass)}`,
    `${indent}Waluty: ${formatShares(s.byCurrency)}`,
    `${indent}Sektory (akcje/ETF): ${formatShares(s.bySector)}`,
    `${indent}Regiony (bez gotówki): ${formatShares(s.byRegion)}`,
  ]
}

function formatAccountLine(a: AccountSummary): string {
  if (a.totalPLN === 0) return `${a.label}: puste`
  return `${a.label}: ~${a.totalPLN.toFixed(0)} PLN (pozycje ~${a.holdingsPLN.toFixed(0)} PLN, gotówka ~${a.cashPLN.toFixed(0)} PLN)`
}

// ─── Pomocnicze: historia cen, gotówka, newsy ─────────────────────────────────

export interface MonthlyBar { month: string; open: number; close: number; high: number; low: number; changePercent: number }

/** Agreguje dzienne świece OHLC do miesięcznych podsumowań */
export function aggregateToMonthly(
  candles: Array<{ time: number; open: number; close: number; high: number; low: number }>
): MonthlyBar[] {
  const byMonth = new Map<string, typeof candles>()
  for (const c of candles) {
    const d = new Date(c.time * 1000)
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    if (!byMonth.has(key)) byMonth.set(key, [])
    byMonth.get(key)!.push(c)
  }
  return Array.from(byMonth.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, cs]) => ({
      month,
      open: cs[0].open,
      close: cs[cs.length - 1].close,
      high: Math.max(...cs.map(c => c.high)),
      low: Math.min(...cs.map(c => c.low)),
      changePercent: cs[0].open > 0 ? ((cs[cs.length - 1].close - cs[0].open) / cs[0].open) * 100 : 0,
    }))
}

/** Średni ważony kurs zakupu i P&L konta walutowego (tylko wpłaty z zapisanym kursem). */
export function calcCashPnl(
  cashTxs: CtxCashTransaction[],
  portfolioId: number,
  currency: string,
  currentRatePln: number
): { avgRate: number; trackedAmount: number; pnl: number; pnlPct: number } | null {
  if (currency === 'PLN') return null
  const deposits = cashTxs.filter(
    t => t.portfolio_id === portfolioId && t.currency === currency && t.type === 'deposit' && t.purchase_rate != null
  )
  if (deposits.length === 0) return null
  const trackedAmount = deposits.reduce((s, t) => s + t.amount, 0)
  const totalCost = deposits.reduce((s, t) => s + t.amount * (t.purchase_rate ?? 0), 0)
  const avgRate = totalCost / trackedAmount
  const pnl = trackedAmount * (currentRatePln - avgRate)
  const pnlPct = ((currentRatePln / avgRate) - 1) * 100
  return { avgRate, trackedAmount, pnl, pnlPct }
}

const NEWS_STOPWORDS = new Set([
  'portfel', 'spółka', 'akcje', 'przez', 'które', 'kiedy', 'dlaczego', 'jaka', 'jakie', 'będzie', 'mojego', 'moim',
])

/** Rdzeń tickera do wyszukiwania tekstu: „PKN.WA" → „PKN", „GC=F" → „GC". */
function tickerBase(ticker: string): string {
  return ticker.split(/[^\p{L}\p{N}]/u)[0] ?? ''
}

/** Pierwsze słowo nazwy: „Allegro.eu SA" → „Allegro", „ORLEN S.A." → „ORLEN". */
function firstNameWord(name: string): string {
  return name.split(/[^\p{L}\p{N}]/u).find(Boolean) ?? ''
}

/**
 * Słowa kluczowe do wyszukania newsów: rdzenie tickerów, pierwsze słowo nazwy spółki (w cudzysłowie —
 * fraza FTS5) i dłuższe słowa z pytania. Tylko litery i cyfry: jeden znak specjalny (np. „=" z GC=F)
 * wywracał całe zapytanie FTS5 i czat nie dostawał żadnych newsów.
 */
export function buildNewsTerms(question: string, assets: Array<{ ticker: string; name: string }>): string[] {
  const terms = new Set<string>()
  const clean = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  for (const a of assets) {
    const base = tickerBase(a.ticker)
    if (base.length >= 2) terms.add(base)
    const first = firstNameWord(a.name)
    if (first.length > 3) terms.add(`"${first}"`)
  }
  question.split(/\s+/)
    .map(clean)
    .filter(w => w.length > 4 && !w.includes(' ') && !NEWS_STOPWORDS.has(w.toLowerCase()))
    .slice(0, 5)
    .forEach(w => terms.add(w))
  return [...terms].slice(0, 12)
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function newsTime(n: CtxNews): number {
  const t = n.pub_date ? Date.parse(n.pub_date) : NaN
  return Number.isFinite(t) ? t : 0
}

/**
 * Odpowiednik wyszukiwania FTS5 dla trybu dev (newsy w localStorage przeglądarki): całe słowa,
 * bez rozróżniania wielkości liter, najnowsze najpierw.
 */
export function matchNews(items: CtxNews[], terms: string[], limit = 15): CtxNews[] {
  const patterns = terms
    .map(t => t.replace(/"/g, '').trim())
    .filter(Boolean)
    .map(t => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(t)}(?![\\p{L}\\p{N}])`, 'iu'))
  if (patterns.length === 0) return []
  return items
    .filter(n => {
      const hay = `${n.title} ${n.description ?? ''}`
      return patterns.some(p => p.test(hay))
    })
    .sort((a, b) => newsTime(b) - newsTime(a))
    .slice(0, limit)
}

function newsDate(raw: string | null | undefined): string {
  if (!raw) return '?'
  const t = Date.parse(raw)
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : raw.slice(0, 10)
}

// ─── Spółki spoza portfela wspomniane w pytaniu ───────────────────────────────

/** Skróty pisane wielkimi literami, które NIE są tickerami */
const IGNORED_UPPER = new Set([
  'USD', 'PLN', 'EUR', 'GBP', 'CHF', 'JPY', 'NOK', 'SEK', 'ETF', 'AI', 'OK', 'IT', 'PE', 'EPS', 'CEO', 'IPO',
  'USA', 'EU', 'UE', 'UK', 'GDP', 'PKB', 'FED', 'ECB', 'EBC', 'IMF', 'RSI', 'IKE', 'IKZE', 'PPK', 'NBP', 'GPW',
  'WIG', 'KNF', 'ZUS', 'VAT', 'PIT', 'CIT', 'CPI', 'MACD', 'SMA', 'ROE', 'ROA', 'FCF', 'EBIT', 'NYSE', 'TAK', 'NIE',
])

/** Słowa z wielkiej litery, które nie są nazwami spółek (początki zdań, zaimki) */
const IGNORED_WORDS = new Set([
  'Czy', 'Co', 'Jak', 'Jaka', 'Jakie', 'Jaką', 'Jaki', 'Ile', 'Po', 'Na', 'Do', 'Od', 'Ze', 'We', 'To', 'Ten',
  'Ta', 'Te', 'Nie', 'Się', 'Jest', 'Są', 'Był', 'Była', 'By', 'Mi', 'Go', 'Jej', 'Jego', 'Ich', 'My', 'Ty',
  'Pan', 'Pani', 'Pro', 'Ltd', 'Inc', 'Corp', 'Mam', 'Mój', 'Moja', 'Moje', 'Chcę', 'Chce', 'Które', 'Która',
  'Który', 'Gdzie', 'Kiedy', 'Dlaczego', 'Oceń', 'Podaj', 'Napisz', 'Sprawdź', 'Proszę', 'Warto', 'Teraz',
  'Polska', 'Polski', 'Polsce', 'Europa', 'Europie', 'Ameryka', 'Ameryce', 'Azja', 'Azji', 'Świat',
])

/**
 * Czy pytanie wspomina posiadaną pozycję. Ticker — z rozróżnieniem wielkości liter (inaczej ALE.WA
 * łapałby polskie „ale", ING.WA końcówki słów); pierwsze słowo nazwy (min. 4 litery) — bez rozróżniania.
 */
export function mentionsAsset(question: string, a: Pick<CtxAsset, 'ticker' | 'name'>): boolean {
  const word = (w: string, flags: string) =>
    new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(w)}(?![\\p{L}\\p{N}])`, flags).test(question)
  const base = tickerBase(a.ticker)
  if (base.length >= 2 && word(base.toUpperCase(), 'u')) return true
  const first = firstNameWord(a.name)
  return first.length >= 4 && word(first, 'iu')
}

/**
 * Tickery spoza portfela wspomniane w pytaniu (max 3): wzorce WIELKIMI LITERAMI (NVDA, PKN.WA)
 * oraz nazwy z wielkiej litery („Apple", „Orlen") sprawdzane w wyszukiwarce Yahoo (typ EQUITY).
 * Gdy nazwa wskazuje spółkę, którą użytkownik już ma, NIE dobieramy innej notowanej pod tą nazwą.
 */
export async function detectExtraTickers(question: string, assets: CtxAsset[]): Promise<string[]> {
  const owned = new Set(assets.map(a => a.ticker.toUpperCase()))
  const ownedBases = new Set(assets.map(a => tickerBase(a.ticker).toUpperCase()))
  const found: string[] = []
  const push = (t: string) => { if (!found.includes(t)) found.push(t) }

  for (const m of question.matchAll(/(?<![\p{L}\p{N}])([A-Z]{2,6}(?:\.[A-Z]{1,4})?)(?![\p{L}\p{N}])/gu)) {
    const t = m[1]
    if (IGNORED_UPPER.has(t) || owned.has(t) || ownedBases.has(t)) continue
    push(t)
  }

  const words = [...new Set(
    [...question.matchAll(/(?<![\p{L}\p{N}])(\p{Lu}[\p{Ll}\p{Lu}]{2,})(?![\p{L}\p{N}])/gu)]
      .map(m => m[1])
      .filter(w => !IGNORED_WORDS.has(w) && !IGNORED_UPPER.has(w) && !/^[A-Z]+$/.test(w))
  )].slice(0, 3)
  const results = await Promise.all(words.map(w => searchTickers(w).catch(() => [])))
  for (const res of results) {
    const equity = res.find(r => r.ticker && r.type?.toUpperCase() === 'EQUITY')
    if (!equity || owned.has(equity.ticker.toUpperCase())) continue
    push(equity.ticker)
  }
  return found.slice(0, 3)
}

// ─── Kontekst czatu ───────────────────────────────────────────────────────────

const signed = (v: number, digits = 1) => `${v >= 0 ? '+' : ''}${v.toFixed(digits)}%`

function fmtCap(v: number | null): string {
  if (v == null) return 'brak'
  if (v >= 1e12) return `${(v / 1e12).toFixed(2)}T`
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`
  return v.toFixed(0)
}

const fmtPct = (v: number | null) => (v != null ? `${(v * 100).toFixed(1)}%` : 'brak')

export interface ChatSystemContextParams {
  today: string
  holdings: Holding[]
  cash: CashPosition[]
  structure: PortfolioStructure
  portfolios: CtxPortfolio[]
  cashTransactions: CtxCashTransaction[]
  transactions: CtxTransaction[]
  fx: Map<string, number>
  /** Kolejność wpisów = kolejność sekcji w prompcie */
  priceHistories: Map<string, MonthlyBar[]>
  fundamentals: Map<string, FundamentalData>
  /** Notowania posiadanych pozycji i spółek spoza portfela wspomnianych w pytaniu */
  quotes: Map<string, CtxQuote>
  globalMarket: GlobalMarketData | null
  regime: MarketRegime | null
  news: CtxNews[]
  reports: CtxReport[]
}

/** System prompt AI Agenta z pełnym kontekstem portfela. Czysta funkcja — wspólna dla Electron i dev. */
export function buildChatSystemContext(p: ChatSystemContextParams): string {
  const usdPln = p.fx.get('USD') ?? 4.0
  const eurPln = p.fx.get('EUR') ?? 4.3
  const label = (id: number | null | undefined) => portfolioLabel(id, p.portfolios)
  const owned = new Set(p.holdings.map(h => h.asset.ticker))
  const nameOf = (ticker: string) =>
    p.holdings.find(h => h.asset.ticker === ticker)?.asset.name ?? p.quotes.get(ticker)?.name ?? ticker

  // --- Pozycje ---
  const assetLines = p.holdings.filter(h => !isBond(h.asset)).map(h => {
    const a = h.asset
    const parts = [
      `  ${a.ticker} (${a.name}): ${a.quantity} szt. × ${h.unitPrice.toFixed(2)} ${h.unitCurrency} = ${h.valuePLN.toFixed(0)} PLN`,
      h.pnlPct != null ? `P&L: ${signed(h.pnlPct)}` : null,
      h.changePercent != null ? `Dziś: ${signed(h.changePercent, 2)}` : null,
      a.purchase_date ? `Zakup: ${a.purchase_date}` : null,
      a.gold_grams ? `METAL FIZYCZNY ${a.gold_grams} g/szt.` : null,
      h.priced ? null : 'BRAK BIEŻĄCEGO KURSU — wycena wg ceny zakupu',
      `Konto: ${label(a.portfolio_id)}`,
    ]
    return parts.filter(Boolean).join(' | ')
  })

  // --- Obligacje — wycena deterministyczna, bez Yahoo Finance ---
  const bondLines = p.holdings.filter(h => isBond(h.asset)).map(h => {
    const a = h.asset
    const bv = h.bond
    if (bv) {
      const pnlPLN = h.valuePLN - h.costPLN
      return `  ${a.ticker} (${a.name}): ${a.quantity} szt. × 100 PLN = ${h.valuePLN.toFixed(0)} PLN | P&L: ${pnlPLN >= 0 ? '+' : ''}${pnlPLN.toFixed(2)} PLN | Rok ${bv.bondYearNum}, stopa ${(bv.currentYearRate * 100).toFixed(2)}%, zapada ${bv.maturityDate}${bv.isMatured ? ' [ZAPADŁA]' : ''} | Konto: ${label(a.portfolio_id)}`
    }
    return `  ${a.ticker} (${a.name}): ${a.quantity} szt. × 100 PLN = ${h.costPLN.toFixed(0)} PLN nominał, zakup ${a.purchase_date ?? '?'}, zapada ${a.bond_maturity_date ?? '?'}, opr. roku 1: ${a.bond_year1_rate?.toFixed(2) ?? '?'}% [CPI pending] | Konto: ${label(a.portfolio_id)}`
  })

  // --- Gotówka ---
  const toPln = plnConverter(p.fx)
  const cashLines = p.cash.map(c => {
    const acc = c.account
    const rate = toPln(1, acc.currency)
    const plnNote = acc.currency !== 'PLN' ? ` (~${c.valuePLN.toFixed(0)} PLN)` : ''
    const pnl = calcCashPnl(p.cashTransactions, acc.portfolio_id, acc.currency, rate)
    const pnlNote = pnl
      ? ` | P&L: ${pnl.pnl >= 0 ? '+' : ''}${pnl.pnl.toFixed(2)} PLN (${signed(pnl.pnlPct, 2)}, kurs zakupu: ${pnl.avgRate.toFixed(4)}, obecny: ${rate.toFixed(4)}, śledzone: ${pnl.trackedAmount.toFixed(2)} ${acc.currency})`
      : ''
    return `  ${acc.currency}: ${acc.balance.toFixed(2)}${plnNote}${pnlNote} | Konto: ${label(acc.portfolio_id)}`
  })

  const s = p.structure
  const sections: string[] = [
    `Jesteś asystentem finansowym z pełnym dostępem do portfela inwestycyjnego użytkownika. Odpowiadaj WYŁĄCZNIE po polsku. Używaj markdown do formatowania. Data: ${p.today}.`,
    '',
    `=== PORTFEL (${p.today}) ===`,
    `Wartość pozycji (bez gotówki): ~${s.holdingsPLN.toFixed(0)} PLN | USD/PLN: ${usdPln.toFixed(2)} | EUR/PLN: ${eurPln.toFixed(2)}`,
    ...(assetLines.length > 0 ? assetLines : ['  brak akcji, ETF ani metali']),
    ...(bondLines.length > 0 ? ['', `OBLIGACJE SKARBOWE (${bondLines.length} poz.):`, ...bondLines] : []),
    '',
    'KONTA (portfele) — każda pozycja i gotówka ma przypisane konto:',
    ...s.byAccount.map(a => `  ${formatAccountLine(a)}`),
    '',
    'GOTÓWKA (konta gotówkowe):',
    ...(cashLines.length > 0 ? cashLines : ['  brak depozytów gotówkowych']),
    `  Razem gotówka: ~${s.cashPLN.toFixed(0)} PLN`,
    `ŁĄCZNIE (pozycje + gotówka): ~${s.totalPLN.toFixed(0)} PLN`,
    '',
    `STRUKTURA (udział w całym majątku ~${s.totalPLN.toFixed(0)} PLN):`,
    ...formatStructureLines(s),
  ]

  // --- Transakcje (ostatnie 12 mies.) ---
  const cutoffDate = new Date()
  cutoffDate.setFullYear(cutoffDate.getFullYear() - 1)
  const cutoff = cutoffDate.toISOString().split('T')[0]
  const recentTx = p.transactions
    .filter(t => t.date >= cutoff)
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 60)
  if (recentTx.length > 0) {
    sections.push('', `=== TRANSAKCJE (ostatnie 12 mies., ${recentTx.length} pozycji) ===`,
      ...recentTx.map(t => {
        const fee = t.fee && t.fee > 0 ? `, prowizja ${t.fee} ${t.fee_type === 'percent' ? '%' : t.currency}` : ''
        return `  ${t.date.slice(0, 10)} ${t.type.toUpperCase()} ${t.ticker}: ${t.quantity} szt. × ${t.price} ${t.currency}${fee}`
      }))
  }

  // --- Historia cen ---
  if (p.priceHistories.size > 0) {
    sections.push('', '=== HISTORIA CEN (miesięczna, 2 lata) ===')
    for (const [ticker, monthly] of p.priceHistories) {
      sections.push(`\n${ticker} (${nameOf(ticker)})${owned.has(ticker) ? '' : ' — SPOZA PORTFELA'}:`)
      sections.push('  Miesiąc  | Otwarcie | Zamknięcie | Zmiana')
      for (const m of monthly) {
        sections.push(`  ${m.month}  | ${m.open.toFixed(2)} | ${m.close.toFixed(2)} | ${signed(m.changePercent)}`)
      }
    }
  }

  // --- Makro ---
  if (p.globalMarket) {
    const m = p.globalMarket
    const vixLevel = m.indices.VIX.price < 15 ? 'spokój' : m.indices.VIX.price < 25 ? 'umiarkowany' : m.indices.VIX.price < 35 ? 'wysoki' : 'panika'
    const regimeLine = p.regime ? buildRegimeSummary(p.regime) : null
    sections.push(
      '', '=== MAKROEKONOMIA ===',
      `  VIX: ${m.indices.VIX.price.toFixed(1)} (${vixLevel}) | US10Y: ${m.bonds.US10Y.price.toFixed(2)}%`,
      `  S&P500: ${m.indices.SP500.price.toFixed(0)} (${signed(m.indices.SP500.changePercent, 2)} dziś, ${signed(m.indices.SP500.change1m)} 30d) | WIG20: ${m.indices.WIG20.price.toFixed(0)} (${signed(m.indices.WIG20.change1m)} 30d)`,
      `  DAX: ${m.indices.DAX.price.toFixed(0)} (${signed(m.indices.DAX.change1m)} 30d) | Nikkei: ${m.indices.Nikkei.price.toFixed(0)} (${signed(m.indices.Nikkei.change1m)} 30d) | FTSE: ${m.indices.FTSE.price.toFixed(0)} (${signed(m.indices.FTSE.change1m)} 30d)`,
      `  Ropa WTI: $${m.commodities.oil.price.toFixed(1)} (${signed(m.commodities.oil.change1m)} 30d) | Ropa Brent: $${m.commodities.brent.price.toFixed(1)} (${signed(m.commodities.brent.change1m)} 30d) | Złoto: $${m.commodities.gold.price.toFixed(0)} (${signed(m.commodities.gold.change1m)} 30d) | Miedź 30d: ${signed(m.commodities.copper.change1m)} | Gaz 30d: ${signed(m.commodities.gas.change1m)}`,
      `  EUR/USD: ${m.currencies.EURUSD.price.toFixed(4)} | USD/PLN: ${usdPln.toFixed(2)}`,
      ...(regimeLine ? [`  Reżim rynkowy: ${regimeLine}`] : [])
    )
  }

  // --- Newsy z archiwum ---
  if (p.news.length > 0) {
    sections.push('', `=== POWIĄZANE WIADOMOŚCI (${p.news.length}) ===`,
      ...p.news.map(n => `  [${newsDate(n.pub_date)}] ${n.source ?? ''}: ${n.title}${n.description ? ' — ' + n.description.slice(0, 120) : ''}`))
  }

  // --- Raporty AI (bez raportów portfela i Doradcy — to nie są analizy spółek) ---
  const reports = [...p.reports]
    .filter(r => !r.ticker.startsWith('__'))
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, 10)
  if (reports.length > 0) {
    sections.push('', '=== RAPORTY AI (ostatnie analizy) ===',
      ...reports.map(r => {
        const tag = owned.has(r.ticker) ? '(w portfelu)' : '(NIE w portfelu — tylko analiza)'
        const text = r.report_text.length > 2000 ? r.report_text.slice(0, 2000) + '...' : r.report_text
        return `\n--- Analiza ${r.ticker} ${tag} (${r.created_at.slice(0, 10)}) ---\n${text}`
      }))
  }

  // --- Fundamenty ---
  if (p.fundamentals.size > 0) {
    const fundLines: string[] = []
    for (const [ticker, f] of p.fundamentals) {
      const q = p.quotes.get(ticker)
      const lines: string[] = [`${ticker} (${nameOf(ticker)})${owned.has(ticker) ? '' : ' — SPOZA PORTFELA, wspomniana w pytaniu'}:`]
      if (q) lines.push(`  Cena bieżąca: ${q.price.toFixed(2)} ${q.currency} (${signed(q.changePercent, 2)} dziś)`)
      if (f.marketCap != null || f.beta != null) lines.push(`  Kapitalizacja: ${fmtCap(f.marketCap)} | Beta: ${f.beta?.toFixed(2) ?? 'brak'}`)
      if (f.sector) lines.push(`  Sektor: ${f.sector}${f.industry ? ` / ${f.industry}` : ''}`)
      if (f.week52Low != null && f.week52High != null) lines.push(`  Zakres 52T: ${f.week52Low.toFixed(2)} – ${f.week52High.toFixed(2)}`)
      if (f.pe != null || f.forwardPE != null || f.pegRatio != null)
        lines.push(`  P/E: ${f.pe?.toFixed(2) ?? 'brak'} | Forward P/E: ${f.forwardPE?.toFixed(2) ?? 'brak'} | PEG: ${f.pegRatio?.toFixed(2) ?? 'brak'}`)
      if (f.eps != null)
        lines.push(`  EPS: ${f.eps.toFixed(2)} | Dywidenda: ${f.dividendYield != null ? fmtPct(f.dividendYield) : 'brak'}`)
      if (f.totalRevenue != null)
        lines.push(`  Przychody: ${fmtCap(f.totalRevenue)} (wzrost: ${fmtPct(f.revenueGrowth)}) | Marża netto: ${fmtPct(f.profitMargins)}`)
      if (f.totalDebt != null || f.totalCash != null)
        lines.push(`  Dług: ${fmtCap(f.totalDebt)} | Gotówka: ${fmtCap(f.totalCash)}`)
      if (f.shortPercentOfFloat != null || f.shortRatio != null)
        lines.push(`  Short: ${fmtPct(f.shortPercentOfFloat)} float | ratio: ${f.shortRatio?.toFixed(1) ?? 'brak'} dni`)
      if (f.numberOfAnalysts)
        lines.push(`  Analitycy: ${f.analystRecommendation?.toUpperCase() ?? 'brak'} | cel: ${f.targetMeanPrice?.toFixed(2) ?? 'brak'} | n=${f.numberOfAnalysts}`)
      if (f.earningsHistory?.length) {
        const last = f.earningsHistory[f.earningsHistory.length - 1]
        const surp = last.surprisePercent != null ? ` surprise ${signed(last.surprisePercent * 100)}` : ''
        lines.push(`  Ostatni EPS: ${last.period} est.${last.epsEstimate ?? '?'} wynik ${last.epsActual ?? '?'}${surp}`)
      }
      if (f.earningsTrend?.length) {
        const t = f.earningsTrend[0]
        lines.push(`  Prognoza (${t.period}): EPS ~${t.epsEstimate ?? 'brak'}${t.growth != null ? ` wzrost ${signed(t.growth * 100)}` : ''}`)
      }
      if (f.upgradeDowngradeHistory?.length) {
        const u = f.upgradeDowngradeHistory[0]
        lines.push(`  Ostatni rating: ${u.date} ${u.firm} ${u.fromGrade ? u.fromGrade + '→' : ''}${u.toGrade}`)
      }
      if (f.insiderTransactions?.length) {
        const t = f.insiderTransactions[0]
        lines.push(`  Ostatni insider: ${t.date} ${t.name} (${t.relation}): ${t.transactionText}`)
      }
      fundLines.push(lines.join('\n'))
    }
    sections.push('', '=== DANE FUNDAMENTALNE PER SPÓŁKA ===', ...fundLines)
  }

  sections.push('', '---',
    'Odpowiadaj konkretnie, powołując się na powyższe dane. Nie wymyślaj liczb których nie masz w kontekście. ' +
    'Gdy mówisz o kupnie lub sprzedaży, uwzględnij konto, na którym jest pozycja (IKE/IKZE: preferencje podatkowe ' +
    'i ograniczenia wypłat), oraz strukturę całego portfela. ' +
    'Na końcu KAŻDEJ odpowiedzi dołącz obowiązkowo w osobnym akapicie: "---\\n⚠️ *Informacje generowane przez AI mają charakter wyłącznie informacyjny i nie stanowią porady inwestycyjnej ani rekomendacji w rozumieniu przepisów prawa. Decyzje inwestycyjne podejmuj na własną odpowiedzialność — w razie wątpliwości skonsultuj się z licencjonowanym doradcą finansowym.*"')
  return sections.join('\n')
}

export interface ChatContextInput {
  messages: Array<{ role: string; content: string }>
  /** Wszystkie pozycje, łącznie z obligacjami (obligacje są tu odfiltrowywane przed Yahoo) */
  assets: CtxAsset[]
  portfolios: CtxPortfolio[]
  transactions: CtxTransaction[]
  cashAccounts: CtxCashAccount[]
  cashTransactions: CtxCashTransaction[]
  reports: CtxReport[]
  /** Wyceny obligacji — liczone przez wywołującego (SQLite: CPI z bazy, dev: cache CPI pluginu) */
  bondValues: Map<number, CtxBondValue>
  /** Electron: FTS5 w SQLite; dev: matchNews() na newsach przesłanych z localStorage */
  findNews: (terms: string[]) => CtxNews[] | Promise<CtxNews[]>
  today?: string
}

/** Zbiera dane rynkowe i buduje kontekst czatu — identycznie w Electronie i w trybie dev. */
export async function buildChatContext(input: ChatContextInput): Promise<string> {
  const today = input.today ?? new Date().toISOString().split('T')[0]
  const question = [...input.messages].reverse().find(m => m.role === 'user')?.content ?? ''
  // Obligacje nie istnieją w Yahoo Finance — NIGDY ich tam nie wysyłamy
  const stockTickers = [...new Set(input.assets.filter(a => !isBond(a)).map(a => a.ticker))]

  const [fx, quotes, meta, extras, globalMarket] = await Promise.all([
    fetchFxRates([...input.assets.map(a => a.currency), ...input.cashAccounts.map(c => c.currency)]),
    fetchQuotes(stockTickers),
    fetchHoldingsMeta(stockTickers),
    detectExtraTickers(question, input.assets),
    fetchGlobalMarketData().catch(() => null),
  ])
  await ensureFxRates(fx, [...quotes.values()].map(q => q.currency))

  const holdings = valueHoldings({ assets: input.assets, quotes, fx, bondValues: input.bondValues, meta })
  const cash = valueCash(input.cashAccounts, fx)
  const structure = computeStructure(holdings, cash, input.portfolios)

  // Szczegóły (historia 2 lata + fundamenty): spółki z pytania + największe pozycje, max 5,
  // plus max 3 spółki spoza portfela wspomniane w pytaniu
  const ranked = holdings.filter(h => !isBond(h.asset)).sort((a, b) => b.valuePLN - a.valuePLN)
  const mentioned = ranked.filter(h => mentionsAsset(question, h.asset)).map(h => h.asset.ticker)
  const selected = [...new Set([...mentioned, ...ranked.map(h => h.asset.ticker)])].slice(0, 5)
  const detailTickers = [...new Set([...selected, ...extras])]

  const histories = new Map<string, MonthlyBar[]>()
  const funds = new Map<string, FundamentalData>()
  const allQuotes = new Map(quotes)
  await Promise.all([
    ...detailTickers.map(async t => {
      const candles = await fetchHistory(t, '2y')
      if (candles.length > 0) histories.set(t, aggregateToMonthly(candles))
    }),
    ...detailTickers.map(async t => {
      try { funds.set(t, await fetchFundamentals(t)) } catch { /* nieznany ticker — pomiń */ }
    }),
    ...extras.map(async t => {
      try {
        const q = await fetchQuote(t)
        if (q.price > 0) allQuotes.set(t, { price: q.price, currency: q.currency, changePercent: q.changePercent, name: q.name })
      } catch { /* pomiń */ }
    }),
  ])
  // Kolejność sekcji stała (wspomniane → największe → spoza portfela), niezależna od kolejności odpowiedzi Yahoo
  const ordered = <T,>(m: Map<string, T>) => new Map(detailTickers.filter(t => m.has(t)).map(t => [t, m.get(t)!]))

  const news = await input.findNews(buildNewsTerms(question, ranked.slice(0, 5).map(h => h.asset)))

  return buildChatSystemContext({
    today,
    holdings,
    cash,
    structure,
    portfolios: input.portfolios,
    cashTransactions: input.cashTransactions,
    transactions: input.transactions,
    fx,
    priceHistories: ordered(histories),
    fundamentals: ordered(funds),
    quotes: allQuotes,
    globalMarket,
    regime: globalMarket ? detectMarketRegime(globalMarket) : null,
    news,
    reports: input.reports,
  })
}

// ─── Kontekst portfela dla Doradcy ────────────────────────────────────────────

/** Opis portfela dla Doradcy: pozycje z udziałami, konta, gotówka, struktura. Czysta funkcja. */
export function formatAdvisorPortfolio(p: {
  holdings: Holding[]
  cash: CashPosition[]
  structure: PortfolioStructure
  portfolios: CtxPortfolio[]
}): string {
  const s = p.structure
  if (p.holdings.length === 0 && p.cash.length === 0) {
    return 'Portfel użytkownika jest pusty — rekomendacja będzie jego pierwszą inwestycją.'
  }
  const label = (id: number | null | undefined) => portfolioLabel(id, p.portfolios)
  const pct = (v: number) => (s.totalPLN > 0 ? (v / s.totalPLN) * 100 : 0)

  const holdingLines = [...p.holdings]
    .sort((a, b) => b.valuePLN - a.valuePLN)
    .map(h => {
      const a = h.asset
      const kind = isBond(a)
        ? `obligacja ${a.bond_type ?? ''}`.trim() + (h.bond ? `, zapada ${h.bond.maturityDate}` : a.bond_maturity_date ? `, zapada ${a.bond_maturity_date}` : '')
        : a.gold_grams
          ? `metal fizyczny, ${a.gold_grams} g/szt.`
          : [h.assetClass, h.meta?.sector, h.region].filter(Boolean).join(', ')
      return [
        `- ${a.ticker} — ${a.name}: ${a.quantity} szt., ~${h.valuePLN.toFixed(0)} PLN (${pct(h.valuePLN).toFixed(1)}%)`,
        kind,
        h.pnlPct != null ? `P&L ${signed(h.pnlPct)}` : null,
        h.priced ? null : 'wycena przybliżona',
        `konto: ${label(a.portfolio_id)}`,
      ].filter(Boolean).join(' | ')
    })

  const cashLines = p.cash.map(c =>
    `- ${label(c.account.portfolio_id)}: ${c.account.balance.toFixed(2)} ${c.account.currency}` +
    (c.account.currency !== 'PLN' ? ` (~${c.valuePLN.toFixed(0)} PLN)` : ''))

  return [
    `Łącznie: ~${s.totalPLN.toFixed(0)} PLN (pozycje ~${s.holdingsPLN.toFixed(0)} PLN + gotówka ~${s.cashPLN.toFixed(0)} PLN)`,
    '',
    'POZYCJE (udział w całym majątku):',
    ...(holdingLines.length > 0 ? holdingLines : ['- brak pozycji']),
    '',
    'GOTÓWKA NA KONTACH:',
    ...(cashLines.length > 0 ? cashLines : ['- brak']),
    '',
    'KONTA:',
    ...s.byAccount.map(a => `- ${formatAccountLine(a)}`),
    '',
    'STRUKTURA:',
    ...formatStructureLines(s, '- '),
  ].join('\n')
}

/** Pobiera notowania i metadane pozycji, wycenia portfel i formatuje go dla Doradcy. */
export async function describePortfolioForAdvisor(input: {
  assets: CtxAsset[]
  portfolios: CtxPortfolio[]
  cashAccounts: CtxCashAccount[]
  bondValues: Map<number, CtxBondValue>
  fx: Map<string, number>
}): Promise<string> {
  const stockTickers = [...new Set(input.assets.filter(a => !isBond(a)).map(a => a.ticker))]
  const [quotes, meta] = await Promise.all([fetchQuotes(stockTickers), fetchHoldingsMeta(stockTickers)])
  await ensureFxRates(input.fx, [
    ...input.assets.map(a => a.currency),
    ...input.cashAccounts.map(c => c.currency),
    ...[...quotes.values()].map(q => q.currency),
  ])
  const holdings = valueHoldings({ assets: input.assets, quotes, fx: input.fx, bondValues: input.bondValues, meta })
  const cash = valueCash(input.cashAccounts, input.fx)
  const structure = computeStructure(holdings, cash, input.portfolios)
  return formatAdvisorPortfolio({ holdings, cash, structure, portfolios: input.portfolios })
}
