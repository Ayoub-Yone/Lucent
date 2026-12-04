// Self-check for src/lib/locale.ts (Node >= 23 strips the TypeScript types): node scripts/check-locale.mjs
import assert from "node:assert/strict";
import { regionalLocale, weekStart } from "../src/lib/locale.ts";

// Same language, the PC's region.
assert.equal(regionalLocale("en", "en-US", ["en-GB", "en-US"]), "en-GB");
assert.equal(regionalLocale("en", "en-US", ["fr-FR", "en-AU"]), "en-AU");
assert.equal(regionalLocale("pt", "pt-BR", ["pt-PT"]), "pt-PT");
assert.equal(regionalLocale("de", "de-DE", ["de-CH"]), "de-CH");
// No usable system locale: the language's default.
assert.equal(regionalLocale("en", "en-US", []), "en-US");
assert.equal(regionalLocale("en", "en-US", ["fr-FR"]), "en-US");
assert.equal(regionalLocale("en", "en-US", ["en"]), "en-US");
assert.equal(regionalLocale("en", "en-US", ["not a locale"]), "en-US");
// Never a different script, calendar or digits than the UI language uses.
assert.equal(regionalLocale("zh", "zh-CN", ["zh-TW"]), "zh-CN");
assert.equal(regionalLocale("ar", "ar", ["ar-SA"]), "ar");
assert.equal(regionalLocale("fa", "fa-IR-u-ca-gregory", ["fa-AF"]), "fa-IR-u-ca-gregory");
// Windows' own extensions are dropped, the region kept.
assert.equal(regionalLocale("en", "en-US", ["en-GB-u-hc-h12"]), "en-GB");

// 0 = Sunday … 6 = Saturday.
assert.equal(weekStart("en-US"), 0);
assert.equal(weekStart("en-GB"), 1);
assert.equal(weekStart("de-DE"), 1);
assert.equal(weekStart("fr-FR"), 1);
assert.equal(weekStart("es-ES"), 1);
assert.equal(weekStart("pt-BR"), 0);
assert.equal(weekStart("ja-JP"), 0);
assert.equal(weekStart("fa-IR-u-ca-gregory"), 6);
assert.equal(weekStart("garbage!"), 1);
console.log("locale: ok");
