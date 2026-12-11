// electron/main/bonds.ts
// Logika obliczeniowa polskich obligacji skarbowych.
// WAŻNE: Ten plik NIE może importować żadnych modułów Node.js/Electron (database, app, itp.),
// ponieważ jest używany dynamicznie przez dev-api-plugin.ts (Vite).
// Zależności DB przekazywane są jako callbacki.

export type BondType = 'OTS' | 'ROR' | 'DOR' | 'TOS' | 'COI' | 'EDO' | 'ROS' | 'ROD'

// Minimalna struktura potrzebna do obliczeń (podzbiór DBPortfolioAsset)
export interface BondAssetData {
  ticker: string
  quantity: number
  purchase_date: string
  bond_type: string | null
  bond_year1_rate: number | null
  bond_maturity_date: string | null
}

export interface BondValueResult {
  currentValuePerBond: number  // PLN
  totalValue: number           // PLN
  baseValue: number            // nominał + odsetki z zakończonych lat
  accruedInterest: number      // odsetki narosłe w bieżącym roku
  bondYearNum: number          // aktualny rok obligacji (1, 2…)
  currentYearRate: number      // stopa bieżącego roku (ułamek, np. 0.0625)
  maturityDate: string         // 'YYYY-MM-DD'
  isMatured: boolean
}

const FACE_VALUE = 100 // PLN — stała wartość nominalna obligacji detalicznych

// ─── Parsowanie tickera ───────────────────────────────────────────────────────

export function parseBondTicker(ticker: string): { bondType: BondType; maturityMonth: number; maturityYear: number } | null {
  const match = ticker.match(/^([A-Z]{3})(\d{2})(\d{2})$/)
  if (!match) return null
  const bondType = match[1] as BondType
  const validTypes: BondType[] = ['OTS', 'ROR', 'DOR', 'TOS', 'COI', 'EDO', 'ROS', 'ROD']
  if (!validTypes.includes(bondType)) return null
  const maturityMonth = parseInt(match[2], 10)
  const maturityYear = 2000 + parseInt(match[3], 10)
  return { bondType, maturityMonth, maturityYear }
}

// ─── Obliczenia daty ──────────────────────────────────────────────────────────

function daysBetween(from: string, to: string): number {
  const msPerDay = 86400000
  return Math.floor((Date.parse(to) - Date.parse(from)) / msPerDay)
}

// Wyłącznie UTC: przy setMonth() na czasie lokalnym zmiana czasu zimowy/letni cofała w Polsce datę
// o dzień. Dzień, którego nie ma w miesiącu docelowym, przycinamy do ostatniego (31.01 → 28.02),
// tak jak w wykazie okresów odsetkowych w liście emisyjnym.
function addMonths(dateStr: string, months: number): string {
  const [y, m, d] = dateStr.split('-').map(Number)
  const lastDay = new Date(Date.UTC(y, m + months, 0)).getUTCDate()
  return new Date(Date.UTC(y, m - 1 + months, Math.min(d, lastDay))).toISOString().split('T')[0]
}

function addYears(dateStr: string, years: number): string {
  return addMonths(dateStr, years * 12)
}

// Rzeczywista liczba dni w roku obligacyjnym (365 lub 366 dla roku przestępnego)
function daysInBondYear(periodStart: string, periodEnd: string): number {
  return daysBetween(periodStart, periodEnd)
}

function round2(value: number): number {
  return Math.round(value * 100 + 1e-7) / 100
}

// ─── Stopy procentowe per typ/rok ─────────────────────────────────────────────

// Domyślne marże per typ — używane jako fallback gdy brak danych z DB
const DEFAULT_MARGINS: Partial<Record<BondType, number>> = {
  ROR: 0,
  DOR: 0.15,
  COI: 1.5,
  EDO: 1.75,
  ROS: 2.0,
  ROD: 2.5,
}

// Miesiąc referencyjny CPI: 2 miesiące przed początkiem okresu odsetkowego
// np. rok 2 startuje w marcu → referencja = styczeń (ogłoszony przez GUS w lutym)
function getCpiReferenceMonth(purchaseDate: string, yearNum: number): { year: number; month: number } {
  const [year, month] = addMonths(purchaseDate, (yearNum - 1) * 12 - 2).split('-').map(Number)
  return { year, month }
}

