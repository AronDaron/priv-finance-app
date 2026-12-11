// Testy matematyki obligacji skarbowych — bonds.ts NIE jest modyfikowany, tylko importowany.
//
// Wartości oczekiwane policzone NIEZALEŻNIE (ręcznie / w Pythonie) wprost z metodologii MF:
//   - odsetki per 1 sztuka, zaokrąglone do grosza, dopiero potem × ilość
//   - dni rzeczywiste / dni w roku obligacyjnym (rocznica → rocznica; 365 lub 366)
//   - EDO/ROS/ROD/TOS/OTS: kapitalizacja roczna; COI: kupon roczny od 100; ROR/DOR: kupon miesięczny od 100
//   - lata 2+ obligacji inflacyjnych: CPI z miesiąca T-2 przed rocznicą + marża
// Dane zewnętrzne (CPI, NBP, marża) podawane są jako callbacki — testy nie dotykają sieci ani bazy.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { calculateBondValue, parseBondTicker, parseBondTerms, announcedCpi, type BondAssetData } from '../electron/main/bonds'

const noCpi = () => null
const noNbp = () => null

function bond(overrides: Partial<BondAssetData> & { ticker: string }): BondAssetData {
  return {
    quantity: 1,
    purchase_date: '2025-03-10',
    bond_type: overrides.ticker.slice(0, 3),
    bond_year1_rate: 6.25,
    bond_maturity_date: null,
    ...overrides,
  }
}

describe('parseBondTicker', () => {
  it('rozpoznaje typ, miesiąc i rok zapadalności', () => {
    expect(parseBondTicker('EDO0335')).toEqual({ bondType: 'EDO', maturityMonth: 3, maturityYear: 2035 })
    expect(parseBondTicker('ROR1226')).toEqual({ bondType: 'ROR', maturityMonth: 12, maturityYear: 2026 })
  })
  it('odrzuca nieznany typ, małe litery i zły format', () => {
    expect(parseBondTicker('XYZ0335')).toBeNull()
    expect(parseBondTicker('edo0335')).toBeNull()
    expect(parseBondTicker('EDO335')).toBeNull()
    expect(parseBondTicker('EDO03350')).toBeNull()
  })
})

