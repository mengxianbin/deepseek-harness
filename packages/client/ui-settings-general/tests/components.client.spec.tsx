// @vitest-environment jsdom
import { contextMenuHook } from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { allowAllAccess, bindSnapshotSelector, makeTranslate, RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import type { GeneralSectionComponentProps } from '../src/client/GeneralSection.tsx'
import { GeneralSection } from '../src/client/GeneralSection.tsx'
import { CloseLabel, HeaderContent, TriggerContent } from '../src/client/chrome.tsx'
import type { TriggerContentProps } from '../src/client/chrome.tsx'
import { SettingsDocumentAction } from '../src/client/SettingsDocumentAction.tsx'
import { DesktopChannelRow, DesktopChannelToast } from '../src/client/DesktopChannelRow.tsx'
import { DesktopChannelSource } from '../src/client/desktop-channel-source.ts'
import type { DesktopChannelChangeResult, DesktopChannelState } from '../src/types.ts'
import { DeveloperToolsRow } from '../src/client/DeveloperToolsRow.tsx'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SettingsDescribeMirror } from '@deepseek-ai/dsh-client-ui-settings/src/client/settings-mirror.ts'
import { SettingsDocumentStore } from '../src/client/settings-document-store.ts'

// Every fixture carries the resource hook the resources plugin merges into GlobalStandardProps.
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })

/** Store over a real mirror derived from the same scripted context. */
function derivedDocumentStore(remote: object) {
  const ctx = { remote } as never
  return new SettingsDocumentStore(ctx, new SettingsDescribeMirror(ctx))
}
import { de, en, es, fr, ja, pt, ru, zh } from '../src/client/locales.ts'
import { CurrentVersionRow } from '../src/client/CurrentVersionRow.tsx'
import { DesktopUpdateBadge } from '../src/client/DesktopUpdateIndicator.tsx'
import { HostReleasePrompt, type HostReleasePromptProps } from '../src/client/HostReleasePrompt.tsx'
import { AuthExpiredOverlay, type AuthExpiredOverlayProps } from '../src/client/AuthExpiredOverlay.tsx'
import { VersionButton, restartBuildElapsed, restartSignalCopy, type VersionButtonProps } from '../src/client/VersionButton.tsx'
import { RESTART_PATH, type RestartSignalView } from '../src/restart.ts'
import type { DesktopUpdateView } from '../src/types.ts'

afterEach(() => { cleanup(); vi.unstubAllEnvs() })

// The seat's key domain is settings ∪ common; the stub answers from the
// package dictionary and falls back to the key like the real chain.
const t: TriggerContentProps['t'] = key => (en as Record<string, string>)[key] ?? key

// Global standard kit stubs: none of these components consume the hooks.
const unusedHook = (() => { throw new Error('unused by settings-general components') }) as never
type AttentionSnapshot = Parameters<Parameters<TriggerContentProps['useSessionStatus']>[0]>[0]
const noAttention: AttentionSnapshot = new Map()
const useSessionStatus: TriggerContentProps['useSessionStatus'] = selector => selector(noAttention)
const kit = {
  useSessions: unusedHook, useSessionStatus,
  usePanelInfo, useSessionRetainInfo: () => undefined, useResource, useWorkspaces: unusedHook,
  ...allowAllAccess,
  useContextMenu: contextMenuHook(),
}

describe('Desktop collapsed update badge', () => {
  it('shows update and retry status and yields to connection feedback', () => {
    let state: DesktopUpdateView = { failed: false, opening: false }
    let connection: 'connected' | 'connecting' | 'disconnected' = 'connected'
    const props = { ...kit, t,
      useDesktopUpdate: (select => select(state)) as Parameters<typeof DesktopUpdateBadge>[0]['useDesktopUpdate'],
      useConnectionState: (select => select(connection)) as Parameters<typeof DesktopUpdateBadge>[0]['useConnectionState'],
    }
    const view = render(<DesktopUpdateBadge {...props} />)
    expect(screen.queryByRole('img')).toBeNull()
    state = { ...state, presentation: { phase: 'available', version: '1.0.1' } }
    view.rerender(<DesktopUpdateBadge {...props} />)
    expect(screen.getByRole('img', { name: 'Update' })).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
    state = { ...state, failed: true }
    view.rerender(<DesktopUpdateBadge {...props} />)
    expect(screen.getByRole('img', { name: en['desktop.update.retry'] })).toBeTruthy()
    state = { failed: true, opening: false }
    view.rerender(<DesktopUpdateBadge {...props} />)
    expect(screen.getByRole('img', { name: en['desktop.update.retry'] })).toBeTruthy()
    state = { failed: false, opening: false, presentation: { phase: 'error', failure: 'install' } }
    view.rerender(<DesktopUpdateBadge {...props} />)
    expect(screen.getByRole('img', { name: en['desktop.update.retry'] })).toBeTruthy()
    state = { failed: false, opening: false, presentation: { phase: 'idle', configurationError: 'format' } }
    view.rerender(<DesktopUpdateBadge {...props} />)
    expect(screen.getByRole('img', { name: en['desktop.channel.unavailable'] })).toBeTruthy()
    state = { ...state, presentation: { phase: 'idle' } }
    view.rerender(<DesktopUpdateBadge {...props} />)
    expect(screen.queryByRole('img')).toBeNull()
    for (const value of ['connecting', 'disconnected'] as const) {
      connection = value
      view.rerender(<DesktopUpdateBadge {...props} />)
      expect(screen.queryByRole('img')).toBeNull()
    }
  })
})

it('toggles developer tools using the accepted setting and disables duplicate writes', async () => {
  const state = createSnapshotStore(false)
  let finish!: () => void
  const setEnabled = vi.fn((enabled: boolean) => new Promise<void>((resolve) => {
    finish = () => { state.set(enabled); resolve() }
  }))
  render(<DeveloperToolsRow {...kit} t={t} useDeveloperTools={bindSnapshotSelector(state)} setEnabled={setEnabled} />)
  const toggle = screen.getByRole('switch', { name: 'Show coding view' })
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  fireEvent.click(toggle)
  expect(setEnabled).toHaveBeenCalledWith(true)
  expect(toggle.hasAttribute('disabled')).toBe(true)
  finish()
  await waitFor(() => { expect(toggle.getAttribute('aria-checked')).toBe('true') })
  expect(toggle.hasAttribute('disabled')).toBe(false)
})

describe('chrome content', () => {
  it('TriggerContent renders the icon with the label in the wide column', () => {
    const { container } = render(<TriggerContent {...kit} wide t={t} />)
    expect(container.querySelector('svg')).toBeTruthy()
    expect(screen.getByText('Settings')).toBeTruthy()
  })

  it('TriggerContent drops the label in the rail state', () => {
    const { container } = render(<TriggerContent {...kit} wide={false} t={t} />)
    expect(container.querySelector('svg')).toBeTruthy()
    expect(screen.queryByText('Settings')).toBeNull()
  })

  it('HeaderContent and CloseLabel render their translated text', () => {
    render(<HeaderContent {...kit} t={t} />)
    render(<CloseLabel {...kit} t={t} />)
    expect(screen.getByText('Settings')).toBeTruthy()
    expect(screen.getByText('Close')).toBeTruthy()
  })
})

describe('GeneralSection', () => {
  function mount() {
    const renderSlot = vi.fn(
      ((key: string) => <div data-testid={`slot-${key}`} />) as GeneralSectionComponentProps['renderSlot'],
    )
    const props: GeneralSectionComponentProps = { ...kit, renderSlot, close: vi.fn() }
    const view = render(<GeneralSection {...props} />)
    return { view, renderSlot }
  }

  it('renders the item slot as the section body', () => {
    const { renderSlot } = mount()
    expect(renderSlot).toHaveBeenCalledWith('settings.general.item', {})
    expect(screen.getByTestId('slot-settings.general.item')).toBeTruthy()
  })
})

