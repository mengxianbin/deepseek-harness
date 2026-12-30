/**
 * Input-level audit (input-action-audit-1230): action-level records of the
 * browser events that happen BEFORE a send leaves the page — clicks, key
 * classes, focus moves, IME composition phases, page visibility, and the
 * answer-submit attempt marker — so an "the answer never arrived" incident can
 * be attributed from a log instead of by elimination.
 *
 * Privacy contract (input-action-audit-1230-plan §隐私边界, enforced by the
 * `input-audit.client.spec.ts` fixture): this module records EVENT CLASSES and
 * whitelisted element descriptors only. It never reads or stores typed
 * characters, input values, `textContent`, `aria-label` text, or any other
 * content — a printable key is recorded as the class `printable`, never as
 * its character.
 *
 * Observer discipline: every listener installed here is read-only — it never
 * calls `preventDefault`, `stopPropagation`, or `stopImmediatePropagation`, so
 * installing the audit cannot change any existing behavior.
 *
 * Transport is fail-open by design: a failed batch is dropped (never retried,
 * never thrown at the page) — losing audit lines degrades to the pre-audit
 * blind spot, it never makes the page worse.
 *
 * @module @deepseek-ai/dsh-client-ui-primitives/input-audit
 */

/** What one record counts. Kinds are closed: the host route rejects anything else. */
export type InputAuditKind = 'click' | 'keydown' | 'composition' | 'focus' | 'page' | 'send-attempt'

/**
 * Keyboard event class — NEVER the character. A printable key collapses to
 * `printable` so no typed content can enter the log through this field.
 */
export type AuditKeyClass = 'enter' | 'escape' | 'tab' | 'arrows' | 'modifier' | 'other-named' | 'printable'

/** IME composition transition recorded for the event. */
export type CompositionPhase = 'start' | 'update' | 'end'

/** Page visibility transition recorded for the event. */
export type PageAuditState = 'hidden' | 'visible' | 'unload'

/**
 * Whitelisted element descriptor. ONLY these attributes are read: the tag,
 * the developer-controlled `role` / `data-testid` / `type` attributes, and the
 * element's tag-typed index among its siblings. Text and ARIA labels are
 * deliberately absent — see the module privacy contract.
 */
export interface AuditTargetDescriptor {
  readonly tag: string
  readonly role?: string
  readonly testid?: string
  readonly type?: string
  readonly nth?: number
}

/** One action-level audit record. Optional seats are filled per kind only. */
export interface InputAuditEvent {
  /** Epoch milliseconds when the recorder accepted the event (client clock). */
  readonly ts: number
  readonly kind: InputAuditKind
  /** Whether the event already carried `defaultPrevented` at capture time. */
  readonly prevented?: boolean
  /** `MouseEvent.button` for clicks. */
  readonly button?: number
  /** Click/keydown target descriptor. */
  readonly target?: AuditTargetDescriptor
  /** Keydown class only; never a character (see {@link AuditKeyClass}). */
  readonly keyClass?: AuditKeyClass
  /** Whether the key arrived inside an active IME composition. */
  readonly isComposing?: boolean
  /** `document.activeElement` descriptor at keydown time. */
  readonly active?: AuditTargetDescriptor
  /** Composition transition. */
  readonly phase?: CompositionPhase
  /** Focus descriptor leaving (`focusout`) / arriving (`focusin`). */
  readonly from?: AuditTargetDescriptor
  readonly to?: AuditTargetDescriptor
  /** Page visibility transition. */
  readonly state?: PageAuditState
  /** Submit path that recorded a `send-attempt`. */
  readonly source?: 'card' | 'parked'
  /** Session the submit belonged to, when the caller knew it. */
  readonly sessionId?: string
}

/** Event accepted by {@link recordInputAuditEvent}; `ts` is stamped when absent. */
export type InputAuditEventInput = Omit<InputAuditEvent, 'ts'> & { readonly ts?: number }

/**
 * POST target for batched events. The host side registers this exact path in
 * `@deepseek-ai/dsh-client-ui-settings-general` `input-audit-host.ts`, which
 * repeats this literal with a cross-reference comment — the two packages stay
 * decoupled, so changing one requires changing the other (each side's spec
 * pins its own value).
 */
export const INPUT_AUDIT_BATCH_PATH = '/api/input-audit/batch'

