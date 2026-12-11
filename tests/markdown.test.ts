// Renderowanie odpowiedzi AI (MarkdownRenderer): tabele GFM i linki do źródeł.
// Błąd z v1.3.9: tabela Doradcy wyświetlała się jako jeden akapit z pionowymi kreskami,
// bo react-markdown działał bez remark-gfm.

import { describe, it, expect } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MarkdownRenderer, normalizeMarkdown } from '../src/components/ai/MarkdownRenderer'

const render = (content: string) => renderToStaticMarkup(createElement(MarkdownRenderer, { content }))

const TABLE = [
  '| Spółka | Kurs | Akcje/kwartał |',
  '|---|---|---|',
  '| PKO BP | 111,50 zł | **7** |',
  '| PZU | 68,80 zł | 11 |',
].join('\n')

describe('MarkdownRenderer — tabele', () => {
  it('tabela pod nagłówkiem (jak w odpowiedzi Doradcy) renderuje się jako <table>', () => {
    const html = render(`### Plan kwartalny\n${TABLE}\n\nPo 4 kwartałach: ~11 876 zł.`)
    expect(html).toContain('<table')
    expect(html).toContain('<th class="px-3 py-2 text-left font-semibold whitespace-nowrap">Spółka</th>')
    expect(html).toMatch(/<td[^>]*>PKO BP<\/td>/)
    expect(html).toMatch(/<td[^>]*><strong[^>]*>7<\/strong><\/td>/)
    expect(html).not.toContain('|---|')
  })

  it('tabela wklejona bez pustej linii po akapicie też jest tabelą', () => {
    const html = render(`Moja propozycja podziału:\n${TABLE}`)
    expect(html).toContain('<table')
    expect(html).toContain('<p class="mb-2 text-gray-200">Moja propozycja podziału:</p>')
  })

  it('normalizeMarkdown dopisuje pustą linię tylko przed tabelą po akapicie', () => {
    expect(normalizeMarkdown(`Tekst\n${TABLE}`)).toBe(`Tekst\n\n${TABLE}`)
    expect(normalizeMarkdown(`Tekst\n\n${TABLE}`)).toBe(`Tekst\n\n${TABLE}`)
    expect(normalizeMarkdown(`### Nagłówek\n${TABLE}`)).toBe(`### Nagłówek\n\n${TABLE}`)
    // zwykła linia z kreską, która nie zaczyna tabeli — bez zmian
    expect(normalizeMarkdown('a | b\nc')).toBe('a | b\nc')
  })
})

describe('MarkdownRenderer — linki do źródeł', () => {
  it('link markdown otwiera się w nowym oknie (Electron przekazuje go do przeglądarki systemowej)', () => {
    const html = render('Źródło: [Bankier, 24.11.2026](https://www.bankier.pl/wiadomosc/x)')
    expect(html).toContain('href="https://www.bankier.pl/wiadomosc/x"')
    expect(html).toContain('target="_blank"')
    expect(html).toContain('rel="noopener noreferrer"')
  })

  it('goły adres w liście źródeł staje się klikalnym linkiem', () => {
    const html = render('- Raport: https://budimex.pl/raport-biezacy/29-2026/')
    expect(html).toMatch(/<a href="https:\/\/budimex\.pl\/raport-biezacy\/29-2026\/"[^>]*target="_blank"/)
  })
})
