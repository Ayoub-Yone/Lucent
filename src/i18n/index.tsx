// Localization runtime: French by default, English fully supported.
//
// * React code calls `useI18n()`: components re-render the moment the language setting changes.
// * Non-React code (formatters, the AutomationEngine) calls `t()` / `getLang()`, which follow the
//   active language set by the DataHub whenever settings arrive.

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { DEFAULT_LANG, LANGUAGES, TRANSLATIONS, isLangLoaded, loadLang, type Lang, type TranslationKey } from "./translations";

export { DEFAULT_LANG, LANGUAGES, isLangLoaded, loadLang, type Lang, type TranslationKey };

export type Params = Record<string, string | number>;
export type Translate = (key: TranslationKey, params?: Params) => string;

let activeLang: Lang = DEFAULT_LANG;

export function normalizeLang(value: unknown): Lang {
  // Case-insensitive like the backend's `Lang::parse` (src-tauri/src/i18n.rs), so tray and UI agree.
  const code = typeof value === "string" ? value.toLowerCase() : "";
  return LANGUAGES.find((l) => l.id === code)?.id ?? DEFAULT_LANG;
}

export function setActiveLang(lang: Lang): void {
  activeLang = lang;
  // Non-React callers (formatters, the AutomationEngine) read the English fallback until the chunk lands.
  void loadLang(lang).catch(() => undefined);
  if (typeof document !== "undefined") {
    document.documentElement.lang = lang;
    // Arabic reads right to left: the whole UI mirrors (flex rows, text, logical CSS properties).
    document.documentElement.dir = lang === "ar" || lang === "fa" ? "rtl" : "ltr";
  }
}

export function getLang(): Lang {
  return activeLang;
}

export function localeOf(lang: Lang): string {
  return LANGUAGES.find((l) => l.id === lang)?.locale ?? "fr-FR";
}

/** BCP 47 locale of the active language, for `Intl` and `toLocale*String`. */
export function getLocale(): string {
  return localeOf(activeLang);
}

export function translate(lang: Lang, key: TranslationKey, params?: Params): string {
  const template = TRANSLATIONS[lang]?.[key] ?? TRANSLATIONS.en[key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match));
}

/** Translate in the active language (non-React call sites). */
export function t(key: TranslationKey, params?: Params): string {
  return translate(activeLang, key, params);
}

/** Look up a key built at runtime (`widget.<id>.name`, `tier.<key>`); `fallback` when unknown. */
export function translateDynamic(lang: Lang, key: string, fallback: string, params?: Params): string {
  return key in TRANSLATIONS.en ? translate(lang, key as TranslationKey, params) : fallback;
}

export interface I18n {
  lang: Lang;
  locale: string;
  t: Translate;
  /** Dynamic-key lookup with a fallback. */
  td: (key: string, fallback: string, params?: Params) => string;
}

function makeI18n(lang: Lang): I18n {
  return {
    lang,
    locale: localeOf(lang),
    t: (key, params) => translate(lang, key, params),
    td: (key, fallback, params) => translateDynamic(lang, key, fallback, params),
  };
}

const I18nContext = createContext<I18n>(makeI18n(DEFAULT_LANG));

export function I18nProvider(props: { lang: Lang; children: ReactNode }) {
  // Formatters read the active language during this very render pass.
  setActiveLang(props.lang);
  // The language whose dictionary is ready. Until a lazily loaded one arrives (a local chunk, a few ms), the
  // window keeps rendering the previous language rather than flashing English; with none yet, it waits.
  const [ready, setReady] = useState<Lang | null>(() => (isLangLoaded(props.lang) ? props.lang : null));
  useEffect(() => {
    if (isLangLoaded(props.lang)) return setReady(props.lang);
    let alive = true;
    loadLang(props.lang)
      .then(() => alive && setReady(props.lang))
      // A chunk that cannot load: show the UI in English (the fallback) instead of nothing.
      .catch(() => alive && setReady(props.lang));
    return () => {
      alive = false;
    };
  }, [props.lang]);
  const value = useMemo(() => (ready ? makeI18n(ready) : null), [ready]);
  if (!value) return null;
  return <I18nContext.Provider value={value}>{props.children}</I18nContext.Provider>;
}

export function useI18n(): I18n {
  return useContext(I18nContext);
}
