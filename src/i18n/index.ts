import type { Diagnostic } from '../types.js';
import { EN_CATALOG } from './locales/en.js';
import { TR_CATALOG } from './locales/tr.js';
import type { DeepPartial, LocaleMeta, TranslationCatalog } from './types.js';

interface RegisteredLocale {
  meta: LocaleMeta;
  catalog: TranslationCatalog;
}

const registry = new Map<string, RegisteredLocale>();

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function deepMerge<T extends Record<string, unknown>>(
  base: T,
  override: DeepPartial<T>,
): T {
  const result: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(override)) {
    if (val === undefined) continue;
    const baseVal = result[key];
    if (isPlainObject(baseVal) && isPlainObject(val)) {
      result[key] = deepMerge(baseVal, val);
    } else {
      result[key] = val;
    }
  }
  return result as T;
}

/**
 * Registers a locale (or overrides an existing one), merging missing keys
 * from the primary English (`en`) catalog automatically.
 */
export function registerLocale(
  meta: LocaleMeta,
  catalog: DeepPartial<TranslationCatalog>,
): void {
  const code = meta.code.trim().toLowerCase();
  const normalizedMeta: LocaleMeta = {
    code,
    label: meta.label,
    nativeName: meta.nativeName,
    dir: meta.dir ?? 'ltr',
  };
  const merged =
    code === 'en' && !registry.has('en')
      ? (catalog as TranslationCatalog)
      : deepMerge(
          EN_CATALOG as unknown as Record<string, unknown>,
          catalog as DeepPartial<Record<string, unknown>>,
        );
  registry.set(code, {
    meta: normalizedMeta,
    catalog: merged as unknown as TranslationCatalog,
  });
}

// Built-in locales: English (primary) + Turkish
registerLocale({ code: 'en', label: 'EN', nativeName: 'English', dir: 'ltr' }, EN_CATALOG);
registerLocale({ code: 'tr', label: 'TR', nativeName: 'Türkçe', dir: 'ltr' }, TR_CATALOG);

export function getAvailableLocales(): LocaleMeta[] {
  return [...registry.values()].map((entry) => entry.meta);
}

export function resolveLocale(code?: string): string {
  if (!code) return 'en';
  const normalized = code.trim().toLowerCase();
  if (registry.has(normalized)) return normalized;
  const base = normalized.split(/[-_]/)[0];
  if (base && registry.has(base)) return base;
  return 'en';
}

export function getCatalog(locale?: string): TranslationCatalog {
  const code = resolveLocale(locale);
  return (registry.get(code) ?? registry.get('en'))!.catalog;
}

export function interpolate(
  template: string,
  params?: Record<string, string | number>,
): string {
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (full, key: string) => {
    const val = params[key];
    return val === undefined ? full : String(val);
  });
}

export function t(
  locale: string | undefined,
  keyPath: string,
  params?: Record<string, string | number>,
): string {
  const cat = getCatalog(locale);
  const parts = keyPath.split('.');
  let curr: unknown = cat;
  for (const part of parts) {
    if (!isPlainObject(curr)) {
      curr = undefined;
      break;
    }
    curr = curr[part];
  }
  if (typeof curr === 'string') {
    return interpolate(curr, params);
  }
  return keyPath;
}

export function localizeDiagnostic(diag: Diagnostic, locale?: string): Diagnostic {
  const code = resolveLocale(locale);
  if (code === 'en' && !diag.params) {
    return diag;
  }
  const cat = getCatalog(code);
  const variant =
    typeof diag.params?.variant === 'string'
      ? `${diag.code}:${diag.params.variant}`
      : undefined;
  const tpl =
    (variant ? cat.diagnosticVariants[variant] : undefined) ??
    cat.diagnostics[diag.code];

  if (!tpl) return diag;
  return {
    ...diag,
    title: interpolate(tpl.title, diag.params),
    message: interpolate(tpl.message, diag.params),
    suggestion: tpl.suggestion ? interpolate(tpl.suggestion, diag.params) : diag.suggestion,
  };
}

export function getClientI18nPayload(): {
  defaultLocale: string;
  locales: LocaleMeta[];
  catalogs: Record<string, TranslationCatalog>;
} {
  const catalogs: Record<string, TranslationCatalog> = {};
  for (const [code, entry] of registry.entries()) {
    catalogs[code] = entry.catalog;
  }
  return {
    defaultLocale: 'en',
    locales: getAvailableLocales(),
    catalogs,
  };
}

export type { LocaleMeta, TranslationCatalog, DeepPartial } from './types.js';
