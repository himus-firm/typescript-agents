import codspeedPlugin from '@codspeed/vitest-plugin';
import { defineConfig } from 'vitest/config';

// Benchmarks run apart from the unit/e2e projects: no coverage, no
// typecheck pass, no API key. Run with `pnpm run bench`.
export default defineConfig({
  plugins: [
    codspeedPlugin(),
  ],
  test: {
    environment: 'node',
    benchmark: {
      include: [
        'benches/**/*.bench.ts',
      ],
    },
  },
});