describe('Model 1 — kapitalizacja roczna (EDO)', () => {
  const edo = bond({ ticker: 'EDO0335', bond_maturity_date: '2035-03-10', bond_year1_rate: 6.25 })
  const cpi = (y: number, m: number) => (y === 2026 && m === 1 ? 3.0 : null)
  const margin = () => 1.5

  it('rok 1: odsetki = 100 × 6,25% × 184/365 = 3,15 zł', () => {
    const r = calculateBondValue(edo, '2025-09-10', noCpi, noNbp, margin, cpi)
    expect(r.bondYearNum).toBe(1)
    expect(r.currentYearRate).toBeCloseTo(0.0625, 10)
    expect(r.baseValue).toBe(100)
    expect(r.accruedInterest).toBe(3.15)
    expect(r.currentValuePerBond).toBeCloseTo(103.15, 2)
    expect(r.isMatured).toBe(false)
  })

  it('zaokrąglenie groszowe PER SZTUKA, dopiero potem × ilość (7 × 103,15 = 722,05, nie 722,06)', () => {
    const r = calculateBondValue({ ...edo, quantity: 7 }, '2025-09-10', noCpi, noNbp, margin, cpi)
    // Bez zaokrąglenia per sztuka wyszłoby 7 × 103,1507 = 722,055 → 722,06
    expect(Math.round(r.totalValue * 100) / 100).toBe(722.05)
  })

  it('rok 2: baza skapitalizowana 106,25; stopa = CPI(T-2) 3,0 + marża 1,5 = 4,5%; odsetki 2,41', () => {
    const r = calculateBondValue(edo, '2026-09-10', noCpi, noNbp, margin, cpi)
    expect(r.bondYearNum).toBe(2)
    expect(r.baseValue).toBe(106.25)
    expect(r.currentYearRate).toBeCloseTo(0.045, 10)
    expect(r.accruedInterest).toBe(2.41)
    expect(r.currentValuePerBond).toBeCloseTo(108.66, 2)
  })

  it('brak marży z DB → marża domyślna EDO 1,75% (stopa 4,75%)', () => {
    const r = calculateBondValue(edo, '2026-09-10', noCpi, noNbp, () => null, cpi)
    expect(r.currentYearRate).toBeCloseTo(0.0475, 10)
  })

  it('zasada T-2: rocznica 15 stycznia 2026 → CPI referencyjny listopad 2025', () => {
    const spy = vi.fn((y: number, m: number) => (y === 2025 && m === 11 ? 2.8 : null))
    const b = bond({ ticker: 'EDO0135', purchase_date: '2025-01-15', bond_maturity_date: '2035-01-15' })
    const r = calculateBondValue(b, '2026-06-01', noCpi, noNbp, margin, spy)
    expect(spy).toHaveBeenCalledWith(2025, 11)
    expect(r.currentYearRate).toBeCloseTo((2.8 + 1.5) / 100, 10)
  })

  it('brak miesięcznego CPI → PENDING_GUS_DATA z konkretnym miesiącem, nigdy 0% ani CPI roczne', () => {
    expect(() => calculateBondValue(edo, '2026-09-10', () => 4.9, noNbp, margin, () => null))
      .toThrow('PENDING_GUS_DATA:2026-01')
  })

  it('rok przestępny: rok obligacyjny 2024-02-10 → 2025-02-10 ma 366 dni (182/366 → 3,11)', () => {
    const b = bond({ ticker: 'EDO0234', purchase_date: '2024-02-10', bond_maturity_date: '2034-02-10' })
    const r = calculateBondValue(b, '2024-08-10', noCpi, noNbp, margin, cpi)
    expect(r.accruedInterest).toBe(3.11)
  })

  it('zaokrąglenie dopiero na końcu: EDO0331 w 6. roku = 151,41 wg tabeli MF (zaokrąglanie co rok dałoby 151,40)', () => {
    const b = bond({ ticker: 'EDO0331', purchase_date: '2021-03-01', bond_maturity_date: '2031-03-01', bond_year1_rate: 1.7 })
    const january = (y: number) => ({ 2022: 9.2, 2023: 17.2, 2024: 3.9, 2025: 5.3, 2026: 2.2 } as Record<number, number>)[y] ?? null
    expect(calculateBondValue(b, '2026-12-11', noCpi, noNbp, () => 1, january).currentValuePerBond).toBe(151.41)
  })

  it('ujemna inflacja liczy się jako 0% (stopa = sama marża)', () => {
    expect(calculateBondValue(edo, '2026-09-10', noCpi, noNbp, margin, () => -0.5).currentYearRate).toBeCloseTo(0.015, 10)
  })

  it('w dniu rocznicy odsetki narosłe = 0, baza już skapitalizowana', () => {
    const r = calculateBondValue(edo, '2026-03-10', noCpi, noNbp, margin, cpi)
    expect(r.bondYearNum).toBe(2)
    expect(r.baseValue).toBe(106.25)
    expect(r.accruedInterest).toBe(0)
  })
})

describe('Model 1 — TOS (stała stopa, kapitalizacja)', () => {
  const tos = bond({ ticker: 'TOS0328', bond_maturity_date: '2028-03-10', bond_year1_rate: 5.95 })

  it('lata 2+ mają tę samą stałą stopę co rok 1 (bez CPI)', () => {
    const r = calculateBondValue(tos, '2026-09-10', noCpi, noNbp)
    expect(r.bondYearNum).toBe(2)
    expect(r.currentYearRate).toBeCloseTo(0.0595, 10)
    expect(r.baseValue).toBe(105.95)
  })

  it('po zapadalności: 100 → 105,95 → 112,25 → 118,93 (zaokrąglenie co rok), odsetki narosłe 0', () => {
    const r = calculateBondValue({ ...tos, quantity: 3 }, '2028-03-10', noCpi, noNbp)
    expect(r.isMatured).toBe(true)
    expect(r.bondYearNum).toBe(3)
    expect(r.accruedInterest).toBe(0)
    expect(r.currentValuePerBond).toBe(118.93)
    expect(r.totalValue).toBeCloseTo(356.79, 2)
  })
})

