import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['src/**/*.test.ts'], env: { NODE_ENV: 'test' } } },
      {
        test: {
          name: 'db',
          include: ['tests/**/*.test.ts'],
          env: { NODE_ENV: 'test' },
          globalSetup: ['tests/helpers/global-setup.ts'],
          setupFiles: ['tests/helpers/setup.ts'],
          maxWorkers: 3,
          testTimeout: 20_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
