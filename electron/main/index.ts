// electron/main/index.ts
import { app, BrowserWindow, ipcMain, Menu, shell } from 'electron'
import { join, dirname } from 'path'

// Tryb portable — dane obok .exe w folderze "Data/" zamiast %APPDATA%
if (app.isPackaged) {
  app.setPath('userData', join(dirname(app.getPath('exe')), 'Data'))
}
import {
  fetchQuote,
  fetchHistory,
  searchTickers,
  fetchFundamentals,
  fetchDividends,
  calculateTechnicals,
  fetchAssetMeta,
  fetchPortfolioHistory,
  fetchGlobalMarketData,
  fetchStockProfile,
} from './finance'
import { computeGlobalScores, detectMarketRegime, buildRegimeSummary } from './globalScore'
import type { HistoryPeriod, GlobalMarketData, MarketRegime, FundamentalData } from '../../src/lib/types'
import { gramsToTroyOz } from '../../src/lib/types'
import {
  initDatabase,
  getAllAssets,
  addAsset,
  updateAsset,
  deleteAsset,
  getAllTransactions,
  getTransactionsByTicker,
  addTransaction,
  updateTransaction,
  deleteTransaction,
  deleteTransactionsByTicker,
  getTransactionById,
  getLatestReportByTicker,
  getAllReports,
  addReport,
  getSetting,
  setSetting,
  getAllSettings,
  getPortfolios,
  createPortfolio,
  renamePortfolio,
  deletePortfolio,
  updatePortfolioTags,
  getCashAccounts,
  addCashTransaction,
  getCashTransactions,
  deleteCashTransaction,
  archiveNews,
  searchNews,
  pruneOldNews,
  getAssetById,
  upsertCpi,
  getCpiForYear,
  getNbpRateForDate,
  upsertNbpRate,
  getCachedBondRate,
  cacheBondRate,
  getCachedBondMargin,
  cacheBondMargin,
  getCpiForMonth,
  upsertMonthlyCpi,
  getImpreciseMonthlyCpi,
  getScreenerCache,
  upsertScreenerEntry,
  clearScreenerCache,
  getScreenerMetadata,
  upsertScreenerMetadata,
  getDividendCache,
  upsertDividendEntry,
  getDividendCacheAge,
  type DBPortfolioAsset,
  type DBPortfolio,
} from './database'
import {
  buildChatContext,
  describePortfolioForAdvisor,
  fetchFxRates,
  portfolioLabel,
  parseTags,
  calcCashPnl,
  type CtxBondValue,
  type CtxPortfolio,
} from './portfolioContext'
import { analyzeStock, analyzePortfolio, analyzeRegion, chatWithPortfolio, WORKER_MODEL, MANAGER_MODEL, WORLD_MODEL, type ChatMessage, type GlobalMacroContext } from './ai'
import { buildAIConfig, assertAIConfig, listRemoteModels, ensureDisclaimer, isWebSearchActive, type AIConfig, type StreamProgress } from './aiProvider'
import { calculateBondValue, fetchNbpRates, fetchBondYear1Rate, fetchGusAnnualCpi, fetchGusMonthCpi, fetchStooqMonthCpi, fetchTradingEconomicsCpi } from './bonds'
import { fetchAndScoreExchange, EXCHANGE_CONFIG, withConcurrencyLimit } from './stockScreener'
import { selectCandidates, buildAdvisorPrompt, advisorTickers } from './stockAdvisor'
import { callChatCompletion } from './aiProvider'
import type { StockProfile, AdvisorFilters } from '../../src/lib/types'
import type { StockScoringResult } from '../../src/lib/types'
import { fetchNewsForRegion } from './news'
import type { NewsRegion } from './news'

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Aktywna konfiguracja AI z tabeli settings (OpenRouter albo serwer lokalny). */
function getAIConfig(): AIConfig {
  const cfg = buildAIConfig(getAllSettings())
  assertAIConfig(cfg)
  return cfg
}

// Anulowanie trwających żądań AI. Generowanie na modelu lokalnym potrafi trwać
// kilkanaście minut — użytkownik musi mieć jak je przerwać.
const activeRequests = new Map<string, AbortController>()

/** Zwraca opcje wywołania AI: raportowanie postępu do renderera + sygnał anulowania. */
function makeCallOptions(
  event: Electron.IpcMainInvokeEvent,
  requestId: string | undefined,
  role: string,
  stage?: () => string | undefined
) {
  const controller = new AbortController()
  if (requestId) activeRequests.set(requestId, controller)
  return {
    controller,
    release: () => { if (requestId) activeRequests.delete(requestId) },
    opts: {
      signal: controller.signal,
      onProgress: (p: StreamProgress) => {
        if (event.sender.isDestroyed()) return
        event.sender.send('ai:progress', { requestId, role, stage: stage?.(), ...p })
      },
    },
  }
}

