// Testy wspólnego kontekstu portfela dla AI (czat, Doradca, analiza portfela).
// Sprawdzamy WYŁĄCZNIE czyste funkcje — bez sieci i bez Yahoo Finance.
// Wartości oczekiwane policzone niezależnie (Python), nie z uruchomienia testowanego kodu:
//   złoto: 3,4909 g / 31,1035 = 0,112234957 oz → 2650 USD/oz × oz = 297,4226 USD/monetę
//          × 4,0 PLN/USD × 10 szt. = 11 896,9055 PLN
//   LSE:   4500 GBp × 0,05 PLN/GBp × 10 = 2250 PLN (GBP = 5,0 PLN → GBp = 0,05 PLN)

import { describe, it, expect } from 'vitest'
import {
  valueHoldings, valueCash, computeStructure, portfolioLabel, parseTags, withPenceRates,
  buildNewsTerms, matchNews, mentionsAsset, formatAdvisorPortfolio,
  type CtxAsset, type CtxPortfolio, type CtxBondValue, type CtxQuote,
} from '../electron/main/portfolioContext'
import { ensureDisclaimer } from '../electron/main/aiProvider'
import { buildAdvisorPrompt } from '../electron/main/stockAdvisor'

const portfolios: CtxPortfolio[] = [
  { id: 1, name: 'Główny portfel', tags: [] },
  { id: 2, name: 'Moje IKE', tags: ['IKE', 'Długoterminowy'] },
]

const asset = (over: Partial<CtxAsset> & Pick<CtxAsset, 'id' | 'ticker'>): CtxAsset => ({
  name: over.ticker, quantity: 1, purchase_price: 0, currency: 'PLN', ...over,
})

const assets: CtxAsset[] = [
  asset({ id: 1, ticker: 'GC=F', name: 'Austriacki Dukat', quantity: 10, purchase_price: 900, currency: 'PLN', gold_grams: 3.4909, portfolio_id: 1 }),
  asset({ id: 2, ticker: 'PKN.WA', name: 'ORLEN S.A.', quantity: 40, purchase_price: 70, portfolio_id: 2 }),
  asset({ id: 3, ticker: 'ULVR.L', name: 'Unilever PLC', quantity: 10, purchase_price: 40, currency: 'GBP', portfolio_id: 1 }),
  asset({ id: 4, ticker: 'XYZ', name: 'Brak Kursu Inc', quantity: 5, purchase_price: 100, currency: 'USD' }), // bez portfolio_id
  asset({ id: 7, ticker: 'EDO0336', name: 'EDO marzec 2036', quantity: 100, purchase_price: 100, asset_type: 'bond', bond_type: 'EDO', portfolio_id: 2 }),
  asset({ id: 8, ticker: 'COI0329', name: 'COI marzec 2029', quantity: 20, purchase_price: 100, asset_type: 'bond', bond_type: 'COI', portfolio_id: 1 }),
]

const quotes = new Map<string, CtxQuote>([
  ['GC=F', { price: 2650, currency: 'USD', changePercent: 0.5 }],
  ['PKN.WA', { price: 78.10, currency: 'PLN', changePercent: -1.2 }],
  ['ULVR.L', { price: 4500, currency: 'GBp', changePercent: 0.1 }],
  // XYZ — brak kursu
])

const bondValues = new Map<number, CtxBondValue>([
  [7, { totalValue: 10450, bondYearNum: 2, currentYearRate: 0.0575, maturityDate: '2036-03-01', isMatured: false }],
  // 8 — brak danych CPI → nominał
])

const fx = withPenceRates(new Map([['PLN', 1], ['USD', 4.0], ['GBP', 5.0]]))

describe('valueHoldings — wycena pozycji', () => {
  const holdings = valueHoldings({ assets, quotes, fx, bondValues })
  const byTicker = (t: string) => holdings.find(h => h.asset.ticker === t)!

  it('złoto fizyczne liczone przez ozPerCoin, nie jako pełna uncja', () => {
    const gold = byTicker('GC=F')
    expect(gold.unitPrice).toBeCloseTo(297.4226, 3)
    expect(gold.unitCurrency).toBe('USD')
    expect(gold.valuePLN).toBeCloseTo(11896.9055, 3)
    expect(gold.assetClass).toBe('Metale szlachetne')
  })

  it('spółka z GPW: wartość, koszt i P&L', () => {
    const pkn = byTicker('PKN.WA')
    expect(pkn.valuePLN).toBeCloseTo(3124, 6)
    expect(pkn.costPLN).toBeCloseTo(2800, 6)
    expect(pkn.pnlPct).toBeCloseTo(11.571428, 5)
    expect(pkn.region).toBe('Polska')
  })

  it('LSE kwotuje w pensach (GBp) — 1/100 funta, ekspozycja walutowa GBP', () => {
    const ulvr = byTicker('ULVR.L')
    expect(ulvr.valuePLN).toBeCloseTo(2250, 6)
    expect(ulvr.pnlPct).toBeCloseTo(12.5, 6)
    expect(ulvr.exposureCurrency).toBe('GBP')
  })

  it('pozycja bez kursu NIE znika — wycena po cenie zakupu i oznaczenie', () => {
    const xyz = byTicker('XYZ')
    expect(xyz.priced).toBe(false)
    expect(xyz.valuePLN).toBeCloseTo(2000, 6)
  })

  it('obligacje: wycena z calculateBondValue, a bez danych CPI — nominał', () => {
    expect(byTicker('EDO0336').valuePLN).toBe(10450)
    expect(byTicker('EDO0336').pnlPct).toBeCloseTo(4.5, 6)
    expect(byTicker('COI0329').valuePLN).toBe(2000)
    expect(byTicker('COI0329').priced).toBe(false)
  })
})

