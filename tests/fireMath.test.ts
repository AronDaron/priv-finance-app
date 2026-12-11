// Testy matematyki FIRE — fireMath.ts NIE jest modyfikowany, tylko importowany.
// Wartości oczekiwane pochodzą ze wzorów analitycznych (FV renty, procent składany) albo
// z niezależnej symulacji w Pythonie — nie z uruchomienia testowanego kodu.

import { describe, it, expect } from 'vitest'
import {
  simulateFire, simulateScenarios, simulateDrawdown, allocationShares, weightedReturn,
  BELKA_RATE, IKZE_WITHDRAWAL_RATE, type FireInputs,
} from '../src/lib/fireMath'

const empty = { value: 0, cost: 0 }

/** Baza: zero kapitału, zero inflacji, wszystko na zwykłe konto — wygodna do wzorów analitycznych */
function inputs(over: Partial<FireInputs> = {}): FireInputs {
  return {
    currentAge: 30, years: 10, monthlyContribution: 1000, contributionGrowsWithInflation: false,
    monthlyExpenses: 5000, inflationRate: 0, returnRate: 0.07, swr: 0.04, ikeShare: 0, ikzeShare: 0,
    current: { regular: { ...empty }, ike: { ...empty }, ikze: { ...empty } },
    ...over,
  }
}

describe('simulateFire — wzrost kapitału', () => {
  it('wartość przyszła renty: 1000 zł/mies. przez 10 lat przy 7% = 171 051,73 zł (kapitalizacja miesięczna równoważna rocznej)', () => {
    const r = simulateFire(inputs())
    const m = Math.pow(1.07, 1 / 12) - 1
    const fv = 1000 * (Math.pow(1 + m, 120) - 1) / m
    expect(r.final.totalNominal).toBeCloseTo(fv, 2)
    expect(r.final.totalNominal).toBeCloseTo(171051.73, 1)
  })

  it('kapitał startowy bez wpłat: 10 000 × 1,05³ = 11 576,25 zł', () => {
    const r = simulateFire(inputs({
      years: 3, monthlyContribution: 0, returnRate: 0.05,
      current: { regular: { value: 10000, cost: 10000 }, ike: { ...empty }, ikze: { ...empty } },
    }))
    expect(r.final.totalNominal).toBeCloseTo(11576.25, 2)
  })

  it('kapitał startowy i wpłaty rosną RÓŻNYMI stopami (legacyReturnRate vs returnRate)', () => {
    const r = simulateFire(inputs({
      years: 5, monthlyContribution: 100, returnRate: 0.12, legacyReturnRate: 0,
      current: { regular: { value: 10000, cost: 10000 }, ike: { ...empty }, ikze: { ...empty } },
    }))
    const m = Math.pow(1.12, 1 / 12) - 1
    const fvContrib = 100 * (Math.pow(1 + m, 60) - 1) / m
    expect(r.final.totalNominal).toBeCloseTo(10000 + fvContrib, 2)   // legacy stoi w miejscu, wpłaty rosną 12%
  })

  it('wpłata rośnie z inflacją od 2. roku: rok 1 = 12 × 1000, rok 2 = 12 × 1030', () => {
    const r = simulateFire(inputs({ years: 2, returnRate: 0, inflationRate: 0.03, contributionGrowsWithInflation: true }))
    expect(r.years[0].contributedTotal).toBeCloseTo(12000, 6)
    expect(r.years[1].contributedTotal).toBeCloseTo(12000 + 12360, 6)
    expect(r.final.totalNominal).toBeCloseTo(24360, 6)
  })

  it('bez wzrostu wpłat kwota jest stała mimo inflacji', () => {
    const r = simulateFire(inputs({ years: 2, returnRate: 0, inflationRate: 0.03, contributionGrowsWithInflation: false }))
    expect(r.final.totalNominal).toBeCloseTo(24000, 6)
  })

  it('wartość realna = nominalna / (1+inflacja)^rok; wydatki nominalne = dzisiejsze × (1+inflacja)^rok', () => {
    const r = simulateFire(inputs({ years: 5, inflationRate: 0.03 }))
    const y5 = r.years[4]
    expect(y5.totalReal).toBeCloseTo(y5.totalNominal / Math.pow(1.03, 5), 6)
    expect(y5.monthlyExpensesNominal).toBeCloseTo(5000 * Math.pow(1.03, 5), 6)
  })
})

