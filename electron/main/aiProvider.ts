// electron/main/aiProvider.ts
// Warstwa dostępu do modeli LLM: OpenRouter (chmura) albo serwer lokalny (OpenAI-compatible:
// Unsloth Studio, Ollama, LM Studio, llama.cpp, vLLM).
//
// WAŻNE: Ten plik NIE może importować modułów Node.js/Electron (app, database, fs…),
// ponieważ jest ładowany dynamicznie także przez dev-api-plugin.ts (Vite) — tak samo jak bonds.ts.

export type AIProvider = 'openrouter' | 'local'
export type AIRole = 'worker' | 'manager' | 'world' | 'chat' | 'advisor'

export const AI_ROLES: AIRole[] = ['worker', 'manager', 'world', 'chat', 'advisor']

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1'
const APP_REFERER = 'https://finance-portfolio-tracker'

/** Domyślne modele OpenRoutera — zachowanie sprzed wprowadzenia providerów. */
export const DEFAULT_OPENROUTER_MODELS: Record<AIRole, string> = {
  worker:  'google/gemini-3-flash-preview',
  manager: 'google/gemini-3.1-pro-preview',
  world:   'google/gemini-3-flash-preview',
  chat:    'google/gemini-3-flash-preview',
  advisor: 'google/gemini-3.1-pro-preview',
}

/** Limity OpenRoutera — identyczne z wartościami sprzed refaktoru. */
const DEFAULT_OPENROUTER_MAX_TOKENS: Record<AIRole, number> = {
  worker: 15000, manager: 8000, world: 6000, chat: 8000, advisor: 8000,
}

// Modele lokalne generują dodatkowo tokeny rozumowania (reasoning_content), które zużywają
// TEN SAM budżet co właściwa odpowiedź. Zmierzone na serwerze użytkownika: przy limicie 600
// tokenów model wygenerował 535, z czego ~4/5 poszło na rozumowanie. Dlatego limity lokalne
// są WYŻSZE niż dla OpenRoutera — zbyt niski limit kończy się pustą odpowiedzią.
const DEFAULT_LOCAL_MAX_TOKENS: Record<AIRole, number> = {
  worker: 20000, manager: 12000, world: 10000, chat: 12000, advisor: 12000,
}

/** Bezczynność strumienia — czas BEZ ANI JEDNEGO tokenu, nie czas całego żądania. */
export const DEFAULT_IDLE_TIMEOUT_MS = 120_000
/** Bezpiecznik przeciw zawieszeniu procesu. Generowanie na dużym modelu może trwać godzinę. */
const HARD_TIMEOUT_MS = 4 * 60 * 60 * 1000

/**
 * Role, które przy włączonym wyszukiwaniu mogą wychodzić do internetu (Unsloth Studio, narzędzie
 * web_search). Czat i Doradca odpowiadają na pytania „co teraz kupić / co się dzieje ze spółką",
 * gdzie świeże newsy realnie zmieniają odpowiedź. Raporty spółek i portfela celowo NIE — analiza
 * portfela generuje raport dla każdej spółki po kolei i z wyszukiwaniem trwałaby wielokrotnie dłużej.
 * Lustro: src/lib/types.ts WEB_SEARCH_ROLES.
 */
export const WEB_SEARCH_ROLES: AIRole[] = ['chat', 'advisor']

export interface AIConfig {
  provider: AIProvider
  baseUrl: string
  apiKey: string
  models: Record<AIRole, string>
  maxTokens: Record<AIRole, number>
  idleTimeoutMs: number
  hardTimeoutMs: number
  /** Wyszukiwanie w internecie po stronie serwera (rozszerzenie Unsloth Studio) — tylko provider 'local' */
  webSearch: boolean
}

/** Czy dane wywołanie ma dostać narzędzie web_search. */
export function isWebSearchActive(cfg: AIConfig, role: AIRole): boolean {
  return cfg.provider === 'local' && cfg.webSearch && WEB_SEARCH_ROLES.includes(role)
}

