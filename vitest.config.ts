import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vitest/config';

// The client test suite runs under jsdom because the hook and component tests
// added alongside the state refactor rely on real effects, DOM events and
// localStorage — none of which run under react-dom/server.
export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      '@shared': fileURLToPath(new URL('./shared', import.meta.url)),
    },
  },
  define: {
    __APP_VERSION__: JSON.stringify('0.0.0-test'),
  },
  test: {
    environment: 'jsdom',
    // Pinned so the suite does not silently change shape with a developer's
    // local .env — this workspace has VITE_IS_PLATFORM=true, CI has no .env at
    // all, and the flag decides whether the app authenticates with a bearer
    // token. The tests that care stub it per case and assert both modes.
    env: {
      VITE_IS_PLATFORM: 'false',
    },
    setupFiles: ['./vitest.setup.ts'],
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    restoreMocks: true,
    // Several suites dynamically import `useProjectsState`, whose module graph
    // reaches the chat barrel and evaluates the whole chat UI (xterm included)
    // on first load — around five seconds on a loaded machine. That import cost
    // is paid inside the first test, so the 5s default times out on suite-wide
    // runs even though the test body itself is quick.
    testTimeout: 15_000,
    // Node 26 ships a `localStorage` global that stays `undefined` unless
    // `--localstorage-file` is passed, and being an own accessor on globalThis
    // it wins over the one jsdom installs: the very first setup file line would
    // then throw `setItem of undefined` and every suite would collect nothing.
    // Turning Node's storage off hands the name back to jsdom.
    poolOptions: {
      forks: {
        execArgv: ['--no-experimental-webstorage'],
      },
    },
  },
});
