// ============================================================================
// Lightweight i18n for the site.
//
// Design:
//  - UI copy lives in locales/<locale>.json (never in the database).
//  - Supported locales: en (default), zh-CN, fr, fon (Fon / Benin).
//  - Locale is resolved per request: URL prefix > ?lang= > cookie > default.
//  - URL prefixes: en = "/", zh-CN = "/zh", fr = "/fr", fon = "/fon".
//    Every non-default locale has its own canonical prefix; ?lang= switches
//    persist in a cookie and redirect to that canonical URL.
// ============================================================================
const fs = require('fs');
const path = require('path');

const DEFAULT_LOCALE = 'en';
const SUPPORTED_LOCALES = ['en', 'zh-CN', 'fr', 'fon'];
const COOKIE_NAME = 'lang';
const COOKIE_MAX_AGE = 365 * 24 * 60 * 60 * 1000;

// Non-default locales and their clean URL prefixes.
const PREFIXES = {
  'zh-CN': '/zh',
  'fr': '/fr',
  'fon': '/fon'
};
// Backwards-compatible alias used by older templates.
const PREFIX = PREFIXES['zh-CN'];

const HTML_LANGS = {
  'en': 'en',
  'zh-CN': 'zh-CN',
  'fr': 'fr',
  'fon': 'fon'
};

const dictionaries = {};

function loadDictionary(locale) {
  if (dictionaries[locale]) return dictionaries[locale];
  const file = path.join(__dirname, '..', 'locales', `${locale}.json`);
  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    console.error(`[i18n] Unable to load locale "${locale}":`, error.message);
  }
  dictionaries[locale] = data;
  return data;
}

// Accepts "zh", "zh-cn", "fr-FR", "fon", "ben", "bj", "en-US" ...
function normalizeLocale(value) {
  if (!value) return null;
  const raw = String(value).trim().toLowerCase().replace(/_/g, '-');
  if (!raw) return null;
  if (raw === 'zh' || raw.startsWith('zh-')) return 'zh-CN';
  if (raw === 'en' || raw.startsWith('en-')) return 'en';
  if (raw === 'fr' || raw.startsWith('fr-')) return 'fr';
  // Fon is the main local language of Benin; accept common Benin aliases.
  if (raw === 'fon' || raw.startsWith('fon-') || raw === 'ben' || raw === 'bj' || raw === 'fongbe') return 'fon';
  return null;
}

function lookup(dictionary, key) {
  return String(key)
    .split('.')
    .reduce((node, part) => (node && typeof node === 'object' ? node[part] : undefined), dictionary);
}

// Translate a dotted key. Falls back to English, then to the key itself.
function t(locale, key, vars) {
  const dict = loadDictionary(locale);
  let value = lookup(dict, key);
  if (value === undefined || value === null) value = lookup(loadDictionary(DEFAULT_LOCALE), key);
  if (value === undefined || value === null) return String(key);
  let text = String(value);
  if (vars && typeof vars === 'object') {
    text = text.replace(/\{(\w+)\}/g, (match, name) => (vars[name] !== undefined ? String(vars[name]) : match));
  }
  return text;
}

function htmlLang(locale) {
  return HTML_LANGS[locale] || 'en';
}

function flattenDictionary(dictionary, prefix, out) {
  Object.keys(dictionary).forEach(key => {
    const value = dictionary[key];
    const full = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object') flattenDictionary(value, full, out);
    else out[full] = value;
  });
  return out;
}

// Flat "dotted.key" -> text map for the browser. English fills any gap.
function flatten(locale) {
  const english = flattenDictionary(loadDictionary(DEFAULT_LOCALE), '', {});
  if (locale === DEFAULT_LOCALE) return english;
  return { ...english, ...flattenDictionary(loadDictionary(locale), '', {}) };
}

function isZh(locale) {
  return locale === 'zh-CN';
}

function localizeField(locale, localizedValue, fallbackValue) {
  if (isZh(locale) && typeof localizedValue === 'string' && localizedValue.trim() !== '') {
    return localizedValue;
  }
  return fallbackValue === undefined || fallbackValue === null ? '' : fallbackValue;
}

