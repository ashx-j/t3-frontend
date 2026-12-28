import { initializeGT } from "gt-react";

import { loadOptionalChunk } from "../lib/chunkReloadGuard";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

interface Catalog {
  readonly default: Readonly<Record<string, unknown>>;
}

// English is the source text, so it never loads a chunk.
async function loadTranslations(locale: string): Promise<unknown> {
  if (locale === DEFAULT_LOCALE) return {};
  // One guard each, because it covers only the first failure of what it loads.
  const [boat, main]: [Catalog, Catalog] = await Promise.all([
    loadOptionalChunk(() => import(`./translations/boat.${locale}.json`)).catch(() => ({
      default: {},
    })),
    loadOptionalChunk(() => import(`./translations/${locale}.json`)),
  ]);
  return { ...boat.default, ...main.default };
}

initializeGT({
  defaultLocale: DEFAULT_LOCALE,
  locales: [...SUPPORTED_LOCALES],
  loadTranslations,
});