/** Ring bound: newest {@link RING_CAPACITY} events survive; older drops count. */
const RING_CAPACITY = 500
/** Events older than this are evicted on record (rolling window). */
const RING_WINDOW_MS = 600_000
/** Same coalesce key within this window merges into one record. */
const COALESCE_WINDOW_MS = 200
/** Reaching this many queued events flushes immediately instead of waiting out the debounce. */
const FLUSH_BATCH = 25
/** Idle debounce before a partial batch ships. */
const FLUSH_DEBOUNCE_MS = 2_000
/** Coalesce-key map bound; the map only remembers very recent activity. */
const COALESCE_MAP_LIMIT = 512

/** Keys whose identity is the class itself; the printable character is discarded. */
const MODIFIER_KEYS = new Set([
  'Control', 'Shift', 'Alt', 'Meta', 'CapsLock', 'ContextMenu', 'AltGraph', 'Dead',
])

/**
 * Classify a key without retaining its character. `Enter` / `Escape` / `Tab` /
 * arrows / modifier names map to their class; any single-character key — the
 * printable set — collapses to `printable` and its value is dropped here.
 * @param event - the keydown event (only `key` is read).
 * @returns the key class.
 */
export function classifyAuditKey(event: Pick<KeyboardEvent, 'key'>): AuditKeyClass {
  const { key } = event
  if (key === 'Enter') return 'enter'
  if (key === 'Escape') return 'escape'
  if (key === 'Tab') return 'tab'
  if (key.startsWith('Arrow')) return 'arrows'
  if (MODIFIER_KEYS.has(key)) return 'modifier'
  if (key.length === 1) return 'printable'
  return 'other-named'
}

/** The element's index among same-tag element siblings (0-based). */
function nthOfType(element: Element): number {
  const parent = element.parentElement
  if (parent === null) return 0
  let nth = 0
  for (const sibling of parent.children) {
    if (sibling === element) return nth
    if (sibling.tagName === element.tagName) nth += 1
  }
  return nth
}

/**
 * Build the whitelisted descriptor of an event target. Reads ONLY `tagName`,
 * `role`, `data-testid`, `type`, and sibling position — never text, never
 * `aria-label`, never values (module privacy contract).
 * @param target - the event target; non-elements (document, text nodes) yield `undefined`.
 * @returns the descriptor, or `undefined` when the target is not an element.
 */
export function describeAuditTarget(target: EventTarget | null): AuditTargetDescriptor | undefined {
  if (!(target instanceof Element)) return undefined
  const role = target.getAttribute('role')
  const testid = target.getAttribute('data-testid')
  const type = target.getAttribute('type')
  return {
    tag: target.tagName.toLowerCase(),
    nth: nthOfType(target),
    ...(role === null ? {} : { role }),
    ...(testid === null ? {} : { testid }),
    ...(type === null ? {} : { type }),
  }
}

/** Coalesce identity: kind plus the seats that distinguish two interactions. */
function coalesceKey(event: InputAuditEvent): string {
  const target = event.target
  const targetKey = target === undefined ? '' : `${target.tag}/${target.role ?? ''}/${target.testid ?? ''}/${target.nth ?? ''}`
  switch (event.kind) {
    case 'click': return `click/${targetKey}/${event.button ?? ''}`
    case 'keydown': return `keydown/${event.keyClass ?? ''}`
    case 'composition': return `composition/${event.phase ?? ''}`
    case 'focus': return `focus/${event.from === undefined ? '' : 'f'}/${event.to === undefined ? '' : 't'}`
      + `/${event.from?.tag ?? event.to?.tag ?? ''}/${event.from?.nth ?? event.to?.nth ?? ''}`
    case 'page': return `page/${event.state ?? ''}`
    case 'send-attempt': return `send-attempt/${event.source ?? ''}`
  }
}

/** Transport seam; the production default POSTs JSON with `fetch`. */
export interface InputAuditTransport {
  /**
   * Ship one batch. Rejection means the batch is dropped (fail-open).
   * @param body - serialized `{ events, dropped? }` payload.
   * @param keepalive - whether the page is unloading (fetch `keepalive`).
   */
  post(body: string, keepalive: boolean): Promise<void>
}

/** Default transport: same-origin JSON POST; `keepalive` survives page unload. */
function defaultTransport(): InputAuditTransport {
  return {
    post: (body, keepalive) => fetch(INPUT_AUDIT_BATCH_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      keepalive,
    }).then((response) => {
      if (!response.ok) throw new Error(`input-audit batch rejected: ${String(response.status)}`)
    }),
  }
}

/** Test/diagnostic view of the recorder queues. */
export interface InputAuditQueueSnapshot {
  /** Events waiting for the next flush. */
  readonly queued: number
  /** Events evicted by the ring capacity or rolling window since last flush. */
  readonly dropped: number
}

