import { defineWorkspace } from 'vitest/config';

export default defineWorkspace([
  {
    // Pure logic: shared rules package and web helpers. No database needed.
    test: { name: 'unit', include: ['shared/src/**/*.test.ts', 'src/**/*.test.ts', 'scripts/**/*.test.ts'], environment: 'node' },
  },
  {
    // React components and pages (jsdom). The network is faked with src/test/mockApi.ts.
    extends: './vite.config.ts',
    // User-event tests take ~2 s each alone; under coverage instrumentation and a full parallel run they can pass
    // the default 5 s on a 4-core machine, so the limit is generous (it catches hangs, not slowness).
    test: { name: 'ui', include: ['src/**/*.test.tsx'], environment: 'jsdom', setupFiles: ['./src/test/setup.ts'], testTimeout: 15_000 },
  },
  {
    // API tests run against a real, migrated PostgreSQL (DATABASE_URL). Files run one at a time.
    test: { name: 'api', include: ['server/src/**/*.test.ts'], environment: 'node', fileParallelism: false },
  },
]);
