// Konfiguracja testów. Osobny plik (nie vite.config.ts), żeby testy nie ładowały
// pluginu dev-API ani Reacta — testujemy wyłącznie czystą matematykę.
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
})