describe('SettingsDocumentAction', () => {
  it('appears only for a file-backed provider and requests its Host-owned document', async () => {
    const openDocument = vi.fn(() => Promise.resolve({
      ok: true as const, value: { opened: true as const },
    }))
    const controller = derivedDocumentStore({
      settings: {
        describe: vi.fn(() => Promise.resolve({
          ok: true as const,
          value: { writable: true, hasDocument: true, namespaces: [] },
        })),
        openSettingsDocument: openDocument,
      },
    })
    render(<SettingsDocumentAction
      {...kit}
      t={t}
      controller={controller}
      useSnapshot={bindSnapshotSelector(controller.store)}
    />)
    const action = await screen.findByRole('button', { name: 'Open configuration file' })
    fireEvent.click(action)
    await waitFor(() => { expect(openDocument).toHaveBeenCalledWith() })
  })

  it('stays absent without a document and follows a mirror refresh to available', async () => {
    const describe = vi.fn()
      .mockResolvedValueOnce({ ok: true as const, value: { writable: true, hasDocument: false, namespaces: [] } })
      .mockResolvedValueOnce({ ok: true as const, value: { writable: true, hasDocument: true, namespaces: [] } })
    const ctx = { remote: { settings: { describe, openSettingsDocument: vi.fn() } } } as never
    const mirror = new SettingsDescribeMirror(ctx)
    const controller = new SettingsDocumentStore(ctx, mirror)
    const first = render(<SettingsDocumentAction
      {...kit}
      t={t}
      controller={controller}
      useSnapshot={bindSnapshotSelector(controller.store)}
    />)
    await waitFor(() => { expect(controller.store.getSnapshot().status).toBe('unavailable') })
    expect(screen.queryByRole('button', { name: 'Open configuration file' })).toBeNull()
    first.unmount()
    render(<SettingsDocumentAction
      {...kit}
      t={t}
      controller={controller}
      useSnapshot={bindSnapshotSelector(controller.store)}
    />)
    // A remount alone re-reads nothing; availability moves with the mirror's
    // own refresh (a document commit or reconnect in production).
    await waitFor(() => { expect(controller.store.getSnapshot().status).toBe('unavailable') })
    expect(describe).toHaveBeenCalledTimes(1)
    await mirror.load()
    expect(await screen.findByRole('button', { name: 'Open configuration file' })).toBeTruthy()
    expect(describe).toHaveBeenCalledTimes(2)
  })

  it('keeps the action available and reports a native-open failure', async () => {
    const controller = derivedDocumentStore({
      settings: {
        describe: vi.fn(() => Promise.resolve({
          ok: true as const,
          value: { writable: true, hasDocument: true, namespaces: [] },
        })),
        openSettingsDocument: vi.fn(() => Promise.resolve({
          ok: false as const,
          error: new RemoteError('gateway/internal', 'xdg-open missing', {}),
        })),
      },
    })
    render(<SettingsDocumentAction
      {...kit}
      t={t}
      controller={controller}
      useSnapshot={bindSnapshotSelector(controller.store)}
    />)
    fireEvent.click(await screen.findByRole('button', { name: 'Open configuration file' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Could not open configuration file')
    expect(screen.getByRole('button', { name: 'Open configuration file' })).toBeTruthy()
  })
})

it('reports a failed developer-tool write and allows retry', async () => {
  const state = createSnapshotStore(false)
  const setEnabled = vi.fn().mockRejectedValueOnce(new Error('offline')).mockImplementation(async (enabled: boolean) => { state.set(enabled) })
  render(<DeveloperToolsRow {...kit} t={t} useDeveloperTools={bindSnapshotSelector(state)} setEnabled={setEnabled} />)
  const toggle = screen.getByRole('switch', { name: 'Show coding view' })
  fireEvent.click(toggle)
  expect((await screen.findByRole('alert')).textContent).toBe('Could not save. Please try again.')
  expect(toggle.hasAttribute('disabled')).toBe(false)
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  fireEvent.click(toggle)
  await waitFor(() => { expect(toggle.getAttribute('aria-checked')).toBe('true') })
  expect(screen.queryByRole('alert')).toBeNull()
})

describe('current version', () => {
  it.each([
    ['Current version: 1.2.3-rc.4', en],
    ['当前版本：1.2.3-rc.4', zh],
  ])('renders the localized release label %s', (expected, dictionary) => {
    vi.stubEnv('DSH_CLIENT_VERSION', '1.2.3-rc.4')
    const translate: TriggerContentProps['t'] = (key, params) => {
      let text = (dictionary as Record<string, string>)[key] ?? key
      for (const [name, value] of Object.entries(params ?? {})) text = text.replace(`{${name}}`, String(value))
      return text
    }
    render(<CurrentVersionRow {...kit} t={translate} />)
    expect(screen.getByText(expected)).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('omits the row when a partial build has no version metadata', () => {
    vi.stubEnv('DSH_CLIENT_VERSION', undefined)
    const view = render(<CurrentVersionRow {...kit} t={t} />)
    expect(view.container.textContent).toBe('')
  })
})

describe('Auth expired full-page notice', () => {
  function notice(expired: boolean, dictionary: Record<string, string> = en) {
    const latch = createSnapshotStore(expired)
    const props: AuthExpiredOverlayProps = {
      ...kit,
      t: key => dictionary[key] ?? key,
      useAuthExpired: bindSnapshotSelector(latch),
    }
    return { latch, view: render(<AuthExpiredOverlay {...props} />) }
  }

  it('stays out of the page while the session is alive', () => {
    notice(false)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('covers the page with the localized notice once the latch moves', async () => {
    const { latch } = notice(false)
    latch.set(true)
    await waitFor(() => { expect(screen.getByRole('alert')).toBeTruthy() })
    const english = screen.getByRole('alert')
    expect(english.textContent).toContain(en['authExpired.title'])
    expect(english.textContent).toContain(en['authExpired.hint'])
    cleanup()
    notice(true, zh)
    const chinese = screen.getByRole('alert')
    expect(chinese.textContent).toContain(zh['authExpired.title'])
    expect(chinese.textContent).toContain(zh['authExpired.hint'])
  })
})

describe('Host release change confirmation', () => {
  type Release = { version: string; commit?: string }
  type Change = { page: Release | undefined; previous: Release | undefined; host: Release | undefined } | undefined
  function prompt(change: Change, dictionary: Record<string, string> = en) {
    const dismissRelease = vi.fn()
    const reloadPage = vi.fn()
    const props: HostReleasePromptProps = {
      ...kit,
      t: key => dictionary[key] ?? key,
      useReleaseChange: select => select(change),
      dismissRelease,
      reloadPage,
    }
    return { dismissRelease, reloadPage, view: render(<HostReleasePrompt {...props} />) }
  }

  it('stays hidden while no release change is announced', () => {
    prompt(undefined)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows the service and page transitions and either reloads or keeps the page', () => {
    const { dismissRelease, reloadPage } = prompt({
      page: { version: '0.2.1' }, previous: { version: '0.2.2' }, host: { version: '0.2.3', commit: 'abc1234' },
    })
    const dialog = screen.getByRole('dialog', { name: 'Service version changed' })
    // Changed versions show only the versions.
    expect(dialog.textContent).toContain('Service0.2.20.2.3Page0.2.10.2.3')
    expect(dialog.textContent).toContain(en['hostRelease.description'])
    // The dialog opens without a user gesture; initial focus keeps the page.
    expect(document.activeElement?.textContent).toBe('Not now')
    fireEvent.click(screen.getByRole('button', { name: 'Reload to load the new version' }))
    expect(reloadPage).toHaveBeenCalledOnce()
    expect(dismissRelease).not.toHaveBeenCalled()
    const keep = screen.getAllByRole('button', { name: 'Not now' })
    // The footer action and the dialog's close control both keep the page.
    expect(keep).toHaveLength(2)
    for (const button of keep) fireEvent.click(button)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(dismissRelease).toHaveBeenCalledTimes(3)
  })

  it('shows commits for a transition within one version and labels what the Host did not publish', () => {
    prompt({
      page: { version: '0.2.0' },
      previous: { version: '0.2.1', commit: 'aaaaaaa' },
      host: { version: '0.2.1', commit: 'bbbbbbb' },
    })
    expect(screen.getByRole('dialog').textContent).toContain('Serviceaaaaaaabbbbbbb' + 'Page0.2.00.2.1')
    cleanup()
    prompt({ page: { version: '0.2.1' }, previous: { version: '0.2.1' }, host: { version: '0.2.1', commit: 'bbbbbbb' } }, zh)
    expect(screen.getByRole('dialog', { name: '服务版本变化' }).textContent)
      .toContain('服务未解析bbbbbbb页面未解析bbbbbbb')
    cleanup()
    prompt({ page: undefined, previous: undefined, host: { version: '0.2.1' } })
    expect(screen.getByRole('dialog').textContent).toContain('ServiceUnknown0.2.1PageUnknown0.2.1')
    cleanup()
    prompt({ page: { version: '0.2.1' }, previous: { version: '0.2.1' }, host: undefined })
    expect(screen.getByRole('dialog').textContent).toContain('Service0.2.1UnknownPage0.2.1Unknown')
  })
})

describe('Version button', () => {
  const t = makeTranslate(en)
  const base: VersionButtonProps = { t, configured: true, runningSessions: 0, wide: true }

  /** The face's `data-lamp-state` values, host first (the judgment's render seat). */
  function lampStates(button: Element = screen.getByRole('button', { name: en['version.button'] })): (string | null)[] {
    return [...button.querySelectorAll('[data-lamp-state]')].map(lamp => lamp.getAttribute('data-lamp-state'))
  }

  /** Click the face and return the portalled version panel. */
  function openPanel(): HTMLElement {
    fireEvent.click(screen.getByRole('button', { name: en['version.button'] }))
    return screen.getByRole('dialog', { name: en['version.panel.title'] })
  }

  /** Open the panel, press its 重启 seat, and return the confirm dialog. */
  function openConfirm(): HTMLElement {
    openPanel()
    fireEvent.click(screen.getByRole('button', { name: en['version.action.restart'] }))
    return screen.getByRole('dialog', { name: en['restart.confirm.title'] })
  }

  /** Press the confirm dialog's primary action (scoped: the panel's own 重启 shares its label). */
  function pressConfirm(dialog: HTMLElement): void {
    fireEvent.click(within(dialog).getByRole('button', { name: en['restart.confirm.confirm'] }))
  }

  it('always renders the face; configured=false hides only the panel restart seat', () => {
    const view = render(<VersionButton {...base} configured={false} />)
    // The face always shows — the version and lamps stay glanceable without a
    // configured restart command (prod-version-mgmt-1211 P1).
    expect(screen.getByRole('button', { name: en['version.button'] })).toBeTruthy()
    const panel = openPanel()
    expect(screen.queryByRole('button', { name: en['version.action.restart'] })).toBeNull()
    expect(panel.querySelector('[data-axis="host"]')).toBeTruthy()
    expect(screen.getByRole('button', { name: en['version.action.refresh'] })).toBeTruthy()
    // FORK rail-restart-entry-1030: the collapsed rail keeps a clickable entry too.
    view.rerender(<VersionButton {...base} wide={false} />)
    expect(screen.getByRole('button', { name: en['version.button'] })).toBeTruthy()
    view.rerender(<VersionButton {...base} />)
    expect(screen.getByRole('button', { name: en['version.button'] })).toBeTruthy()
  })

  it('confirms against the running count and reports a dispatched restart', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)
    onTestFinished(() => { vi.unstubAllGlobals() })
    render(<VersionButton {...base} runningSessions={2} />)

    const dialog = openConfirm()
    expect(dialog.textContent).toContain(en['restart.confirm.description.some'].replace('{n}', '2'))
    const confirm = within(dialog).getByRole('button', { name: en['restart.confirm.confirm'] })
    // The dialog opens from this click, so Enter dispatches the restart.
    expect(document.activeElement).toBe(confirm)
    pressConfirm(dialog)
    // The version panel stays open behind the closed confirm — only the confirm goes.
    expect(screen.queryByRole('dialog', { name: en['restart.confirm.title'] })).toBeNull()
    expect(screen.getByRole('dialog', { name: en['version.panel.title'] })).toBeTruthy()
    // 3a0ddb507c added the machine-readable reason body; this assertion follows the component.
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(RESTART_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'manual' }),
    })
    const status = await screen.findByRole('status')
    expect(status.textContent).toBe(en['restart.accepted'])
  })

  it('cancels without dispatching and clears a stale outcome when reopened', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)
    onTestFinished(() => { vi.unstubAllGlobals() })
    render(<VersionButton {...base} />)

    const dialog = openConfirm()
    expect(dialog.textContent).toContain(en['restart.confirm.description.zero'])
    // The footer action and the dialog's close control share the cancel label.
    fireEvent.click(screen.getAllByRole('button', { name: en['restart.confirm.cancel'] }).at(-1)!)
    expect(screen.queryByRole('dialog', { name: en['restart.confirm.title'] })).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()

    // Press restart again: the confirm reopens from the still-open panel.
    fireEvent.click(screen.getByRole('button', { name: en['version.action.restart'] }))
    const reopened = screen.getByRole('dialog', { name: en['restart.confirm.title'] })
    pressConfirm(reopened)
    expect(await screen.findByRole('status')).toBeTruthy()
    // Reopening the confirm starts from a clean slate: the outcome line is gone.
    fireEvent.click(screen.getByRole('button', { name: en['version.action.restart'] }))
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByRole('dialog', { name: en['restart.confirm.title'] })).toBeTruthy()
  })

  it('reports a dispatch the Host refused', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }))
    onTestFinished(() => { vi.unstubAllGlobals() })
    render(<VersionButton {...base} />)
    const dialog = openConfirm()
    pressConfirm(dialog)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(en['restart.failed'])
  })

  it('reports an in-flight 409 as busy — neither a fake success nor a false failure (D)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 409 }))
    onTestFinished(() => { vi.unstubAllGlobals() })
    render(<VersionButton {...base} />)
    const dialog = openConfirm()
    pressConfirm(dialog)
    const status = await screen.findByRole('status')
    expect(status.textContent).toBe(en['restart.busy'])
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('reports a dispatch that never reached the Host', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    onTestFinished(() => { vi.unstubAllGlobals() })
    render(<VersionButton {...base} />)
    const dialog = openConfirm()
    pressConfirm(dialog)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(en['restart.failed'])
  })

  it('lights the face lamps with the judgment and prints no copy pill', () => {
    render(<VersionButton {...base} signal={{ host: { state: 'NEED_BUILD' }, client: { state: 'OK' } }} />)
    // One lamp per axis, host first: the judgment rides `data-lamp-state`
    // (the old `data-restart-signal` attribute died with RestartServerButton.tsx).
    expect(lampStates()).toEqual(['NEED_BUILD', 'OK'])
    // FORK sidebar-footer-ui-1026 (design §角标条款修订): the wide column
    // prints no always-visible pill — the reason rides the tooltip/panel.
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('leads the confirm dialog with the lit reason (the second-level layer carries it too)', () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }))
    onTestFinished(() => { vi.unstubAllGlobals() })
    render(<VersionButton {...base} signal={{ host: { state: 'NEED_ACTIVATE', reasons: ['built'] }, client: { state: 'OK' } }} />)
    const dialog = openConfirm()
    expect(dialog.textContent).toContain(en['restart.signal.needActivate.host'])
    expect(dialog.textContent).toContain(en['restart.confirm.description.zero'])
  })

  it('names the activation causes as chips in the panel (config / built / dual 双因都列)', () => {
    const configOnly: RestartSignalView = { host: { state: 'NEED_ACTIVATE', reasons: ['config'] }, client: { state: 'OK' } }
    const builtOnly: RestartSignalView = { host: { state: 'NEED_ACTIVATE', reasons: ['built'] }, client: { state: 'OK' } }
    const dual: RestartSignalView = { host: { state: 'NEED_ACTIVATE', reasons: ['config', 'built'] }, client: { state: 'OK' } }
    render(<VersionButton {...base} signal={configOnly} />)
    let panel = openPanel()
    expect(panel.textContent).toContain(en['version.detail.config'])
    expect(panel.textContent).not.toContain(en['version.detail.built'])
    cleanup()
    render(<VersionButton {...base} signal={builtOnly} />)
    panel = openPanel()
    expect(panel.textContent).toContain(en['version.detail.built'])
    expect(panel.textContent).not.toContain(en['version.detail.config'])
    cleanup()
    // 双因都列: a configuration change and a newer build light the same lamp together.
    render(<VersionButton {...base} signal={dual} />)
    panel = openPanel()
    expect(panel.textContent).toContain(en['version.detail.config'])
    expect(panel.textContent).toContain(en['version.detail.built'])
  })

  it('leads the NEED_BUILD copy with the refusal or the journal silence (P2 分流)', () => {
    const refused: RestartSignalView = { host: { state: 'NEED_BUILD', reasons: ['source', 'refused'] }, client: { state: 'OK' } }
    const missed: RestartSignalView = { host: { state: 'NEED_BUILD', reasons: ['source', 'missed'] }, client: { state: 'OK' } }
    const plain: RestartSignalView = { host: { state: 'NEED_BUILD', reasons: ['source'] }, client: { state: 'OK' } }
    expect(restartSignalCopy(base.t, refused)).toBe(en['restart.signal.needBuild.refused'])
    expect(restartSignalCopy(base.t, missed)).toBe(en['restart.signal.needBuild.missed'])
    // The generic line stays exactly what it was without either flag.
    expect(restartSignalCopy(base.t, plain)).toBe(en['restart.signal.needBuild'])
    render(<VersionButton {...base} signal={refused} />)
    const panel = openPanel()
    expect(panel.querySelector('[data-axis="host"]')?.textContent).toContain(en['restart.signal.needBuild.refused'])
  })

  it('leads the host activation copy with config-invalid (压住重启) and the refresh action when classified (P2/P3)', () => {
    const invalid: RestartSignalView = { host: { state: 'NEED_ACTIVATE', reasons: ['config-invalid'] }, client: { state: 'OK' } }
    const refresh: RestartSignalView = { host: { state: 'NEED_ACTIVATE', reasons: ['config'], configAction: 'refresh' }, client: { state: 'OK' } }
    const plainConfig: RestartSignalView = { host: { state: 'NEED_ACTIVATE', reasons: ['config'] }, client: { state: 'OK' } }
    expect(restartSignalCopy(base.t, invalid)).toBe(en['restart.signal.needActivate.configInvalid'])
    expect(restartSignalCopy(base.t, refresh)).toBe(en['restart.signal.needActivate.refresh'])
    expect(restartSignalCopy(base.t, plainConfig)).toBe(en['restart.signal.needActivate.host'])
    render(<VersionButton {...base} signal={invalid} />)
    let panel = openPanel()
    expect(panel.textContent).toContain(en['version.detail.configInvalid'])
    cleanup()
    render(<VersionButton {...base} signal={refresh} />)
    panel = openPanel()
    expect(panel.querySelector('[data-axis="host"]')?.textContent).toContain(en['restart.signal.needActivate.refresh'])
  })

  it('prints the configuration-load receipt on the host row (P3 回执)', () => {
    render(<VersionButton {...base} signal={{
      host: { state: 'NEED_ACTIVATE', reasons: ['config'] }, client: { state: 'OK' },
      configLoad: { status: 'failed', file: 'C:/home/profiles/web/cordis.yml', reason: 'bad yaml' },
    }} />)
    let panel = openPanel()
    const failedLine = en['config.load.failed'].replace('{file}', 'cordis.yml').replace('{reason}', 'bad yaml')
    expect(panel.querySelector('[data-axis="host"]')?.textContent).toContain(failedLine)
    cleanup()
    render(<VersionButton {...base} signal={{
      host: { state: 'OK' }, client: { state: 'OK' }, configLoad: { status: 'pending-refresh' },
    }} />)
    panel = openPanel()
    expect(panel.querySelector('[data-axis="host"]')?.textContent).toContain(en['config.load.pendingRefresh'])
    cleanup()
    // An absent seat hides the receipt row — never a guessed one (不撒谎).
    render(<VersionButton {...base} signal={{ host: { state: 'OK' }, client: { state: 'OK' } }} />)
    panel = openPanel()
    expect(panel.textContent).not.toContain(en['config.load.applied'])
  })

  it('prints the page-load stamp against the build time on the client row (P3-4, display only)', () => {
    // clockStamp renders LOCAL time, so the expected literal is derived from
    // the fixture ISO rather than hardcoding a UTC string (TZ-robust).
    const localStamp = (iso: string): string => {
      const d = new Date(iso)
      const p = (n: number): string => String(n).padStart(2, '0')
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    }
    render(<VersionButton {...base} signal={{
      host: { state: 'OK' },
      client: { state: 'NEED_ACTIVATE', reasons: ['built'] },
      release: { commit: 'abc1234', dirty: false, builtAt: '2099-01-01T00:00:00.000Z' },
    }} />)
    let panel = openPanel()
    // A future build relative to this page's load = loaded before it (刷新后生效).
    const clientRow = panel.querySelector('[data-axis="client"]')?.textContent ?? ''
    expect(clientRow).toContain(localStamp('2099-01-01T00:00:00.000Z'))
    expect(clientRow).toContain(en['version.pageLoaded.beforeBuild'].split('{')[0])
    cleanup()
    render(<VersionButton {...base} signal={{
      host: { state: 'OK' },
      client: { state: 'OK' },
      release: { commit: 'abc1234', dirty: false, builtAt: '2000-01-01T00:00:00.000Z' },
    }} />)
    panel = openPanel()
    expect(panel.querySelector('[data-axis="client"]')?.textContent).toContain(localStamp('2000-01-01T00:00:00.000Z'))
    cleanup()
    // No builtAt (a manifest predating the field) hides the receipt entirely.
    render(<VersionButton {...base} signal={{
      host: { state: 'OK' }, client: { state: 'OK' }, release: { commit: 'abc1234', dirty: false },
    }} />)
    panel = openPanel()
    expect(panel.textContent).not.toContain(en['version.pageLoaded.afterBuild'].split('{')[0])
  })

  it('names the drifted linked repository in the NEED_BUILD copy (build-scope-rework-1105 A)', () => {
    const linkedRepo = 'D:/tech/dsh-web-worktrees/auto-route-1024'
    const named = en['restart.signal.needBuild.linked'].replace('{repo}', linkedRepo)
    // Function seat: the linked branch replaces the generic line; a main-tree
    // NEED_BUILD (no linkedRepo) keeps the generic seat exactly.
    expect(restartSignalCopy(base.t, { host: { state: 'NEED_BUILD', linkedRepo }, client: { state: 'OK' } })).toBe(named)
    expect(restartSignalCopy(base.t, { host: { state: 'NEED_BUILD' }, client: { state: 'OK' } })).toBe(en['restart.signal.needBuild'])
    // Render seat: the named line lands on the panel's host row — the
    // hover/panel/confirm seats R-1026 allows (the face keeps the version label).
    render(<VersionButton {...base} signal={{ host: { state: 'NEED_BUILD', linkedRepo }, client: { state: 'OK' } }} />)
    const panel = openPanel()
    expect(panel.querySelector('[data-axis="host"]')?.textContent).toContain(named)
    expect(lampStates()).toEqual(['NEED_BUILD', 'OK'])
  })

  it('keeps the linked NEED_BUILD copy machine-voiced with a failure exit in all shipped languages (restart-lamp-copy-1111)', () => {
    for (const dict of [zh, en, ja, es, fr, de, ru, pt]) {
      const line = dict['restart.signal.needBuild.linked']
      // The tree stays named — the drift is a per-tree fact.
      expect(line).toContain('{repo}')
      // No human-imperative build command survives the rewrite: the watchdog
      // owns the rebuild, so sending the reader to run pnpm build is a lie.
      expect(line).not.toMatch(/pnpm build/i)
    }
    // zh direction locks: 「树」 noun (not 「linked 仓」) and the failure exit
    // that keeps the promise honest before the two-state lamp lands (T2).
    expect(zh['restart.signal.needBuild.linked']).toContain('树')
    expect(zh['restart.signal.needBuild.linked']).not.toContain('linked 仓')
    expect(zh['restart.signal.needBuild.linked']).toContain('构建失败')
  })

  it('branches the linked NEED_BUILD copy by the confirmed machine build state and falls back when unconfirmed (linked-lamp-twostate-1111)', () => {
    const linkedRepo = 'D:/tech/dsh-web'
    const building = en['restart.signal.needBuild.linked.building'].replace('{repo}', linkedRepo)
    const failed = en['restart.signal.needBuild.linked.failed'].replace('{repo}', linkedRepo).replace('{n}', '9')
    const plain = en['restart.signal.needBuild.linked'].replace('{repo}', linkedRepo)
    // building: the machine is rebuilding that tree right now.
    expect(restartSignalCopy(base.t, { host: { state: 'NEED_BUILD', linkedRepo, linkedBuild: 'building' }, client: { state: 'OK' } })).toBe(building)
    // failed: the per-tree account names the failure count.
    expect(restartSignalCopy(base.t, { host: { state: 'NEED_BUILD', linkedRepo, linkedBuild: 'failed', linkedBuildFailures: 9 }, client: { state: 'OK' } })).toBe(failed)
    // Unconfirmed shapes keep the plain linked line — never a guessed state:
    // absent pair (old host), failed without a readable count.
    expect(restartSignalCopy(base.t, { host: { state: 'NEED_BUILD', linkedRepo }, client: { state: 'OK' } })).toBe(plain)
    expect(restartSignalCopy(base.t, { host: { state: 'NEED_BUILD', linkedRepo, linkedBuild: 'failed' }, client: { state: 'OK' } })).toBe(plain)
    // Render seat: the building line lands on the panel's host row.
    render(<VersionButton {...base} signal={{ host: { state: 'NEED_BUILD', linkedRepo, linkedBuild: 'building' }, client: { state: 'OK' } }} />)
    const panel = openPanel()
    expect(panel.querySelector('[data-axis="host"]')?.textContent).toContain(building)
  })

  it('keeps both new linked build copy seats machine-voiced in all shipped languages (linked-lamp-twostate-1111)', () => {
    const keys = ['restart.signal.needBuild.linked.building', 'restart.signal.needBuild.linked.failed', 'restart.signal.needBuild.linked.deferred'] as const
    for (const dict of [zh, en, ja, es, fr, de, ru, pt]) {
      for (const key of keys) {
        // The tree stays named; the failed seat also carries the count.
        expect(dict[key]).toContain('{repo}')
        if (key.endsWith('.failed')) expect(dict[key]).toContain('{n}')
        // The machine owns the rebuild in every line — no imperative pnpm build.
        expect(dict[key]).not.toMatch(/pnpm build/i)
      }
    }
    // zh direction locks: 「树」 noun (not 「linked 仓」) on both seats.
    for (const key of keys) {
      expect(zh[key]).toContain('树')
      expect(zh[key]).not.toContain('linked 仓')
    }
    expect(zh['restart.signal.needBuild.linked.failed']).toContain('失败')
    // deferred seat names the nightly window it waits on (autobuild-linked-leg-daily-1224 丙案).
    expect(zh['restart.signal.needBuild.linked.deferred']).toContain('夜窗')
  })

  it('branches the DEFERRED seat to the queued-for-nightly copy, never the failure copy (autobuild-linked-leg-daily-1224 丙案)', () => {
    const linkedRepo = 'D:/tech/dsh-web'
    const deferred = en['restart.signal.needBuild.linked.deferred'].replace('{repo}', linkedRepo)
    const failed = en['restart.signal.needBuild.linked.failed'].replace('{repo}', linkedRepo).replace('{n}', '9')
    const plain = en['restart.signal.needBuild.linked'].replace('{repo}', linkedRepo)
    // deferred 座位在场 → deferred 文案（双向断言：≠ failed 文案）。
    const queued = restartSignalCopy(base.t, { host: { state: 'NEED_BUILD', linkedRepo, linkedBuild: 'deferred' }, client: { state: 'OK' } })
    expect(queued).toBe(deferred)
    expect(queued).not.toBe(failed)
    // failed 座位（带计数）→ failed 文案（另一向：≠ deferred 文案）。
    const failing = restartSignalCopy(base.t, { host: { state: 'NEED_BUILD', linkedRepo, linkedBuild: 'failed', linkedBuildFailures: 9 }, client: { state: 'OK' } })
    expect(failing).toBe(failed)
    expect(failing).not.toBe(deferred)
    // 无座位 → plain（回落路径不变）。
    expect(restartSignalCopy(base.t, { host: { state: 'NEED_BUILD', linkedRepo }, client: { state: 'OK' } })).toBe(plain)
    // Render 面：deferred 行落在 host 轴上，且该行不含 failed 文案。
    render(<VersionButton {...base} signal={{ host: { state: 'NEED_BUILD', linkedRepo, linkedBuild: 'deferred' }, client: { state: 'OK' } }} />)
    const panel = openPanel()
    const hostRow = panel.querySelector('[data-axis="host"]')?.textContent
    expect(hostRow).toContain(deferred)
    expect(hostRow).not.toContain(failed)
  })

  const LIT_CASES: readonly (readonly [string, RestartSignalView, string, string])[] = [
    ['INIT folds into NEED_BUILD[init] on both axes',
      { host: { state: 'NEED_BUILD', reasons: ['init'] }, client: { state: 'NEED_BUILD', reasons: ['init'] } },
      'NEED_BUILD', en['restart.signal.init']],
    ['BUILDING', { host: { state: 'BUILDING' }, client: { state: 'OK' } },
      'BUILDING', en['restart.signal.building']],
    ['BUILD_FAILED', { host: { state: 'BUILD_FAILED' }, client: { state: 'OK' } },
      'BUILD_FAILED', en['restart.signal.buildFailed']],
  ]
  it.each(LIT_CASES)('lights the %s judgment with its single next step', (_label, signal, lamp, copy) => {
    render(<VersionButton {...base} signal={signal} />)
    expect(lampStates()).toContain(lamp)
    // The single next step lands on the panel's host row (the face keeps the
    // version accessible name).
    const panel = openPanel()
    expect(panel.querySelector('[data-axis="host"]')?.textContent).toContain(copy)
  })

  it('appends the build start stamp and elapsed age to the BUILDING copy (build-timer-tooltip-1101)', () => {
    // Local-clock anchored: 21:58 local renders as `21:58` in any test TZ.
    const startedAt = new Date(2026, 10, 1, 21, 58, 0).toISOString()
    const now = new Date(2026, 10, 1, 22, 35, 0).getTime() // 37 minutes later
    const signal: RestartSignalView = { host: { state: 'BUILDING', startedAt }, client: { state: 'OK' } }
    // Function seat, pinned clock: the task's exact face in both key languages.
    expect(restartSignalCopy(base.t, signal, now))
      .toBe('Building · started at 21:58 · 37 min elapsed')
    expect(restartSignalCopy(makeTranslate(zh), signal, now))
      .toBe('构建中 · 21:58 起 · 已 37 分钟')
    // Render seat: the assembled line lands on the panel's host row (the live
    // age resolves against the wall clock there, so only the face is pinned).
    // The row concatenates its axis name ahead of the state copy, so anchor on
    // the copy's own opening instead of the row start.
    render(<VersionButton {...base} signal={signal} />)
    const panel = openPanel()
    const hostRow = panel.querySelector('[data-axis="host"]')?.textContent ?? ''
    expect(hostRow).toContain('Building · started at 21:58 · ')
    expect(hostRow).toContain('elapsed')
  })

  it('keeps the plain BUILDING copy when the Host delivered no start time (build-timer-tooltip-1101)', () => {
    expect(restartSignalCopy(base.t, { host: { state: 'BUILDING' }, client: { state: 'OK' } })).toBe(en['restart.signal.building'])
  })

  describe('restartBuildElapsed', () => {
    it.each([
      [0, '1s'],
      [45_000, '45s'],
      [37 * 60_000, '37 min'],
      [59 * 60_000 + 5_000, '59 min 5s'],
      [65 * 60_000, '1 h 5 min'],
      [3 * 3_600_000, '3 h'],
      [(26 * 3_600_000) + (3 * 60_000), '1 d 2 h'],
      [48 * 3_600_000, '2 d'],
    ])('renders %sms as %s (two levels at most)', (elapsedMs, expected) => {
      expect(restartBuildElapsed(base.t, elapsedMs)).toBe(expected)
    })
  })

  it('keeps a clean judgment warning-free: both lamps OK, a client-only gap never lights the host lamp', () => {
    const view = render(<VersionButton {...base} signal={{ host: { state: 'OK' }, client: { state: 'OK' } }} />)
    expect(lampStates()).toEqual(['OK', 'OK'])
    expect(screen.queryByRole('status')).toBeNull()
    // The old CLIENT_UPDATED seat is gone: a client-only activation gap lights
    // only the client lamp (its action is the panel's refresh) — the host lamp
    // stays OK and no restart motivation appears anywhere.
    view.rerender(<VersionButton {...base} signal={{ host: { state: 'OK' }, client: { state: 'NEED_ACTIVATE', reasons: ['built'] } }} />)
    expect(lampStates()).toEqual(['OK', 'NEED_ACTIVATE'])
    expect(screen.queryByRole('status')).toBeNull()
    // Before the first delivery both lamps read hollow — honest absence.
    view.rerender(<VersionButton {...base} />)
    expect(lampStates()).toEqual(['absent', 'absent'])
  })

  it('collapses the dual-lamp face into a clickable dot-button opening the version panel (FORK rail-restart-entry-1030)', () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }))
    onTestFinished(() => { vi.unstubAllGlobals() })
    render(<VersionButton {...base} wide={false} signal={{ host: { state: 'NEED_ACTIVATE', reasons: ['built'] }, client: { state: 'OK' } }} />)
    const dot = screen.getByRole('button', { name: en['version.button'] })
    expect(lampStates(dot)).toEqual(['NEED_ACTIVATE', 'OK'])
    // The lamps are the decorative child; the version label stays on the accessible name.
    expect(dot.querySelector('[aria-hidden="true"]')).toBeTruthy()
    // The rail entry opens the version panel…
    fireEvent.click(dot)
    expect(screen.getByRole('dialog', { name: en['version.panel.title'] })).toBeTruthy()
    // …and the lit host line leads the confirm behind its 重启 seat.
    fireEvent.click(screen.getByRole('button', { name: en['version.action.restart'] }))
    const dialog = screen.getByRole('dialog', { name: en['restart.confirm.title'] })
    expect(dialog.textContent).toContain(en['restart.signal.needActivate.host'])
  })

  it('keeps the collapsed face silent — no outcome line without the capability or while the judgment is dark', () => {
    const view = render(<VersionButton {...base} wide={false} configured={false} signal={{ host: { state: 'NEED_BUILD' }, client: { state: 'OK' } }} />)
    expect(screen.queryByRole('status')).toBeNull()
    view.rerender(<VersionButton {...base} wide={false} signal={{ host: { state: 'OK' }, client: { state: 'OK' } }} />)
    expect(screen.queryByRole('status')).toBeNull()
  })

  // 三号直显 (prod-version-mgmt-1211 分期4, 用户改判「都 显示出来」): the panel's
  // version area is a two-column grid — one row per machine source (Host,
  // Page, Build), each row hiding on its own absent leg — plus Code only where
  // its number differs from what the rows above already printed.
  /** The number the code seat below formats to (the page row prints it here).
   * 分支全名前缀（分支全名改判 2026-12-13）：`main` 分支整名进号，不再取首字母。 */
  const AGREED = 'main-261212.111902-36f0aff2'
  /** The host leg two hours ahead of the code number (page not refreshed yet). */
  const AHEAD = 'm261212.125041-9f3e2a10'
  /** The page leg on an older build than both — neither leg is the code number. */
  const STALE = 'm261212.111902-11111111'
  /** The build leg: the newest build on disk, newer than every other seat. */
  const LATEST = 'm261212.143005-aabbccdd'
  /** The code number's parts — formats to {@link AGREED} in any test TZ. */
  const codeSignal: RestartSignalView = {
    host: { state: 'OK' }, client: { state: 'OK' },
    version: { branch: 'main', time: new Date(2026, 11, 12, 11, 19, 2).toISOString(), hash: '36f0aff2', dirty: false },
  }

  /** The open panel's version-area value for one grid row (the `data-version-row` seat). */
  function versionRow(panel: HTMLElement, row: 'host' | 'page' | 'build' | 'code'): string | null {
    return panel.querySelector(`[data-version-row="${row}"]`)?.textContent ?? null
  }

  it('prints each published source on its own row — Host, Page, Build (三号直显)', () => {
    vi.stubEnv('DSH_CLIENT_VERSION_LABEL', AGREED)
    render(<VersionButton {...base} effectiveVersion={AHEAD}
      signal={{ host: { state: 'OK' }, client: { state: 'OK' }, buildVersion: LATEST }} />)
    const panel = openPanel()
    expect(versionRow(panel, 'host')).toBe(AHEAD)
    expect(versionRow(panel, 'page')).toBe(AGREED)
    expect(versionRow(panel, 'build')).toBe(LATEST)
    expect(versionRow(panel, 'code')).toBeNull()
    // Every label sits directly before its own value, rows in Host, Page, Build order.
    const host = panel.querySelector('[data-version-row="host"]')
    const page = panel.querySelector('[data-version-row="page"]')
    const build = panel.querySelector('[data-version-row="build"]')
    expect(host?.previousElementSibling?.textContent).toBe(en['version.effective.host'])
    expect(host?.nextElementSibling?.textContent).toBe(en['version.effective.page'])
    expect(page?.nextElementSibling?.textContent).toBe(en['version.build.label'])
    expect(build?.nextElementSibling).toBeNull()
    // DOM order: panelHead → vgrid version area → host row → client row.
    expect(panel.querySelector('[data-axis="host"]')?.previousElementSibling).toBe(host?.parentElement)
    // `Host` now also names the axis lamp row → the label check takes all matches.
    expect(within(panel).getAllByText(en['version.effective.host']).length).toBeGreaterThan(0)
  })

  it('hides every row whose own leg is absent and keeps the rest (fail-soft 缺腿行隐)', () => {
    // Host leg only (no baked page label, no build seat): the other two hide.
    vi.stubEnv('DSH_CLIENT_VERSION_LABEL', undefined)
    render(<VersionButton {...base} effectiveVersion={AHEAD} signal={{ host: { state: 'OK' }, client: { state: 'OK' } }} />)
    let panel = openPanel()
    expect(versionRow(panel, 'host')).toBe(AHEAD)
    expect(versionRow(panel, 'page')).toBeNull()
    expect(versionRow(panel, 'build')).toBeNull()
    cleanup()
    // Page leg only, and an EMPTY host seat counts as unreadable, not as a value.
    vi.stubEnv('DSH_CLIENT_VERSION_LABEL', AGREED)
    render(<VersionButton {...base} effectiveVersion="" signal={{ host: { state: 'OK' }, client: { state: 'OK' } }} />)
    panel = openPanel()
    expect(versionRow(panel, 'host')).toBeNull()
    expect(versionRow(panel, 'page')).toBe(AGREED)
    expect(versionRow(panel, 'build')).toBeNull()
    cleanup()
    // Build leg only: the newest build still shows with no effective seat at all.
    vi.stubEnv('DSH_CLIENT_VERSION_LABEL', undefined)
    render(<VersionButton {...base} signal={{ host: { state: 'OK' }, client: { state: 'OK' }, buildVersion: LATEST }} />)
    panel = openPanel()
    expect(versionRow(panel, 'host')).toBeNull()
    expect(versionRow(panel, 'page')).toBeNull()
    expect(versionRow(panel, 'build')).toBe(LATEST)
    cleanup()
    // Nothing publishes: all three rows hide (the hover alone carries `version.absent`).
    render(<VersionButton {...base} signal={{ host: { state: 'OK' }, client: { state: 'OK' } }} />)
    panel = openPanel()
    expect(versionRow(panel, 'host')).toBeNull()
    expect(versionRow(panel, 'page')).toBeNull()
    expect(versionRow(panel, 'build')).toBeNull()
    expect(versionRow(panel, 'code')).toBeNull()
  })

  it('appends the Code row only while its number differs from the printed rows', () => {
    vi.stubEnv('DSH_CLIENT_VERSION_LABEL', AHEAD)
    render(<VersionButton {...base} effectiveVersion={AHEAD} signal={codeSignal} />)
    let panel = openPanel()
    expect(versionRow(panel, 'host')).toBe(AHEAD)
    expect(versionRow(panel, 'code')).toBe(AGREED)
    cleanup()
    // The code number already printed as a row value → no Code row (双号并列
    // — exactly the redundancy the user vetoed).
    vi.stubEnv('DSH_CLIENT_VERSION_LABEL', AGREED)
    render(<VersionButton {...base} effectiveVersion={AGREED} signal={codeSignal} />)
    panel = openPanel()
    expect(versionRow(panel, 'host')).toBe(AGREED)
    expect(versionRow(panel, 'code')).toBeNull()
    cleanup()
    // The Build row carrying the code number hides it too — every row counts.
    vi.stubEnv('DSH_CLIENT_VERSION_LABEL', AHEAD)
    render(<VersionButton {...base} effectiveVersion={AGREED} signal={{ ...codeSignal, buildVersion: AGREED }} />)
    panel = openPanel()
    expect(versionRow(panel, 'host')).toBe(AGREED)
    expect(versionRow(panel, 'page')).toBe(AHEAD)
    expect(versionRow(panel, 'build')).toBe(AGREED)
    expect(versionRow(panel, 'code')).toBeNull()
  })

  it('hides all three rows when no leg publishes and still renders the Code number (全缺不撒谎)', () => {
    // No host prop, no baked page label, no build seat: all three rows hide,
    // and the code number — the only number left — still renders.
    vi.stubEnv('DSH_CLIENT_VERSION_LABEL', undefined)
    render(<VersionButton {...base} signal={codeSignal} />)
    let panel = openPanel()
    expect(versionRow(panel, 'host')).toBeNull()
    expect(versionRow(panel, 'page')).toBeNull()
    expect(versionRow(panel, 'build')).toBeNull()
    expect(versionRow(panel, 'code')).toBe(AGREED)
    cleanup()
    // Neither the three legs nor a code number: an empty version area, and no
    // empty Code row (`version.absent` lives on the hover alone).
    render(<VersionButton {...base} signal={{ host: { state: 'OK' }, client: { state: 'OK' } }} />)
    panel = openPanel()
    expect(versionRow(panel, 'code')).toBeNull()
    expect(panel.querySelector('[data-version-row]')).toBeNull()
  })

  it('leads the hover with every displayed number in row order and tails the code number only when the Code row prints it', () => {
    // None of the three rows carries the code number, so the Code row prints —
    // and the hover carries it too, at the tail.
    vi.stubEnv('DSH_CLIENT_VERSION_LABEL', STALE)
    render(<VersionButton {...base} effectiveVersion={AHEAD} signal={{ ...codeSignal, buildVersion: LATEST }} />)
    fireEvent.focus(screen.getByRole('button', { name: en['version.button'] }))
    // The three numbers lead, inline, in row order (Host … · Page … · build …)…
    expect(screen.getByRole('tooltip').textContent)
      .toBe(`Host ${AHEAD} · Page ${STALE} · ${en['version.build.label']} ${LATEST} · ${en['version.code.label']} ${AGREED}`)
    cleanup()
    // With the code number already printed by the Build row the hover ends
    // without it — no second copy of the same number.
    render(<VersionButton {...base} effectiveVersion={AHEAD} signal={{ ...codeSignal, buildVersion: AGREED }} />)
    fireEvent.focus(screen.getByRole('button', { name: en['version.button'] }))
    expect(screen.getByRole('tooltip').textContent)
      .toBe(`Host ${AHEAD} · Page ${STALE} · ${en['version.build.label']} ${AGREED}`)
    cleanup()
    // Nothing publishes: the absent copy leads, the only number left tails it.
    vi.stubEnv('DSH_CLIENT_VERSION_LABEL', undefined)
    render(<VersionButton {...base} signal={codeSignal} />)
    fireEvent.focus(screen.getByRole('button', { name: en['version.button'] }))
    expect(screen.getByRole('tooltip').textContent)
      .toBe(`${en['version.absent']} · ${en['version.code.label']} ${AGREED}`)
  })

  it('keeps the version-area seats in every shipped language and drops version.effective.label everywhere (增删键全语一致)', () => {
    const dicts = { zh, en, ja, es, fr, de, ru, pt }
    const seats = ['version.effective.host', 'version.effective.page', 'version.build.label', 'version.code.label', 'version.absent'] as const
    for (const [name, dict] of Object.entries(dicts)) {
      for (const seat of seats) expect(dict[seat], `${name} ${seat}`).toBeTruthy()
      // 分期4: the merged `Version` row is gone, so the key that labeled it goes too.
      expect(dict, name).not.toHaveProperty('version.effective.label')
      expect(dict, name).not.toHaveProperty('version.line')
      expect(Object.keys(dict).sort(), name).toEqual(Object.keys(en).sort())
    }
    // The row labels name each source in the panel's own vocabulary (Host/Page/Build).
    expect(zh['version.effective.host']).toBe('宿主')
    expect(zh['version.effective.page']).toBe('页面')
    expect(zh['version.build.label']).toBe('构建')
    expect(en['version.effective.host']).toBe('Host')
    expect(en['version.effective.page']).toBe('Page')
    expect(en['version.build.label']).toBe('Build')
  })
})

