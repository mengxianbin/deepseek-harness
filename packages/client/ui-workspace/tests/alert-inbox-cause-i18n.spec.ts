/**
 * alertInbox.cause 文案与真实判据对齐 (alert-inbox-readside-1231 缺口③ 甲裁定,
 * ask 回执 Q9 甲 = label+desc 都对齐, date 实读 2026-12-31)。
 *
 * 真实判据 (母单入族口径修订 2026-12-31 起): `spend-progress` 族只在会话**停摆**
 * (stopped 非空, 典型 = 进度补试耗尽) 时入族并投递 —— 复活已生效且有进展,
 * 不是「复活失败」。故它的 label 不得再以失败打头 (甲裁定本体), desc 必须带
 * 「停摆才入族」语义。失败族只留 zero-token + spend-no-progress (母单 L132 改法),
 * 它们的失败打头照旧 —— 本文件把两侧都钉死, 防文案回潮或误挪。
 *
 * 8 语言 × 2 键面抽查 = 机检 (板行判据); 键完整性另由 typecheck 双保险
 * (各字典 checked complete against the zh key set)。
 */
import { describe, expect, it } from 'vitest'
import { zh, en, ja, es, fr, de, ru, pt } from '../src/client/locales.ts'

const locales = { zh, en, ja, es, fr, de, ru, pt } as const
type LocaleName = keyof typeof locales

/** 各语言的「复活失败」打头 (旧文案的失败族标题, 8 语言各自拼写)。 */
const failureLead: Record<LocaleName, string> = {
  zh: '复活失败',
  en: 'Revive failed',
  ja: '復活失敗',
  es: 'Fallo de reactivación',
  fr: 'Échec de relance',
  de: 'Wiederbelebung fehlgeschlagen',
  ru: 'Возрождение не удалось',
  pt: 'Reativação falhou',
}

/** 各语言「进展」词 (spend-progress label 必须携带的语义)。 */
const progressWord: Record<LocaleName, string> = {
  zh: '进展',
  en: 'progress',
  ja: '進展',
  es: 'progreso',
  fr: 'progrès',
  de: 'Fortschritt',
  ru: 'прогресс',
  pt: 'progresso',
}

/** 各语言「停摆/停止」词 (spend-progress desc 必须携带的入族条件语义)。 */
const stalledWord: Record<LocaleName, string> = {
  zh: '停摆',
  en: 'stalls',
  ja: '停止',
  es: 'detiene',
  fr: 'arrêtée',
  de: 'angehalten',
  ru: 'остановки',
  pt: 'sessão para',
}

const nameOf = (dict: Record<string, string>, cause: string): string =>
  dict[`alertInbox.cause.${cause}`]!
const descOf = (dict: Record<string, string>, cause: string): string =>
  dict[`alertInbox.cause.${cause}.desc`]!

const names = Object.keys(locales) as LocaleName[]

describe('alertInbox.cause 文案与真实判据对齐 (readside-1231 缺口③ 甲)', () => {
  it('8 语言 × 2 键: spend-progress 的 label 与 desc 都在场 (运行面双保险)', () => {
    for (const name of names) {
      const dict: Record<string, string> = locales[name]
      expect(nameOf(dict, 'spend-progress'), `${name} label`).toBeTruthy()
      expect(descOf(dict, 'spend-progress'), `${name} desc`).toBeTruthy()
    }
  })

  it('甲裁定本体: spend-progress label 不再以「Revive failed」打头, 且携带进展语义', () => {
    for (const name of names) {
      const dict: Record<string, string> = locales[name]
      const label = nameOf(dict, 'spend-progress')
      expect(label.startsWith(failureLead[name]), `${name} 失败打头回潮: ${label}`).toBe(false)
      expect(label, `${name} 缺进展词: ${label}`).toContain(progressWord[name])
    }
  })

  it('真实判据对齐: spend-progress desc 携带「停摆才入族」语义 (仅 stopped 会话入族并投递)', () => {
    for (const name of names) {
      const dict: Record<string, string> = locales[name]
      const desc = descOf(dict, 'spend-progress')
      expect(desc, `${name} 缺停摆语义: ${desc}`).toContain(stalledWord[name])
    }
  })

  it('失败族钉死 (母单 L132 改法): zero-token + spend-no-progress 仍以失败打头, 不被挪走', () => {
    for (const name of names) {
      const dict: Record<string, string> = locales[name]
      for (const cause of ['zero-token', 'spend-no-progress']) {
        const label = nameOf(dict, cause)
        expect(label.startsWith(failureLead[name]), `${name}/${cause} 失败打头丢失: ${label}`).toBe(true)
      }
    }
  })
})
