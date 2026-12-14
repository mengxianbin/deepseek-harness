/** Shared conversion from reference-machine expectations to CI time budgets. */

/** Measured wall-time ratio between the x64 CI runner and the arm64 reference machine. */
export const CI_TIME_SCALE = 2
/** Allowed variance above the calibrated expectation. */
export const PERFORMANCE_BUDGET_HEADROOM = 1.25

/**
 * Local wall-time budget factor for a host that is neither the arm64 reference machine nor the x64
 * CI runner. The Windows developer host measures 1.2×–4.2× the CI budget across the suite (spawn,
 * antivirus scanning and file I/O all cost more), so every *time* budget is scaled here and nowhere
 * else: byte, ratio and element-count budgets stay untouched, and `PLATFORM_TIME_SCALE` is `1` off
 * Windows so the CI-calibrated values are byte-identical on the runners they were measured on.
 */
export const PLATFORM_TIME_SCALE = process.platform === 'win32' ? 5 : 1

/**
 * Scale a wall-time budget for the current platform.
 * @param budgetMs - Budget calibrated for the reference/CI machines.
 * @returns The same budget on CI, a locally scaled one on Windows.
 */
export function platformBudget(budgetMs: number): number {
  return Math.ceil(budgetMs * PLATFORM_TIME_SCALE)
}

/**
 * Convert a reference-machine duration into its CI wall-time budget.
 * @param expectedMs - Expected duration on the reference machine.
 * @returns Integer CI budget including machine scaling and variance headroom.
 */
export function ciTimeBudget(expectedMs: number): number {
  return Math.ceil(expectedMs * CI_TIME_SCALE * PERFORMANCE_BUDGET_HEADROOM)
}
