// Regional formats. The UI language decides the words; the PC's region (when it speaks the same language)
// decides how dates, times and the first day of the week look: an English UI on a UK PC shows 04/12/2026,
// 24-hour times and weeks starting on Monday, not the US 12/4/2026.
// Self-check: node scripts/check-locale.mjs

/**
 * `base` (the language's default locale, e.g. "en-US") unless one of the system's preferred `system`
 * locales is the same language in another region (e.g. "en-GB"). A system locale that would change the
 * script (zh-TW for a Simplified Chinese UI), the calendar or the digits (ar-SA: Hijri dates, Arabic-Indic
 * digits) is ignored, so switching region never turns the text into something the UI language does not use.
 * A base carrying its own Unicode extension (fa-IR-u-ca-gregory) is kept as is.
 */
export function regionalLocale(lang: string, base: string, system: readonly string[]): string {
  // Called by every formatter (getLocale): resolve once per language / system list.
  const key = `${lang}|${base}|${system.join(",")}`;
  let resolved = cache.get(key);
  if (resolved === undefined) {
    resolved = resolve(lang, base, system);
    cache.set(key, resolved);
  }
  return resolved;
}

const cache = new Map<string, string>();

function resolve(lang: string, base: string, system: readonly string[]): string {
  if (base.includes("-u-")) return base;
  let reference: { script?: string; calendar: string; digits: string };
  try {
    reference = shape(base);
  } catch {
    return base;
  }
  for (const candidate of system) {
    try {
      const locale = new Intl.Locale(candidate);
      if (locale.language !== lang || !locale.region) continue;
      // Only the language and region: user extensions (-u-hc-…) are Windows' business, not ours.
      const tag = `${locale.language}${locale.script ? `-${locale.script}` : ""}-${locale.region}`;
      const s = shape(tag);
      if (s.script === reference.script && s.calendar === reference.calendar && s.digits === reference.digits) return tag;
    } catch {
      /* not a valid tag: try the next one */
    }
  }
  return base;
}

function shape(tag: string): { script?: string; calendar: string; digits: string } {
  return {
    script: new Intl.Locale(tag).maximize().script,
    calendar: new Intl.DateTimeFormat(tag).resolvedOptions().calendar,
    digits: new Intl.NumberFormat(tag).resolvedOptions().numberingSystem,
  };
}

/** Saturday-first regions (CLDR), for engines without `Intl.Locale` week info. */
const SATURDAY = new Set(["AE", "AF", "BH", "DJ", "DZ", "EG", "IQ", "IR", "JO", "KW", "LY", "OM", "QA", "SD", "SY"]);
/** Sunday-first regions (CLDR, the most common ones), same fallback. */
const SUNDAY = new Set(["US", "CA", "MX", "BR", "JP", "KR", "TW", "HK", "IL", "IN", "PH", "SA", "ZA", "AR", "CO", "PE", "VE", "GT", "DO", "PR", "PA", "HN", "SV", "NI", "TH", "ID", "KE", "ET", "PK", "BD"]);

/** First day of the week for `locale`: 0 = Sunday … 6 = Saturday (the `Date.getDay()` numbering). */
export function weekStart(locale: string): number {
  try {
    const info = new Intl.Locale(locale) as Intl.Locale & {
      getWeekInfo?: () => { firstDay: number };
      weekInfo?: { firstDay: number };
    };
    // Intl gives 1 = Monday … 7 = Sunday.
    const firstDay = info.getWeekInfo?.().firstDay ?? info.weekInfo?.firstDay;
    if (typeof firstDay === "number" && firstDay >= 1 && firstDay <= 7) return firstDay % 7;
    const region = info.maximize().region ?? "";
    if (SATURDAY.has(region)) return 6;
    if (SUNDAY.has(region)) return 0;
    return 1;
  } catch {
    return 1;
  }
}
