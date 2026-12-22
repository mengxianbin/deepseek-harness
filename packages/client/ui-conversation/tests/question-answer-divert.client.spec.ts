// @vitest-environment jsdom
// The plain-send divert with attachments (ask-native-input-1128 +
// ask-answer-attachments-1216): while an intent-less question owns the
// Session, the sent text settles that question and the sent attachments ride
// ON that answer — ONE message, no ordinary message behind it — so a send
// never parks behind an open card just because it carries a file.
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { describe, expect, it, vi } from 'vitest'
import { makeTranslate, SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { DraftAttachmentId, SubmitAttachment, SubmitOutcome } from '../src/client/contract/input.ts'
import { ComposerBlockRegistry } from '../src/client/input/blocks.ts'
import { InputHub } from '../src/client/input/hub.ts'
import { ConversationController } from '../src/client/service.ts'
import { zh } from '../src/client/locales.ts'

/** The `questionAnswerSink.answer` face the divert reads. */
type AnswerSink = (sessionId: SessionId, text: string) => Promise<SubmitOutcome | null>

async function bench(answer: AnswerSink) {
  const runtime = await SlotTestRuntime.create()
  runtime.fileUpload.upload = (sessionId: SessionId, ...args: unknown[]) => {
    const session = runtime.sessions.behavior(sessionId) as {
      uploadFile?: (...input: unknown[]) => Promise<unknown>
    }
    if (session.uploadFile === undefined) throw new Error('test file upload has no Session override')
    return session.uploadFile(...args)
  }
  runtime.fileUpload.uploadImage = (sessionId: SessionId, ...args: unknown[]) => {
    const session = runtime.sessions.behavior(sessionId) as {
      uploadImage?: (...input: unknown[]) => Promise<unknown>
    }
    if (session.uploadImage === undefined) throw new Error('test image upload has no Session override')
    return session.uploadImage(...args)
  }
  const prompt = vi.fn((
    _content?: unknown, _mode?: unknown, _signal?: AbortSignal, _rpcId?: string,
  ) => Promise.resolve({ ok: true as const, value: { accepted: true as const } }))
  await runtime.sessions.add({
    id: 's1',
    session: {
      prompt,
      updateQueue: vi.fn(() => Promise.resolve({ ok: true as const, value: { accepted: true as const } })),
      cancel: vi.fn(() => Promise.resolve({ ok: true as const, value: { accepted: true as const } })),
      loadOlder: vi.fn(() => Promise.resolve()),
    },
  })
  const reference = runtime.sessions.retain('s1' as SessionId)
  await reference.ready
  const answerFn = vi.fn(answer)
  // ask-divert-restart-1213: the receipt-driven settle face. The default
  // prompt receipt carries no `parked`, so only the parked tests reach it.
  const settleParked = vi.fn((_sessionId: SessionId, _text: string, _attachments?: readonly SubmitAttachment[]) =>
    Promise.resolve(true))
  runtime.ctx.provide('questionAnswerSink', { answer: answerFn, settleParked })
  const hub = new InputHub(runtime.ctx, makeTranslate(zh, {}))
  const fiber = runtime.ctx.plugin(ConversationController, {
    input: hub,
    blocks: new ComposerBlockRegistry(),
    maxConcurrentFileUploads: createSnapshotStore<number | undefined>(2),
  })
  await fiber.await()
  const root = runtime.ctx.get('conversation') as ConversationController
  const shell = hub.shellFor(runtime.sessions.binding('s1')!)
  return { runtime, root, shell, prompt, answerFn, settleParked }
}

/** A file draft whose background upload has already stored its receipt. */
async function fileDraft(b: Awaited<ReturnType<typeof bench>>): Promise<DraftAttachmentId> {
  const session = b.runtime.sessions.binding('s1')!.session
  ;(session as { uploadFile?: unknown }).uploadFile = vi.fn(() => Promise.resolve({
    ok: true as const,
    value: {
      receiptId: 'send-receipt' as never,
      file: { attachmentId: 'send-file' as never, name: 'shot.pdf', bytes: 1 },
    },
  }))
  const [attachment] = b.root.createDrafts(
    session.sessionId,
    [new File([Uint8Array.of(1)], 'shot.pdf', { type: 'application/pdf' })],
    true,
  )
  if (attachment === undefined) throw new Error('file draft missing')
  await vi.waitFor(() => {
    expect(b.root.fileUploads.getSnapshot()[attachment.id]?.status).toBe('ready')
  })
  return attachment.id
}

describe('plain-send divert with attachments', () => {
  const SUCCEED: AnswerSink = () => Promise.resolve({ kind: 'success' })

  it('settles the question with its text and attachments as one message', async () => {
    const b = await bench(SUCCEED)
    try {
      const id = await fileDraft(b)
      b.shell.setDraft('点1 的截图在 web UI 正文里')
      b.shell.addAttachments([id])
      b.shell.submit()
      await b.runtime.flush()

      // The serialized attachment travels INTO the answer: the message that
      // carries the answer text carries it too (ask-answer-attachments-1216).
      expect(b.answerFn).toHaveBeenCalledWith(
        's1', '点1 的截图在 web UI 正文里', [{ type: 'file', receiptId: 'send-receipt' }],
      )
      // ONE message: no ordinary prompt follows the settled question.
      expect(b.prompt).not.toHaveBeenCalled()
      await vi.waitFor(() => { expect(b.shell.state.getSnapshot().draft).toBe('') })
    } finally {
      await b.runtime.dispose()
    }
  })

  it('settles an attachments-only send as skipped instead of parking it behind the card', async () => {
    const b = await bench(SUCCEED)
    try {
      const id = await fileDraft(b)
      b.shell.setDraft('')
      b.shell.addAttachments([id])
      b.shell.submit()
      await b.runtime.flush()

      expect(b.answerFn).toHaveBeenCalledWith('s1', '', [{ type: 'file', receiptId: 'send-receipt' }])
      // The attachments ride the skip-shaped answer itself; nothing follows.
      expect(b.prompt).not.toHaveBeenCalled()
      await vi.waitFor(() => { expect(b.shell.state.getSnapshot().attachmentIds).toEqual([]) })
    } finally {
      await b.runtime.dispose()
    }
  })

  it('keeps the ordinary message path whole when no question owns the Session', async () => {
    const b = await bench(() => Promise.resolve(null))
    try {
      const id = await fileDraft(b)
      b.shell.setDraft('普通消息')
      b.shell.addAttachments([id])
      b.shell.submit()
      await b.runtime.flush()

      expect(b.answerFn).toHaveBeenCalledWith('s1', '普通消息', [{ type: 'file', receiptId: 'send-receipt' }])
      await vi.waitFor(() => { expect(b.prompt).toHaveBeenCalledOnce() })
      // A declined divert falls through to the ordinary send, which serializes
      // the draft to the wire payload the Host's prompt path resolves.
      expect(b.prompt).toHaveBeenCalledWith(
        [{ type: 'file', receiptId: 'send-receipt' }, { type: 'text', text: '普通消息' }],
        'queue', expect.any(AbortSignal), expect.any(String),
      )
      // A receipt without `parked` never reaches the settle face: the
      // receipt-driven path costs nothing on the ordinary send.
      expect(b.settleParked).not.toHaveBeenCalled()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('keeps the draft when the answer fails, sending no message behind a failed settlement', async () => {
    const b = await bench(() => Promise.resolve({ kind: 'error', text: 'no longer answerable' }))
    try {
      const id = await fileDraft(b)
      b.shell.setDraft('答案没送出去')
      b.shell.addAttachments([id])
      b.shell.submit()
      await b.runtime.flush()

      await vi.waitFor(() => { expect(b.answerFn).toHaveBeenCalledOnce() })
      expect(b.prompt).not.toHaveBeenCalled()
      await vi.waitFor(() => {
        expect(b.shell.state.getSnapshot().draft).toBe('答案没送出去')
      })
    } finally {
      await b.runtime.dispose()
    }
  })

  it('settles the ask behind an unbuilt card from the parked receipt (ask-divert-restart-1213)', async () => {
    const b = await bench(() => Promise.resolve(null))
    try {
      // The restart window: no card owns the Session, so the divert declines
      // and the ordinary send goes through — but the Host's admission receipt
      // proves the unsettled ask exists (`parked:'user-question'`).
      b.prompt.mockResolvedValueOnce({
        ok: true, value: { accepted: true, parked: 'user-question' },
      } as unknown as Awaited<ReturnType<typeof b.prompt>>)
      b.shell.setDraft('两问按推荐，立单派工。')
      b.shell.submit()
      await b.runtime.flush()

      await vi.waitFor(() => {
        expect(b.settleParked).toHaveBeenCalledWith('s1', '两问按推荐，立单派工。', [])
      })
      // The admitted send kept its ordinary success; the settle runs off the
      // submit path and never blocks the composer.
      expect(b.prompt).toHaveBeenCalledOnce()
      await vi.waitFor(() => { expect(b.shell.state.getSnapshot().draft).toBe('') })
    } finally {
      await b.runtime.dispose()
    }
  })

  it('hands the parked settle the message content parts minus the text', async () => {
    const b = await bench(() => Promise.resolve(null))
    try {
      const id = await fileDraft(b)
      b.prompt.mockResolvedValueOnce({
        ok: true, value: { accepted: true, parked: 'user-question' },
      } as unknown as Awaited<ReturnType<typeof b.prompt>>)
      b.shell.setDraft('截图随这条一起')
      b.shell.addAttachments([id])
      b.shell.submit()
      await b.runtime.flush()

      // The text settles the ask; the attachments keep riding the parked
      // message face exactly as the ordinary send serializes them.
      await vi.waitFor(() => {
        expect(b.settleParked).toHaveBeenCalledWith(
          's1', '截图随这条一起', [{ type: 'file', receiptId: 'send-receipt' }],
        )
      })
    } finally {
      await b.runtime.dispose()
    }
  })
})