export interface StreamProgress {
  contentTokens: number
  reasoningTokens: number
  tokensPerSec: number | null
  elapsedMs: number
  /**
   * 'prefill' = serwer wczytuje prompt, 'reasoning' = model myśli (pusty content),
   * 'searching' = trwa wyszukiwanie / czytanie strony, 'writing' = leci właściwa odpowiedź
   */
  phase: 'waiting' | 'prefill' | 'reasoning' | 'searching' | 'writing'
  /** Bieżąca czynność narzędzia, np. „Searching: Orlen dywidenda" albo „Reading: bankier.pl" */
  toolStatus: string | null
  /** Liczba wykonanych wywołań web_search (wyszukiwania + czytanie stron) */
  searchCount: number
  /** Postęp wczytywania promptu 0–100 (tylko Unsloth Studio, zdarzenia X-Unsloth-Events) */
  prefillPercent: number | null
}

export interface RemoteModel {
  id: string
  displayName: string
  quant: string | null
  loaded: boolean
  task: string | null
  /** Okno kontekstu w tokenach (OpenRouter podaje zawsze, serwery lokalne zwykle nie) */
  contextLength: number | null
  /** Cena USD za 1 mln tokenów wejścia / wyjścia — tylko OpenRouter */
  promptPricePerM: number | null
  completionPricePerM: number | null
  free: boolean
}

export interface ChatRole {
  role: 'system' | 'user' | 'assistant'
  content: string
}

// ─── Konfiguracja z tabeli settings ───────────────────────────────────────────

function normalizeBaseUrl(raw: string): string {
  let url = (raw ?? '').trim().replace(/\/+$/, '')
  if (!url) return ''
  // Użytkownik często wkleja sam host:port (np. http://192.168.1.50:8888)
  if (!/\/v\d+($|\/)/.test(url)) url += '/v1'
  return url
}

