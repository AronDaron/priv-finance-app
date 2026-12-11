// electron/main/stockAdvisor.ts
// Doradca spółkowy — użytkownik opisuje własnymi słowami, czego szuka, a model
// dostaje jego wytyczne razem z kompletem realnych danych o spółkach i sam dobiera
// oraz uzasadnia rekomendację.
//
// ZASADA: model dostaje WYŁĄCZNIE realne dane rynkowe. Wewnętrzny scoring aplikacji
// (Profitability/Safety/Valuation) nie trafia do promptu — to nasz wskaźnik, nie fakt.
//
// WAŻNE: Ten plik NIE może importować modułów Node.js/Electron — jest ładowany
// dynamicznie także przez dev-api-plugin.ts (Vite), tak samo jak bonds.ts.

import type { StockProfile, AdvisorFilters } from '../../src/lib/types'

export const DEFAULT_FILTERS: Required<AdvisorFilters> = {
  limit: 60,
  dividendOnly: false,
}

/**
 * Rozszerzenie uniwersum spółek TYLKO dla Doradcy. EXCHANGE_CONFIG w stockScreener.ts
 * zostaje nietknięty — zawiera 20 największych spółek per giełda, co dla rekomendacji
 * (zwłaszcza dywidendowych) było za wąskie: brakowało REIT-ów, utilities i telekomów.
 *
 * Wszystkie tickery zweryfikowane zapytaniem do Yahoo Finance — zwracają realne notowania.
 * Bazowe tickery z EXCHANGE_CONFIG są dołączane automatycznie przez advisorTickers().
 */
export const ADVISOR_EXTRA_TICKERS: Record<string, string[]> = {
  WSE: [
    'ENA.WA', 'ACP.WA', 'CAR.WA', 'KRU.WA', 'XTB.WA', 'NEU.WA', 'EUR.WA',
    'MIL.WA', 'ING.WA', 'BHW.WA', 'ALR.WA', 'ATT.WA', 'GPW.WA', 'DVL.WA', 'WPL.WA',
    'TEN.WA', 'AMC.WA', 'SNT.WA', 'ASE.WA', 'ECH.WA', 'LWB.WA', 'PCR.WA', 'STP.WA',
  ],
  NYQ: [
    'T', 'VZ', 'O', 'MO', 'IBM', 'MMM', 'PFE', 'KMB',
    'ED', 'SO', 'D', 'DUK', 'PM', 'CL', 'GIS',
  ],
  NMS: [],
  LSE: [],
  GER: [],
  PAR: [],
  JPX: [],
}

/** Pełna lista tickerów Doradcy dla danej giełdy — bazowa z EXCHANGE_CONFIG + rozszerzenie. */
export function advisorTickers(baseTickers: string[], exchange: string): string[] {
  return [...new Set([...baseTickers, ...(ADVISOR_EXTRA_TICKERS[exchange] ?? [])])]
}

/**
 * Zawęża listę tylko po to, żeby prompt nie urósł ponad rozsądek.
 * To NIE jest ocena spółek — wyboru dokonuje model na podstawie zapytania użytkownika.
 */
export function selectCandidates(
  profiles: StockProfile[],
  filters: AdvisorFilters = {}
): StockProfile[] {
  const f = { ...DEFAULT_FILTERS, ...filters }
  let list = profiles.filter(p => p.price != null)
  if (f.dividendOnly) list = list.filter(p => (p.dividendYield ?? 0) > 0)
  // Największe spółki najpierw — przy obcinaniu listy zostają te najbardziej płynne
  list = [...list].sort((a, b) => (b.marketCap ?? 0) - (a.marketCap ?? 0))
  return list.slice(0, f.limit)
}

// ─── Formatowanie danych ──────────────────────────────────────────────────────

function pct(v: number | null, digits = 1): string {
  return v != null ? (v * 100).toFixed(digits) + '%' : 'brak'
}

function num(v: number | null, digits = 2): string {
  return v != null ? v.toFixed(digits) : 'brak'
}

function money(v: number | null, currency: string, digits = 2): string {
  return v != null ? `${v.toFixed(digits)} ${currency}` : 'brak'
}