function getRateForYear(
  bondType: BondType,
  yearNum: number,
  purchaseDate: string,
  year1Rate: number,  // w %, np. 6.25
  lookupMargin?: () => number | null,  // marża z DB per ticker
  lookupMonthlyCpi?: (year: number, month: number) => number | null,  // miesięczne CPI GUS
): number {
  if (yearNum === 1) return year1Rate / 100

  switch (bondType) {
    case 'OTS':
    case 'TOS':
      return year1Rate / 100

    case 'COI':
    case 'EDO':
    case 'ROS':
    case 'ROD': {
      const { year: refYear, month: refMonth } = getCpiReferenceMonth(purchaseDate, yearNum)
      const monthlyCpi = lookupMonthlyCpi?.(refYear, refMonth)
      if (monthlyCpi === null || monthlyCpi === undefined) {
        // Miesięczne CPI niedostępne — dane GUS jeszcze nie opublikowane
        throw new Error(`PENDING_GUS_DATA:${refYear}-${String(refMonth).padStart(2, '0')}`)
      }
      const margin = lookupMargin?.() ?? DEFAULT_MARGINS[bondType] ?? 1.75
      return (Math.max(monthlyCpi, 0) + margin) / 100  // ujemna inflacja liczy się jako 0%
    }

    default:
      return year1Rate / 100
  }
}

// ─── Model 1: Kapitalizacja roczna (OTS, TOS, EDO, ROS, ROD) ─────────────────
// Wzór z listu emisyjnego: N × (1+r1) × … × (1+rk × a/ACT), zaokrąglenie do grosza dopiero na końcu.
// Zapadła obligacja zachowuje wartość z dnia wykupu.

function calculateCapitalizing(
  asset: BondAssetData,
  today: string,
  getRate: (y: number) => number,
): BondValueResult {
  const purchaseDate = asset.purchase_date!
  const maturityDate = asset.bond_maturity_date!
  const isMatured = today >= maturityDate
  const valueDate = isMatured ? maturityDate : today

  let fullYears = 0
  while (addYears(purchaseDate, fullYears + 1) <= valueDate) fullYears++

  let capital = FACE_VALUE
  for (let y = 1; y <= fullYears; y++) capital *= 1 + getRate(y)

  const yearStart = addYears(purchaseDate, fullYears)
  const daysElapsed = daysBetween(yearStart, valueDate)
  const bondYearNum = isMatured && daysElapsed === 0 ? fullYears : fullYears + 1
  const currentYearRate = getRate(bondYearNum)
  const yearFraction = daysElapsed / daysInBondYear(yearStart, addYears(purchaseDate, fullYears + 1))

  const baseValue = round2(capital)
  const currentValuePerBond = round2(capital * (1 + currentYearRate * yearFraction))

  return {
    currentValuePerBond,
    totalValue: currentValuePerBond * asset.quantity,
    baseValue,
    accruedInterest: round2(currentValuePerBond - baseValue),
    bondYearNum,
    currentYearRate,
    maturityDate,
    isMatured,
  }
}

// ─── Model 2: Kupon roczny bez kapitalizacji (COI) ────────────────────────────
// Baza = zawsze 100 PLN. Każdy roczny kupon liczony od 100, zaokrąglany do grosza.
// baseValue w wyniku = 100 + suma wypłaconych kuponów (dla ciągłości P&L w portfelu).

function calculateCouponAnnual(
  asset: BondAssetData,
  today: string,
  getRate: (y: number) => number,
): BondValueResult {
  const purchaseDate = asset.purchase_date!
  const maturityDate = asset.bond_maturity_date!

  if (today >= maturityDate) {
    const parsed = parseBondTicker(asset.ticker)
    const totalYears = parsed ? Math.round(daysBetween(purchaseDate, maturityDate) / 365) : 1
    let paidCoupons = 0
    for (let y = 1; y <= totalYears; y++) {
      paidCoupons += Math.round(FACE_VALUE * getRate(y) * 100) / 100
    }
    const finalValue = FACE_VALUE + paidCoupons
    return {
      currentValuePerBond: finalValue,
      totalValue: finalValue * asset.quantity,
      baseValue: FACE_VALUE + paidCoupons,
      accruedInterest: 0,
      bondYearNum: totalYears,
      currentYearRate: getRate(totalYears),
      maturityDate,
      isMatured: true,
    }
  }

  // Znajdź aktualny rok obligacji używając rzeczywistych rocznic (poprawne dla lat przestępnych)
  let bondYearNum = 1
  while (today >= addYears(purchaseDate, bondYearNum)) bondYearNum++

  // Suma kuponów z zakończonych lat — każdy liczony od 100 PLN
  let paidCoupons = 0
  for (let y = 1; y < bondYearNum; y++) {
    paidCoupons += Math.round(FACE_VALUE * getRate(y) * 100) / 100
  }

  const anniversaryStart = addYears(purchaseDate, bondYearNum - 1)
  const anniversaryEnd = addYears(purchaseDate, bondYearNum)
  const daysInCurrentYear = daysBetween(anniversaryStart, today)
  const bondYearDays = daysInBondYear(anniversaryStart, anniversaryEnd)
  const currentYearRate = getRate(bondYearNum)
  const accruedInterest = Math.round(FACE_VALUE * currentYearRate * (daysInCurrentYear / bondYearDays) * 100) / 100

  const baseValue = FACE_VALUE + paidCoupons
  return {
    currentValuePerBond: baseValue + accruedInterest,
    totalValue: (baseValue + accruedInterest) * asset.quantity,
    baseValue,
    accruedInterest,
    bondYearNum,
    currentYearRate,
    maturityDate,
    isMatured: false,
  }
}

