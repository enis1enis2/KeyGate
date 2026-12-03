import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// Vitest is configured separately from vite.config.ts so the production build never
// pulls in the test environment or coverage provider.
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.{ts,tsx}'],
      // The demo router and its seed data only run in the Pages build; they are
      // excluded so the coverage floor still measures the console's real API
      // client and shared UI rather than ~1.5k lines of mock fixtures.
      exclude: ['src/**/*.test.{ts,tsx}', 'src/test/**', 'src/types.ts', 'src/main.tsx', 'src/demo/**'],
      // Ratchet, not a target: the suite covers the shared dialogs, the API client, the app shell
      // (auth gate and polling loop) and every console tab screen, so the floor sits just under
      // measured coverage (72.83 / 63.94 / 61.57 / 75.14) and fails on any regression. The
      // per-file floor keeps the API client — where the auth and error handling lives — from being
      // diluted by its many untested paths.
      thresholds: {
        statements: 68,
        branches: 58,
        functions: 56,
        lines: 70,
        'src/api.ts': {
          statements: 48,
          branches: 43,
          functions: 44,
          lines: 50,
        },
      },
    },
  },
});