it('shows channel load errors and waits for an explicit selection to settle', async () => {
  let state: { state?: DesktopChannelState; failed: boolean; pending?: 'stable' } = { failed: false }
  const pending = Promise.withResolvers<undefined>()
  const select = vi.fn(() => pending.promise)
  const props = { ...kit, t, select, useChannel: bindSnapshotSelector(createSnapshotStore(state)) }
  const view = render(<DesktopChannelRow {...props} />)
  const control = screen.getByRole('button', { name: 'Update channel' })
  expect(control.hasAttribute('disabled')).toBe(true)
  state = { failed: true }
  view.rerender(<DesktopChannelRow {...props} useChannel={bindSnapshotSelector(createSnapshotStore(state))} />)
  expect(screen.getByRole('alert').textContent).toBe(en['desktop.channel.readError'])
  state = { failed: false, state: { channel: null, packagedChannel: 'nightly', changing: false, error: 'format' } }
  view.rerender(<DesktopChannelRow {...props} useChannel={bindSnapshotSelector(createSnapshotStore(state))} />)
  expect(control.textContent).toContain('Configuration unavailable')
  fireEvent.click(control)
  fireEvent.click(screen.getByRole('menuitem', { name: 'Stable' }))
  expect(select).toHaveBeenCalledWith('stable')
  state = { ...state, pending: 'stable' }
  view.rerender(<DesktopChannelRow {...props} useChannel={bindSnapshotSelector(createSnapshotStore(state))} />)
  expect(control.textContent).toBe('Stable')
  expect(control.getAttribute('aria-busy')).toBe('true')
  pending.resolve(undefined)
  state = { failed: false, state: { channel: 'stable', packagedChannel: 'nightly', changing: false } }
  view.rerender(<DesktopChannelRow {...props} useChannel={bindSnapshotSelector(createSnapshotStore(state))} />)
  expect(control.textContent).toBe('Stable')
  fireEvent.click(control)
  fireEvent.keyDown(document, { key: 'Escape' })
  await waitFor(() => { expect(screen.queryByRole('menu')).toBeNull() })
  fireEvent.click(control)
  fireEvent.click(screen.getByRole('menuitem', { name: 'Development' }))
  await waitFor(() => { expect(select).toHaveBeenLastCalledWith('nightly') })
  state = { failed: false, state: { channel: 'nightly', packagedChannel: 'nightly', changing: true } }
  view.rerender(<DesktopChannelRow {...props} useChannel={bindSnapshotSelector(createSnapshotStore(state))} />)
  expect(control.hasAttribute('disabled')).toBe(true)
  state = { ...state, state: { ...state.state!, changing: false } }
  view.rerender(<DesktopChannelRow {...props} useChannel={bindSnapshotSelector(createSnapshotStore(state))} />)
  await waitFor(() => { expect(control.textContent).toBe('Development') })
})