describe('Model 2 — kupon roczny bez kapitalizacji (COI)', () => {
  const coi = bond({ ticker: 'COI0329', bond_maturity_date: '2029-03-10', bond_year1_rate: 6.05 })
  const cpi = (y: number, m: number) => ({ '2026-1': 3.0, '2027-1': 2.5 } as Record<string, number>)[`${y}-${m}`] ?? null
  const margin = () => 1.5

  it('rok 3: kupony 6,05 + 4,50 liczone ZAWSZE od 100 (nie od 106,05); odsetki bieżące 100 × 4% × 184/366', () => {
    const r = calculateBondValue(coi, '2027-09-10', noCpi, noNbp, margin, cpi)
    expect(r.bondYearNum).toBe(3)
    expect(r.baseValue).toBeCloseTo(110.55, 2)         // 100 + 6,05 + 4,50
    expect(r.currentYearRate).toBeCloseTo(0.04, 10)      // CPI sty 2027 = 2,5 + 1,5
    expect(r.accruedInterest).toBe(2.01)                // rok 2027-03-10 → 2028-03-10 ma 366 dni
    expect(r.currentValuePerBond).toBeCloseTo(112.56, 2)
  })

  it('kupon roku 2 nie jest kapitalizowany: 4,50 a nie 4,77 (4,5% od 106,05)', () => {
    const r = calculateBondValue(coi, '2027-03-10', noCpi, noNbp, margin, cpi)
    expect(r.baseValue - 100).toBeCloseTo(6.05 + 4.5, 2)
  })
})

describe('Model 3 — kupon miesięczny bez kapitalizacji (ROR)', () => {
  const ror = bond({ ticker: 'ROR0326', bond_maturity_date: '2026-03-10', bond_year1_rate: 5.75 })
  // Stopa NBP obowiązująca na start każdego okresu: 5,75% → 5,25% od 2025-05-10
  const nbp = (date: string) => (date >= '2025-05-10' ? 5.25 : 5.75)

  it('kupon pełnego miesiąca = 1/12 stopy: 3 × 0,48 + bieżący okres 10/30 dni przy 5,25% = 0,15', () => {
    const r = calculateBondValue(ror, '2025-06-20', noCpi, nbp)
    expect(r.bondYearNum).toBe(4)                       // bieżący = 4. miesiąc
    expect(r.baseValue).toBeCloseTo(101.44, 2)
    expect(r.accruedInterest).toBe(0.15)
    expect(r.currentYearRate).toBeCloseTo(0.0525, 10)   // stopa bieżącego okresu
    expect(r.currentValuePerBond).toBeCloseTo(101.59, 2)
  })

  it('pierwszy okres: stopa z listu emisyjnego, nie NBP (ROR1227: 4,00% przy NBP 3,75%)', () => {
    const b = bond({ ticker: 'ROR1227', purchase_date: '2026-12-01', bond_maturity_date: '2027-12-01', bond_year1_rate: 4 })
    expect(calculateBondValue(b, '2026-12-20', noCpi, () => 3.75).currentYearRate).toBeCloseTo(0.04, 10)
    expect(calculateBondValue(b, '2027-01-20', noCpi, () => 3.75).currentYearRate).toBeCloseTo(0.0375, 10)
  })

  it('DOR: od 2. okresu NBP + marża (DOR0828 w grudniu 2026: MF podaje 3,90%)', () => {
    const b = bond({ ticker: 'DOR0828', purchase_date: '2026-08-01', bond_maturity_date: '2028-08-01', bond_year1_rate: 4.15 })
    expect(calculateBondValue(b, '2026-12-20', noCpi, () => 3.75, () => 0.15).currentYearRate).toBeCloseTo(0.039, 10)
  })

  it('stopa NBP z 10. dnia roboczego przed miesiącem, a nie z dnia startu okresu', () => {
    const dates: string[] = []
    const b = bond({ ticker: 'ROR0126', purchase_date: '2025-01-20', bond_maturity_date: '2026-01-20' })
    calculateBondValue(b, '2025-12-31', noCpi, d => { dates.push(d); return 4 })
    expect(dates[0]).toBe('2025-01-20')                 // luty 2025: 31,30,29,28,27,24,23,22,21,20 I
    expect(dates).toContain('2025-11-17')               // grudzień 2025: 28,27,26,25,24,21,20,19,18,17 XI
  })

  it('zakup 31. dnia: okres 31.08–30.09 (tabela MF ROR0826: 29.09 → 0,40 zł, 30.09 → 0,42 zł)', () => {
    const b = bond({ ticker: 'ROR0826', purchase_date: '2025-08-31', bond_maturity_date: '2026-08-31', bond_year1_rate: 5 })
    expect(calculateBondValue(b, '2025-09-29', noCpi, noNbp).accruedInterest).toBe(0.4)
    const next = calculateBondValue(b, '2025-09-30', noCpi, noNbp)
    expect(next.bondYearNum).toBe(2)
    expect(next.baseValue).toBe(100.42)
  })

  it('bez stopy NBP w bazie używa oprocentowania roku 1', () => {
    const r = calculateBondValue(ror, '2025-04-20', noCpi, noNbp)
    expect(r.currentYearRate).toBeCloseTo(0.0575, 10)
  })
})