function cap(v: number | null): string {
  if (v == null) return 'brak'
  const abs = Math.abs(v)
  if (abs >= 1e12) return `${(v / 1e12).toFixed(2)}T`
  if (abs >= 1e9) return `${(v / 1e9).toFixed(2)}B`
  if (abs >= 1e6) return `${(v / 1e6).toFixed(2)}M`
  return v.toFixed(0)
}

/** Opis spółki — same realne liczby, wszystkie aspekty, bez naszych ocen. */
function describe(p: StockProfile, index: number, inPortfolio: boolean): string {
  const c = p.currency
  const lines: string[] = []

  lines.push(`${index}. ${p.ticker} — ${p.name}${inPortfolio ? '  [JUŻ W PORTFELU]' : ''}`)

  // CENA na własnej linii — potrzebna do przeliczenia budżetu na liczbę akcji
  lines.push(`   CENA 1 AKCJI: ${money(p.price, c)}` +
    ` | Kapitalizacja: ${cap(p.marketCap)} ${c}` +
    ` | Sektor: ${p.sector ?? 'brak'}${p.industry ? ` / ${p.industry}` : ''}`)

  lines.push(`   Wycena — P/E: ${num(p.trailingPE)} | Forward P/E: ${num(p.forwardPE)}` +
    ` | PEG: ${num(p.pegRatio)} | P/BV: ${num(p.priceToBook)}` +
    ` | EV/EBITDA: ${num(p.enterpriseToEbitda)}` +
    ` | Zakres 52T: ${num(p.week52Low)}–${num(p.week52High)}`)

  lines.push(`   Wzrost — przychody r/r: ${pct(p.revenueGrowth)} | zyski r/r: ${pct(p.earningsGrowth)}` +
    ` | przychody: ${cap(p.totalRevenue)} ${c} | EBITDA: ${cap(p.ebitda)} ${c}`)

  lines.push(`   Rentowność — marża brutto: ${pct(p.grossMargins)} | operacyjna: ${pct(p.operatingMargins)}` +
    ` | netto: ${pct(p.profitMargins)} | ROE: ${pct(p.returnOnEquity)} | ROA: ${pct(p.returnOnAssets)}`)

  lines.push(`   Bilans — dług: ${cap(p.totalDebt)} ${c} | gotówka: ${cap(p.totalCash)} ${c}` +
    ` | dług/kapitał: ${num(p.debtToEquity, 1)} | płynność bieżąca: ${num(p.currentRatio)}` +
    ` | FCF: ${cap(p.freeCashflow)} ${c} | CF operacyjny: ${cap(p.operatingCashflow)} ${c}`)

  lines.push(`   Ryzyko i notowania — beta: ${num(p.beta)}` +
    ` | short: ${p.shortPercentOfFloat != null ? pct(p.shortPercentOfFloat) + ' float' : 'brak'}` +
    ` | udział instytucji: ${pct(p.heldPercentInstitutions, 0)}` +
    ` | śr. 50d: ${num(p.fiftyDayAverage)} | śr. 200d: ${num(p.twoHundredDayAverage)}` +
    ` | śr. wolumen: ${cap(p.averageVolume)}`)

  // Dywidendy — pełny obraz tylko gdy spółka faktycznie płaci
  if ((p.dividendYield ?? 0) > 0) {
    lines.push(`   Dywidenda — stopa: ${pct(p.dividendYield, 2)}${p.yieldIsEstimated ? ' (policzona z historii wypłat)' : ''}` +
      ` | ROCZNA KWOTA NA AKCJĘ: ${money(p.dividendRate, c)} | payout: ${pct(p.payoutRatio, 0)}` +
      ` | wypłat w roku: ${p.paymentsPerYear || '?'}` +
      ` | lat nieprzerwanych wypłat: ${p.streakYears}` +
      ` | wzrost dywidendy (CAGR): ${p.cagr5y != null ? pct(p.cagr5y) : 'brak danych'}` +
      (p.lastCutYear != null ? ` | ostatnie obniżenie: ${p.lastCutYear}` : ' | bez obniżek'))
    const recent = p.annualTotals.slice(-10)
    if (recent.length > 0) {
      lines.push(`   Wypłaty rok po roku (${c}/akcję): ${recent.map(a => `${a.year}: ${a.total.toFixed(2)}`).join(' | ')}`)
    }
  } else {
    lines.push('   Dywidenda — nie wypłaca')
  }

  if (p.numberOfAnalysts) {
    const rt = p.recommendationTrend
    const dist = rt ? ` | rozkład ocen: mocne kupno ${rt.strongBuy}, kupno ${rt.buy}, trzymaj ${rt.hold}, sprzedaj ${rt.sell}, mocna sprzedaż ${rt.strongSell}` : ''
    lines.push(`   Analitycy (${p.numberOfAnalysts}): ${p.analystRecommendation ?? 'brak'}` +
      ` | cel cenowy: ${money(p.targetMeanPrice, c)}${dist}`)
  }

  if (p.earningsHistory?.length) {
    const hist = p.earningsHistory
      .map(h => `${h.period}: prognoza ${num(h.epsEstimate)} / wynik ${num(h.epsActual)}` +
        (h.surprisePercent != null ? ` (${h.surprisePercent >= 0 ? '+' : ''}${(h.surprisePercent * 100).toFixed(1)}%)` : ''))
      .join(' | ')
    lines.push(`   Historia EPS: ${hist}`)
  }

  if (p.earningsTrend?.length) {
    const fc = p.earningsTrend
      .map(t => `${t.period}: EPS ~${num(t.epsEstimate)}` +
        (t.growth != null ? `, wzrost ${(t.growth * 100).toFixed(1)}%` : ''))
      .join(' | ')
    lines.push(`   Prognozy analityków: ${fc}`)
  }

  if (p.nextEarningsDate) lines.push(`   Najbliższe wyniki: ${p.nextEarningsDate}`)

  return lines.join('\n')
}