describe('simulateFire — podatki przy wypłacie', () => {
  it('Belka: 19% od ZYSKU → przy 50% zysku efektywnie 9,5% wypłaty', () => {
    const r = simulateFire(inputs({
      years: 1, monthlyContribution: 0, returnRate: 0,
      current: { regular: { value: 200, cost: 100 }, ike: { ...empty }, ikze: { ...empty } },
    }))
    expect(r.final.effectiveTaxRate).toBeCloseTo(BELKA_RATE * 0.5, 10)
    expect(r.final.monthlyNetWithdrawalNominal).toBeCloseTo(200 * 0.04 * (1 - 0.095) / 12, 10)
  })

  it('brak zysku (wartość = koszt) → Belka 0%', () => {
    const r = simulateFire(inputs({
      years: 1, monthlyContribution: 0, returnRate: 0,
      current: { regular: { value: 100, cost: 100 }, ike: { ...empty }, ikze: { ...empty } },
    }))
    expect(r.final.effectiveTaxRate).toBe(0)
  })

  it('IKE: 0% niezależnie od zysku; IKZE: ryczałt 10% od całości', () => {
    const ike = simulateFire(inputs({ years: 1, monthlyContribution: 0, returnRate: 0,
      current: { regular: { ...empty }, ike: { value: 200, cost: 100 }, ikze: { ...empty } } }))
    const ikze = simulateFire(inputs({ years: 1, monthlyContribution: 0, returnRate: 0,
      current: { regular: { ...empty }, ike: { ...empty }, ikze: { value: 200, cost: 100 } } }))
    expect(ike.final.effectiveTaxRate).toBe(0)
    expect(ikze.final.effectiveTaxRate).toBe(IKZE_WITHDRAWAL_RATE)
  })

  it('stawka ważona udziałem koszyków: 50% zwykłe (zysk 50%) + 50% IKZE → (9,5% + 10%) / 2', () => {
    const r = simulateFire(inputs({ years: 1, monthlyContribution: 0, returnRate: 0,
      current: { regular: { value: 200, cost: 100 }, ike: { ...empty }, ikze: { value: 200, cost: 200 } } }))
    expect(r.final.effectiveTaxRate).toBeCloseTo((0.095 + 0.10) / 2, 10)
  })

  it('podział wpłat: 30% IKE + 20% IKZE → 50% na zwykłe konto', () => {
    const r = simulateFire(inputs({ years: 1, returnRate: 0, ikeShare: 0.3, ikzeShare: 0.2 }))
    expect(r.final.buckets.regular.value).toBeCloseTo(6000, 6)
    expect(r.final.buckets.ike.value).toBeCloseTo(3600, 6)
    expect(r.final.buckets.ikze.value).toBeCloseTo(2400, 6)
  })
})

describe('simulateFire — liczba FIRE i rok osiągnięcia', () => {
  it('potrzebny kapitał = roczne wydatki / (SWR × (1 − podatek)); przecięcie linii == fireYear', () => {
    const r = simulateFire(inputs({ years: 40, monthlyContribution: 3000, monthlyExpenses: 3000 }))
    expect(r.fireYear).not.toBeNull()
    const fy = r.fireYear!
    const at = r.years[fy - 1], before = r.years[fy - 2]
    expect(at.fireNumberNominal).toBeCloseTo(at.monthlyExpensesNominal * 12 / (0.04 * (1 - at.effectiveTaxRate)), 6)
    expect(at.totalNominal).toBeGreaterThanOrEqual(at.fireNumberNominal)
    expect(before.totalNominal).toBeLessThan(before.fireNumberNominal)
    expect(at.coverage).toBeGreaterThanOrEqual(1)
    expect(before.coverage).toBeLessThan(1)
    expect(r.fireAge).toBe(30 + fy)
  })

  it('poza horyzontem: fireYear i fireAge = null, pokrycie < 100%', () => {
    const r = simulateFire(inputs({ years: 3 }))
    expect(r.fireYear).toBeNull()
    expect(r.fireAge).toBeNull()
    expect(r.final.coverage).toBeLessThan(1)
  })
})