describe('walidacja danych wejściowych', () => {
  it('brak daty zapadalności / stopy roku 1 → czytelny błąd zamiast złej wartości', () => {
    expect(() => calculateBondValue(bond({ ticker: 'EDO0335' }), '2025-09-10', noCpi, noNbp)).toThrow('EDO0335')
    expect(() => calculateBondValue(bond({ ticker: 'EDO0335', bond_maturity_date: '2035-03-10', bond_year1_rate: null }), '2025-09-10', noCpi, noNbp)).toThrow()
  })
})

describe('parseBondTerms — warunki serii ze stron MF', () => {
  // Fragmenty rzeczywistych stron obligacjeskarbowe.pl (stan 2026-12)
  const PKO_SCRIPT = '<script>{"dd_RRSO":"Oprocentowanie zmienne: 14,50%. marża 1,91%; ROR 0 zł"}</script>'

  it('strona oferty: seria w sprzedaży', () => {
    const html = `${PKO_SCRIPT}<span>Seria</span><span>EDO1236</span><a>Zobacz list emisyjny</a><p>Oprocentowanie</p>
      <p>5,35% w pierwszym rocznym okresie odsetkowym, w kolejnych rocznych okresach odsetkowych: marża 2,00% + inflacja</p>`
    expect(parseBondTerms(html, 'EDO1236')).toEqual({ year1Rate: 5.35, margin: 2 })
  })

  it('komunikat: bierze sekcję własnej serii, nie sąsiedniej ani listy z nagłówka', () => {
    const html = `${PKO_SCRIPT}<p>Z dniem 1 marca 2025 r. rozpoczyna się sprzedaż obligacji TOS0328, COI0329, EDO0335.</p>
      <li>trzyletnich (<strong>TOS0328</strong>) Oprocentowanie jest stałe w okresie 3 lat i wynosi 5,95 % w skali roku.</li>
      <li>czteroletnich (COI0329) Oprocentowanie w pierwszym, rocznym okresie odsetkowym wynosi 6,30% w skali roku,
      wyznaczane na podstawie wskaźnika inflacji i marży&nbsp;1,50%.</li>
      <li>(EDO0335) Oprocentowanie w pierwszym, rocznym okresie odsetkowym wynosi 6,55% (...) inflacji i marży <b>2,00%</b> .</li>`
    expect(parseBondTerms(html, 'TOS0328')).toEqual({ year1Rate: 5.95, margin: null })
    expect(parseBondTerms(html, 'COI0329')).toEqual({ year1Rate: 6.3, margin: 1.5 })
    expect(parseBondTerms(html, 'EDO0335')).toEqual({ year1Rate: 6.55, margin: 2 })
  })

  it('formatowanie w środku liczby i tickera', () => {
    const html = `<li>(<a href="?id=tos0927">TOS</a><strong>0927</strong>) Oprocentowanie wynosi <strong>3</strong>,70% w skali roku</li>`
    expect(parseBondTerms(html, 'TOS0927').year1Rate).toBe(3.7)
  })

  it('regresja 2026-12: strona bez danej serii → null, a nie parametry kredytów PKO BP', () => {
    expect(parseBondTerms(`${PKO_SCRIPT}<h1>Listy emisyjne</h1>`, 'EDO0335')).toEqual({ year1Rate: null, margin: null })
    expect(parseBondTerms(`${PKO_SCRIPT}Seria EDO1236 Oprocentowanie 5,35%`, 'EDO1136').year1Rate).toBeNull()
  })
})