function num(value: string | undefined, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export function buildAIConfig(settings: Record<string, string>): AIConfig {
  const provider: AIProvider = settings.ai_provider === 'local' ? 'local' : 'openrouter'

  if (provider === 'openrouter') {
    // Puste pola = dotychczasowe domyślne modele. Gdy użytkownik wybrał model główny, a nie wybrał
    // modelu do portfela, portfel/Doradca idą na model główny („— ten sam co wyżej —", jak w lokalnym).
    const orModel = (settings.openrouter_model ?? '').trim()
    const orManager = (settings.openrouter_model_manager ?? '').trim()
    const main = orModel || DEFAULT_OPENROUTER_MODELS.worker
    const manager = orManager || (orModel ? orModel : DEFAULT_OPENROUTER_MODELS.manager)
    return {
      provider,
      baseUrl: OPENROUTER_BASE_URL,
      apiKey: settings.openrouter_api_key ?? '',
      models: { worker: main, manager, world: main, chat: main, advisor: manager },
      maxTokens: { ...DEFAULT_OPENROUTER_MAX_TOKENS },
      idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
      hardTimeoutMs: HARD_TIMEOUT_MS,
      webSearch: false,
    }
  }

  const model = (settings.local_ai_model ?? '').trim()
  const managerModel = (settings.local_ai_model_manager ?? '').trim() || model
  const workerTokens = num(settings.local_ai_max_tokens_worker, DEFAULT_LOCAL_MAX_TOKENS.worker)
  const chatTokens = num(settings.local_ai_max_tokens_chat, DEFAULT_LOCAL_MAX_TOKENS.chat)

  return {
    provider,
    baseUrl: normalizeBaseUrl(settings.local_ai_url ?? ''),
    apiKey: settings.local_ai_key ?? '',
    models: {
      worker: model, manager: managerModel, world: model, chat: model, advisor: managerModel,
    },
    maxTokens: {
      worker: workerTokens,
      manager: chatTokens,
      world: chatTokens,
      chat: chatTokens,
      advisor: chatTokens,
    },
    idleTimeoutMs: num(settings.local_ai_idle_timeout_s, DEFAULT_IDLE_TIMEOUT_MS / 1000) * 1000,
    hardTimeoutMs: HARD_TIMEOUT_MS,
    webSearch: settings.local_ai_web_search === '1',
  }
}

/** Rzuca czytelnym błędem, gdy konfiguracja jest niekompletna. */
export function assertAIConfig(cfg: AIConfig): void {
  if (cfg.provider === 'openrouter') {
    if (!cfg.apiKey) throw new Error('Brak klucza API OpenRouter. Skonfiguruj go w Ustawieniach.')
    return
  }
  if (!cfg.baseUrl) throw new Error('Brak adresu serwera lokalnego. Ustaw go w Ustawieniach → Silnik AI.')
  if (!cfg.models.worker) throw new Error('Nie wybrano modelu serwera lokalnego. Ustaw go w Ustawieniach → Silnik AI.')
}

// ─── Nota prawna (dopisywana w kodzie, nie promptem) ──────────────────────────

const DISCLAIMER_ANALYSIS =
  '---\n⚠️ *Powyższa analiza została wygenerowana przez model AI i ma charakter wyłącznie informacyjny. ' +
  'Nie stanowi porady inwestycyjnej ani rekomendacji w rozumieniu przepisów prawa. ' +
  'Decyzje inwestycyjne podejmuj na własną odpowiedzialność — w razie wątpliwości skonsultuj się ' +
  'z licencjonowanym doradcą finansowym. Wyniki historyczne nie są gwarancją przyszłych wyników.*'

const DISCLAIMER_CHAT =
  '---\n⚠️ *Informacje generowane przez AI mają charakter wyłącznie informacyjny i nie stanowią porady ' +
  'inwestycyjnej ani rekomendacji w rozumieniu przepisów prawa. Decyzje inwestycyjne podejmuj na własną ' +
  'odpowiedzialność — w razie wątpliwości skonsultuj się z licencjonowanym doradcą finansowym.*'

/** Ile znaków od końca odpowiedzi szukamy noty (pełna nota ma ~420 znaków). */
const DISCLAIMER_TAIL_CHARS = 700

/**
 * Gwarantuje notę prawną NA KOŃCU odpowiedzi, niezależnie od tego, czy model posłuchał promptu.
 * Modele lokalne pomijają ją znacznie częściej niż komercyjne.
 *
 * Sprawdzamy tylko końcówkę tekstu: zdanie „to moja opinia, nie porada inwestycyjna" w środku
 * odpowiedzi (Doradca dostaje takie ramowanie w prompcie) nie może „wyłączyć" noty końcowej.
 */
export function ensureDisclaimer(text: string, variant: 'analysis' | 'chat' = 'analysis'): string {
  const tail = text.trimEnd().slice(-DISCLAIMER_TAIL_CHARS)
  if (/porady inwestycyjnej|porad[ęy] inwestycyjn/i.test(tail)) return text
  return text.trimEnd() + '\n\n' + (variant === 'chat' ? DISCLAIMER_CHAT : DISCLAIMER_ANALYSIS)
}

/**
 * Usuwa bloki rozumowania wypuszczane wewnątrz content (Qwen, gpt-oss).
 * Rozumowanie w osobnym polu reasoning_content jest odrzucane już przy parsowaniu strumienia.
 */
function stripInlineReasoning(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '')
    .replace(/^[\s\S]*?<\/think>/i, (m) => (/<think>/i.test(m) ? m : ''))
    .trim()
}

// ─── Lista modeli serwera lokalnego ───────────────────────────────────────────