describe('simulateScenarios', () => {
  it('pesymistyczny ≤ bazowy ≤ optymistyczny; liczba i stopa {fresh, legacy} działają tak samo', () => {
    const base = inputs({ years: 20 })
    const s = simulateScenarios(base, { pessimistic: 0.04, base: 0.07, optimistic: 0.10 })
    expect(s.pessimistic.final.totalNominal).toBeLessThan(s.base.final.totalNominal)
    expect(s.base.final.totalNominal).toBeLessThan(s.optimistic.final.totalNominal)
    const s2 = simulateScenarios(base, { pessimistic: { fresh: 0.04, legacy: 0.04 }, base: 0.07, optimistic: 0.10 })
    expect(s2.pessimistic.final.totalNominal).toBeCloseTo(s.pessimistic.final.totalNominal, 6)
  })

  it('scenariusz łączny (liczby przykładowe): 20 000 zł (5%) + 1000 zł/mies. rosnące 3% (6%), 20 lat → 348 110 zł realnie', () => {
    const r = simulateFire({
      currentAge: 30, years: 20, monthlyContribution: 1000, contributionGrowsWithInflation: true,
      monthlyExpenses: 5000, inflationRate: 0.03, returnRate: 0.06, legacyReturnRate: 0.05, swr: 0.04,
      ikeShare: 0, ikzeShare: 0,
      current: { regular: { value: 20000, cost: 15000 }, ike: { ...empty }, ikze: { ...empty } },
    })
    expect(r.final.totalNominal).toBeCloseTo(628724.79, 0)
    expect(r.final.totalReal).toBeCloseTo(348109.67, 0)
    expect(r.fireYear).toBeNull()
  })
})

describe('simulateDrawdown — faza wypłat', () => {
  it('bez zwrotu, inflacji i podatku: 125 000 zł przy 1000 zł/mies. starcza 10 pełnych lat, kończy się w 11. roku', () => {
    const d = simulateDrawdown({ startCapital: 125000, startMonthlyExpenses: 1000, returnRate: 0, inflationRate: 0, effectiveTaxRate: 0, startAge: 55 })
    expect(d.yearsLasting).toBe(10)
    expect(d.depletedAtAge).toBe(55 + 11)
    expect(d.sustainable).toBe(false)
  })

  it('wypłata brutto = netto / (1 − podatek): przy 10% podatku 100 zł netto kosztuje 111,11 zł kapitału', () => {
    const d = simulateDrawdown({ startCapital: 10000, startMonthlyExpenses: 100, returnRate: 0, inflationRate: 0, effectiveTaxRate: 0.10, startAge: 55, maxYears: 1 })
    expect(d.years[0].monthlyWithdrawalGross).toBeCloseTo(100 / 0.9, 6)
    expect(d.years[0].capitalNominal).toBeCloseTo(10000 - 12 * 100 / 0.9, 6)
  })

  it('wydatki rosną z inflacją: rok 2 = rok 1 × 1,03', () => {
    const d = simulateDrawdown({ startCapital: 1e6, startMonthlyExpenses: 1000, returnRate: 0, inflationRate: 0.03, effectiveTaxRate: 0, startAge: 55, maxYears: 2 })
    expect(d.years[1].monthlyWithdrawalGross).toBeCloseTo(1030, 6)
  })

  it('zwrot 5% > wypłata 4% bez inflacji → kapitał nigdy się nie kończy', () => {
    const d = simulateDrawdown({ startCapital: 1e6, startMonthlyExpenses: 1e6 * 0.04 / 12, returnRate: 0.05, inflationRate: 0, effectiveTaxRate: 0, startAge: 55 })
    expect(d.yearsLasting).toBe(Infinity)
    expect(d.depletedAtAge).toBeNull()
    expect(d.sustainable).toBe(true)
  })

  it('SWR 4% przy realnym zwroście ~2,3% (5,4% nominalnie, 3% inflacji) wyczerpuje kapitał — zgodnie z ostrzeżeniem w UI', () => {
    const d = simulateDrawdown({ startCapital: 1e6, startMonthlyExpenses: 1e6 * 0.04 / 12, returnRate: 0.054, inflationRate: 0.03, effectiveTaxRate: 0, startAge: 55 })
    expect(d.yearsLasting).toBeLessThan(45)
    expect(d.depletedAtAge).not.toBeNull()
  })
})

describe('alokacja i stopa ważona', () => {
  it('udziały sumują się do 1; pusty portfel = 100% akcje (tam idą wpłaty)', () => {
    const s = allocationShares({ stocks: 20, bonds: 30, metals: 40, cash: 10 })
    expect(s.stocks + s.bonds + s.metals + s.cash).toBeCloseTo(1, 10)
    expect(s.bonds).toBeCloseTo(0.3, 10)
    expect(allocationShares({ stocks: 0, bonds: 0, metals: 0, cash: 0 })).toEqual({ stocks: 1, bonds: 0, metals: 0, cash: 0 })
  })

  it('stopa ważona: 50% akcji 7% + 30% obligacji 5% + 15% metali 6% + 5% gotówki 0% = 5,9%', () => {
    const r = weightedReturn({ stocks: 0.5, bonds: 0.3, metals: 0.15, cash: 0.05 }, { stocks: 0.07, bonds: 0.05, metals: 0.06, cash: 0 })
    expect(r).toBeCloseTo(0.059, 10)
  })
})
