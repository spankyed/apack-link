import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.spec.ts'],
    // Exclude browser suite, 50 MiB WebSocket soak test, and slow real-carrier integration matrix (`scenarios.spec.ts`)
    // so Stryker stays fast while retaining full unit, DPOR, state-space, and fuzz coverage of core/peer/frames/codec/stream.
    exclude: ['tests/browser/**', 'tests/scenarios.spec.ts', 'tests/soak.spec.ts'],
    testTimeout: 60_000,
  },
})