export async function listRemoteModels(
  baseUrl: string,
  apiKey: string
): Promise<{ ok: boolean; models: RemoteModel[]; error?: string }> {
  const url = normalizeBaseUrl(baseUrl)
  if (!url) return { ok: false, models: [], error: 'Podaj adres serwera.' }

  try {
    const headers: Record<string, string> = { 'Accept': 'application/json' }
    if (apiKey) headers['Authorization'] = 'Bearer ' + apiKey

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15_000)
    let res: Response
    try {
      res = await fetch(url + '/models', { headers, signal: controller.signal })
    } finally {
      clearTimeout(timer)
    }

    if (res.status === 401 || res.status === 403) {
      return { ok: false, models: [], error: 'Nieprawidłowy klucz API.' }
    }
    if (!res.ok) {
      return { ok: false, models: [], error: 'Serwer odpowiedział błędem ' + res.status + ' ' + res.statusText }
    }

    const data = await res.json() as { data?: Array<Record<string, unknown>> }
    const perM = (v: unknown): number | null => {
      const n = typeof v === 'string' || typeof v === 'number' ? Number(v) : NaN
      return Number.isFinite(n) ? n * 1_000_000 : null
    }
    const models: RemoteModel[] = (data.data ?? [])
      .filter(m => typeof m.id === 'string')
      // OpenRouter: warianty „:batch" to asynchroniczne API wsadowe — nie działają w /chat/completions
      .filter(m => !(m.id as string).endsWith(':batch'))
      // OpenRouter: modele, które nie generują tekstu (tylko obraz/audio), odpadają
      .filter(m => {
        const out = (m.architecture as { output_modalities?: unknown } | undefined)?.output_modalities
        return !Array.isArray(out) || out.includes('text')
      })
      .map(m => {
        const pricing = m.pricing as { prompt?: unknown; completion?: unknown } | undefined
        const promptPricePerM = perM(pricing?.prompt)
        const completionPricePerM = perM(pricing?.completion)
        return {
          id: m.id as string,
          // OpenRouter ma `name` („Google: Gemini 3.1 Pro"), Unsloth `display_name`
          displayName: (m.name as string) ?? (m.display_name as string) ?? (m.id as string),
          // Kwantyzacja jest tylko informacją dla użytkownika — nie wchodzi do nazwy modelu
          quant: (m.quant as string) ?? null,
          loaded: m.loaded === true,
          task: (m.task as string) ?? null,
          contextLength: typeof m.context_length === 'number' ? m.context_length : null,
          promptPricePerM,
          completionPricePerM,
          free: (m.id as string).endsWith(':free') || (promptPricePerM === 0 && completionPricePerM === 0),
        }
      })
      // Modele generujące obrazy (np. Z-Image) nie nadają się do analizy finansowej
      .filter(m => m.task !== 'text-to-image' && m.task !== 'text-to-video')
      // Załadowane na górę — wybór niezaładowanego oznacza długie pierwsze zapytanie
      .sort((a, b) => (a.loaded === b.loaded ? a.displayName.localeCompare(b.displayName) : a.loaded ? -1 : 1))

    if (models.length === 0) {
      return { ok: false, models: [], error: 'Serwer nie zwrócił żadnego modelu tekstowego.' }
    }
    return { ok: true, models }
  } catch (err) {
    return { ok: false, models: [], error: describeNetworkError(err, url) }
  }
}

function describeNetworkError(err: unknown, url: string): string {
  const msg = err instanceof Error ? (err.message + ' ' + String((err as { cause?: unknown }).cause ?? '')) : String(err)
  if (/abort/i.test(msg)) return 'Serwer nie odpowiedział w wyznaczonym czasie (' + url + ').'
  if (/ECONNREFUSED|fetch failed|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT/i.test(msg)) {
    return 'Nie mogę połączyć się z ' + url + '. Sprawdź, czy serwer działa i czy zapora przepuszcza połączenie.'
  }
  return 'Błąd połączenia z ' + url + ': ' + msg
}

// ─── Główne wywołanie modelu ──────────────────────────────────────────────────

export interface CallOptions {
  signal?: AbortSignal
  onProgress?: (p: StreamProgress) => void
}