// ─── Model 3: Kupon miesięczny bez kapitalizacji (ROR, DOR) ──────────────────
// Baza = zawsze 100 PLN. Zasady z listu emisyjnego:
//   - stopa 1. okresu jest podana w liście; kolejne = stopa referencyjna NBP (min. 0%) + marża
//   - odsetki okresu: N × r × a / (D × 12), czyli pełny miesiąc to zawsze 1/12 stopy rocznej

// Stopa NBP z 10. dnia roboczego przed pierwszym dniem miesiąca, w którym zaczyna się okres.
// Wypada w 2. połowie poprzedniego miesiąca, więc liczą się tylko święta z tego okna. Ruchome
// (Wielkanoc, Boże Ciało) pomijamy — mogą przesunąć datę o dzień, a NBP zmienia stopy na początku miesiąca.
const FIXED_HOLIDAYS = new Set(['08-15', '12-24', '12-25', '12-26'])

function nbpFixingDate(periodStart: string): string {
  const d = new Date(`${periodStart.slice(0, 7)}-01T00:00:00Z`)
  for (let workingDays = 0; workingDays < 10;) {
    d.setUTCDate(d.getUTCDate() - 1)
    const weekend = d.getUTCDay() === 0 || d.getUTCDay() === 6
    if (!weekend && !FIXED_HOLIDAYS.has(d.toISOString().slice(5, 10))) workingDays++
  }
  return d.toISOString().split('T')[0]
}

function calculateCouponMonthly(
  asset: BondAssetData,
  today: string,
  lookupNbpRate: (date: string) => number | null,
  lookupMargin?: () => number | null,
): BondValueResult {
  const purchaseDate = asset.purchase_date!
  const maturityDate = asset.bond_maturity_date!
  const firstRate = asset.bond_year1_rate!
  const margin = lookupMargin?.() ?? DEFAULT_MARGINS[asset.bond_type as BondType] ?? 0
  const isMatured = today >= maturityDate
  const valueDate = isMatured ? maturityDate : today

  // Stopa roczna w % dla okresu o numerze `month` (0 = pierwszy)
  const rateFor = (month: number): number => {
    if (month === 0) return firstRate
    const nbpRate = lookupNbpRate(nbpFixingDate(addMonths(purchaseDate, month)))
    return nbpRate === null ? firstRate : Math.max(nbpRate, 0) + margin
  }

  let completedMonths = 0
  let paidCoupons = 0
  while (addMonths(purchaseDate, completedMonths + 1) <= valueDate) {
    paidCoupons += round2(FACE_VALUE * rateFor(completedMonths) / 100 / 12)
    completedMonths++
  }

  const periodStart = addMonths(purchaseDate, completedMonths)
  const daysElapsed = daysBetween(periodStart, valueDate)
  const daysInPeriod = daysBetween(periodStart, addMonths(purchaseDate, completedMonths + 1))
  const period = isMatured && daysElapsed === 0 ? completedMonths - 1 : completedMonths
  const currentRate = rateFor(period)
  const accruedInterest = round2(FACE_VALUE * currentRate / 100 / 12 * (daysElapsed / daysInPeriod))

  const baseValue = round2(FACE_VALUE + paidCoupons)
  const currentValuePerBond = round2(baseValue + accruedInterest)
  return {
    currentValuePerBond,
    totalValue: currentValuePerBond * asset.quantity,
    baseValue,
    accruedInterest,
    bondYearNum: period + 1,  // numer miesiąca
    currentYearRate: currentRate / 100,
    maturityDate,
    isMatured,
  }
}

// ─── Główna funkcja obliczeniowa ──────────────────────────────────────────────

