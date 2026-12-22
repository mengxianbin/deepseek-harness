/** Machine-readable motive the restart button rides on `POST /api/restart`. */
import type { RestartSignalView } from '../restart.ts'

/**
 * The audit reason the button sends with its dispatch (restart-attribution-
 * inbox-1118 批1 L3, 2026-11-19): a lit HOST lamp names the judgment that
 * prompted the click — the activation causes joined in priority order
 * (`signal-config` / `signal-built` / `signal-config+built`, 双因都列) for
 * `NEED_ACTIVATE`, otherwise `signal-<state>` — and a dark host lamp is a
 * plain `manual` click. The restart axis is the HOST one: a client-only gap
 * never motivates a restart (the client axis's action is a refresh), so a
 * lit client lamp beside a dark host lamp still reads `manual` — the same
 * answer the old `CLIENT_UPDATED` state gave. The server already reads the
 * field (`readRestartReason`), so this is a body-only change: the motive
 * reaches the `restart dispatched (manual route, reason=…)` line.
 * @param signal - Latest restart-signal judgment, undefined before the first delivery.
 * @returns the reason string to put in the request body.
 */
export function restartDispatchReason(signal: RestartSignalView | undefined): string {
  if (signal === undefined) return 'manual'
  const host = signal.host
  if (host.state === 'OK') return 'manual'
  if (host.state === 'NEED_ACTIVATE') {
    const reasons = host.reasons ?? []
    return reasons.length === 0 ? 'signal-NEED_ACTIVATE' : `signal-${reasons.join('+')}`
  }
  return `signal-${host.state}`
}
