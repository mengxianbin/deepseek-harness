/**
 * Attention-tier stamp wire audit (attention-tier-audit-1210).
 *
 * The 2026-12-10 incident: a session's tier read C on the new-session panel
 * yet the log held `{"tier":"A"}` stamped 3.7s after create, and the Host's
 * access line answered only `trigger-source=-` — no way to name the control
 * that wrote it. These fixtures pin the audit face: every stamp carries the
 * forensic headers the Host's generic access line already records AND repeats
 * `sessionId`/`tier` as query parameters (the access line logs the path, never
 * the body), so `dsh-web.log` alone attributes value + control + instant.
 * The session log stays the only STORE — this is wire metadata, not a ledger.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ATTENTION_TIER_PATH, setSessionAttentionTier } from '../src/client/attention-tier.ts'

const SID = 'session-audit-fixture'

function stubFetch(changed = true): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, changed }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('attention-tier stamp 审计面（attention-tier-audit-1210）', () => {
  it('URL 携带 sessionId+tier query（access 行落 path，body 不落 → 值必须进 path）', async () => {
    const fetchMock = stubFetch()
    await setSessionAttentionTier(SID, 'A', { source: 'ui-conversation/hero-tier-pick' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [path] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe(`${ATTENTION_TIER_PATH}?sessionId=${SID}&tier=A`)
  })

  it('trigger-source = 调用点标签（access 行归因控件），intent-timestamp 恒在', async () => {
    const fetchMock = stubFetch()
    await setSessionAttentionTier(SID, 'B', { source: 'ui-workspace/row-chip' })
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    const headers = init.headers as Record<string, string>
    expect(headers['trigger-source']).toBe('ui-workspace/row-chip')
    // ISO-8601 instant; parseable, not a placeholder.
    const stamp = headers['intent-timestamp'] ?? ''
    expect(Number.isNaN(Date.parse(stamp))).toBe(false)
    expect(init.body).toBe(JSON.stringify({ sessionId: SID, tier: 'B' }))
  })

  it('省略 source → unknown（与 create intent ledger 的 fail-open 同口径）', async () => {
    const fetchMock = stubFetch()
    await setSessionAttentionTier(SID, 'C')
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe(`${ATTENTION_TIER_PATH}?sessionId=${SID}&tier=C`)
    expect((init.headers as Record<string, string>)['trigger-source']).toBe('unknown')
  })

  it('三个调用点标签各不相同（hero pick / 冷腿冲刷 / 行尾章 → 可分辨）', () => {
    const labels = [
      'ui-conversation/hero-tier-pick',
      'ui-conversation/hero-tier-pending',
      'ui-workspace/row-chip',
    ]
    expect(new Set(labels).size).toBe(3)
    for (const label of labels) expect(label).toMatch(/^(ui-conversation|ui-workspace)\//u)
  })

  it('changed 才触发 refresh；审计头不影响写面语义', async () => {
    stubFetch(false)
    const refresh = vi.fn()
    await expect(setSessionAttentionTier(SID, 'D', { refresh, source: 'ui-workspace/row-chip' })).resolves.toBe(true)
    expect(refresh).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
    const moving = stubFetch(true)
    const refresh2 = vi.fn()
    await expect(setSessionAttentionTier(SID, 'D', { refresh: refresh2 })).resolves.toBe(true)
    expect(moving).toHaveBeenCalledTimes(1)
    expect(refresh2).toHaveBeenCalledTimes(1)
  })
})
