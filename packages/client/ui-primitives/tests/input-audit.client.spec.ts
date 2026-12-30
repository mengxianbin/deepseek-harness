// @vitest-environment jsdom
/**
 * Input-level audit (input-action-audit-1230): the privacy contract (event
 * classes and whitelisted descriptors only — never typed characters, values,
 * or text), the observer discipline (installed listeners never change
 * propagation or defaults), ring/coalesce/flush behavior, and the fail-open
 * transport (a failed batch drops instead of retrying or throwing).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  INPUT_AUDIT_BATCH_PATH,
  classifyAuditKey,
  describeAuditTarget,
  installInputAudit,
  inputAuditQueueSnapshot,
  recordInputAuditEvent,
  resetInputAuditForTest,
  takeInputAuditEventsForTest,
  type InputAuditEvent,
  type InputAuditTransport,
} from '../src/input-audit.ts'

interface CapturedBatch {
  events: InputAuditEvent[]
  dropped?: number
  keepalive: boolean
}

/** Transport capturing every shipped batch. */
function capturingTransport(): { batches: CapturedBatch[]; transport: InputAuditTransport } {
  const batches: CapturedBatch[] = []
  return {
    batches,
    transport: {
      post: (body, keepalive) => {
        const parsed = JSON.parse(body) as { events: InputAuditEvent[]; dropped?: number }
        batches.push({ events: parsed.events, ...(parsed.dropped === undefined ? {} : { dropped: parsed.dropped }), keepalive })
        return Promise.resolve()
      },
    },
  }
}

/** Transport whose batches never settle — the single-flight stall seam. */
const stallingTransport: InputAuditTransport = { post: () => new Promise<void>(() => undefined) }

/** Settle the microtask chain a resolved transport.post leaves behind. */
const settle = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

afterEach(() => {
  vi.useRealTimers()
  resetInputAuditForTest()
  document.body.replaceChildren()
})

describe('key classification (no character ever retained)', () => {
  it.each([
    ['Enter', 'enter'], ['Escape', 'escape'], ['Tab', 'tab'],
    ['ArrowDown', 'arrows'], ['ArrowLeft', 'arrows'],
    ['Control', 'modifier'], ['Shift', 'modifier'], ['Meta', 'modifier'], ['Dead', 'modifier'],
    ['a', 'printable'], ['Z', 'printable'], ['7', 'printable'], [' ', 'printable'], ['中', 'printable'],
    ['F5', 'other-named'], ['PageUp', 'other-named'], ['Home', 'other-named'], ['NumLock', 'other-named'],
  ] as const)('classifies %s as %s', (key, expected) => {
    expect(classifyAuditKey({ key })).toBe(expected)
  })

  it('never leaks the printable character through the event object', () => {
    const events = [{ ts: 1, kind: 'keydown' as const, keyClass: classifyAuditKey({ key: 'q' }) }]
    const json = JSON.stringify(events)
    expect(json).not.toContain('"q"')
    expect(events[0]).toEqual({ ts: 1, kind: 'keydown', keyClass: 'printable' })
  })
})

describe('target descriptor whitelist', () => {
  it('reads tag/position and developer attributes only — never text, aria-label, or values', () => {
    const input = document.createElement('input')
    input.type = 'text'
    input.value = 'secret-draft-text'
    input.setAttribute('aria-label', '回答输入框')
    input.setAttribute('data-testid', 'composer')
    document.body.append(input)
    const descriptor = describeAuditTarget(input)
    expect(descriptor).toEqual({ tag: 'input', nth: 0, type: 'text', testid: 'composer' })
    const json = JSON.stringify(descriptor)
    expect(json).not.toContain('secret-draft-text')
    expect(json).not.toContain('回答输入框')
  })

  it('drops button text and aria-label while keeping position', () => {
    const first = document.createElement('button')
    first.textContent = '提交回答'
    first.setAttribute('aria-label', '提交回答')
    const second = document.createElement('button')
    second.textContent = '选项二'
    document.body.append(first, second)
    expect(describeAuditTarget(first)).toEqual({ tag: 'button', nth: 0 })
    expect(describeAuditTarget(second)).toEqual({ tag: 'button', nth: 1 })
    expect(JSON.stringify(describeAuditTarget(first))).not.toContain('提交回答')
  })

  it('yields undefined for non-element targets', () => {
    expect(describeAuditTarget(document)).toBeUndefined()
    expect(describeAuditTarget(null)).toBeUndefined()
  })
})

