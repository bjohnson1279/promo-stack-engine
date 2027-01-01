import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    hookTimeout: 30000,
    clearMocks: true,
    restoreMocks: true,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/**/*.bench.ts'],
      reporter: ['text'],
      // Just below current coverage. Raise these as tests are added.
      // The property tests use random inputs, so measure without them when raising these.
      thresholds: { statements: 93, branches: 91, functions: 95, lines: 92 },
    },
  },
});