export async function callChatCompletion(
  messages: ChatRole[],
  role: AIRole,
  cfg: AIConfig,
  opts: CallOptions = {}
): Promise<string> {
  assertAIConfig(cfg)
  return cfg.provider === 'local'
    ? callStreaming(messages, role, cfg, opts)
    : callBlocking(messages, role, cfg, opts)
}

function buildHeaders(cfg: AIConfig): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (cfg.apiKey) headers['Authorization'] = 'Bearer ' + cfg.apiKey
  if (cfg.provider === 'openrouter') headers['HTTP-Referer'] = APP_REFERER
  // Unsloth Studio dosyła wtedy w strumieniu zdarzenia postępu (wczytywanie promptu, status
  // wyszukiwania). Podtrzymują one timeout bezczynności przy długim prefillu dużego kontekstu.
  // Inne serwery OpenAI-compatible ignorują nieznany nagłówek.
  if (cfg.provider === 'local') headers['X-Unsloth-Events'] = '1'
  return headers
}

/** Wyciąga komunikat z ciała błędu: OpenAI/Unsloth `{error:{message}}`, FastAPI `{detail}`. */
async function readErrorDetail(res: Response): Promise<string | null> {
  try {
    const text = await res.text()
    try {
      const body = JSON.parse(text) as { error?: { message?: unknown } | string; detail?: unknown }
      if (typeof body.error === 'string') return body.error
      if (body.error && typeof body.error.message === 'string') return body.error.message
      if (typeof body.detail === 'string') return body.detail
      if (Array.isArray(body.detail)) {
        return body.detail.map(d => (d as { msg?: string }).msg ?? JSON.stringify(d)).join('; ')
      }
    } catch { /* nie-JSON */ }
    return text.trim().slice(0, 300) || null
  } catch {
    return null
  }
}

async function throwForStatus(res: Response, provider: AIProvider): Promise<never> {
  const { status, statusText } = res
  const where = provider === 'local' ? 'serwera lokalnego' : 'OpenRouter'
  if (status === 401 || status === 403) throw new Error('Nieprawidłowy klucz API ' + where + '.')
  if (status === 404) throw new Error('Nie znaleziono modelu lub endpointu na ' + where + ' (404).')
  if (status === 429) throw new Error('Przekroczono limit zapytań. Spróbuj za chwilę.')
  if (status >= 500) throw new Error('Błąd serwera (' + where + '): ' + status + '. Spróbuj ponownie.')
  // 400/422 — serwer zwykle mówi dokładnie, co mu się nie podoba (np. brak wsparcia narzędzi)
  const detail = await readErrorDetail(res)
  throw new Error('Błąd ' + where + ': ' + status + ' ' + (detail ?? statusText))
}

/** Ścieżka OpenRoutera — zachowanie identyczne jak przed wprowadzeniem providerów. */
async function callBlocking(
  messages: ChatRole[],
  role: AIRole,
  cfg: AIConfig,
  opts: CallOptions
): Promise<string> {
  const temperature = role === 'chat' ? 0.5 : 0.3
  let res: Response
  try {
    res = await fetch(cfg.baseUrl + '/chat/completions', {
      method: 'POST',
      headers: buildHeaders(cfg),
      signal: opts.signal,
      body: JSON.stringify({
        model: cfg.models[role],
        messages,
        max_tokens: cfg.maxTokens[role],
        temperature,
      }),
    })
  } catch (err) {
    throw new Error(describeNetworkError(err, cfg.baseUrl))
  }

  if (!res.ok) await throwForStatus(res, cfg.provider)

  const data = await res.json() as { choices?: Array<{ message?: { content?: string } }> }
  const content = data.choices?.[0]?.message?.content
  if (!content) throw new Error('Brak treści w odpowiedzi modelu.')
  return content
}