describe('installed listeners', () => {
  it('records click, keydown, composition, and focus as action-level events', () => {
    const dispose = installInputAudit(document, capturingTransport().transport)
    try {
      const button = document.createElement('button')
      document.body.append(button)
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      const input = document.createElement('input')
      document.body.append(input)
      input.focus()
      const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      input.dispatchEvent(enter)
      document.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      document.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
      const events = takeInputAuditEventsForTest()
      expect(events.map(event => event.kind)).toEqual(['click', 'focus', 'keydown', 'composition', 'composition'])
      const keydown = events.find(event => event.kind === 'keydown')
      expect(keydown?.keyClass).toBe('enter')
      expect(keydown?.isComposing).toBe(false)
      expect(keydown?.active?.tag).toBe('input')
      const focus = events.find(event => event.kind === 'focus')
      expect(focus?.to?.tag).toBe('input')
    } finally {
      dispose()
    }
  })

  it('observer discipline: installed listeners never prevent or stop the event', () => {
    const dispose = installInputAudit(document, capturingTransport().transport)
    try {
      let bubbled = 0
      window.addEventListener('click', () => { bubbled += 1 })
      const button = document.createElement('button')
      document.body.append(button)
      const click = new MouseEvent('click', { bubbles: true, cancelable: true })
      button.dispatchEvent(click)
      expect(bubbled).toBe(1)
      expect(click.defaultPrevented).toBe(false)
      let keyBubbled = 0
      window.addEventListener('keydown', () => { keyBubbled += 1 })
      const keydown = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true })
      button.dispatchEvent(keydown)
      expect(keyBubbled).toBe(1)
      expect(keydown.defaultPrevented).toBe(false)
    } finally {
      dispose()
    }
  })

  it('records IME composition state without composition text', () => {
    const dispose = installInputAudit(document, capturingTransport().transport)
    try {
      const composition = new CompositionEvent('compositionupdate', { bubbles: true })
      Object.defineProperty(composition, 'data', { value: '拼音组合文本' })
      document.dispatchEvent(composition)
      const events = takeInputAuditEventsForTest()
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({ kind: 'composition', phase: 'update' })
      expect(JSON.stringify(events)).not.toContain('拼音组合文本')
    } finally {
      dispose()
    }
  })

  it('coalesces identical interactions inside 200ms', () => {
    const dispose = installInputAudit(document, capturingTransport().transport)
    try {
      const button = document.createElement('button')
      document.body.append(button)
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(takeInputAuditEventsForTest()).toHaveLength(1)
    } finally {
      dispose()
    }
  })

  it('flushes a partial batch after the idle debounce', async () => {
    vi.useFakeTimers()
    const { batches, transport } = capturingTransport()
    const dispose = installInputAudit(document, transport)
    try {
      const button = document.createElement('button')
      document.body.append(button)
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(batches).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(2_100)
      await settle()
      expect(batches).toHaveLength(1)
      expect(batches[0]?.events).toHaveLength(1)
      expect(batches[0]?.keepalive).toBe(false)
    } finally {
      dispose()
    }
  })

  it('flushes immediately at the batch threshold without waiting out the debounce', async () => {
    const { batches, transport } = capturingTransport()
    const dispose = installInputAudit(document, transport)
    try {
      const container = document.createElement('div')
      document.body.append(container)
      for (let index = 0; index < 25; index += 1) {
        const button = document.createElement('button')
        container.append(button)
        button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      }
      await settle()
      expect(batches).toHaveLength(1)
      expect(batches[0]?.events).toHaveLength(25)
    } finally {
      dispose()
    }
  })

  it('drops a failed batch instead of retrying or throwing (fail-open)', async () => {
    vi.useFakeTimers()
    const batches: CapturedBatch[] = []
    let attempts = 0
    const flaky: InputAuditTransport = {
      post: (body, keepalive) => {
        attempts += 1
        if (attempts === 1) return Promise.reject(new Error('network down'))
        const parsed = JSON.parse(body) as { events: InputAuditEvent[] }
        batches.push({ events: parsed.events, keepalive })
        return Promise.resolve()
      },
    }
    const dispose = installInputAudit(document, flaky)
    try {
      const button = document.createElement('button')
      document.body.append(button)
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await vi.advanceTimersByTimeAsync(2_100)
      await settle()
      expect(attempts).toBe(1)
      expect(batches).toHaveLength(0)
      expect(inputAuditQueueSnapshot().queued).toBe(0)
      // The recorder stays usable after the lost batch.
      containerClick()
      await vi.advanceTimersByTimeAsync(2_100)
      await settle()
      expect(attempts).toBe(2)
      expect(batches).toHaveLength(1)
    } finally {
      dispose()
    }
  })

  it('records a page visibility flip and flushes keepalive on hidden', async () => {
    const { batches, transport } = capturingTransport()
    const dispose = installInputAudit(document, transport)
    try {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
      document.dispatchEvent(new Event('visibilitychange'))
      await settle()
      expect(batches).toHaveLength(1)
      expect(batches[0]?.keepalive).toBe(true)
      expect(batches[0]?.events[0]).toMatchObject({ kind: 'page', state: 'hidden' })
    } finally {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
      dispose()
    }
  })

  it('ships a keepalive flush on pagehide', async () => {
    const { batches, transport } = capturingTransport()
    const dispose = installInputAudit(document, transport)
    try {
      const button = document.createElement('button')
      document.body.append(button)
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      window.dispatchEvent(new Event('pagehide'))
      await settle()
      expect(batches).toHaveLength(1)
      expect(batches[0]?.keepalive).toBe(true)
      expect(batches[0]?.events.some(event => event.kind === 'page' && event.state === 'unload')).toBe(true)
    } finally {
      dispose()
    }
  })

  it('bounds the ring: overflow evicts the oldest and counts the drops', () => {
    const dispose = installInputAudit(document, stallingTransport)
    try {
      for (let index = 0; index < 550; index += 1) {
        recordInputAuditEvent({ kind: 'focus', to: { tag: 'node', nth: index }, ts: index * 250 })
      }
      const snapshot = inputAuditQueueSnapshot()
      expect(snapshot.queued).toBeLessThanOrEqual(500)
      expect(snapshot.dropped).toBeGreaterThanOrEqual(24)
    } finally {
      dispose()
    }
  })

  it('is idempotent: a second install returns the first disposer, one dispose removes everything', () => {
    const first = installInputAudit(document, capturingTransport().transport)
    const second = installInputAudit(document, capturingTransport().transport)
    expect(second).toBe(first)
    const button = document.createElement('button')
    document.body.append(button)
    first()
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(takeInputAuditEventsForTest()).toHaveLength(0)
  })

  it('pins the batch path the host route must mirror', () => {
    expect(INPUT_AUDIT_BATCH_PATH).toBe('/api/input-audit/batch')
  })
})

describe('submit marker (the send-attempt seat)', () => {
  it('records a send-attempt with its path and session, content-free', () => {
    installInputAudit(document, capturingTransport().transport)
    recordInputAuditEvent({ kind: 'send-attempt', source: 'card', sessionId: 'session-fixture' })
    const events = takeInputAuditEventsForTest()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'send-attempt', source: 'card', sessionId: 'session-fixture' })
    expect(JSON.stringify(events)).not.toMatch(/"text"|"value"|"key"/)
  })
})

/** Click helper for the fail-open follow-up assertion. */
function containerClick(): void {
  const button = document.createElement('button')
  document.body.append(button)
  button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
}
