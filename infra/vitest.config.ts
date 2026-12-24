import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // Each synth bundles the Lambda functions
    hookTimeout: 60_000,
  },
});
