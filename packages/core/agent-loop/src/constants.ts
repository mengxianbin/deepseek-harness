/** Shared agent-loop scheduler defaults.
 * @module dsh-agent-loop/constants
 */

/** Default maximum in-flight parallel-safe calls per agent step. */
export const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 10

/**
 * Default upper bound (ms) the first turn waits for the agent's parked
 * creation dispatch (registry startup-barrier mode) before prompt assembly.
 * Hooks.json `timeout` semantic: on expiry the turn proceeds with a warn, so
 * a hung SessionStart hook cannot block the first turn forever.
 */
export const DEFAULT_STARTUP_BARRIER_TIMEOUT_MS = 60_000

/**
 * Gap (ms) between two resume wakes of one process — the global cooldown a
 * restart has to respect: sessions whose queues survived the restart ramp
 * one turn per gap instead of volleying into a turn at the same instant.
 *
 * Same cadence as the revive side's `STAGGER_DEFAULT_MS` (10s *global* cooldown, not a per-session one). The two constants live in
 * different repositories, so the value is restated here rather than
 * imported; changing one means deciding whether the other follows.
 */
export const RESUME_WAKE_STAGGER_MS = 10_000