function buildMacroContext(m: GlobalMarketData, regime: MarketRegime): GlobalMacroContext {
  return {
    vix: m.indices.VIX.price,
    us10y: m.bonds.US10Y.price,
    sp500Change1m: m.indices.SP500.change1m,
    oil: { price: m.commodities.oil.price, change1m: m.commodities.oil.change1m },
    brent: { price: m.commodities.brent.price, change1m: m.commodities.brent.change1m },
    gold: { price: m.commodities.gold.price, change1m: m.commodities.gold.change1m },
    copper: { change1m: m.commodities.copper.change1m },
    gas: { change1m: m.commodities.gas.change1m },
    nikkeiChange1m: m.indices.Nikkei.change1m,
    ftseChange1m: m.indices.FTSE.change1m,
    regimeSummary: buildRegimeSummary(regime),
  }
}

// ─── Kontekst portfela dla AI ─────────────────────────────────────────────────
// Budowanie kontekstu czatu i opisu portfela dla Doradcy siedzi w portfolioContext.ts —
// wspólnym dla Electrona i trybu dev, żeby oba backendy wysyłały modelowi te same dane.

function toCtxPortfolios(portfolios: DBPortfolio[]): CtxPortfolio[] {
  return portfolios.map(p => ({ id: p.id, name: p.name, tags: parseTags(p.tags) }))
}

/** Wyceny obligacji z danych CPI/NBP w SQLite. Brak danych (PENDING_GUS_DATA) → pozycja wyceniona nominałem. */
function bondValuesFor(assets: DBPortfolioAsset[]): Map<number, CtxBondValue> {
  const today = new Date().toISOString().split('T')[0]
  const values = new Map<number, CtxBondValue>()
  for (const bond of assets.filter(a => a.asset_type === 'bond')) {
    try {
      values.set(bond.id, calculateBondValue(bond, today, getCpiForYear, getNbpRateForDate, () => getCachedBondMargin(bond.ticker), getCpiForMonth))
    } catch { /* PENDING_GUS_DATA lub brak danych */ }
  }
  return values
}