function localizeSettings(settings, locale) {
  if (!settings || !isZh(locale)) return settings || {};
  const localized = { ...settings };
  Object.keys(settings).forEach(key => {
    if (!key.endsWith('_zh')) return;
    const baseKey = key.slice(0, -3);
    const value = settings[key];
    if (typeof value === 'string' && value.trim() !== '') localized[baseKey] = value;
  });
  return localized;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Strip any known locale prefix so the same pathname can be re-prefixed.
function stripLocalePrefix(pathname) {
  let clean = String(pathname || '/');
  Object.values(PREFIXES).forEach(prefix => {
    clean = clean.replace(new RegExp('^' + escapeRegExp(prefix) + '(?=/|$)'), '');
  });
  if (!clean.startsWith('/')) clean = '/' + clean;
  return clean || '/';
}

// Canonical path for a locale. English has no prefix.
function pathForLocale(locale, pathname) {
  const clean = stripLocalePrefix(pathname);
  if (locale === DEFAULT_LOCALE || !PREFIXES[locale]) return clean;
  return clean === '/' ? PREFIXES[locale] : PREFIXES[locale] + clean;
}

// Returns { locale, prefix } when pathname starts with a supported prefix.
function matchLocalePrefix(pathname) {
  const clean = String(pathname || '/');
  for (const [locale, prefix] of Object.entries(PREFIXES)) {
    if (clean === prefix || clean.startsWith(prefix + '/')) return { locale, prefix };
  }
  return null;
}

function getBaseUrl(req) {
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL.replace(/\/$/, '');
  if (process.env.NODE_ENV === 'production') return 'https://word0001.com';
  return `${req.protocol}://${req.get('host')}`;
}

function readCookie(req, name) {
  if (req.cookies && req.cookies[name] !== undefined) return req.cookies[name];
  const header = req.headers && req.headers.cookie;
  if (!header) return undefined;
  for (const part of String(header).split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      return part.slice(index + 1).trim();
    }
  }
  return undefined;
}

// Only an explicit choice (cookie) changes the default; never sniff headers.
function detectFromRequest(req) {
  const cookieLocale = normalizeLocale(readCookie(req, COOKIE_NAME));
  if (cookieLocale) return cookieLocale;
  return DEFAULT_LOCALE;
}

function setLocaleCookie(res, locale) {
  res.cookie(COOKIE_NAME, locale, {
    maxAge: COOKIE_MAX_AGE,
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production'
  });
}

// Express middleware: normalises locale prefixes, persists ?lang= switches and
// exposes req.locale / req.t to every route.
function middleware(req, res, next) {
  // 1) Explicit ?lang=xx wins, is saved, then redirects to the clean URL.
  const explicit = normalizeLocale(req.query && req.query.lang);
  if (explicit) {
    setLocaleCookie(res, explicit);
    const parsed = new URL(req.originalUrl, 'http://internal.local');
    parsed.searchParams.delete('lang');
    const target = pathForLocale(explicit, parsed.pathname) + parsed.search;
    return res.redirect(302, target || '/');
  }

  // 2) A returning visitor with a non-default preference gets the canonical
  //    prefixed homepage. Deep links stay on the URL the visitor requested.
  const prefixMatch = matchLocalePrefix(req.path);
  if (!prefixMatch && req.method === 'GET') {
    const barePath = req.path === '/' || req.path === '';
    const preferred = normalizeLocale(readCookie(req, COOKIE_NAME));
    if (barePath && preferred && PREFIXES[preferred]) {
      return res.redirect(302, PREFIXES[preferred]);
    }
  }

  // 3) A prefix wins for this request and remembers the choice, so follow-up
  //    form posts (which target unprefixed routes) render in the same locale.
  if (prefixMatch) {
    req.locale = prefixMatch.locale;
    req.localePrefix = prefixMatch.prefix;
    if (normalizeLocale(readCookie(req, COOKIE_NAME)) !== prefixMatch.locale) {
      setLocaleCookie(res, prefixMatch.locale);
    }
    const stripped = req.url.replace(
      new RegExp('^' + escapeRegExp(prefixMatch.prefix) + '(?=/|$)'), ''
    );
    req.url = stripped === '' || stripped === '/' ? '/' : stripped;
    if (!req.url.startsWith('/')) req.url = '/' + req.url;
  } else {
    req.locale = detectFromRequest(req);
    req.localePrefix = '';
  }

  req.t = (key, vars) => t(req.locale, key, vars);
  res.locals.locale = req.locale;
  res.locals.t = req.t;
  next();
}

// Labels shown in the language switcher (each in its own language).
const LANG_LABELS = {
  'en': 'English',
  'zh-CN': '简体中文',
  'fr': 'Français',
  'fon': 'Fon (Bénin)'
};

function localeLinks(baseUrl, currentPath, activeLocale) {
  return SUPPORTED_LOCALES.map(locale => ({
    locale,
    label: LANG_LABELS[locale] || locale,
    url: baseUrl + pathForLocale(locale, currentPath),
    active: locale === activeLocale
  }));
}

module.exports = {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  COOKIE_NAME,
  COOKIE_MAX_AGE,
  PREFIX,
  PREFIXES,
  LANG_LABELS,
  middleware,
  t,
  normalizeLocale,
  htmlLang,
  flatten,
  isZh,
  localizeField,
  localizeSettings,
  pathForLocale,
  matchLocalePrefix,
  localeLinks,
  getBaseUrl,
  readCookie
};
