import type { Plugin } from 'vite'
import type { IncomingMessage } from 'http'
import type { HistoryPeriod } from '../src/lib/types'
import { gramsToTroyOz } from '../src/lib/types'
import type { CtxAsset, CtxBondValue, CtxCashAccount, CtxNews, CtxPortfolio } from './main/portfolioContext'

// ─── Cache danych CPI dla dev mode ───────────────────────────────────────────
// Roczne CPI: fallback + fetch z GUS BDL przy starcie
// Miesięczne CPI: puste na starcie, wypełniane on-demand z GUS SDP przy obliczeniach obligacji

const _annualCpi: Record<number, number> = {
  2015: -0.9, 2016: -0.6, 2017: 2.0, 2018: 1.6, 2019: 2.3,
  2020: 3.4, 2021: 5.1, 2022: 14.4, 2023: 11.4, 2024: 3.6, 2025: 4.9,
}
const _monthlyCpi: Record<string, { value: number; source: 'gus_sdp' | 'stooq' | 'tradingeconomics' }> = {}

function getDevCpiData() {
  return { annual: _annualCpi, monthly: _monthlyCpi }
}

// Awaryjny bufor profili spółek dla dev mode — odpowiednik tabeli dividend_cache
// w Electronie. Dane pobierane są zawsze na żywo; bufor służy tylko gdy Yahoo nie odpowie.
const _dividendCache: Record<string, { profiles: unknown[]; fetchedAt: string }> = {}

/**
 * Wycena jednej obligacji w trybie dev: CPI z cache pluginu, przy PENDING_GUS_DATA dociąga miesięczne
 * CPI (GUS → stooq → TradingEconomics) i próbuje ponownie. Stopy NBP pobierane z static.nbp.pl.
 * Zwraca { id, ...BondValueResult } albo { id, error }.
 */
async function devCalcBond(a: Record<string, unknown>, marginCache: Record<string, number>): Promise<Record<string, unknown>> {
  const { calculateBondValue, announcedCpi, fetchNbpRates, fetchGusMonthCpi, fetchStooqMonthCpi, fetchTradingEconomicsCpi } = await import('./main/bonds')
  const today = new Date().toISOString().split('T')[0]
  const lookupCpi = (year: number) => _annualCpi[year] ?? null
  const nbpRates = (await fetchNbpRates()).sort((x, y) => y.date.localeCompare(x.date))  // od najnowszej
  const lookupNbpRate = (date: string) => nbpRates.find(r => r.date <= date)?.rate ?? null
  const lookupMonthlyCpi = (year: number, month: number) =>
    announcedCpi(year, month) ?? _monthlyCpi[`${year}-${String(month).padStart(2, '0')}`]?.value ?? null
  let attempts = 0
  while (attempts < 4) {
    try {
      const ticker = (a.ticker as string ?? '').toUpperCase()
      const lookupMargin = () => marginCache[ticker] ?? null
      return { id: a.id, ...calculateBondValue(
        a as unknown as Parameters<typeof calculateBondValue>[0],
        today, lookupCpi, lookupNbpRate, lookupMargin, lookupMonthlyCpi
      )}
    } catch (e) {
      const msg = String(e)
      const pending = msg.match(/PENDING_GUS_DATA:(\d{4})-(\d{2})/)
      if (pending && attempts < 3) {
        if (attempts > 0) await new Promise(r => setTimeout(r, 1000 * attempts))
        const yr = parseInt(pending[1]), mo = parseInt(pending[2])
        const cpi = await fetchGusMonthCpi(yr, mo)
        if (cpi !== null) {
          _monthlyCpi[`${pending[1]}-${pending[2]}`] = { value: cpi, source: 'gus_sdp' }
        } else {
          const stooqCpi = await fetchStooqMonthCpi(yr, mo)
          if (stooqCpi !== null) {
            _monthlyCpi[`${pending[1]}-${pending[2]}`] = { value: stooqCpi, source: 'stooq' }
          } else {
            const teCpi = await fetchTradingEconomicsCpi(yr, mo)
            if (teCpi !== null) _monthlyCpi[`${pending[1]}-${pending[2]}`] = { value: teCpi, source: 'tradingeconomics' }
          }
        }
        // Liczymy tylko nieudane próby — starsza obligacja potrzebuje CPI z wielu lat
        if (lookupMonthlyCpi(yr, mo) === null) attempts++
      } else {
        return { id: a.id, error: msg }
      }
    }
  }
  return { id: a.id, error: 'max retries' }
}

