// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RESTART_PATH } from '../src/restart.ts'
import { restartDispatchReason } from '../src/client/restart-reason.ts'
import { VersionButton } from '../src/client/VersionButton.tsx'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

/** Locale seat: every key passes through verbatim, so assertions read the key. */
const t = ((key: string) => key) as PropsLocale<'settings'>['t']

/** Capture the fetch calls the button makes. */
function stubFetch(): ReturnType<typeof vi.fn> {
  const fetch = vi.fn(async () => new Response(null, { status: 200 }))
  vi.stubGlobal('fetch', fetch)
  return fetch
}

type VersionButtonSignal = Parameters<typeof VersionButton>[0]['signal']

/** Render the control, open its version panel, press 重启, and press confirm. */
function confirmClick(signal: VersionButtonSignal): void {
  render(<VersionButton t={t} configured runningSessions={2} wide={false} signal={signal} />)
  fireEvent.click(screen.getByRole('button', { name: 'version.button' }))
  fireEvent.click(screen.getByRole('button', { name: 'version.action.restart' }))
  fireEvent.click(document.querySelector<HTMLElement>('[data-modal-autofocus]') as HTMLElement)
}

describe('restartDispatchReason', () => {
  it('names the judgment behind a lit host lamp', () => {
    expect(restartDispatchReason({ host: { state: 'NEED_ACTIVATE', reasons: ['config'] }, client: { state: 'OK' } })).toBe('signal-config')
    expect(restartDispatchReason({ host: { state: 'NEED_ACTIVATE', reasons: ['built'] }, client: { state: 'OK' } })).toBe('signal-built')
    // 双因都列: both activation causes join in wire order on one audit token.
    expect(restartDispatchReason({ host: { state: 'NEED_ACTIVATE', reasons: ['config', 'built'] }, client: { state: 'OK' } })).toBe('signal-config+built')
    // No named cause falls back to the state itself.
    expect(restartDispatchReason({ host: { state: 'NEED_ACTIVATE' }, client: { state: 'OK' } })).toBe('signal-NEED_ACTIVATE')
    expect(restartDispatchReason({ host: { state: 'BUILDING' }, client: { state: 'OK' } })).toBe('signal-BUILDING')
    expect(restartDispatchReason({ host: { state: 'NEED_BUILD' }, client: { state: 'OK' } })).toBe('signal-NEED_BUILD')
  })

  it('is manual when the host lamp is dark or undelivered', () => {
    expect(restartDispatchReason(undefined)).toBe('manual')
    expect(restartDispatchReason({ host: { state: 'OK' }, client: { state: 'OK' } })).toBe('manual')
    // The restart axis is the HOST one: a client-only gap never motivates a
    // restart (its action is the panel's refresh) — the same answer the old
    // CLIENT_UPDATED state gave.
    expect(restartDispatchReason({ host: { state: 'OK' }, client: { state: 'NEED_ACTIVATE', reasons: ['built'] } })).toBe('manual')
    expect(restartDispatchReason({ host: { state: 'OK' }, client: { state: 'NEED_BUILD', reasons: ['source'] } })).toBe('manual')
  })
})

describe('VersionButton dispatch body (restart-attribution-inbox-1118 批1 L3)', () => {
  it('sends signal-config when the lamp is lit', async () => {
    const fetch = stubFetch()
    confirmClick({ host: { state: 'NEED_ACTIVATE', reasons: ['config'] }, client: { state: 'OK' } })
    expect(fetch).toHaveBeenCalledTimes(1)
    const [path, init] = fetch.mock.calls[0] as [string, RequestInit]
    expect(path).toBe(RESTART_PATH)
    expect(JSON.parse(init.body as string)).toEqual({ reason: 'signal-config' })
  })

  it('sends signal-config+built when both causes lit the lamp', async () => {
    const fetch = stubFetch()
    confirmClick({ host: { state: 'NEED_ACTIVATE', reasons: ['config', 'built'] }, client: { state: 'OK' } })
    expect(fetch).toHaveBeenCalledTimes(1)
    const [path, init] = fetch.mock.calls[0] as [string, RequestInit]
    expect(path).toBe(RESTART_PATH)
    expect(JSON.parse(init.body as string)).toEqual({ reason: 'signal-config+built' })
  })

  it('sends manual when the lamp is dark', async () => {
    const fetch = stubFetch()
    confirmClick({ host: { state: 'OK' }, client: { state: 'OK' } })
    expect(fetch).toHaveBeenCalledTimes(1)
    const [path, init] = fetch.mock.calls[0] as [string, RequestInit]
    expect(path).toBe(RESTART_PATH)
    expect(JSON.parse(init.body as string)).toEqual({ reason: 'manual' })
  })
})