export function calculateBondValue(
  asset: BondAssetData,
  today: string,  // 'YYYY-MM-DD'
  lookupCpi: (year: number) => number | null,
  lookupNbpRate: (date: string) => number | null,
  lookupMargin?: () => number | null,
  lookupMonthlyCpi?: (year: number, month: number) => number | null,
): BondValueResult {
  if (!asset.bond_type || asset.bond_year1_rate === null || !asset.purchase_date || !asset.bond_maturity_date) {
    throw new Error(`Asset ${asset.ticker} nie ma kompletnych danych obligacji`)
  }

  const bondType = asset.bond_type as BondType
  const year1Rate = asset.bond_year1_rate
  const purchaseDate = asset.purchase_date

  // Model 3: miesięczny kupon bez kapitalizacji
  if (bondType === 'ROR' || bondType === 'DOR') {
    return calculateCouponMonthly(asset, today, lookupNbpRate, lookupMargin)
  }

  // Model 2: roczny kupon bez kapitalizacji
  if (bondType === 'COI') {
    const getRate = (y: number) => getRateForYear(bondType, y, purchaseDate, year1Rate, lookupMargin, lookupMonthlyCpi)
    return calculateCouponAnnual(asset, today, getRate)
  }

  // Model 1: kapitalizacja roczna (OTS, TOS, EDO, ROS, ROD)
  const getRate = (y: number) => getRateForYear(bondType, y, purchaseDate, year1Rate, lookupMargin, lookupMonthlyCpi)
  return calculateCapitalizing(asset, today, getRate)
}

// ─── Pobieranie stron z krótkim cache ────────────────────────────────────────
// Kilka obligacji korzysta z tych samych stron (mapa serwisu MF, plik CSV z GUS), więc udane
// odpowiedzi trzymamy godzinę. Timeout jest konieczny: formularz blokuje pole na czas pobierania.

const PAGE_TTL_MS = 60 * 60 * 1000
const pageCache = new Map<string, { at: number; body: Promise<string | null> }>()

function fetchPage(url: string): Promise<string | null> {
  const hit = pageCache.get(url)
  if (hit && Date.now() - hit.at < PAGE_TTL_MS) return hit.body
  const body = fetch(url, { signal: AbortSignal.timeout(15000) })
    .then(r => (r.ok ? r.text() : null))
    .catch(() => null)
    .then(text => {
      if (text === null) pageCache.delete(url)
      return text
    })
  pageCache.set(url, { at: Date.now(), body })
  return body
}

// ─── Pobieranie oprocentowania roku 1 i marży z obligacjeskarbowe.pl ─────────
// Od przebudowy serwisu (2026-12) nie ma osobnych stron per seria. Stare adresy dają 404 albo
// przekierowują na ogólną stronę, w której kodzie siedzą parametry KREDYTÓW PKO BP („14,50%",
// „marża 1,91%"). Dlatego wartość przyjmujemy tylko z fragmentu tekstu opisującego konkretną serię.

const MF_URL = 'https://www.obligacjeskarbowe.pl'

const BOND_TYPE_SLUGS: Record<BondType, string> = {
  OTS: 'obligacje-3-miesieczne-ots',
  ROR: 'obligacje-1-roczne-ror',
  DOR: 'obligacje-2-letnie-dor',
  TOS: 'obligacje-3-letnie-tos',
  COI: 'obligacje-4-letnie-coi',
  EDO: 'obligacje-10-letnie-edo',
  ROS: 'obligacje-6-letnie-ros',
  ROD: 'obligacje-12-letnie-rod',
}

const BOND_PERIOD_MONTHS: Record<BondType, number> = {
  OTS: 3, ROR: 12, DOR: 24, TOS: 36, COI: 48, ROS: 72, EDO: 120, ROD: 144,
}

// Nazwy miesięcy tak, jak występują w adresach komunikatów MF
const MONTH_SLUGS = [
  'stycznia', 'lutego', 'marca', 'kwietnia', 'maja', 'czerwca',
  'lipca', 'sierpnia', 'wrzesnia', 'pazdziernika', 'listopada', 'grudnia',
]

export interface BondPageData {
  year1Rate: number | null   // oprocentowanie roku 1 w %
  margin: number | null      // marża inflacyjna dla lat 2+ w %
}

const NO_TERMS: BondPageData = { year1Rate: null, margin: null }

// Emisje z VIII 2022 i V 2024: w nowym serwisie pod adresem komunikatu jest inna treść i stawek nie ma
// nigdzie w HTML. Wartości z listów emisyjnych (PDF) — warunki emisji są niezmienne.
// Tylko serie jeszcze niewykupione.
const TERMS_MISSING_ONLINE: Record<string, BondPageData> = {
  EDO0832: { year1Rate: 6.75, margin: 1.25 },
  ROS0828: { year1Rate: 6.70, margin: 1.50 },
  ROD0834: { year1Rate: 7.00, margin: 1.75 },
  TOS0527: { year1Rate: 6.40, margin: null },
  COI0528: { year1Rate: 6.55, margin: 1.25 },
  EDO0534: { year1Rate: 6.80, margin: 1.50 },
  ROS0530: { year1Rate: 6.75, margin: 1.75 },
  ROD0536: { year1Rate: 7.05, margin: 2.00 },
}