/** Wyceny wszystkich obligacji z listy (pozostałe pozycje pomijane). Brak danych CPI → brak wpisu = nominał. */
async function devBondValues(assets: Array<Record<string, unknown>>, marginCache: Record<string, number>): Promise<Map<number, CtxBondValue>> {
  const results = await Promise.all(assets.filter(a => a.asset_type === 'bond').map(a => devCalcBond(a, marginCache)))
  const values = new Map<number, CtxBondValue>()
  for (const r of results) {
    if (!r.error) values.set(r.id as number, r as unknown as CtxBondValue)
  }
  return values
}

/** Portfele z localStorage → format wspólny z Electronem (tagi jako tablica). */
function ctxPortfoliosFromBody(json: string | undefined, parseTags: (raw: unknown) => string[]): CtxPortfolio[] {
  const raw: Array<{ id: number; name: string; tags?: unknown }> = json ? JSON.parse(json) : []
  return raw.map(p => ({ id: p.id, name: p.name, tags: parseTags(p.tags) }))
}

/**
 * Konfiguracja AI dla trybu dev. Nie ma tu SQLite, więc frontend przesyła surowe
 * ustawienia z localStorage, a złożeniem zajmuje się ten sam buildAIConfig co w Electronie.
 */
async function cfgFromBody(body: Record<string, string>) {
  const { buildAIConfig, assertAIConfig } = await import('./main/aiProvider')
  const raw = body.aiSettings ? JSON.parse(body.aiSettings) as Record<string, string> : {}
  // Zgodność wstecz: starsze wywołania przesyłały sam klucz OpenRoutera
  if (!raw.openrouter_api_key && body.apiKey) raw.openrouter_api_key = body.apiKey
  const cfg = buildAIConfig(raw)
  assertAIConfig(cfg)
  return cfg
}

function readBody(req: IncomingMessage): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', chunk => { data += chunk })
    req.on('end', () => {
      try { resolve(JSON.parse(data || '{}')) }
      catch { reject(new Error('Invalid JSON body')) }
    })
    req.on('error', reject)
  })
}

/**
 * Vite dev server plugin — udostępnia trasy /api/* używając yahoo-finance2.
 * Działa tylko w trybie dev (configureServer nie jest wywoływany podczas buildu).
 * Dzięki temu npm run dev w przeglądarce korzysta z realnych danych jak Electron .exe.
 */