describe('computeStructure — struktura i konta', () => {
  const holdings = valueHoldings({ assets, quotes, fx, bondValues })
  const cash = valueCash([
    { portfolio_id: 2, currency: 'PLN', balance: 5000 },
    { portfolio_id: 1, currency: 'USD', balance: 100 },
    { portfolio_id: 1, currency: 'EUR', balance: 0 }, // puste konto pomijane
  ], fx)
  const s = computeStructure(holdings, cash, portfolios)

  it('sumy majątku', () => {
    expect(s.holdingsPLN).toBeCloseTo(31720.9055, 3)
    expect(s.cashPLN).toBeCloseTo(5400, 6)
    expect(s.totalPLN).toBeCloseTo(37120.9055, 3)
  })

  it('pozycje i gotówka przypisane do kont; brak portfolio_id → portfel domyślny', () => {
    const p1 = s.byAccount.find(a => a.portfolioId === 1)!
    const p2 = s.byAccount.find(a => a.portfolioId === 2)!
    expect(p1.totalPLN).toBeCloseTo(18546.9055, 3)
    expect(p2.totalPLN).toBeCloseTo(18574, 6)
    expect(p2.label).toBe('Moje IKE [IKE, Długoterminowy]')
  })

  it('klasy aktywów i waluty jako udział w całym majątku', () => {
    const cls = Object.fromEntries(s.byClass.map(r => [r.label, r.pct]))
    expect(cls['Obligacje skarbowe']).toBeCloseTo(33.5391, 3)
    expect(cls['Metale szlachetne']).toBeCloseTo(32.0491, 3)
    expect(cls['Akcje']).toBeCloseTo(19.8648, 3)
    expect(cls['Gotówka']).toBeCloseTo(14.5471, 3)
    expect(s.byClass.map(r => r.label)).toEqual(['Obligacje skarbowe', 'Metale szlachetne', 'Akcje', 'Gotówka'])

    const cur = Object.fromEntries(s.byCurrency.map(r => [r.label, r.pct]))
    expect(cur['PLN']).toBeCloseTo(55.4243, 3)
    expect(cur['USD']).toBeCloseTo(38.5144, 3)
    expect(cur['GBP']).toBeCloseTo(6.0613, 3)
    expect(cur['GBp']).toBeUndefined()
  })

  it('opis dla Doradcy zawiera konto IKE, udziały i gotówkę', () => {
    const text = formatAdvisorPortfolio({ holdings, cash, structure: s, portfolios })
    expect(text).toContain('PKN.WA — ORLEN S.A.: 40 szt., ~3124 PLN (8.4%)')
    expect(text).toContain('konto: Moje IKE [IKE, Długoterminowy]')
    expect(text).toContain('- Moje IKE [IKE, Długoterminowy]: 5000.00 PLN')
    expect(text).toContain('wycena przybliżona') // XYZ bez kursu
  })

  it('pusty portfel — jasny komunikat zamiast pustych sekcji', () => {
    const empty = computeStructure([], [], portfolios)
    expect(formatAdvisorPortfolio({ holdings: [], cash: [], structure: empty, portfolios })).toContain('pusty')
  })
})

describe('etykiety kont i tagi', () => {
  it('portfolioLabel', () => {
    expect(portfolioLabel(2, portfolios)).toBe('Moje IKE [IKE, Długoterminowy]')
    expect(portfolioLabel(undefined, portfolios)).toBe('Główny portfel')
    expect(portfolioLabel(99, portfolios)).toBe('portfel #99')
  })

  it('parseTags: JSON z SQLite, tablica z localStorage, śmieci', () => {
    expect(parseTags('["IKE","Dywidendowy"]')).toEqual(['IKE', 'Dywidendowy'])
    expect(parseTags(['IKE', 3])).toEqual(['IKE'])
    expect(parseTags(null)).toEqual([])
    expect(parseTags('nie-json')).toEqual([])
  })
})