/**
 * Ring-buffered, coalescing, single-flight batch recorder. Every public
 * method swallows its own errors: the audit layer must never throw into the
 * page (fail-open, module contract).
 */
class InputAuditRecorder {
  #ring: InputAuditEvent[] = []
  #dropped = 0
  #lastByKey = new Map<string, number>()
  #timer: ReturnType<typeof setTimeout> | undefined
  #inflight = false
  #again = false
  readonly #post: (body: string, keepalive: boolean) => Promise<void>

  constructor(transport: InputAuditTransport) {
    this.#post = (body, keepalive) => transport.post(body, keepalive)
  }

  /** Queue one event; coalesces near-duplicates, evicts stale/cap overflow, arms the flush. */
  record(event: InputAuditEvent): void {
    try {
      const key = coalesceKey(event)
      const last = this.#lastByKey.get(key)
      if (last !== undefined && event.ts - last < COALESCE_WINDOW_MS) return
      if (this.#lastByKey.size >= COALESCE_MAP_LIMIT) {
        for (const [staleKey, at] of this.#lastByKey) {
          if (event.ts - at >= COALESCE_WINDOW_MS) this.#lastByKey.delete(staleKey)
        }
        if (this.#lastByKey.size >= COALESCE_MAP_LIMIT) this.#lastByKey.clear()
      }
      this.#lastByKey.set(key, event.ts)
      while (this.#ring.length > 0 && event.ts - (this.#ring[0] as InputAuditEvent).ts > RING_WINDOW_MS) {
        this.#ring.shift()
        this.#dropped += 1
      }
      this.#ring.push(event)
      while (this.#ring.length > RING_CAPACITY) {
        this.#ring.shift()
        this.#dropped += 1
      }
      if (this.#ring.length >= FLUSH_BATCH) void this.flush(false)
      else this.#arm()
    } catch {
      // Fail-open: a recorder fault must never disturb the page.
    }
  }

  /** Current queue view (tests and diagnostics). */
  snapshot(): InputAuditQueueSnapshot {
    return { queued: this.#ring.length, dropped: this.#dropped }
  }

  /**
   * Ship up to {@link FLUSH_BATCH} queued events. Single-flight: a flush that
   * arrives while one is in progress schedules exactly one follow-up. A failed
   * POST drops its batch — never retried (fail-open).
   * @param keepalive - pass `true` while the page is unloading.
   * @returns resolves when the in-flight attempt (and one possible follow-up) settled.
   */
  flush(keepalive: boolean): Promise<void> {
    try {
      if (this.#inflight) {
        this.#again = true
        return Promise.resolve()
      }
      if (this.#ring.length === 0) return Promise.resolve()
      if (this.#timer !== undefined) {
        clearTimeout(this.#timer)
        this.#timer = undefined
      }
      const events = this.#ring.splice(0, FLUSH_BATCH)
      const dropped = this.#dropped
      this.#dropped = 0
      const body = JSON.stringify(dropped > 0 ? { events, dropped } : { events })
      this.#inflight = true
      return this.#post(body, keepalive).catch(() => undefined).then(() => {
        this.#inflight = false
        if (this.#again) {
          this.#again = false
          return this.flush(keepalive)
        }
        return undefined
      })
    } catch {
      this.#inflight = false
      return Promise.resolve()
    }
  }

  /** Drain the queue WITHOUT posting — the test-side observation seam. */
  drain(): InputAuditEvent[] {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer)
      this.#timer = undefined
    }
    const events = this.#ring.splice(0, this.#ring.length)
    this.#dropped = 0
    this.#lastByKey.clear()
    return events
  }

  #arm(): void {
    if (this.#timer !== undefined) return
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      void this.flush(false)
    }, FLUSH_DEBOUNCE_MS)
  }
}

let shared: InputAuditRecorder | undefined

function sharedRecorder(): InputAuditRecorder {
  shared ??= new InputAuditRecorder(defaultTransport())
  return shared
}

/**
 * Record one event into the shared recorder (the submit-marker path; the
 * listener path records through the same recorder after {@link installInputAudit}).
 * Never throws.
 * @param event - the event; `ts` defaults to now.
 */
export function recordInputAuditEvent(event: InputAuditEventInput): void {
  try {
    sharedRecorder().record({ ts: Date.now(), ...event })
  } catch {
    // Fail-open by contract.
  }
}

/** Queue view of the shared recorder (tests, diagnostics). */
export function inputAuditQueueSnapshot(): InputAuditQueueSnapshot {
  return sharedRecorder().snapshot()
}