function percentAfter(text: string, prefix: string): number | null {
  const m = text.match(new RegExp(`${prefix}(\\d+)\\s*(?:[,.]\\s*(\\d+)\\s*)?%`, 'i'))
  return m ? parseFloat(`${m[1]}.${m[2] ?? '0'}`) : null
}

/** Wyciąga warunki serii z tekstu strony: od wystąpienia tickera do następnego tickera. */
export function parseBondTerms(html: string, ticker: string): BondPageData {
  const text = html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/?(?:strong|b|em|i|u|span|a|font)\b[^>]*>/gi, '')  // formatowanie bywa w środku liczby lub tickera
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|\s+/g, ' ')
  const parts = text.split(/([A-Z]{3}\d{4})(?!\d)/)  // [tekst, ticker, tekst, ticker, tekst…]
  for (let i = 1; i < parts.length; i += 2) {
    if (parts[i] !== ticker) continue
    const section = parts[i + 1].slice(0, 600)
    const rate = percentAfter(section, 'oprocentowanie[^%]*?')
    // null = sama wzmianka o serii (np. lista w nagłówku); >15% = błędny odczyt, lepiej wpisać ręcznie
    if (rate === null || rate > 15) continue
    return { year1Rate: rate, margin: percentAfter(section, 'marż[aęy]\\s+(?:w wysokości\\s+)?') }
  }
  return NO_TERMS
}

export async function fetchBondYear1Rate(ticker: string): Promise<BondPageData> {
  const t = ticker.toUpperCase()
  const parsed = parseBondTicker(t)
  if (!parsed) return NO_TERMS
  if (TERMS_MISSING_ONLINE[t]) return TERMS_MISSING_ONLINE[t]

  const hasMargin = parsed.bondType !== 'OTS' && parsed.bondType !== 'TOS'
  let terms = NO_TERMS
  const readTerms = (html: string | null): boolean => {
    const found = html ? parseBondTerms(html, t) : NO_TERMS
    if (found.year1Rate !== null) terms = { year1Rate: found.year1Rate, margin: found.margin ?? terms.margin }
    return terms.year1Rate !== null && (terms.margin !== null || !hasMargin)
  }

  // 1. Strona oferty — seria będąca teraz w sprzedaży (dla ROR/DOR bez marży)
  if (readTerms(await fetchPage(`${MF_URL}/oferta/${BOND_TYPE_SLUGS[parsed.bondType]}`))) return terms

  // 2. Komunikat „Z dniem 1 … rozpoczyna się sprzedaż obligacji" z miesiąca emisji (od 2021 r.).
  //    Sprawdzamy też miesiąc wcześniej: serie z września 2022 MF opisał pod adresem sierpniowym.
  const sitemap = await fetchPage(`${MF_URL}/sitemap.xml`)
  const urls = [...(sitemap ?? '').matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1])
  const emission = parsed.maturityYear * 12 + (parsed.maturityMonth - 1) - BOND_PERIOD_MONTHS[parsed.bondType]
  for (const idx of [emission, emission - 1]) {
    const slug = `${MF_URL}/aktualnosci/z-dniem-1-${MONTH_SLUGS[idx % 12]}-${Math.floor(idx / 12)}`
    for (const url of urls.filter(u => u.startsWith(slug))) {
      if (readTerms(await fetchPage(url))) return terms
    }
  }
  return terms
}

// ─── Synchronizacja CPI z GUS BDL ────────────────────────────────────────────
// Zmienna 217230 = "wskaźnik cen towarów i usług konsumpcyjnych ogółem, rok poprzedni = 100"
// Zwraca pobrane dane — zapisanie do DB należy do wywołującego (index.ts)

export async function fetchGusAnnualCpi(): Promise<Array<{ year: number; value: number }>> {
  try {
    const url = 'https://bdl.stat.gov.pl/api/v1/data/by-variable/217230?unit-level=0&format=json&page-size=30'
    const response = await fetch(url)
    if (!response.ok) return []

    const data = await response.json() as {
      results?: Array<{
        values?: Array<{ year: number; val: number }>
      }>
    }

    const results = data.results?.[0]?.values ?? []
    return results
      .filter(v => typeof v.year === 'number' && typeof v.val === 'number')
      .map(v => ({ year: v.year, value: v.val - 100 }))  // 103.6 → 3.6%
  } catch {
    return []
  }
}