/**
 * Ścieżka serwera lokalnego — strumień SSE.
 *
 * Strumień jest tu mechanizmem wykrywania, czy serwer żyje, a nie ozdobnikiem UX:
 * generowanie raportu na modelu 31B potrafi trwać kilkanaście minut, więc timeout liczony
 * od startu żądania uderzałby zawsze. Zamiast tego liczymy czas BEZCZYNNOŚCI — resetowany
 * przy każdym chunku. Model może pracować godzinę; przerywamy dopiero gdy przez idleTimeoutMs
 * nie przyjdzie ani jeden token.
 */
async function callStreaming(
  messages: ChatRole[],
  role: AIRole,
  cfg: AIConfig,
  opts: CallOptions
): Promise<string> {
  const controller = new AbortController()
  const startedAt = Date.now()
  let abortReason: 'idle' | 'hard' | 'external' | null = null

  const onExternalAbort = () => { abortReason = 'external'; controller.abort() }
  if (opts.signal) {
    if (opts.signal.aborted) throw new Error('Anulowano.')
    opts.signal.addEventListener('abort', onExternalAbort, { once: true })
  }

  let idleTimer: ReturnType<typeof setTimeout> | null = null
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => { abortReason = 'idle'; controller.abort() }, cfg.idleTimeoutMs)
  }
  const hardTimer = setTimeout(() => { abortReason = 'hard'; controller.abort() }, cfg.hardTimeoutMs)

  const cleanup = () => {
    if (idleTimer) clearTimeout(idleTimer)
    clearTimeout(hardTimer)
    opts.signal?.removeEventListener('abort', onExternalAbort)
  }

  const idleSeconds = Math.round(cfg.idleTimeoutMs / 1000)

  try {
    resetIdle()

    const body: Record<string, unknown> = {
      model: cfg.models[role],
      messages,
      max_tokens: cfg.maxTokens[role],
      temperature: role === 'chat' ? 0.5 : 0.3,
      stream: true,
      stream_options: { include_usage: true },
    }
    if (isWebSearchActive(cfg, role)) {
      // Rozszerzenie Unsloth Studio: serwer sam wykonuje narzędzie web_search (wyszukiwanie
      // + czytanie stron) w pętli i oddaje gotową odpowiedź — tak samo jak w ich czacie.
      // enabled_tools MUSI być podane jawnie: brak listy = WSZYSTKIE narzędzia, łącznie z
      // python/terminal na serwerze. permission_mode 'off' — bez tego serwer czeka na
      // potwierdzenie każdego wywołania w swoim UI (400 confirm_tool_calls).
      body.enable_tools = true
      body.enabled_tools = ['web_search']
      body.permission_mode = 'off'
    }

    let res: Response
    try {
      res = await fetch(cfg.baseUrl + '/chat/completions', {
        method: 'POST',
        headers: buildHeaders(cfg),
        signal: controller.signal,
        body: JSON.stringify(body),
      })
    } catch (err) {
      if (abortReason === 'external') throw new Error('Anulowano.')
      if (abortReason === 'idle') throw new Error('Serwer lokalny nie odpowiedział przez ' + idleSeconds + ' s.')
      throw new Error(describeNetworkError(err, cfg.baseUrl))
    }

    if (!res.ok) await throwForStatus(res, cfg.provider)
    if (!res.body) throw new Error('Serwer lokalny nie zwrócił strumienia odpowiedzi.')

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let content = ''
    let contentTokens = 0
    let reasoningTokens = 0
    let finishReason: string | null = null
    let reportedTokensPerSec: number | null = null
    let toolStatus: string | null = null
    let searchCount = 0
    let prefillPercent: number | null = null
    let lastEmit = 0

    const emit = (force = false) => {
      if (!opts.onProgress) return
      const now = Date.now()
      if (!force && now - lastEmit < 400) return
      lastEmit = now
      const elapsedMs = now - startedAt
      const total = contentTokens + reasoningTokens
      const phase: StreamProgress['phase'] =
        toolStatus ? 'searching'
        : prefillPercent != null && prefillPercent < 100 ? 'prefill'
        : total === 0 ? 'waiting'
        : contentTokens === 0 ? 'reasoning'
        : 'writing'
      opts.onProgress({
        contentTokens,
        reasoningTokens,
        tokensPerSec: reportedTokensPerSec ?? (elapsedMs > 0 ? (total / elapsedMs) * 1000 : null),
        elapsedMs,
        phase,
        toolStatus,
        searchCount,
        prefillPercent,
      })
    }

    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        resetIdle()
        buffer += decoder.decode(value, { stream: true })

        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''

        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed.startsWith('data:')) continue
          const payload = trimmed.slice(5).trim()
          if (!payload || payload === '[DONE]') continue

          let chunk: any
          try { chunk = JSON.parse(payload) } catch { continue }

          // Zdarzenia Unsloth Studio (nagłówek X-Unsloth-Events) — bez `choices`, z polem `type`.
          // Nie niosą treści odpowiedzi, służą wyłącznie do pokazania postępu.
          if (typeof chunk?.type === 'string' && !chunk.choices) {
            if (chunk.type === 'tool_status') {
              // Pusty content = narzędzie skończyło, model wraca do pisania
              toolStatus = typeof chunk.content === 'string' && chunk.content.trim() ? chunk.content.trim() : null
            } else if (chunk.type === 'tool_start') {
              searchCount++
            } else if (chunk.type === 'generation_progress') {
              if (chunk.phase === 'prefill' && typeof chunk.total === 'number' && chunk.total > 0) {
                prefillPercent = Math.min(100, Math.round((Number(chunk.processed) / chunk.total) * 100))
              } else if (chunk.phase === 'decode') {
                prefillPercent = null
                if (typeof chunk.tok_per_s === 'number' && Number.isFinite(chunk.tok_per_s)) {
                  reportedTokensPerSec = chunk.tok_per_s
                }
              }
            }
            continue
          }

          const delta = chunk?.choices?.[0]?.delta
          if (delta) {
            // Model znów generuje — wyszukiwanie i wczytywanie promptu są już za nami
            if (delta.content || delta.reasoning_content) { toolStatus = null; prefillPercent = null }
            // Wyłącznie content trafia do raportu. reasoning_content to robocze rozumowanie
            // modelu (zwykle po angielsku) — liczymy je tylko jako postęp.
            if (typeof delta.content === 'string' && delta.content.length > 0) {
              content += delta.content
              contentTokens++
            }
            if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
              reasoningTokens++
            }
          }
          const fr = chunk?.choices?.[0]?.finish_reason
          if (fr) finishReason = fr

          const tps = chunk?.timings?.predicted_per_second
          if (typeof tps === 'number' && Number.isFinite(tps)) reportedTokensPerSec = tps
        }
        emit()
      }
    } catch (err) {
      if (abortReason === 'external') throw new Error('Anulowano.')
      if (abortReason === 'idle') {
        throw new Error(
          'Serwer lokalny przestał odpowiadać — przez ' + idleSeconds + ' s nie przyszedł żaden token. ' +
          'Sprawdź, czy serwer nadal działa.'
        )
      }
      if (abortReason === 'hard') throw new Error('Przekroczono maksymalny czas generowania (4 h).')
      throw new Error(describeNetworkError(err, cfg.baseUrl))
    }

    emit(true)

    const cleaned = stripInlineReasoning(content)
    if (!cleaned) {
      if (finishReason === 'length') {
        throw new Error(
          'Model zużył cały limit tokenów na rozumowanie i nie zdążył napisać odpowiedzi. ' +
          'Zwiększ limit tokenów w Ustawieniach → Silnik AI albo wybierz model bez trybu rozumowania.'
        )
      }
      throw new Error('Model nie zwrócił żadnej treści (odebrano ' + reasoningTokens + ' fragmentów rozumowania).')
    }
    return cleaned
  } finally {
    cleanup()
  }
}
