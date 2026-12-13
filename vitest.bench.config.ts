import tsconfigPaths from 'vite-tsconfig-paths'
import { defineConfig } from 'vitest/config'
import { PLATFORM_TIME_SCALE } from './benchmarks/support/calibration.ts'
import { standardDecoratorPlugin, vitestExecArgv } from './vitest.shared.ts'

/**
 * CI performance gate. Node CPU cases use compiled plain-Node workers under
 * `benchmarks/.dsh-build/`; browser cases drive built Client artifacts through
 * the shared shipped-composition Web scaffold.
 * Two files run at a time so the four-vCPU CI runner keeps both cores busy.
 * Budgets keep their reviewed CI scale and headroom; a pairing that inflates an
 * endpoint surfaces as a failing budget and is never loosened to accept it.
 * The Windows developer host is the one exception: it is neither the arm64
 * reference machine nor the x64 runner the budgets were measured on, so every
 * wall-time budget and deadline is scaled by `PLATFORM_TIME_SCALE` (1 everywhere
 * else) and the CI values above stay byte-identical on CI.
 */
export default defineConfig({
  plugins: [tsconfigPaths({ projects: ['./tsconfig.base.json'] }), standardDecoratorPlugin()],
  test: {
    execArgv: vitestExecArgv,
    setupFiles: ['./scripts/test-proxy-environment.ts'],
    // Clears recorded timings before the run and renders benchmarks/.dsh-report/report.html after it.
    globalSetup: ['./benchmarks/support/scaling-report.ts'],
    include: [
      'benchmarks/**/*.bench.ts',
      'benchmarks/**/*.bench.client.ts',
    ],
    fileParallelism: true,
    maxWorkers: 2,
    testTimeout: 600_000 * PLATFORM_TIME_SCALE,
    hookTimeout: 120_000 * PLATFORM_TIME_SCALE,
    disableConsoleIntercept: true,
  },
})