// ─── Jednorazowy fetch CPI z GUS SDP dla konkretnego miesiąca ────────────────
// Używany on-demand gdy bond calculation rzuca PENDING_GUS_DATA:YYYY-MM.
// GUS SDP: id-zmienna=305, id-przekroj=739, id-pozycja-2=6656078 (ogółem)
//          id-sposob-prezentacji-miara=5 (r/r), id-okres=246+miesiąc
//          wartosc: 102.90000 → 2.90% (odejmujemy 100)

export async function fetchGusMonthCpi(year: number, month: number): Promise<number | null> {
  if (month === 1) {
    const first = announcedCpi(year, month) ?? (await fetchGusJanuaryCpi(year))
    if (first !== null) return first
  }
  // API SDP nie wystawia danych za 2026 (404) — wtedy ten sam wskaźnik z pliku CSV GUS
  return (await fetchGusSdpMonthCpi(year, month)) ?? (await fetchGusCsvMonthCpi(year, month))
}

// Plik „Miesięczne wskaźniki cen towarów i usług konsumpcyjnych od 1982 roku". Nazwa pliku zmienia
// się przy każdej publikacji, więc link bierzemy ze strony. Kodowanie windows-1250 — porównujemy
// tylko fragmenty ASCII.
const GUS_CPI_PAGE = 'https://stat.gov.pl/obszary-tematyczne/ceny-handel/wskazniki-cen/wskazniki-cen-towarow-i-uslug-konsumpcyjnych-pot-inflacja-/miesieczne-wskazniki-cen-towarow-i-uslug-konsumpcyjnych-od-1982-roku/'

async function fetchGusCsvMonthCpi(year: number, month: number): Promise<number | null> {
  const href = (await fetchPage(GUS_CPI_PAGE))?.match(/href="([^"]+od_1982_roku[^"]*\.csv)"/)?.[1]
  if (!href) return null
  const csv = await fetchPage(new URL(href, GUS_CPI_PAGE).href)
  for (const line of (csv ?? '').split('\n')) {
    const [, , kind, y, m, value] = line.split(';')
    if (!kind?.startsWith('Analogiczny miesi') || Number(y) !== year || Number(m) !== month) continue
    const index = parseFloat((value ?? '').replace(',', '.'))
    return isNaN(index) ? null : Math.round((index - 100) * 100) / 100
  }
  return null
}

// CPI za styczeń GUS rewiduje w marcu (nowe wagi koszyka), ale MF stosuje do obligacji wartość
// ogłoszoną w lutym i już jej nie zmienia — z wartością zrewidowaną obligacje z rocznicą w marcu
// mają stopę błędną nawet o 0,6 p.p. Poniżej lata już minione (z tabel odsetkowych MF: stopa − marża);
// stałe, bo w bazie użytkownika może siedzieć wartość zrewidowana. Kolejne lata: fetchGusJanuaryCpi().
const ANNOUNCED_JANUARY_CPI: Record<number, number> = { 2022: 9.2, 2023: 17.2, 2024: 3.9, 2025: 5.3, 2026: 2.2 }

export function announcedCpi(year: number, month: number): number | null {
  return month === 1 ? ANNOUNCED_JANUARY_CPI[year] ?? null : null
}

// Komunikat GUS „… w styczniu RRRR r. (dane wstępne)" zostaje na stronie z pierwotną wartością.
// Link jest w archiwum na stronie najnowszego komunikatu (albo to on sam, gdy jest luty).
const GUS_CPI_LIST = 'https://stat.gov.pl/obszary-tematyczne/ceny-handel/wskazniki-cen/'