export function financeDevApiPlugin(): Plugin {
  return {
    name: 'finance-dev-api',
    configureServer(server) {
      // Zaktualizuj roczne CPI + odśwież nieprecyzyjne miesięczne CPI w tle przy starcie
      import('./main/bonds').then(async ({ fetchGusAnnualCpi, fetchGusMonthCpi, fetchStooqMonthCpi }) => {
        fetchGusAnnualCpi().then(data => { for (const { year, value } of data) _annualCpi[year] = value }).catch(() => {})
        // Odśwież dane z mniej precyzyjnych źródeł (stooq, tradingeconomics) gdy GUS SDP już je opublikował
        for (const [key, entry] of Object.entries(_monthlyCpi)) {
          if (entry.source === 'gus_sdp') continue
          const [yearStr, monthStr] = key.split('-')
          const yr = parseInt(yearStr), mo = parseInt(monthStr)
          const cpi = await fetchGusMonthCpi(yr, mo)
          if (cpi !== null) {
            _monthlyCpi[key] = { value: cpi, source: 'gus_sdp' }
            continue
          }
          if (entry.source === 'tradingeconomics') {
            const stooqCpi = await fetchStooqMonthCpi(yr, mo)
            if (stooqCpi !== null) _monthlyCpi[key] = { value: stooqCpi, source: 'stooq' }
          }
        }
      }).catch(() => {})

      server.middlewares.use(async (req, res, next) => {
        if (!req.url?.startsWith('/api/')) return next()

        const { pathname, searchParams } = new URL(req.url, 'http://localhost')
        const endpoint = pathname.slice(4) // '/api/quote' → '/quote'
        const ticker = searchParams.get('ticker') ?? ''
        const query = searchParams.get('query') ?? ''
        const period = (searchParams.get('period') ?? '1y') as HistoryPeriod

        res.setHeader('Content-Type', 'application/json')

        try {
          // Dynamiczny import — finance.ts używa yahoo-finance2 (ESM)
          const finance = await import('./main/finance')
          let data: unknown

          switch (endpoint) {
            case '/quote':
              data = await finance.fetchQuote(ticker)
              break
            case '/history':
              data = await finance.fetchHistory(ticker, period)
              break
            case '/search':
              data = await finance.searchTickers(query)
              break
            case '/fundamentals':
              data = await finance.fetchFundamentals(ticker)
              break
            case '/dividends':
              data = await finance.fetchDividends(ticker)
              break
            case '/technicals': {
              const candles = await finance.fetchHistory(ticker, period)
              data = finance.calculateTechnicals(candles)
              break
            }
            case '/asset-meta':
              data = await finance.fetchAssetMeta(ticker)
              break
            case '/portfolio-history': {
              const body = await readBody(req)
              const assets = JSON.parse(body.assets ?? '[]')
              const cashTxs: Array<{ type: 'deposit' | 'withdrawal'; amount: number; currency: string; date: string }> =
                JSON.parse(body.cashTransactions ?? '[]')
              const pfPeriod = body.period ?? '1y'
              const marginCache: Record<string, number> = body.marginCache ? JSON.parse(body.marginCache) : {}
              const { annual: annualCpi, monthly: monthlyCpi } = getDevCpiData()
              const { calculateBondValue: calcBV } = await import('./main/bonds')
              const lookupCpi = (year: number) => annualCpi[year] ?? null
              const lookupMonthlyCpi = (year: number, month: number) =>
                monthlyCpi[`${year}-${String(month).padStart(2, '0')}`]?.value ?? null
              const bondCalc = (asset: any, date: string): number => {
                try {
                  const lookupMargin = () => marginCache[(asset.ticker as string)?.toUpperCase()] ?? null
                  return calcBV(asset, date, lookupCpi, () => 5.75, lookupMargin, lookupMonthlyCpi).totalValue
                } catch {
                  return asset.quantity * 100
                }
              }
              data = await finance.fetchPortfolioHistory(assets, pfPeriod, cashTxs, bondCalc)
              break
            }
            case '/portfolios': {
              // Dev mode: localStorage handles portfolios on frontend — return empty list
              data = []
              break
            }
            case '/cash/accounts': {
              data = []
              break
            }
            case '/cash/transactions': {
              data = null
              break
            }
            case '/ai/analyze-stock': {
              const body = await readBody(req)
              const { ticker: t, gold_grams: goldGramsStr, news_headlines: newsHeadlinesJson } = body
              if (!t) { res.statusCode = 400; res.end(JSON.stringify({ error: 'Brak ticker' })); return }
              const aiCfg = await cfgFromBody(body)
              const goldGrams = goldGramsStr ? parseFloat(goldGramsStr) : null
              const newsHeadlines: string[] = newsHeadlinesJson ? JSON.parse(newsHeadlinesJson) : []
              const ai = await import('./main/ai')
              const { detectMarketRegime, buildRegimeSummary } = await import('./main/globalScore')
              const [fundamentals, history, quote, marketData] = await Promise.all([
                finance.fetchFundamentals(t),
                finance.fetchHistory(t, '1y'),
                finance.fetchQuote(t),
                finance.fetchGlobalMarketData().catch(() => null),
              ])
              const technicals = finance.calculateTechnicals(history)
              const regime = marketData ? detectMarketRegime(marketData) : null
              const marketContext = marketData && regime ? {
                vix: marketData.indices.VIX.price,
                us10y: marketData.bonds.US10Y.price,
                sp500Change1m: marketData.indices.SP500.change1m,
                oil: { price: marketData.commodities.oil.price, change1m: marketData.commodities.oil.change1m },
                brent: marketData.commodities.brent ? { price: marketData.commodities.brent.price, change1m: marketData.commodities.brent.change1m } : null,
                gold: { price: marketData.commodities.gold.price, change1m: marketData.commodities.gold.change1m },
                copper: { change1m: marketData.commodities.copper.change1m },
                gas: { change1m: marketData.commodities.gas.change1m },
                nikkeiChange1m: marketData.indices.Nikkei.change1m,
                ftseChange1m: marketData.indices.FTSE.change1m,
                regimeSummary: buildRegimeSummary(regime),
              } : null
              const report_text = await ai.analyzeStock({
                ticker: t, cfg: aiCfg, name: quote.name,
                currentPrice: quote.price, currency: quote.currency,
                fundamentals, technicals,
                gold_grams: goldGrams,
                marketContext,
                newsHeadlines,
              })
              data = { report_text, model: aiCfg.models.worker, ticker: t }
              break
            }
            case '/ai/analyze-portfolio': {
              const body = await readBody(req)
              const { assets: assetsJson, bondAssets: bondAssetsJson, cashAccounts: cashJson } = body
              if (!assetsJson) { res.statusCode = 400; res.end(JSON.stringify({ error: 'Brak assets' })); return }
              const aiCfg = await cfgFromBody(body)
              const ai = await import('./main/ai')
              const assetsList: Array<{ ticker: string; name: string; quantity: number; purchase_price: number; currency: string; gold_grams?: number | null; portfolio_id?: number | null }> =
                JSON.parse(assetsJson)
              const bondAssetsList: Array<{ id: number; ticker: string; name: string; quantity: number; bond_type?: string | null; portfolio_id?: number | null }> =
                JSON.parse(bondAssetsJson ?? '[]')
              const cashAccountsList: Array<{ id: number; portfolio_id: number; currency: string; balance: number }> =
                JSON.parse(cashJson ?? '[]')
              const pc = await import('./main/portfolioContext')
              // Konto (portfel + tagi) przy każdej pozycji — model musi wiedzieć, co jest na IKE/IKZE
              const ctxPortfolios = ctxPortfoliosFromBody(body.portfolios, pc.parseTags)
              const account = (id: number | null | undefined) => pc.portfolioLabel(id, ctxPortfolios)
              const marginCache: Record<string, number> = body.marginCache ? JSON.parse(body.marginCache) : {}

              // Kursy walut → PLN (wspólne z Electronem: 7 walut + brakujące dociągane, GBp = pensy LSE)
              const fxMapAI = await pc.fetchFxRates([...assetsList.map(a => a.currency), ...cashAccountsList.map(c => c.currency)])
              const toPln = pc.plnConverter(fxMapAI)

              const enrichedAssets = await Promise.all(assetsList.map(async (assetFromList) => {
                const t = assetFromList.ticker
                const [fundamentals, history, quote] = await Promise.all([
                  finance.fetchFundamentals(t),
                  finance.fetchHistory(t, '1y'),
                  finance.fetchQuote(t),
                ])
                const technicals = finance.calculateTechnicals(history)
                // Raport generowany OD NOWA — analiza portfela ma odzwierciedlać stan bieżący
                const workerReport = await ai.analyzeStock({
                  ticker: t, cfg: aiCfg, name: quote.name,
                  currentPrice: quote.price, currency: quote.currency,
                  fundamentals, technicals,
                  gold_grams: assetFromList.gold_grams ?? null,
                })
                const ozPerCoin = assetFromList.gold_grams ? gramsToTroyOz(assetFromList.gold_grams) : null
                const currentPriceUSD = ozPerCoin ? quote.price * ozPerCoin : quote.price
                const currentPricePLN = toPln(currentPriceUSD, ozPerCoin ? 'USD' : quote.currency)
                const purchasePricePLN = toPln(assetFromList.purchase_price, assetFromList.currency || 'USD')
                return {
                  ticker: t,
                  name: assetFromList.name || quote.name,
                  quantity: assetFromList.quantity,
                  currentPrice: currentPricePLN,
                  purchasePrice: purchasePricePLN,
                  currency: 'PLN',
                  portfolioSharePercent: 0,
                  workerReport,
                  gold_grams: assetFromList.gold_grams ?? null,
                  account: account(assetFromList.portfolio_id),
                }
              }))
              const stocksValuePLN = enrichedAssets.reduce((s, a) => s + a.quantity * a.currentPrice, 0)
              const stocksCostPLN = enrichedAssets.reduce((s, a) => s + a.quantity * a.purchasePrice, 0)

              // Obligacje — wycena jak w Electronie (calculateBondValue), nominał tylko przy braku danych CPI
              const bondValues = await devBondValues(bondAssetsList as unknown as Array<Record<string, unknown>>, marginCache)
              let bondTotalPLN = 0
              const bondSummaryLines = bondAssetsList.map(b => {
                const cost = b.quantity * 100
                const bv = bondValues.get(b.id)
                bondTotalPLN += bv?.totalValue ?? cost
                if (!bv) return `- ${b.ticker} (${b.bond_type ?? 'obligacja'}, ${b.name}): ${b.quantity} szt., nominał ${cost.toFixed(0)} PLN [CPI pending] | konto: ${account(b.portfolio_id)}`
                const pnl = bv.totalValue - cost
                return `- ${b.ticker} (${b.bond_type ?? 'obligacja'}, ${b.name}): ${b.quantity} szt., wartość ${bv.totalValue.toFixed(0)} PLN | P&L: ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} PLN | Rok ${bv.bondYearNum}, stopa ${(bv.currentYearRate * 100).toFixed(2)}%, zapada ${bv.maturityDate} | konto: ${account(b.portfolio_id)}`
              })
              const bondsSummary = bondSummaryLines.length > 0 ? bondSummaryLines.join('\n') : undefined

              // Gotówka — per konto, jak w Electronie
              const cashLive = cashAccountsList.filter(a => a.balance !== 0)
              const cashTotalPLN = cashLive.reduce((s, a) => s + toPln(a.balance, a.currency), 0)
              const cashSummary = cashLive.length > 0
                ? cashLive.map(a => `- ${a.currency}: ${a.balance.toFixed(2)}${a.currency !== 'PLN' ? ` (~${toPln(a.balance, a.currency).toFixed(0)} PLN)` : ''} | konto: ${account(a.portfolio_id)}`).join('\n')
                : undefined

              const totalValuePLN = stocksValuePLN + bondTotalPLN + cashTotalPLN
              const investedCostPLN = stocksCostPLN + bondAssetsList.reduce((s, b) => s + b.quantity * 100, 0)
              // Udział liczony od całości (akcje + obligacje + gotówka) — tak jak w Electronie
              enrichedAssets.forEach(a => { a.portfolioSharePercent = (a.quantity * a.currentPrice / (totalValuePLN || 1)) * 100 })
              const report_text = await ai.analyzePortfolio({
                cfg: aiCfg, assets: enrichedAssets, totalValuePLN,
                // P&L aktywów inwestycyjnych — gotówka nie jest zyskiem
                totalPnlPercent: investedCostPLN > 0 ? ((stocksValuePLN + bondTotalPLN - investedCostPLN) / investedCostPLN) * 100 : 0,
                portfolios: ctxPortfolios,
                bondsSummary,
                cashSummary,
              })
              data = { report_text, model: aiCfg.models.manager }
              break
            }
            case '/advisor/candidates': {
              const body = await readBody(req)
              const { exchange } = body
              if (!exchange) { res.statusCode = 400; res.end(JSON.stringify({ error: 'Brak exchange' })); return }
              const { EXCHANGE_CONFIG, withConcurrencyLimit } = await import('./main/stockScreener')
              const { advisorTickers } = await import('./main/stockAdvisor')
              const exCfg = EXCHANGE_CONFIG[exchange]
              if (!exCfg) { res.statusCode = 400; res.end(JSON.stringify({ error: `Nieznana giełda: ${exchange}` })); return }

              // Zawsze na żywo — rekomendacja ma dotyczyć stanu bieżącego.
              // _dividendCache służy tylko jako awaryjny fallback, gdy Yahoo nie odpowie.
              const tasks = advisorTickers(exCfg.tickers, exchange).map(t => () => finance.fetchStockProfile(t, exchange))
              const settled = await withConcurrencyLimit(tasks, 5)
              const profiles = settled
                .filter(r => r.status === 'fulfilled')
                .map(r => (r as PromiseFulfilledResult<unknown>).value)
              _dividendCache[exchange] = { profiles, fetchedAt: new Date().toISOString() }
              data = {
                exchange, exchangeLabel: exCfg.label,
                profiles, lastFetchedAt: _dividendCache[exchange].fetchedAt,
                error: profiles.length === 0 ? 'Nie udało się pobrać danych z Yahoo Finance.' : null,
              }
              break
            }
            case '/advisor/analyze': {
              const body = await readBody(req)
              const { exchange, query, tickers: tickersJson, filters: filtersJson, portfolioTickers: pfJson } = body
              if (!exchange) { res.statusCode = 400; res.end(JSON.stringify({ error: 'Brak exchange' })); return }
              if (!query || !query.trim()) {
                res.statusCode = 400
                res.end(JSON.stringify({ error: 'Opisz, czego szukasz — np. „spółka dywidendowa z sektora energetycznego".' }))
                return
              }
              const advisorCfg = await cfgFromBody(body)
              const { EXCHANGE_CONFIG } = await import('./main/stockScreener')
              const { selectCandidates, buildAdvisorPrompt } = await import('./main/stockAdvisor')
              const { callChatCompletion, ensureDisclaimer, isWebSearchActive } = await import('./main/aiProvider')
              const pc = await import('./main/portfolioContext')

              const cached = _dividendCache[exchange]
              if (!cached || cached.profiles.length === 0) {
                res.statusCode = 400
                res.end(JSON.stringify({ error: 'Brak danych o spółkach. Najpierw pobierz dane.' }))
                return
              }

              let profiles = cached.profiles as any[]
              const tickers: string[] = tickersJson ? JSON.parse(tickersJson) : []
              const filters = filtersJson ? JSON.parse(filtersJson) : {}
              // Ręczne zaznaczenie w tabeli ma pierwszeństwo przed automatycznym doborem
              if (tickers.length > 0) {
                const wanted = new Set(tickers.map(t => t.toUpperCase()))
                profiles = profiles.filter(p => wanted.has(String(p.ticker).toUpperCase()))
              } else {
                profiles = selectCandidates(profiles, filters)
              }
              if (profiles.length === 0) {
                res.statusCode = 400
                res.end(JSON.stringify({ error: 'Brak spółek do analizy dla tych ustawień.' }))
                return
              }
              // Portfel z localStorage. Starszy frontend przysyłał same tickery (portfolioTickers)
              const pfAssets: CtxAsset[] | null = body.assets ? JSON.parse(body.assets) : null
              const pfCash: CtxCashAccount[] = JSON.parse(body.cashAccounts ?? '[]')
              const portfolioTickers: string[] = pfAssets ? pfAssets.map(a => a.ticker) : (pfJson ? JSON.parse(pfJson) : [])

              // Kursy walut → PLN: notowania kandydatów (budżet) + waluty portfela; GBp = pensy LSE
              const fx = await pc.fetchFxRates([
                ...profiles.map((p: any) => p.currency as string),
                ...(pfAssets ?? []).map(a => a.currency),
                ...pfCash.map(c => c.currency),
              ])
              const marginCache: Record<string, number> = body.marginCache ? JSON.parse(body.marginCache) : {}
              const portfolioSection = pfAssets
                ? await pc.describePortfolioForAdvisor({
                    assets: pfAssets,
                    portfolios: ctxPortfoliosFromBody(body.portfolios, pc.parseTags),
                    cashAccounts: pfCash,
                    bondValues: await devBondValues(pfAssets as unknown as Array<Record<string, unknown>>, marginCache),
                    fx,
                  })
                : undefined

              const { system, user } = buildAdvisorPrompt({
                userQuery: query,
                profiles,
                exchangeLabel: EXCHANGE_CONFIG[exchange]?.label ?? exchange,
                portfolioTickers,
                dataDate: cached.fetchedAt.slice(0, 10),
                fxRates: Object.fromEntries(fx),
                webSearch: isWebSearchActive(advisorCfg, 'advisor'),
                portfolioSection,
                manualSelection: tickers.length > 0,
              })
              const text = await callChatCompletion(
                [{ role: 'system', content: system }, { role: 'user', content: user }],
                'advisor', advisorCfg, {}
              )
              data = { report_text: ensureDisclaimer(text, 'analysis'), model: advisorCfg.models.advisor }
              break
            }
            case '/ai/list-models': {
              const body = await readBody(req)
              const { listRemoteModels } = await import('./main/aiProvider')
              data = await listRemoteModels(body.baseUrl ?? '', body.apiKey ?? '')
              break
            }
            case '/news': {
              const region = searchParams.get('region') ?? 'world'
              const { fetchNewsForRegion } = await import('./main/news')
              data = await fetchNewsForRegion(region as import('./main/news').NewsRegion)
              break
            }
            case '/global-market': {
              const { fetchGlobalMarketData } = await import('./main/finance')
              const { computeGlobalScores, detectMarketRegime } = await import('./main/globalScore')
              const marketData = await fetchGlobalMarketData()
              const regime = detectMarketRegime(marketData)
              const regions = computeGlobalScores(marketData, regime)
              data = { regions, marketData, computedAt: marketData.fetchedAt, regime }
              break
            }
            case '/ai/chat': {
              const body = await readBody(req)
              if (!body.messages) { res.statusCode = 400; res.end(JSON.stringify({ error: 'Brak messages' })); return }
              const chatCfg = await cfgFromBody(body)
              const ai = await import('./main/ai')
              const pc = await import('./main/portfolioContext')
              const messages: Array<{ role: 'user' | 'assistant'; content: string }> = JSON.parse(body.messages)
              // Zgodność wstecz: starszy frontend wysyłał obligacje osobno (bondAssets)
              const assets: CtxAsset[] = [...JSON.parse(body.assets ?? '[]'), ...JSON.parse(body.bondAssets ?? '[]')]
              const marginCache: Record<string, number> = body.marginCache ? JSON.parse(body.marginCache) : {}
              const newsCache: CtxNews[] = JSON.parse(body.newsCache ?? '[]')

              // Ten sam builder co w Electronie (portfolioContext.ts) — różni się tylko źródło: localStorage
              const systemContext = await pc.buildChatContext({
                messages,
                assets,
                portfolios: ctxPortfoliosFromBody(body.portfolios, pc.parseTags),
                transactions: JSON.parse(body.transactions ?? '[]'),
                cashAccounts: JSON.parse(body.cashAccounts ?? '[]'),
                cashTransactions: JSON.parse(body.cashTransactions ?? '[]'),
                reports: JSON.parse(body.reports ?? '[]'),
                bondValues: await devBondValues(assets as unknown as Array<Record<string, unknown>>, marginCache),
                findNews: terms => pc.matchNews(newsCache, terms, 15),
              })
              data = await ai.chatWithPortfolio(messages, systemContext, chatCfg)
              break
            }
            case '/ai/analyze-region': {
              const body = await readBody(req)
              const { regionId, newsHeadlines: headlinesJson } = body
              if (!regionId) { res.statusCode = 400; res.end(JSON.stringify({ error: 'Brak regionId' })); return }
              const regionCfg = await cfgFromBody(body)
              const { fetchGlobalMarketData: fgm } = await import('./main/finance')
              const { computeGlobalScores: cgs, detectMarketRegime: dmr } = await import('./main/globalScore')
              const { analyzeRegion: ar } = await import('./main/ai')
              const md = await fgm()
              const regime = dmr(md)
              const regions = cgs(md, regime)
              const region = regions.find(r => r.id === regionId)
              if (!region) { res.statusCode = 400; res.end(JSON.stringify({ error: `Nieznany region: ${regionId}` })); return }
              const headlines: string[] = headlinesJson ? JSON.parse(headlinesJson) : []
              const text = await ar({ cfg: regionCfg, region, marketData: md, newsHeadlines: headlines })
              data = { text, model: regionCfg.models.world }
              break
            }
            case '/bonds/batch-values': {
              const body = await readBody(req)
              const assetIds: number[] = body.assetIds ? JSON.parse(body.assetIds) : []
              const assetsData: Array<Record<string, unknown>> = body.assets ? JSON.parse(body.assets) : []
              const marginCache: Record<string, number> = body.marginCache ? JSON.parse(body.marginCache) : {}
              data = await Promise.all(
                assetsData.filter(a => assetIds.includes(a.id as number)).map(a => devCalcBond(a, marginCache))
              )
              break
            }
            case '/bonds/sync-nbp': {
              // Dev mode: brak SQLite, tylko potwierdzenie
              data = { success: true }
              break
            }
            case '/bonds/fetch-rate': {
              const body = await readBody(req)
              const { ticker } = body
              if (!ticker) { res.statusCode = 400; res.end(JSON.stringify({ error: 'Brak ticker' })); return }
              const { fetchBondYear1Rate } = await import('./main/bonds')
              const bondData = await fetchBondYear1Rate(ticker)
              data = { rate: bondData.year1Rate, margin: bondData.margin }
              break
            }
            case '/screener/fetch': {
              const body = await readBody(req)
              const { exchange, lookbackDays = 30 } = body
              if (!exchange) { res.statusCode = 400; res.end(JSON.stringify({ error: 'Brak exchange' })); return }
              const { fetchAndScoreExchange, EXCHANGE_CONFIG } = await import('./main/stockScreener')
              const cfg = EXCHANGE_CONFIG[exchange]
              if (!cfg) { res.statusCode = 400; res.end(JSON.stringify({ error: `Unknown exchange: ${exchange}` })); return }
              const stocks = await fetchAndScoreExchange(exchange, { lookbackDays })
              data = {
                exchange,
                exchangeLabel: cfg.label,
                stocks,
                lastFetchedAt: new Date().toISOString(),
                isLoading: false,
                error: null,
              }
              break
            }
            default:
              res.statusCode = 404
              res.end(JSON.stringify({ error: `Nieznany endpoint: ${endpoint}` }))
              return
          }

          res.end(JSON.stringify(data))
        } catch (err: unknown) {
          res.statusCode = 500
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
        }
      })
    },
  }
}