it('keeps the failure toast after Settings unmounts and rolls back the remounted selector', async () => {
  const state: DesktopChannelState = { channel: 'nightly', packagedChannel: 'nightly', changing: false }
  const reply = Promise.withResolvers<DesktopChannelChangeResult>()
  const source = new DesktopChannelSource({ get: async () => state, set: () => reply.promise, subscribe: () => () => {} })
  const useChannel = bindSnapshotSelector(source.store)
  const select = (channel: 'nightly' | 'stable') => source.select(channel)
  const row = render(<DesktopChannelRow {...kit} t={t} useChannel={useChannel} select={select} />)
  const toast = render(<DesktopChannelToast openConfiguration={() => {}} {...kit} t={t} useChannel={useChannel}
    dismiss={(sequence) => { source.dismissNotice(sequence) }} />)
  try {
    await waitFor(() => { expect(screen.getByRole('button', { name: 'Update channel' }).textContent).toBe('Development') })
    fireEvent.click(screen.getByRole('button', { name: 'Update channel' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Stable' }))
    expect(screen.getByRole('button', { name: 'Update channel' }).textContent).toBe('Stable')
    expect(screen.getByRole('button', { name: 'Update channel' }).getAttribute('aria-busy')).toBe('true')
    row.unmount()
    reply.resolve({ kind: 'failed', state, reason: 'permission' })
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('Could not save: permission denied') })
    render(<DesktopChannelRow {...kit} t={t} useChannel={useChannel} select={select} />)
    expect(screen.getByRole('button', { name: 'Update channel' }).textContent).toBe('Development')
  } finally { source.dispose(); toast.unmount() }
})

it('dismisses a successful channel toast after its display lifetime', async () => {
  vi.useFakeTimers()
  const dismiss = vi.fn()
  const store = createSnapshotStore<import('../src/client/desktop-channel-source.ts').DesktopChannelSnapshot>({
    failed: false, notice: { sequence: 7, outcome: 'applied' },
  })
  const view = render(<DesktopChannelToast openConfiguration={() => {}} {...kit} t={t}
    useChannel={bindSnapshotSelector(store)} dismiss={dismiss} />)
  try {
    expect(screen.getByRole('alert').textContent).toBe('Update channel changed')
    await act(async () => { await vi.advanceTimersByTimeAsync(4000) })
    expect(dismiss).toHaveBeenCalledWith(7)
  } finally { view.unmount(); vi.useRealTimers() }
})


it('keeps the settings-file notification for ten seconds with a details action', async () => {
  vi.useFakeTimers()
  const dismiss = vi.fn()
  const openConfiguration = vi.fn()
  const store = createSnapshotStore<import('../src/client/desktop-channel-source.ts').DesktopChannelSnapshot>({
    failed: false, notice: { sequence: 8, outcome: 'configuration' },
  })
  const view = render(<DesktopChannelToast {...kit} t={t} useChannel={bindSnapshotSelector(store)}
    dismiss={dismiss} openConfiguration={openConfiguration} />)
  try {
    expect(screen.getByRole('alert').querySelector('svg')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'View details' }))
    expect(openConfiguration).toHaveBeenCalledOnce()
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(dismiss).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(dismiss).toHaveBeenCalledWith(8)
  } finally { view.unmount(); vi.useRealTimers() }
})

it('uses the concise Chinese configuration error for the settings notification', () => {
  expect(zh['desktop.channel.result.configuration']).toBe('配置文件异常，更新已暂停')
})

it('labels uncertain settings saves without claiming they were not written', () => {
  expect(zh['desktop.channel.result.uncertain']).toBe('设置保存异常')
})

it('does not describe a saved selection that failed to apply as unsaved', () => {
  expect(zh['desktop.channel.result.apply']).toBe('设置保存异常')
  expect(en['desktop.channel.result.apply']).toBe('Settings save error')
})
