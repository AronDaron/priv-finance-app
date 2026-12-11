import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

interface Props {
  content: string
  className?: string
}

const TABLE_ROW = /^\s*\|.*\|\s*$/
const TABLE_DELIMITER = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/

/**
 * Tabela GFM nie może przerwać akapitu — potrzebuje pustej linii przed nagłówkiem.
 * Modele często ją pomijają („Plan podziału:\n| Spółka | Kurs |…"), a wtedy cała tabela
 * renderuje się jako jeden akapit z pionowymi kreskami. Dopisujemy brakującą pustą linię.
 */
export function normalizeMarkdown(md: string): string {
  const lines = md.split('\n')
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const prev = out[out.length - 1]
    const startsTable = TABLE_ROW.test(line) && i + 1 < lines.length && TABLE_DELIMITER.test(lines[i + 1])
    if (startsTable && prev !== undefined && prev.trim() !== '' && !TABLE_ROW.test(prev)) out.push('')
    out.push(line)
  }
  return out.join('\n')
}

export function MarkdownRenderer({ content, className = '' }: Props) {
  return (
    <div className={`text-gray-200 text-sm leading-relaxed ${className}`}>
    <ReactMarkdown
      // GFM: tabele, przekreślenia, automatyczne linki z gołych adresów (źródła z wyszukiwania)
      remarkPlugins={[remarkGfm]}
      components={{
        h1: ({ children }) => (
          <h1 className="text-white font-bold text-base mt-4 mb-2 border-b border-gray-700 pb-1">{children}</h1>
        ),
        h2: ({ children }) => (
          <h2 className="text-white font-semibold text-sm mt-3 mb-1">{children}</h2>
        ),
        h3: ({ children }) => (
          <h3 className="text-finance-green font-semibold text-sm mt-3 mb-1">{children}</h3>
        ),
        h4: ({ children }) => (
          <h4 className="text-gray-100 font-semibold text-sm mt-2 mb-1">{children}</h4>
        ),
        strong: ({ children }) => (
          <strong className="text-white font-semibold">{children}</strong>
        ),
        em: ({ children }) => (
          <em className="text-gray-300 italic">{children}</em>
        ),
        del: ({ children }) => (
          <del className="text-gray-500 line-through">{children}</del>
        ),
        ul: ({ children }) => (
          <ul className="list-disc list-inside my-2 space-y-1 text-gray-300">{children}</ul>
        ),
        ol: ({ children }) => (
          <ol className="list-decimal list-inside my-2 space-y-1 text-gray-300">{children}</ol>
        ),
        li: ({ children }) => (
          <li className="text-gray-200 ml-2">{children}</li>
        ),
        p: ({ children }) => (
          <p className="mb-2 text-gray-200">{children}</p>
        ),
        // Linki (głównie źródła z wyszukiwania) zawsze w nowym oknie. W Electronie main process
        // przekierowuje je do przeglądarki systemowej — kliknięcie nie może podmienić okna aplikacji.
        a: ({ href, children }) => (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-finance-green underline decoration-finance-green/40 hover:decoration-finance-green [overflow-wrap:anywhere]"
          >
            {children}
          </a>
        ),
        hr: () => <hr className="my-3 border-gray-700" />,
        table: ({ children }) => (
          <div className="my-3 overflow-x-auto rounded-lg border border-gray-700/60">
            <table className="w-full text-xs border-collapse">{children}</table>
          </div>
        ),
        thead: ({ children }) => (
          <thead className="bg-gray-800/80 text-gray-300">{children}</thead>
        ),
        tr: ({ children }) => (
          <tr className="border-t border-gray-700/50 first:border-t-0 hover:bg-white/[0.03]">{children}</tr>
        ),
        th: ({ children, style }) => (
          <th style={style} className="px-3 py-2 text-left font-semibold whitespace-nowrap">{children}</th>
        ),
        td: ({ children, style }) => (
          <td style={style} className="px-3 py-1.5 text-gray-200 align-top">{children}</td>
        ),
        code: ({ children }) => (
          <code className="bg-gray-800 text-finance-green px-1 rounded text-xs font-mono">{children}</code>
        ),
        blockquote: ({ children }) => (
          <blockquote className="border-l-2 border-finance-green pl-3 my-2 text-gray-400 italic">{children}</blockquote>
        ),
      }}
    >
      {normalizeMarkdown(content)}
    </ReactMarkdown>
    </div>
  )
}