async function fetchGusJanuaryCpi(year: number): Promise<number | null> {
  const releases = (html: string | null) =>
    [...(html ?? '').matchAll(/href="([^"]*konsumpcyjnych-w-[a-z]+-\d{4}-[^"?#]*,2,(\d+)\.html)/g)]
      .map(m => ({ url: new URL(m[1], GUS_CPI_LIST).href, no: Number(m[2]) }))
  const listed = releases(await fetchPage(GUS_CPI_LIST))
  if (listed.length === 0) return null
  const newest = listed.reduce((a, b) => (b.no > a.no ? b : a))
  const january = [newest, ...releases(await fetchPage(newest.url))].find(x => x.url.includes(`-w-styczniu-${year}-`))
  const text = january && (await fetchPage(january.url))
  if (!text) return null
  const m = text
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|\s+/g, ' ')
    .match(/konsumpcyjnych (wzrosły|spadły) o (\d+(?:,\d+)?) ?% w porównaniu z analogicznym miesiącem/)
  return m ? parseFloat(m[2].replace(',', '.')) * (m[1] === 'spadły' ? -1 : 1) : null
}

async function fetchGusSdpMonthCpi(year: number, month: number): Promise<number | null> {
  const url = `https://api-sdp.stat.gov.pl/api/variable/variable-data-section?id-zmienna=305&id-przekroj=739&id-rok=${year}&id-okres=${246 + month}&page-size=5000&page=0&lang=en`
  try {
    const response = await fetch(url)
    if (!response.ok) return null
    const data = await response.json() as {
      data?: Array<{ 'id-pozycja-2': number; 'id-sposob-prezentacji-miara': number; wartosc: number | null }>
    }
    const entry = (data.data ?? []).find(e =>
      e['id-sposob-prezentacji-miara'] === 5 && e['id-pozycja-2'] === 6656078 && e.wartosc !== null
    )
    return entry ? Math.round((entry.wartosc! - 100) * 100) / 100 : null
  } catch {
    return null
  }
}


// ─── Fallback CPI ze stooq.pl (gdy GUS SDP jeszcze nie opublikował miesiąca) ──
// Używany jako tymczasowe źródło gdy fetchGusMonthCpi zwraca null.
// Dane są zaokrąglane do 1 miejsca po przecinku — dokładność niższa niż GUS SDP.
// W DB oznaczane source='stooq'; przy kolejnym starcie aplikacji próbowane jest
// nadpisanie precyzyjnymi danymi z GUS SDP.

export async function fetchStooqMonthCpi(year: number, month: number): Promise<number | null> {
  try {
    const response = await fetch('https://stooq.pl/q/d/l/?s=cpiypl.m&i=m')
    if (!response.ok) return null
    const target = `${year}-${String(month).padStart(2, '0')}`
    for (const line of (await response.text()).trim().split('\n').slice(1)) {
      const parts = line.split(',')
      if (parts.length < 5) continue
      if (!parts[0].trim().startsWith(target)) continue
      const val = parseFloat(parts[4].trim())
      return isNaN(val) ? null : Math.round(val * 100) / 100
    }
    return null
  } catch {
    return null
  }
}

// ─── Fallback CPI z TradingEconomics (gdy GUS SDP i stooq nie odpowiadają) ──
// Trzecie źródło wprowadzone gdy stooq zaczął wymagać apikey i GUS SDP
// przestał wystawiać dane bieżącego roku w API.
//
// Hierarchia parserów (pierwszy wygrywa per miesiąc — żeby zrewidowane wartości
// w narracji nie zostały nadpisane starszymi z tabeli Calendar):
//   1. Narracja artykułów: "rose to X% in Month YYYY from Y% in the previous month"
//      — to jedyne miejsce na stronie aktualizowane po REWIZJACH GUS.
//   2. Tabela Related ("Inflation Rate YoY | Last | Previous | Unit | Reference")
//      — daje 2 najnowsze miesiące, też z aktualnymi (zrewidowanymi) wartościami.
//   3. Tabela Calendar (Final/Prel) — uwaga: kolumna "Previous" trzyma wartość
//      Z MOMENTU PUBLIKACJI, nie po późniejszych rewizjach. Używana jako last resort.

export async function fetchTradingEconomicsCpi(year: number, month: number): Promise<number | null> {
  try {
    const response = await fetch('https://tradingeconomics.com/poland/inflation-cpi', {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
    })
    if (!response.ok) return null
    const html = await response.text()

    const monShort = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
    const monLong = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
    const map = new Map<string, number>()
    // first-wins: parser-priorytet rozstrzyga przy konflikcie wartości dla tego samego miesiąca
    const setMonth = (y: number, m: number, v: number) => {
      if (y > 1990 && m >= 1 && m <= 12 && !isNaN(v)) {
        const key = `${y}-${String(m).padStart(2, '0')}`
        if (!map.has(key)) map.set(key, v)
      }
    }
    const stripTags = (s: string) => s.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()
    const prevMonth = (y: number, m: number): [number, number] => m === 1 ? [y - 1, 12] : [y, m - 1]

    // (1) Narracja — najnowsze artykuły są wcześniej w HTML, więc first-wins daje aktualne wartości
    const narrRe = /(?:rose|fell|increased|decreased|declined|stood|remained|edged)[\s\S]{0,40}?(\d+(?:\.\d+)?)%[\s\S]{0,40}?in (January|February|March|April|May|June|July|August|September|October|November|December) (\d{4})[\s\S]{0,80}?from[\s\S]{0,80}?(\d+(?:\.\d+)?)%[\s\S]{0,80}?previous month/gi
    let narr: RegExpExecArray | null
    while ((narr = narrRe.exec(html)) !== null) {
      const cur = parseFloat(narr[1])
      const monIdx = monLong.indexOf(narr[2]) + 1
      const yr = parseInt(narr[3], 10)
      const prev = parseFloat(narr[4])
      if (monIdx > 0) {
        setMonth(yr, monIdx, cur)
        const [py, pm] = prevMonth(yr, monIdx)
        setMonth(py, pm, prev)
      }
    }

    // (2)+(3) Tabele HTML — Related (priorytet 2) i Calendar (priorytet 3)
    // Parsujemy jednym przejściem rzędów, ale wynik wpada do mapy tylko gdy klucz wolny.
    const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/g
    let row: RegExpExecArray | null
    const calendarBuffer: Array<[number, number, number]> = []  // odroczona tabela Calendar
    while ((row = rowRe.exec(html)) !== null) {
      const cells: string[] = []
      const cellRe = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g
      let cell: RegExpExecArray | null
      while ((cell = cellRe.exec(row[1])) !== null) cells.push(stripTags(cell[1]))
      if (cells.length === 0) continue

      // Tabela Related (5 kolumn): "Inflation Rate YoY" | Last | Previous | Unit | Reference ("Mon YYYY")
      if (cells.length === 5 && cells[0] === 'Inflation Rate YoY') {
        const refMatch = cells[4].match(/^([A-Z][a-z]{2})\s+(\d{4})$/)
        if (refMatch) {
          const refIdx = monShort.indexOf(refMatch[1])
          if (refIdx >= 0) {
            const refMon = refIdx + 1
            const refYear = parseInt(refMatch[2], 10)
            const last = parseFloat(cells[1].replace('%', '').replace(',', '.'))
            const previous = parseFloat(cells[2].replace('%', '').replace(',', '.'))
            if (!isNaN(last)) setMonth(refYear, refMon, last)
            if (!isNaN(previous)) {
              const [py, pm] = prevMonth(refYear, refMon)
              setMonth(py, pm, previous)
            }
          }
        }
      }

      // Tabela Calendar (8 kolumn) — odroczona, wpada dopiero po wszystkim
      if (cells.length >= 6) {
        const dateMatch = cells[0].match(/^(\d{4})-(\d{2})-(\d{2})$/)
        if (dateMatch && /Inflation Rate YoY (Final|Prel)/.test(cells[2] || '')) {
          const releaseMonth = parseInt(dateMatch[2], 10)
          const releaseYear = parseInt(dateMatch[1], 10)
          const refIdx = monShort.indexOf(cells[3])
          if (refIdx >= 0) {
            const refMon = refIdx + 1
            const refYear = refMon <= releaseMonth ? releaseYear : releaseYear - 1
            const actual = parseFloat((cells[4] ?? '').replace('%', '').replace(',', '.'))
            const previous = parseFloat((cells[5] ?? '').replace('%', '').replace(',', '.'))
            if (!isNaN(actual)) calendarBuffer.push([refYear, refMon, actual])
            if (!isNaN(previous)) {
              const [py, pm] = prevMonth(refYear, refMon)
              calendarBuffer.push([py, pm, previous])
            }
          }
        }
      }
    }
    // Wpychamy Calendar dopiero teraz — wypełni miesiące, których narracja+Related nie pokryły
    for (const [y, m, v] of calendarBuffer) setMonth(y, m, v)

    const v = map.get(`${year}-${String(month).padStart(2, '0')}`)
    return v === undefined ? null : Math.round(v * 100) / 100
  } catch {
    return null
  }
}

// ─── Synchronizacja stopy NBP ─────────────────────────────────────────────────
// Zwraca pobrane dane — zapisanie do DB należy do wywołującego (index.ts)

// API api.nbp.pl nie udostępnia stóp procentowych — jedynym źródłem są pliki XML (archiwum + bieżąca).

export async function fetchNbpRates(): Promise<Array<{ date: string; rate: number }>> {
  const base = 'https://static.nbp.pl/dane/stopy'
  const [archive, current] = await Promise.all([
    fetchPage(`${base}/stopy_procentowe_archiwum.xml`),
    fetchPage(`${base}/stopy_procentowe.xml`),
  ])
  const rates = new Map<string, number>()
  const add = (date?: string, rate?: string) => {
    if (date && rate) rates.set(date, parseFloat(rate.replace(',', '.')))
  }
  for (const block of (archive ?? '').split(/<pozycje\s/).slice(1)) {
    add(block.match(/obowiazuje_od="([\d-]+)"/)?.[1], block.match(/id="ref"\s+oprocentowanie="([\d,]+)"/)?.[1])
  }
  const ref = current?.match(/<pozycja\s+id="ref"[^>]*>/)?.[0]
  add(ref?.match(/obowiazuje_od="([\d-]+)"/)?.[1], ref?.match(/oprocentowanie="([\d,]+)"/)?.[1])
  return [...rates].map(([date, rate]) => ({ date, rate }))
}