describe('pobieranie z sieci (fetch podstawiony)', () => {
  let pages: Record<string, string>
  beforeEach(() => {
    vi.resetModules()  // czysty cache stron
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const body = Object.entries(pages).find(([part]) => String(url).includes(part))?.[1]
      return { ok: body !== undefined, text: async () => body, json: async () => JSON.parse(body!) }
    }))
  })
  afterEach(() => vi.unstubAllGlobals())

  it('starsza seria: strona oferty jej nie ma → komunikat z miesiąca emisji', async () => {
    pages = {
      '/oferta/obligacje-10-letnie-edo': 'Seria EDO1236 Oprocentowanie 5,35% marża 2,00%',
      'sitemap.xml': '<loc>https://www.obligacjeskarbowe.pl/aktualnosci/z-dniem-1-marca-2025-r-rozpoczyna-sie-sprzedaz-obligacji</loc>',
      'z-dniem-1-marca-2025': '(EDO0335) Oprocentowanie wynosi 6,55% w skali roku i marży 2,00%',
    }
    const { fetchBondYear1Rate } = await import('../electron/main/bonds')
    expect(await fetchBondYear1Rate('edo0335')).toEqual({ year1Rate: 6.55, margin: 2 })
    expect(await fetchBondYear1Rate('EDO1236')).toEqual({ year1Rate: 5.35, margin: 2 })
  })

  it('ROR/DOR: strona oferty nie podaje marży → marża z komunikatu', async () => {
    pages = {
      '/oferta/obligacje-2-letnie-dor': 'Seria DOR1228 Oprocentowanie 4,15% w skali roku, dalej NBP i marży wskazanej w Liście',
      'sitemap.xml': '<loc>https://www.obligacjeskarbowe.pl/aktualnosci/z-dniem-1-grudnia-2026-r-rozpoczyna-sie-sprzedaz-obligacji</loc>',
      'z-dniem-1-grudnia-2026': '(DOR1228) Oprocentowanie wynosi 4,15% w skali roku, stopa NBP i marży 0,15% .',
    }
    const { fetchBondYear1Rate } = await import('../electron/main/bonds')
    expect(await fetchBondYear1Rate('DOR1228')).toEqual({ year1Rate: 4.15, margin: 0.15 })
  })

  it('stopy NBP: archiwum + bieżąca', async () => {
    pages = {
      'stopy_procentowe_archiwum.xml': '<pozycje\n obowiazuje_od="2025-12-04">\n<pozycja\n id="ref"\n oprocentowanie="4,00" />\n<pozycja\n id="lom"\n oprocentowanie="4,50" /></pozycje>',
      'stopy_procentowe.xml': '<pozycja\n id="ref"\n nazwa="Stopa referencyjna"\n oprocentowanie="3,75"\n obowiazuje_od="2026-03-05" /><pozycja id="lom" oprocentowanie="4,25" obowiazuje_od="2026-03-05" />',
    }
    const { fetchNbpRates } = await import('../electron/main/bonds')
    expect(await fetchNbpRates()).toEqual([{ date: '2025-12-04', rate: 4 }, { date: '2026-03-05', rate: 3.75 }])
  })

  it('CPI za styczeń: wartość pierwotna z komunikatu GUS, nie zrewidowana z CSV', async () => {
    pages = {
      'w-styczniu-2027-r-dane-wstepne,2,183.html': '<p>w styczniu 2027 r. ceny towarów i usług konsumpcyjnych wzrosły o 2,8% w&nbsp;porównaniu z analogicznym miesiącem ub. roku</p>',
      'w-marcu-2027-r-,2,185.html': '<a href="/x/wskazniki-cen-towarow-i-uslug-konsumpcyjnych-w-styczniu-2027-r-dane-wstepne,2,183.html">I</a>',
      'od-1982-roku/': '<a href="/d/od_1982_roku__1.csv">CSV</a>',
      'od_1982_roku__1.csv': 'x;Polska;Analogiczny miesi\ufffdc poprzedniego roku = 100;2027;1;102,6;;',
      'ceny-handel/wskazniki-cen/': '<a href="/x/wskazniki-cen-towarow-i-uslug-konsumpcyjnych-w-listopadzie-2017-roku,2,73.html?contrast=default">a</a><a href="/x/wskazniki-cen-towarow-i-uslug-konsumpcyjnych-w-marcu-2027-r-,2,185.html#archive">b</a>',
    }
    const { fetchGusMonthCpi } = await import('../electron/main/bonds')
    expect(await fetchGusMonthCpi(2027, 1)).toBe(2.8)
  })

  it('strona MF nie działa → null (wpis ręczny), bez wyjątku', async () => {
    pages = {}
    const { fetchBondYear1Rate } = await import('../electron/main/bonds')
    expect(await fetchBondYear1Rate('EDO0335')).toEqual({ year1Rate: null, margin: null })
  })

  it('CPI: gdy API GUS SDP nie ma miesiąca → plik CSV GUS', async () => {
    pages = {
      'od-1982-roku/': '<a href="/download/miesieczne_wskazniki_od_1982_roku__102026_2.csv">CSV</a>',
      'od_1982_roku__102026_2.csv': 'x;Polska;Grudzie\ufffd poprzedniego roku = 100;2026;7;102,6;;\r\nx;Polska;Analogiczny miesi\ufffdc poprzedniego roku = 100;2026;7;103,0;;\r\nx;Polska;Analogiczny miesi\ufffdc poprzedniego roku = 100;2026;11;;;',
    }
    const { fetchGusMonthCpi } = await import('../electron/main/bonds')
    expect(await fetchGusMonthCpi(2026, 7)).toBe(3)
    expect(await fetchGusMonthCpi(2026, 11)).toBeNull()  // jeszcze nieogłoszony
  })
})

describe('announcedCpi — styczeń wg ogłoszenia z lutego (tak liczy MF)', () => {
  it('EDO0334: MF podaje 6,80% (III 2025) i 3,70% (III 2026) przy marży 1,50', () => {
    expect(announcedCpi(2025, 1)! + 1.5).toBeCloseTo(6.8, 10)
    expect(announcedCpi(2026, 1)! + 1.5).toBeCloseTo(3.7, 10)
  })
  it('pozostałe miesiące bez zmian', () => expect(announcedCpi(2025, 2)).toBeNull())
})

describe('OTS — po 3 miesiącach', () => {
  it('wykup = wartość z listu emisyjnego (OTS0625: 100,76 zł za 92 dni przy 3,00%)', () => {
    const ots = bond({ ticker: 'OTS0625', purchase_date: '2025-03-01', bond_maturity_date: '2025-06-01', bond_year1_rate: 3.0 })
    expect(calculateBondValue(ots, '2025-06-01', noCpi, noNbp).currentValuePerBond).toBe(100.76)
    expect(calculateBondValue(ots, '2025-07-15', noCpi, noNbp).currentValuePerBond).toBe(100.76)
  })
})