function createWindow(): void {
  const mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1024,
    minHeight: 700,
    show: false,
    title: 'Finance Portfolio Tracker',
    backgroundColor: '#111827',
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  // Linki w odpowiedziach AI (źródła z wyszukiwania w internecie) otwieramy w przeglądarce
  // systemowej. Bez tego kliknięcie podmieniało okno aplikacji na stronę www — bez menu
  // i przycisku „wstecz" nie było jak wrócić do aplikacji.
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  const openExternal = (url: string) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
  }
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url)
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const internal = url.startsWith('file://') || (devUrl != null && url.startsWith(devUrl))
    if (!internal) {
      event.preventDefault()
      openExternal(url)
    }
  })

  if (process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
    mainWindow.webContents.openDevTools()
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function registerIpcHandlers(): void {
  // ── portfolios ────────────────────────────────────────────────────────────
  ipcMain.handle('db:portfolios:getAll', () => getPortfolios())
  ipcMain.handle('db:portfolios:create', (_event, { name }) => createPortfolio(name))
  ipcMain.handle('db:portfolios:rename', (_event, { id, name }) => { renamePortfolio(id, name); return { success: true } })
  ipcMain.handle('db:portfolios:delete', (_event, { id }) => { deletePortfolio(id); return { success: true } })
  ipcMain.handle('db:portfolios:updateTags', (_event, { id, tags }) => { updatePortfolioTags(id, tags); return { success: true } })

  // ── cash ──────────────────────────────────────────────────────────────────
  ipcMain.handle('db:cash:getAccounts', (_event, { portfolioId } = {}) => getCashAccounts(portfolioId))
  ipcMain.handle('db:cash:addTransaction', (_event, data) => addCashTransaction(data))
  ipcMain.handle('db:cash:getTransactions', (_event, { portfolioId } = {}) => getCashTransactions(portfolioId))
  ipcMain.handle('db:cash:deleteTransaction', (_event, { id }) => { deleteCashTransaction(id); return { success: true } })

  // ── portfolio_assets ──────────────────────────────────────────────────────
  ipcMain.handle('db:assets:getAll', (_event, portfolioId?: number) => {
    return getAllAssets(portfolioId)
  })

  ipcMain.handle('db:assets:add', (_event, asset) => {
    return addAsset(asset)
  })

  ipcMain.handle('db:assets:update', (_event, id, updates) => {
    return updateAsset(id, updates)
  })

  ipcMain.handle('db:assets:delete', (_event, id) => {
    const assets = getAllAssets()
    const asset = assets.find(a => a.id === id)
    deleteAsset(id)
    if (asset) deleteTransactionsByTicker(asset.ticker)
    return { success: true }
  })

  // ── transactions ──────────────────────────────────────────────────────────
  ipcMain.handle('db:transactions:getAll', () => {
    return getAllTransactions()
  })

  ipcMain.handle('db:transactions:getByTicker', (_event, ticker) => {
    return getTransactionsByTicker(ticker)
  })

  ipcMain.handle('db:transactions:add', (_event, tx) => {
    return addTransaction(tx)
  })

  ipcMain.handle('db:transactions:update', (_event, id, updates) => {
    const tx = getTransactionById(id)
    const result = updateTransaction(id, updates)
    if (tx) {
      const allTxs = getTransactionsByTicker(tx.ticker)
      const buyTxs = allTxs.filter(t => t.type === 'buy')
      const sellTxs = allTxs.filter(t => t.type === 'sell')
      const totalQty = buyTxs.reduce((s, t) => s + t.quantity, 0) - sellTxs.reduce((s, t) => s + t.quantity, 0)
      const totalBuyQty = buyTxs.reduce((s, t) => s + t.quantity, 0)
      const avgPrice = totalBuyQty > 0 ? buyTxs.reduce((s, t) => s + t.quantity * t.price, 0) / totalBuyQty : 0
      const assets = getAllAssets()
      const asset = assets.find(a => a.ticker === tx.ticker)
      if (asset) {
        if (totalQty <= 0.000001) {
          deleteAsset(asset.id)
        } else {
          updateAsset(asset.id, { quantity: totalQty, purchase_price: avgPrice })
        }
      }
    }
    return result
  })

  ipcMain.handle('db:transactions:delete', (_event, id) => {
    const tx = getTransactionById(id)
    deleteTransaction(id)
    if (tx) {
      const assets = getAllAssets()
      const asset = assets.find(a => a.ticker === tx.ticker)
      if (asset) {
        const delta = tx.type === 'buy' ? -tx.quantity : tx.quantity
        const newQty = asset.quantity + delta
        if (newQty <= 0.000001) {
          deleteAsset(asset.id)
        } else {
          updateAsset(asset.id, { quantity: newQty })
        }
      }
    }
    return { success: true }
  })

  // ── ai_reports ────────────────────────────────────────────────────────────
  ipcMain.handle('db:reports:getAll', () => {
    return getAllReports()
  })

  ipcMain.handle('db:reports:getLatestByTicker', (_event, ticker) => {
    return getLatestReportByTicker(ticker)
  })

  ipcMain.handle('db:reports:add', (_event, report) => {
    return addReport(report)
  })

  // ── settings ──────────────────────────────────────────────────────────────
  ipcMain.handle('db:settings:get', (_event, key) => {
    return getSetting(key)
  })

  ipcMain.handle('db:settings:set', (_event, key, value) => {
    setSetting(key, value)
    return { success: true }
  })

  ipcMain.handle('db:settings:getAll', () => {
    return getAllSettings()
  })

  // ── finance (yahoo-finance2 + technicalindicators) ─────────────────────────
  ipcMain.handle('finance:quote', (_event, ticker: string) =>
    fetchQuote(ticker)
  )

  ipcMain.handle('finance:history', (_event, ticker: string, period: HistoryPeriod) =>
    fetchHistory(ticker, period)
  )

  ipcMain.handle('finance:search', (_event, query: string) =>
    searchTickers(query)
  )

  ipcMain.handle('finance:fundamentals', (_event, ticker: string) =>
    fetchFundamentals(ticker)
  )

  ipcMain.handle('finance:dividends', (_event, ticker: string) =>
    fetchDividends(ticker)
  )

  ipcMain.handle('finance:technicals', async (_event, ticker: string, period: HistoryPeriod) => {
    const candles = await fetchHistory(ticker, period)
    return calculateTechnicals(candles)
  })

  ipcMain.handle('finance:assetMeta', (_event, ticker: string) =>
    fetchAssetMeta(ticker)
  )

  ipcMain.handle('finance:portfolioHistory', async (_event, portfolioId?: number, period?: string) => {
    const assets = getAllAssets(portfolioId)
    const cashTxs = getCashTransactions(portfolioId)
    const bondCalc = (asset: any, date: string): number => {
      try {
        const lookupMargin = () => getCachedBondMargin(asset.ticker)
        return calculateBondValue(asset, date, getCpiForYear, getNbpRateForDate, lookupMargin, getCpiForMonth).totalValue
      } catch {
        return asset.quantity * 100
      }
    }
    return fetchPortfolioHistory(assets, period ?? '1y', cashTxs, bondCalc)
  })

  // ── AI (OpenRouter) ───────────────────────────────────────────────────────
  ipcMain.handle('ai:analyzeStock', async (event, ticker: string, requestId?: string) => {
    const cfg = getAIConfig()

    const assetInDb = getAllAssets().find(a => a.ticker === ticker)

    const [fundamentals, history, quote, marketData] = await Promise.all([
      fetchFundamentals(ticker),
      fetchHistory(ticker, '1y'),
      fetchQuote(ticker),
      fetchGlobalMarketData().catch(() => null),
    ])
    const technicals = calculateTechnicals(history)
    const regime = marketData ? detectMarketRegime(marketData) : null
    const newsItems = searchNews(ticker, 8)
    const newsHeadlines = newsItems.map(n => `[${n.pub_date?.slice(0, 10) ?? '?'}] ${n.source ?? ''}: ${n.title}`)

    const { opts, release } = makeCallOptions(event, requestId, 'worker', () => ticker)
    let reportText: string
    try {
      reportText = await analyzeStock({
        ticker,
        cfg,
        opts,
        name: quote.name,
        currentPrice: quote.price,
        currency: quote.currency,
        fundamentals,
        technicals,
        gold_grams: assetInDb?.gold_grams ?? null,
        marketContext: marketData && regime ? buildMacroContext(marketData, regime) : null,
        newsHeadlines,
      })
    } finally {
      release()
    }

    return addReport({ ticker, model: cfg.models.worker, report_text: reportText })
  })

  ipcMain.handle('ai:cancel', (_event, requestId: string) => {
    activeRequests.get(requestId)?.abort()
    activeRequests.delete(requestId)
    return { success: true }
  })

  ipcMain.handle('ai:listModels', async (_event, baseUrl: string, apiKey: string) =>
    listRemoteModels(baseUrl, apiKey)
  )

  ipcMain.handle('ai:getConfig', () => {
    const cfg = buildAIConfig(getAllSettings())
    // Klucz API nie opuszcza main process — renderer potrzebuje tylko nazw modeli.
    return { provider: cfg.provider, models: cfg.models, baseUrl: cfg.baseUrl, webSearch: cfg.webSearch }
  })

  // ── news (RSS) + auto-archiwizacja ────────────────────────────────────────
  ipcMain.handle('news:fetchRegion', async (_event, region: NewsRegion) => {
    const items = await fetchNewsForRegion(region)
    try {
      archiveNews(items.map(item => ({
        title: item.title,
        description: item.description,
        source: item.source,
        link: item.link,
        pubDate: item.pubDate,
      })), region)
    } catch { /* archiving best-effort — nie blokuj fetch */ }
    return items
  })

  // ── AI Chat (RAG Agent) ────────────────────────────────────────────────────
  ipcMain.handle('ai:chat', async (event, messages: ChatMessage[], requestId?: string) => {
    const cfg = getAIConfig()

    const assets = getAllAssets()
    if (assets.length === 0) throw new Error('Portfel jest pusty. Dodaj aktywa, aby korzystać z AI Agent.')

    // Ten sam builder co w trybie dev (portfolioContext.ts) — różni się tylko źródło danych: SQLite
    const systemContext = await buildChatContext({
      messages,
      assets,
      portfolios: toCtxPortfolios(getPortfolios()),
      transactions: getAllTransactions(),
      cashAccounts: getCashAccounts(),
      cashTransactions: getCashTransactions(),
      reports: getAllReports(),
      bondValues: bondValuesFor(assets),
      // FTS5: terminy łączone OR (frazy w cudzysłowie zostają frazami)
      findNews: terms => (terms.length > 0 ? searchNews(terms.join(' OR '), 15) : []),
    })

    // Konserwacja: usuń stare newsy
    pruneOldNews(90)

    const { opts, release } = makeCallOptions(event, requestId, 'chat')
    try {
      return await chatWithPortfolio(messages, systemContext, cfg, opts)
    } finally {
      release()
    }
  })

  // ── global market ─────────────────────────────────────────────────────────
  ipcMain.handle('finance:globalMarket', async () => {
    const marketData = await fetchGlobalMarketData()
    const regime = detectMarketRegime(marketData)
    const regions = computeGlobalScores(marketData, regime)
    return { regions, marketData, computedAt: marketData.fetchedAt, regime }
  })

  ipcMain.handle('ai:analyzeRegion', async (event, regionId: string, newsHeadlines: string[], requestId?: string) => {
    const cfg = getAIConfig()
    const marketData = await fetchGlobalMarketData()
    const regime = detectMarketRegime(marketData)
    const regions = computeGlobalScores(marketData, regime)
    const region = regions.find(r => r.id === regionId)
    if (!region) throw new Error(`Nieznany region: ${regionId}`)
    const { opts, release } = makeCallOptions(event, requestId, 'world', () => region.name)
    try {
      const text = await analyzeRegion({ cfg, opts, region, marketData, newsHeadlines })
      return { text, model: cfg.models.world }
    } finally {
      release()
    }
  })

  ipcMain.handle('ai:analyzePortfolio', async (event, requestId?: string) => {
    const cfg = getAIConfig()

    const allAssets = getAllAssets()
    if (allAssets.length === 0) throw new Error('Portfel jest pusty.')

    // Obligacje nie są analizowane przez Worker AI — mają deterministyczną wycenę
    const bondAssets = allAssets.filter(a => a.asset_type === 'bond')
    const assets = allAssets.filter(a => a.asset_type !== 'bond')

    // Konto (portfel + tagi) przy każdej pozycji — bez tego model nie wie, które pozycje są na IKE/IKZE
    const ctxPortfolios = toCtxPortfolios(getPortfolios())
    const account = (portfolioId: number | null | undefined) => portfolioLabel(portfolioId, ctxPortfolios)

    // Podsumowanie obligacji dla Manager AI
    const todayBonds = new Date().toISOString().split('T')[0]
    let bondTotalPLN = 0
    const bondSummaryLines: string[] = []
    for (const a of bondAssets) {
      const costBasis = a.quantity * 100
      try {
        const bv = calculateBondValue(a, todayBonds, getCpiForYear, getNbpRateForDate, () => getCachedBondMargin(a.ticker), getCpiForMonth)
        bondTotalPLN += bv.totalValue
        const pnlPLN = bv.totalValue - costBasis
        bondSummaryLines.push(`- ${a.ticker} (${a.bond_type}, ${a.name}): ${a.quantity} szt., wartość ${bv.totalValue.toFixed(0)} PLN | P&L: ${pnlPLN >= 0 ? '+' : ''}${pnlPLN.toFixed(2)} PLN | Rok ${bv.bondYearNum}, stopa ${(bv.currentYearRate * 100).toFixed(2)}%, zapada ${bv.maturityDate} | konto: ${account(a.portfolio_id)}`)
      } catch {
        bondTotalPLN += costBasis
        bondSummaryLines.push(`- ${a.ticker} (${a.bond_type}, ${a.name}): ${a.quantity} szt., nominał ${costBasis} PLN [CPI pending] | konto: ${account(a.portfolio_id)}`)
      }
    }
    const bondsSummary = bondSummaryLines.length > 0 ? bondSummaryLines.join('\n') : undefined

    // Kursy walut → PLN (wspólne z czatem: 7 walut + brakujące dociągane, GBp = pensy LSE)
    const cashAccounts = getCashAccounts()
    const fxRatesAI = await fetchFxRates([...allAssets.map(a => a.currency), ...cashAccounts.map(c => c.currency)])
    const toPln = (amount: number, currency: string) => amount * (fxRatesAI.get(currency) ?? 1)

    const enrichedAssets: Array<{
      ticker: string
      name: string
      quantity: number
      currentPrice: number
      purchasePrice: number
      currency: string
      portfolioSharePercent: number
      workerReport: string
      gold_grams: number | null
      account: string
    }> = []

    // Etap Worker: raporty per spółka. Przy modelu lokalnym każdy trwa minuty, więc
    // raportujemy postęp „spółka N/M" i pozwalamy przerwać między spółkami.
    let stageLabel: string | undefined
    const { opts, controller, release } = makeCallOptions(event, requestId, 'manager', () => stageLabel)

    try {
    // Raporty spółek są generowane OD NOWA przy każdej analizie portfela — analiza ma
    // odzwierciedlać stan bieżący, a nie raporty sprzed tygodnia (potencjalnie z innego modelu).
    for (const [idx, asset] of assets.entries()) {
      if (controller.signal.aborted) throw new Error('Anulowano.')
      stageLabel = `Analiza spółki ${idx + 1}/${assets.length} — ${asset.ticker}`
      const [fundamentals, history, quote, marketData] = await Promise.all([
        fetchFundamentals(asset.ticker),
        fetchHistory(asset.ticker, '1y'),
        fetchQuote(asset.ticker),
        fetchGlobalMarketData().catch(() => null),
      ])
      const technicals = calculateTechnicals(history)
      const assetRegime = marketData ? detectMarketRegime(marketData) : null
      const newsItems = searchNews(asset.ticker, 8)
      const reportText = await analyzeStock({
        ticker: asset.ticker,
        cfg,
        opts,
        name: quote.name,
        currentPrice: quote.price,
        currency: quote.currency,
        fundamentals,
        technicals,
        gold_grams: asset.gold_grams ?? null,
        marketContext: marketData && assetRegime ? buildMacroContext(marketData, assetRegime) : null,
        newsHeadlines: newsItems.map(n => `[${n.pub_date?.slice(0, 10) ?? '?'}] ${n.source ?? ''}: ${n.title}`),
      })
      const report = addReport({ ticker: asset.ticker, model: cfg.models.worker, report_text: reportText })
      // Cena pobrana już wyżej razem z fundamentami — bez ponownego zapytania do Yahoo.
      // Dla metali fizycznych: spot USD/oz → cena USD/monetę → PLN/monetę
      const ozPerCoin = asset.gold_grams ? gramsToTroyOz(asset.gold_grams) : null
      const currentPriceUSD = ozPerCoin ? quote.price * ozPerCoin : quote.price
      const currentPricePLN = toPln(currentPriceUSD, ozPerCoin ? 'USD' : quote.currency)
      const purchasePricePLN = toPln(asset.purchase_price, asset.currency)
      enrichedAssets.push({
        ticker: asset.ticker,
        name: asset.name,
        quantity: asset.quantity,
        currentPrice: currentPricePLN,
        purchasePrice: purchasePricePLN,
        currency: 'PLN',
        portfolioSharePercent: 0,
        workerReport: report.report_text,
        gold_grams: asset.gold_grams ?? null,
        account: account(asset.portfolio_id),
      })
    }

    const stocksValuePLN = enrichedAssets.reduce((sum, a) => sum + a.quantity * a.currentPrice, 0)
    const stocksCostPLN  = enrichedAssets.reduce((sum, a) => sum + a.quantity * a.purchasePrice, 0)

    // Gotówka na kontach
    const cashTxsForAI = getCashTransactions()
    let cashTotalPLN = 0
    const cashSummaryLines: string[] = []
    for (const acc of cashAccounts.filter(c => c.balance !== 0)) {
      const currentRatePln = fxRatesAI.get(acc.currency) ?? 1
      const valuePLN = acc.balance * currentRatePln
      cashTotalPLN += valuePLN
      const plnNote = acc.currency !== 'PLN' ? ` (~${valuePLN.toFixed(0)} PLN)` : ''
      const pnl = calcCashPnl(cashTxsForAI, acc.portfolio_id, acc.currency, currentRatePln)
      const pnlNote = pnl
        ? ` | P&L: ${pnl.pnl >= 0 ? '+' : ''}${pnl.pnl.toFixed(2)} PLN (${pnl.pnlPct >= 0 ? '+' : ''}${pnl.pnlPct.toFixed(2)}%, kurs zakupu: ${pnl.avgRate.toFixed(4)}, obecny: ${currentRatePln.toFixed(4)})`
        : ''
      cashSummaryLines.push(`- ${acc.currency}: ${acc.balance.toFixed(2)}${plnNote}${pnlNote} | konto: ${account(acc.portfolio_id)}`)
    }
    const cashSummary = cashSummaryLines.length > 0 ? cashSummaryLines.join('\n') : undefined

    const totalValuePLN = stocksValuePLN + bondTotalPLN + cashTotalPLN
    const totalCostPLN  = stocksCostPLN + bondAssets.reduce((sum, a) => sum + a.quantity * 100, 0)
    // portfolioSharePercent odnosi się do całości (akcje + obligacje + gotówka)
    enrichedAssets.forEach(a => {
      a.portfolioSharePercent = (a.quantity * a.currentPrice / totalValuePLN) * 100
    })

    stageLabel = 'Analiza całego portfela'
    const reportText = await analyzePortfolio({
      cfg,
      opts,
      assets: enrichedAssets,
      totalValuePLN,
      // P&L aktywów inwestycyjnych (akcje + obligacje) — gotówka nie jest zyskiem
      totalPnlPercent: totalCostPLN > 0 ? ((stocksValuePLN + bondTotalPLN - totalCostPLN) / totalCostPLN) * 100 : 0,
      portfolios: ctxPortfolios,
      bondsSummary,
      cashSummary,
    })

    return addReport({ ticker: '__PORTFOLIO__', model: cfg.models.manager, report_text: reportText })
    } finally {
      release()
    }
  })

  // ── obligacje skarbowe ─────────────────────────────────────────────────────
  ipcMain.handle('bonds:getBatchValues', async (_event, assetIds: number[]) => {
    const today = new Date().toISOString().split('T')[0]
    const results = []
    for (const id of assetIds) {
      const asset = getAssetById(id)
      if (!asset || asset.asset_type !== 'bond') { results.push({ id, error: 'not_a_bond' }); continue }
      let attempts = 0
      while (attempts < 4) {
        try {
          const lookupMargin = () => getCachedBondMargin(asset.ticker)
          results.push({ id, ...calculateBondValue(asset, today, getCpiForYear, getNbpRateForDate, lookupMargin, getCpiForMonth) })
          break
        } catch (err) {
          const msg = String(err)
          const pending = msg.match(/PENDING_GUS_DATA:(\d{4})-(\d{2})/)
          if (pending && attempts < 3) {
            if (attempts > 0) await new Promise(r => setTimeout(r, 1000 * attempts))
            const yr = parseInt(pending[1]), mo = parseInt(pending[2])
            const cpi = await fetchGusMonthCpi(yr, mo)
            if (cpi !== null) {
              upsertMonthlyCpi(yr, mo, cpi, 'gus_sdp')
            } else {
              // GUS SDP jeszcze nie ma danych — fallback 1: stooq
              const stooqCpi = await fetchStooqMonthCpi(yr, mo)
              if (stooqCpi !== null) {
                upsertMonthlyCpi(yr, mo, stooqCpi, 'stooq')
              } else {
                // stooq też nie odpowiada — fallback 2: TradingEconomics
                const teCpi = await fetchTradingEconomicsCpi(yr, mo)
                if (teCpi !== null) upsertMonthlyCpi(yr, mo, teCpi, 'tradingeconomics')
              }
            }
            // Liczymy tylko nieudane próby — starsza obligacja potrzebuje CPI z wielu lat
            if (getCpiForMonth(yr, mo) === null) attempts++
          } else {
            results.push({ id, error: msg }); break
          }
        }
      }
    }
    return results
  })

  ipcMain.handle('bonds:syncNbpRate', async () => {
    const rates = await fetchNbpRates()
    for (const { date, rate } of rates) upsertNbpRate(date, rate)
    return { success: true }
  })

  ipcMain.handle('bonds:updateCpi', (_event, year: number, value: number) => {
    upsertCpi(year, value)
    return { success: true }
  })

  ipcMain.handle('bonds:fetchYear1Rate', async (_event, ticker: string) => {
    const t = ticker.toUpperCase()
    // Zawsze najpierw źródło (rate + margin razem); cache tylko gdy strona MF nie odpowiada
    const { year1Rate, margin } = await fetchBondYear1Rate(t)
    if (year1Rate !== null) cacheBondRate(t, year1Rate)
    if (margin !== null) cacheBondMargin(t, margin)
    return year1Rate ?? getCachedBondRate(t)
  })

  // ─── Doradca dywidendowy ──────────────────────────────────────────────────
  // Osobna ścieżka danych od Scoringu: model dostaje realne wypłaty dywidend,
  // a nie nasz wewnętrzny scoring.


  ipcMain.handle('advisor:fetchCandidates', async (_event, { exchange, forceRefresh = false }: {
    exchange: string
    forceRefresh?: boolean
  }) => {
    const cfgExchange = EXCHANGE_CONFIG[exchange]
    if (!cfgExchange) {
      return { exchange, exchangeLabel: exchange, profiles: [], lastFetchedAt: null, error: `Nieznana giełda: ${exchange}` }
    }

    const oldest = getDividendCacheAge(exchange)

    // Dane pobierane są ZAWSZE na żywo — rekomendacja ma dotyczyć stanu bieżącego.
    // Zapis w dividend_cache służy wyłącznie jako awaryjny fallback, gdy Yahoo nie odpowie.
    try {
      const tickers = advisorTickers(cfgExchange.tickers, exchange)
      const tasks = tickers.map(t => () => fetchStockProfile(t, exchange))
      const settled = await withConcurrencyLimit(tasks, 5)
      const profiles = settled
        .filter((r): r is PromiseFulfilledResult<StockProfile> => r.status === 'fulfilled')
        .map(r => r.value)

      for (const p of profiles) upsertDividendEntry(exchange, p.ticker, JSON.stringify(p))

      return {
        exchange,
        exchangeLabel: cfgExchange.label,
        profiles,
        lastFetchedAt: new Date().toISOString(),
        error: profiles.length === 0 ? 'Nie udało się pobrać danych z Yahoo Finance.' : null,
      }
    } catch (e: any) {
      const cached = getDividendCache(exchange)
      return {
        exchange,
        exchangeLabel: cfgExchange.label,
        profiles: cached.map(r => JSON.parse(r.data_json) as StockProfile),
        lastFetchedAt: oldest,
        error: e?.message ?? 'Błąd pobierania danych.',
      }
    }
  })

  ipcMain.handle('advisor:analyze', async (event, { exchange, query, tickers, filters, requestId }: {
    exchange: string
    query: string
    tickers?: string[]
    filters?: AdvisorFilters
    requestId?: string
  }) => {
    const cfg = getAIConfig()
    if (!query || !query.trim()) {
      throw new Error('Opisz, czego szukasz — np. „spółka dywidendowa z sektora energetycznego".')
    }
    const cfgExchange = EXCHANGE_CONFIG[exchange]
    const label = cfgExchange?.label ?? exchange

    const cached = getDividendCache(exchange)
    if (cached.length === 0) {
      throw new Error('Brak danych o spółkach dla tej giełdy. Najpierw pobierz dane.')
    }
    let profiles = cached.map(r => JSON.parse(r.data_json) as StockProfile)
    // Ręczne zaznaczenie w tabeli ma pierwszeństwo przed automatycznym doborem
    if (tickers && tickers.length > 0) {
      const wanted = new Set(tickers.map(t => t.toUpperCase()))
      profiles = profiles.filter(p => wanted.has(p.ticker.toUpperCase()))
    } else {
      profiles = selectCandidates(profiles, filters ?? {})
    }
    if (profiles.length === 0) {
      throw new Error('Brak spółek do analizy dla tych ustawień.')
    }

    const allAssets = getAllAssets()
    const portfolioTickers = allAssets.map(a => a.ticker)
    const cashAccounts = getCashAccounts()
    const dataDate = getDividendCacheAge(exchange)?.slice(0, 10) ?? new Date().toISOString().slice(0, 10)

    // Kursy walut → PLN: notowania kandydatów (przeliczenie budżetu) + waluty portfela (jego wycena).
    // fetchFxRates dopisuje też GBp — LSE kwotuje w pensach (1 GBp = 1/100 GBP).
    const fx = await fetchFxRates([
      ...profiles.map(p => p.currency),
      ...allAssets.map(a => a.currency),
      ...cashAccounts.map(c => c.currency),
    ])

    // Aktualny portfel: pozycje z udziałami, konta (IKE/IKZE), gotówka, struktura
    const portfolioSection = await describePortfolioForAdvisor({
      assets: allAssets,
      portfolios: toCtxPortfolios(getPortfolios()),
      cashAccounts,
      bondValues: bondValuesFor(allAssets),
      fx,
    })

    const { system, user } = buildAdvisorPrompt({
      userQuery: query,
      profiles,
      exchangeLabel: label,
      portfolioTickers,
      dataDate,
      fxRates: Object.fromEntries(fx),
      webSearch: isWebSearchActive(cfg, 'advisor'),
      portfolioSection,
      manualSelection: !!(tickers && tickers.length > 0),
    })

    const { opts, release } = makeCallOptions(event, requestId, 'advisor', () => `Doradca — ${label}`)
    try {
      const text = await callChatCompletion(
        [{ role: 'system', content: system }, { role: 'user', content: user }],
        'advisor',
        cfg,
        opts
      )
      return addReport({
        ticker: `__ADVISOR_${exchange}__`,
        model: cfg.models.advisor,
        report_text: ensureDisclaimer(text, 'analysis'),
      })
    } finally {
      release()
    }
  })

  // ─── Screener (Stock Scoring) ─────────────────────────────────────────────

  ipcMain.handle('screener:fetch', async (_event, { exchange, lookbackDays = 30, forceRefresh = false }: {
    exchange: string
    lookbackDays?: number
    forceRefresh?: boolean
  }) => {
    const cfg = EXCHANGE_CONFIG[exchange]
    if (!cfg) return { exchange, exchangeLabel: exchange, stocks: [], lastFetchedAt: null, isLoading: false, error: `Unknown exchange: ${exchange}` }

    const meta = getScreenerMetadata(exchange)
    const now = Date.now()

    // Sprawdź TTL cache (4h w ciągu dnia, 24h poza godzinami)
    const hour = new Date().getUTCHours()
    const isMarketHours = hour >= 9 && hour < 22
    const ttlMs = isMarketHours ? 4 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000
    const cacheStale = !meta
      || meta.lookback_days !== lookbackDays
      || (now - new Date(meta.last_full_fetch).getTime()) > ttlMs

    // Zwróć cache jeśli świeży
    if (!forceRefresh && !cacheStale) {
      const cached = getScreenerCache(exchange)
      if (cached.length > 0) {
        const stocks = cached.map(row => JSON.parse(row.data_json) as StockScoringResult)
        return {
          exchange,
          exchangeLabel: cfg.label,
          stocks,
          lastFetchedAt: meta?.last_full_fetch ?? null,
          isLoading: false,
          error: null,
        }
      }
    }

    // Fetch fresh
    try {
      const stocks = await fetchAndScoreExchange(exchange, { lookbackDays, forceRefresh })

      // Zapisz do cache
      clearScreenerCache(exchange)
      for (const s of stocks) {
        upsertScreenerEntry(exchange, s.ticker, s.name, s.marketCap, JSON.stringify(s))
      }
      upsertScreenerMetadata(exchange, lookbackDays)

      return {
        exchange,
        exchangeLabel: cfg.label,
        stocks,
        lastFetchedAt: new Date().toISOString(),
        isLoading: false,
        error: null,
      }
    } catch (e: any) {
      // Przy błędzie zwróć stary cache jeśli istnieje
      const cached = getScreenerCache(exchange)
      const stocks = cached.map(row => JSON.parse(row.data_json) as StockScoringResult)
      return {
        exchange,
        exchangeLabel: cfg.label,
        stocks,
        lastFetchedAt: meta?.last_full_fetch ?? null,
        isLoading: false,
        error: e?.message ?? 'Fetch failed',
      }
    }
  })
}

app.whenReady().then(() => {
  Menu.setApplicationMenu(null)
  // Inicjalizuj bazę PRZED otwarciem okna
  initDatabase()
  registerIpcHandlers()
  createWindow()
  // Synchronizuj stopę NBP asynchronicznie — nie blokuje startu
  fetchNbpRates().then(rates => {
    for (const { date, rate } of rates) upsertNbpRate(date, rate)
  }).catch(() => {})

  // Synchronizuj roczne CPI z GUS BDL — aktualizuje historyczne dane inflacji
  fetchGusAnnualCpi().then(cpiData => {
    for (const { year, value } of cpiData) upsertCpi(year, value)
  }).catch(() => {})

  // Odśwież tymczasowe dane CPI z mniej precyzyjnych źródeł (stooq, tradingeconomics)
  // gdy GUS SDP już je opublikował. Próbuj też nadpisać tradingeconomics → stooq.
  ;(async () => {
    for (const { year, month } of getImpreciseMonthlyCpi()) {
      const cpi = await fetchGusMonthCpi(year, month)
      if (cpi !== null) {
        upsertMonthlyCpi(year, month, cpi, 'gus_sdp')
        continue
      }
      const stooqCpi = await fetchStooqMonthCpi(year, month)
      if (stooqCpi !== null) upsertMonthlyCpi(year, month, stooqCpi, 'stooq')
    }
  })().catch(() => {})


  // Usuń obligacje po dacie zapadalności
  const today = new Date().toISOString().slice(0, 10)
  getAllAssets()
    .filter(a => a.asset_type === 'bond' && a.bond_maturity_date != null && a.bond_maturity_date <= today)
    .forEach(a => deleteAsset(a.id))

  // Odśwież marże posiadanych obligacji — także już zapisane, bo mogły pochodzić z błędnego odczytu
  // strony MF (patrz komentarz przy fetchBondYear1Rate w bonds.ts)
  const bonds = getAllAssets().filter(a => a.asset_type === 'bond')
  for (const ticker of new Set(bonds.map(b => b.ticker))) {
    fetchBondYear1Rate(ticker)
      .then(({ year1Rate, margin }) => {
        if (margin !== null) cacheBondMargin(ticker, margin)
        // 14,5% to stopa kredytu PKO BP wzięta za oprocentowanie obligacji — żadna emisja jej nie miała
        if (year1Rate !== null) {
          bonds
            .filter(b => b.ticker === ticker && b.bond_year1_rate === 14.5)
            .forEach(b => updateAsset(b.id, { bond_year1_rate: year1Rate }))
        }
      })
      .catch(() => {})
  }

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