describe('wyszukiwanie spółek i newsów w pytaniu', () => {
  it('mentionsAsset: ticker z rozróżnieniem wielkości liter — „ale" to nie Allegro', () => {
    const allegro = { ticker: 'ALE.WA', name: 'Allegro.eu SA' }
    expect(mentionsAsset('ale czy warto teraz kupować?', allegro)).toBe(false)
    expect(mentionsAsset('Co z ALE w tym kwartale?', allegro)).toBe(true)
    expect(mentionsAsset('allegro rośnie?', allegro)).toBe(true)
  })

  it('buildNewsTerms: tylko litery i cyfry — „GC=F" nie wywraca zapytania FTS5', () => {
    const terms = buildNewsTerms('Co z dywidendą PZU w tym roku?', [
      { ticker: 'GC=F', name: 'Złoto' },
      { ticker: 'PZU.WA', name: 'PZU SA' },
    ])
    expect(terms).toEqual(['GC', '"Złoto"', 'PZU', 'dywidendą'])
    expect(terms.join(' ')).not.toMatch(/[=.]/)
  })

  it('matchNews: całe słowa, najnowsze najpierw, różne formaty dat', () => {
    const items = [
      { title: 'PZU wypłaci dywidendę', pub_date: 'Mon, 01 Dec 2026 08:00:00 GMT' },
      { title: 'PZUW to nie PZU — inny walor', pub_date: '2026-11-01' },
      { title: 'Orlen podnosi ceny', pub_date: '2026-12-05T10:00:00Z' },
      { title: 'Nic ciekawego', pub_date: '2026-12-06' },
    ]
    const found = matchNews(items, ['"Orlen"', 'PZU'])
    expect(found.map(n => n.title)).toEqual(['Orlen podnosi ceny', 'PZU wypłaci dywidendę', 'PZUW to nie PZU — inny walor'])
    expect(matchNews(items, ['PZUWX'])).toEqual([])
  })
})

describe('nota prawna i prompt Doradcy', () => {
  const NOTE = 'porady inwestycyjnej ani rekomendacji'

  it('wzmianka o „poradzie" w środku odpowiedzi NIE wyłącza noty na końcu', () => {
    const text = 'To moja opinia, nie stanowi porady inwestycyjnej. ' + 'Analiza spółki. '.repeat(80)
    const out = ensureDisclaimer(text, 'analysis')
    expect(out.length).toBeGreaterThan(text.length)
    expect(out.trimEnd().slice(-500)).toContain(NOTE)
  })

  it('nota już na końcu — nie dublujemy', () => {
    const text = 'Odpowiedź.\n\n---\n⚠️ *Informacje… ' + NOTE + ' w rozumieniu przepisów prawa.*'
    expect(ensureDisclaimer(text, 'chat')).toBe(text)
  })

  const base = {
    userQuery: 'spółka dywidendowa', profiles: [], exchangeLabel: 'GPW',
    portfolioTickers: [], dataDate: '2026-12-06',
  }

  it('ramowanie: indywidualna opinia, nie porada; bez własnych zastrzeżeń modelu', () => {
    const { system } = buildAdvisorPrompt(base)
    expect(system).toContain('indywidualna opinia')
    expect(system).toContain('NIE porada inwestycyjna')
    expect(system).toContain('nie dopisuj własnych zastrzeżeń prawnych')
  })

  it('z internetem i bez ręcznego zaznaczenia — wolno wyjść poza listę [SPOZA LISTY]', () => {
    const { user } = buildAdvisorPrompt({ ...base, webSearch: true, portfolioSection: 'Łącznie: ~100 PLN' })
    expect(user).toContain('[SPOZA LISTY]')
    expect(user).toContain('## TWÓJ PORTFEL')
    expect(user).toContain('Gotówka na kontach to informacja, NIE limit')
  })

  it('ręczne zaznaczenie spółek — tylko lista, nawet z internetem', () => {
    const { user } = buildAdvisorPrompt({ ...base, webSearch: true, manualSelection: true })
    expect(user).toContain('Analizuj WYŁĄCZNIE spółki z powyższej listy')
    expect(user).not.toContain('[SPOZA LISTY]')
  })

  it('bez internetu — dotychczasowa ścisła zasada listy', () => {
    const { user, system } = buildAdvisorPrompt(base)
    expect(user).toContain('Rekomenduj WYŁĄCZNIE spółki z powyższej listy')
    expect(system).toContain('Nigdy nie podajesz spółek spoza przekazanej listy')
  })
})
