/** `settings.locale` namespace dictionaries (the Language row's copy). */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'language.title': '语言',
} satisfies Record<string, string>

/** The settings.locale namespace key union. */
export type SettingsLocaleKey = keyof typeof zh

/** English dictionary, checked complete against the zh key set. */
export const en = {
  'language.title': 'Language',
} satisfies Record<SettingsLocaleKey, string>

/** Japanese copy: retired language kept as inert data (no key constraint). */
export const ja = {
  'language.title': '言語',
}

/** Spanish dictionary: retired language kept as inert data (no key constraint). */
export const es = {
  'language.title': 'Idioma',
}

/** French dictionary: retired language kept as inert data (no key constraint). */
export const fr = {
  'language.title': 'Langue',
}

/** German dictionary: retired language kept as inert data (no key constraint). */
export const de = {
  'language.title': 'Sprache',
}

/** Russian dictionary: retired language kept as inert data (no key constraint). */
export const ru = {
  'language.title': 'Язык',
}

/** Portuguese dictionary: retired language kept as inert data (no key constraint). */
export const pt = {
  'language.title': 'Idioma',
}
