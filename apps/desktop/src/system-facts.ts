/** What Electron knows of the Mac for the environment note (packages/engine/src/environment.ts). */
import type { SystemFacts } from "@jai/engine";

/** The parts of Electron's `app` this reads. */
export interface LocaleSource {
  getPreferredSystemLanguages(): string[];
  getLocaleCountryCode(): string;
}

export function systemFacts(app: LocaleSource): SystemFacts {
  const facts: SystemFacts = {};
  // Electron's own, absent when the app's modules run under plain Node.
  const version = process.getSystemVersion?.();
  if (version) facts.os = `macOS ${version}`;
  const [language] = app.getPreferredSystemLanguages();
  if (language) {
    const region = new Intl.Locale(language).region ?? app.getLocaleCountryCode();
    facts.locale = region ? `${new Intl.Locale(language).language}-${region}` : language;
  }
  return facts;
}