/**
 * Drain queued events without posting — the cross-package test seam (the
 * submit-marker specs read what the call sites recorded).
 * @returns the drained events, oldest first.
 */
export function takeInputAuditEventsForTest(): InputAuditEvent[] {
  return sharedRecorder().drain()
}

let disposeInstall: (() => void) | undefined

/**
 * Install the document-level capture listeners (click / keydown / composition
 * / focus / page visibility) into the shared recorder. Idempotent: a second
 * call returns the first disposer; the pageunload flush rides `keepalive`.
 * Observer discipline: read-only listeners, zero propagation changes.
 * @param doc - the document to observe (jsdom documents work in tests).
 * @param transport - transport override for tests; production POSTs the default.
 * @returns disposer removing every listener this call installed.
 */
export function installInputAudit(doc: Document, transport?: InputAuditTransport): () => void {
  if (disposeInstall !== undefined) return disposeInstall
  shared = new InputAuditRecorder(transport ?? defaultTransport())
  const recorder = shared
  const view = doc.defaultView
  const onClick = (event: Event): void => {
    const mouse = event as MouseEvent
    const target = describeAuditTarget(event.target)
    recorder.record({
      ts: Date.now(),
      kind: 'click',
      button: mouse.button,
      prevented: event.defaultPrevented,
      ...(target === undefined ? {} : { target }),
    })
  }
  const onKeydown = (event: Event): void => {
    const key = event as KeyboardEvent
    const active = describeAuditTarget(doc.activeElement)
    const target = describeAuditTarget(event.target)
    recorder.record({
      ts: Date.now(),
      kind: 'keydown',
      keyClass: classifyAuditKey(key),
      isComposing: key.isComposing,
      prevented: event.defaultPrevented,
      ...(target === undefined ? {} : { target }),
      ...(active === undefined ? {} : { active }),
    })
  }
  const onStart = (): void => { recorder.record({ ts: Date.now(), kind: 'composition', phase: 'start' }) }
  const onUpdate = (): void => { recorder.record({ ts: Date.now(), kind: 'composition', phase: 'update' }) }
  const onEnd = (): void => { recorder.record({ ts: Date.now(), kind: 'composition', phase: 'end' }) }
  const onFocusIn = (event: Event): void => {
    const to = describeAuditTarget(event.target)
    recorder.record({ ts: Date.now(), kind: 'focus', ...(to === undefined ? {} : { to }) })
  }
  const onFocusOut = (event: Event): void => {
    const from = describeAuditTarget(event.target)
    recorder.record({ ts: Date.now(), kind: 'focus', ...(from === undefined ? {} : { from }) })
  }
  const onVisibility = (): void => {
    recorder.record({ ts: Date.now(), kind: 'page', state: doc.visibilityState === 'hidden' ? 'hidden' : 'visible' })
    if (doc.visibilityState === 'hidden') void recorder.flush(true)
  }
  const onPageHide = (): void => {
    recorder.record({ ts: Date.now(), kind: 'page', state: 'unload' })
    void recorder.flush(true)
  }
  doc.addEventListener('click', onClick, true)
  doc.addEventListener('keydown', onKeydown, true)
  doc.addEventListener('compositionstart', onStart, true)
  doc.addEventListener('compositionupdate', onUpdate, true)
  doc.addEventListener('compositionend', onEnd, true)
  doc.addEventListener('focusin', onFocusIn, true)
  doc.addEventListener('focusout', onFocusOut, true)
  doc.addEventListener('visibilitychange', onVisibility, true)
  view?.addEventListener('pagehide', onPageHide, true)
  const dispose = (): void => {
    doc.removeEventListener('click', onClick, true)
    doc.removeEventListener('keydown', onKeydown, true)
    doc.removeEventListener('compositionstart', onStart, true)
    doc.removeEventListener('compositionupdate', onUpdate, true)
    doc.removeEventListener('compositionend', onEnd, true)
    doc.removeEventListener('focusin', onFocusIn, true)
    doc.removeEventListener('focusout', onFocusOut, true)
    doc.removeEventListener('visibilitychange', onVisibility, true)
    view?.removeEventListener('pagehide', onPageHide, true)
    if (disposeInstall === dispose) disposeInstall = undefined
  }
  disposeInstall = dispose
  return dispose
}

/** Reset the module singletons — tests only. */
export function resetInputAuditForTest(): void {
  disposeInstall?.()
  disposeInstall = undefined
  shared = undefined
}