// ─── Prompt ───────────────────────────────────────────────────────────────────

export interface AdvisorPromptParams {
  /** Zapytanie użytkownika własnymi słowami — to ono steruje całą analizą */
  userQuery: string
  profiles: StockProfile[]
  exchangeLabel: string
  portfolioTickers: string[]
  dataDate: string
  /** Kursy walut notowań → PLN, żeby model mógł przeliczyć budżet podany w złotówkach */
  fxRates?: Record<string, number>
  /**
   * Model ma narzędzie web_search (serwer lokalny Unsloth Studio): sprawdza świeże wiadomości,
   * a przy automatycznym doborze może też zaproponować spółkę spoza listy — po sprawdzeniu jej
   * notowań w sieci i z podaniem źródeł. Lista z Yahoo pozostaje punktem wyjścia.
   */
  webSearch?: boolean
  /** Opis aktualnego portfela użytkownika: pozycje z udziałami, konta (IKE/IKZE), gotówka, struktura */
  portfolioSection?: string
  /** Użytkownik sam zaznaczył spółki w tabeli — analiza dotyczy tylko ich, także przy wyszukiwaniu */
  manualSelection?: boolean
}

export function buildAdvisorPrompt(params: AdvisorPromptParams): { system: string; user: string } {
  const {
    userQuery, profiles, exchangeLabel, portfolioTickers, dataDate, fxRates,
    webSearch, portfolioSection, manualSelection,
  } = params
  const inPortfolio = new Set(portfolioTickers.map(t => t.toUpperCase()))
  // Z internetem model może sam sprawdzić notowania spółek spoza listy — ograniczanie go do listy
  // z Yahoo nie ma wtedy sensu. Wyjątek: ręczne zaznaczenie w tabeli to jawna decyzja użytkownika.
  const openUniverse = !!webSearch && !manualSelection

  const system = [
    'Jesteś analitykiem giełdowym. Piszesz po polsku, konkretnie i rzeczowo, używając markdown: ' +
      '**bold** dla kluczowych liczb, listy punktowane dla argumentów i ryzyk.',
    'Odpowiadasz DOKŁADNIE na to, o co pyta użytkownik — jeśli szuka spółek dywidendowych, oceniasz ' +
      'dywidendy; jeśli wzrostowych, oceniasz dynamikę przychodów i zysków; jeśli tanich, oceniasz wycenę.',
    'Gdy użytkownik podaje kwotę do zainwestowania, ZAWSZE przeliczasz ją na konkretną liczbę akcji ' +
      'i spodziewany dochód.',
    // Ramowanie odpowiedzi: bez tego modele asekurują się, odmawiają wskazania spółek albo rozmywają
    // odpowiedź zastrzeżeniami. Nota prawna i tak jest dopisywana w kodzie (ensureDisclaimer).
    'Twoja odpowiedź to Twoja indywidualna opinia analityczna — odpowiedź na pytanie użytkownika, a NIE ' +
      'porada inwestycyjna ani rekomendacja w rozumieniu przepisów prawa. Użytkownik jest tego świadomy, ' +
      'decyzje podejmuje samodzielnie i na własną odpowiedzialność, a aplikacja automatycznie dopisuje notę ' +
      'prawną na końcu odpowiedzi. Dlatego mów wprost: wskaż konkretne spółki, swoją kolejność preferencji ' +
      'i uzasadnienie. Nie odmawiaj odpowiedzi, nie uciekaj w ogólniki i nie dopisuj własnych zastrzeżeń prawnych.',
    portfolioSection
      ? 'Znasz aktualny portfel użytkownika — oceniasz rekomendacje także przez pryzmat tego, co już posiada.'
      : '',
    webSearch
      ? 'Masz narzędzie web_search (wyszukiwanie i czytanie stron). Sprawdzasz nim najnowsze wiadomości ' +
        'o rozważanych spółkach: zapowiedzi i cięcia dywidend, świeże wyniki, zmiany regulacyjne i podatkowe, ' +
        'przejęcia, problemy prawne.' +
        (openUniverse
          ? ' Możesz nim też sprawdzić aktualne notowania i dane spółek spoza przekazanej listy, jeśli lepiej ' +
            'odpowiadają na pytanie.'
          : '') +
        ' Informacje z internetu zawsze opatrujesz źródłem (serwis + link) i datą.'
      : 'Opierasz się WYŁĄCZNIE na danych podanych w wiadomości użytkownika.',
    openUniverse
      ? 'Nigdy nie wymyślasz liczb — każda liczba pochodzi z przekazanych danych albo ze źródła internetowego, które podajesz.'
      : 'Nigdy nie podajesz spółek spoza przekazanej listy i nigdy nie wymyślasz liczb, których nie ma w danych.',
  ].filter(Boolean).join(' ')

  const listRule = manualSelection
    ? '- Analizuj WYŁĄCZNIE spółki z powyższej listy — użytkownik sam je wybrał.'
    : openUniverse
      ? '- Spółki z listy mają komplet sprawdzonych danych z Yahoo — to punkt wyjścia. Możesz zaproponować także ' +
        'spółkę SPOZA listy, jeśli wyraźnie lepiej odpowiada na zapytanie, ale tylko po sprawdzeniu w internecie ' +
        'jej aktualnego kursu i kluczowych danych (dywidenda, wycena, zadłużenie). Oznacz ją [SPOZA LISTY], ' +
        'a przy jej liczbach podaj źródło i datę.'
      : '- Rekomenduj WYŁĄCZNIE spółki z powyższej listy. Nie dodawaj żadnych innych tickerów.'

  const numbersRule = webSearch
    ? '- Wskaźniki spółek z listy (cena, wycena, dywidendy, marże, bilans) bierz z powyższych danych lub z nich ' +
      'wyliczaj. Liczby z internetu (spółki spoza listy, kwota nowego podatku itp.) podawaj tylko ze źródłem i datą.'
    : '- Każda liczba, którą podajesz, musi pochodzić z powyższych danych lub być z nich wyliczona.'

  const portfolioRules = portfolioSection
    ? [
        '- Uwzględnij sekcję TWÓJ PORTFEL: nie pogłębiaj nadmiernej koncentracji (pojedyncza spółka, sektor, ' +
          'waluta, kraj) i pokaż, jak rekomendacja zmieni strukturę portfela.',
        '- Gotówka na kontach to informacja, NIE limit. Budżet wynika z zapytania użytkownika — jeśli go nie podał, ' +
          'nie zakładaj kwoty (możesz najwyżej zasugerować, jaką część wolnej gotówki rozsądnie przeznaczyć).',
        '- Jeśli użytkownik ma konta IKE/IKZE, wskaż, na którym koncie zakup ma największy sens podatkowo.',
      ].join('\n') + '\n'
    : ''

  // Kursy tylko dla walut faktycznie występujących na liście
  const usedCurrencies = [...new Set(profiles.map(p => p.currency))]
  const fxLines = usedCurrencies
    .map(c => {
      if (c === 'PLN') return '- 1 PLN = 1 PLN'
      const rate = fxRates?.[c]
      return rate ? `- 1 ${c} = ${rate.toFixed(4)} PLN` : null
    })
    .filter(Boolean) as string[]

  const list = profiles
    .map((p, i) => describe(p, i + 1, inPortfolio.has(p.ticker.toUpperCase())))
    .join('\n\n')

  const user = `## CZEGO SZUKA UŻYTKOWNIK

${userQuery.trim()}
${portfolioSection ? `
## TWÓJ PORTFEL (stan aktualny — kontekst, nie ograniczenie)

${portfolioSection}
` : ''}
## ${openUniverse ? 'SPÓŁKI ZE SPRAWDZONYMI DANYMI — PUNKT WYJŚCIA' : 'DOSTĘPNE SPÓŁKI'} (${exchangeLabel}, ${profiles.length} pozycji)

Dane z ${dataDate}, źródło: Yahoo Finance — realne wartości rynkowe i historyczne wypłaty dywidend.
${fxLines.length > 0 ? `\nKURSY WALUT (do przeliczeń budżetu):\n${fxLines.join('\n')}\n` : ''}
${list}

## ZADANIE

Dobierz spółki, które najlepiej odpowiadają na powyższe zapytanie użytkownika, i uzasadnij wybór.

KRYTYCZNE ZASADY — przestrzegaj bezwzględnie:
${listRule}
${numbersRule}
- Jeśli czegoś brakuje w danych, napisz wprost „brak danych" zamiast zgadywać.
- Skup się na kryteriach, o które pyta użytkownik. Pozostałe aspekty poruszaj tylko wtedy, gdy stanowią istotne ryzyko.
- Jeśli żadna spółka nie spełnia oczekiwań użytkownika, powiedz to wprost zamiast dopasowywać na siłę.
- Spółki oznaczone [JUŻ W PORTFELU] omawiaj pod kątem dokupienia, nie pierwszego zakupu${portfolioSection ? ' — z uwzględnieniem ich obecnego udziału w portfelu' : ''}.
- Wskaż sygnały ostrzegawcze widoczne w danych (payout powyżej 100%, malejące wypłaty, ujemne marże, dług znacznie przewyższający gotówkę, ujemny FCF).
${portfolioRules}${webSearch ? `- Zanim wydasz rekomendację, sprawdź w internecie najnowsze wiadomości o każdej rekomendowanej spółce. Jeśli znajdziesz coś, co zmienia ocenę (np. zapowiedź obniżenia dywidendy, nowy podatek, ostrzeżenie o wynikach), uwzględnij to i podaj źródło. Dane liczbowe z listy mają pierwszeństwo przed liczbami z artykułów.
` : ''}
JEŚLI UŻYTKOWNIK PODAŁ KWOTĘ DO ZAINWESTOWANIA — dla każdej rekomendowanej spółki policz i podaj:
- ile pełnych akcji kupi za tę kwotę (kwota ÷ cena 1 akcji; przy walucie innej niż PLN najpierw przelicz kursem powyżej${openUniverse ? '; dla spółek [SPOZA LISTY] użyj kursu z internetu i podaj jego datę' : ''})
- faktyczny koszt zakupu i ile gotówki zostanie niewykorzystane
- spodziewaną roczną dywidendę brutto (liczba akcji × roczna kwota na akcję), również w PLN
- zaznacz, jeśli za podaną kwotę nie da się kupić ani jednej akcji

Struktura odpowiedzi:
1. **Rekomendacje** — 3–5 spółek najlepiej pasujących do zapytania, każda z konkretnym uzasadnieniem liczbowym (oraz wyliczeniem dla budżetu, jeśli został podany)
2. **Dlaczego nie inne** — krótko, które spółki odpadły i z jakiego powodu
3. **Ryzyka** — co może się nie udać w przypadku rekomendowanych spółek
4. **Uwaga o dywersyfikacji** — ${portfolioSection
    ? 'jak rekomendacje zmienią strukturę Twojego portfela (sektory, waluty, koncentracja na pojedynczych spółkach)'
    : 'czy wskazane spółki nie koncentrują się w jednym sektorze'}${webSearch ? `
5. **Źródła** — lista linków do artykułów, z których skorzystałeś` : ''}`

  return { system, user }
}
