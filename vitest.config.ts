import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/shared/**/*.test.ts', 'src/server/**/*.test.ts', 'src/web/app/**/*.test.{ts,tsx}', 'firmware/hub/js/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    environment: 'node',
  },
});
