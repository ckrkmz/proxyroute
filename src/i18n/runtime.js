"use client";

import { useSyncExternalStore } from "react";
import { DEFAULT_LOCALE, LOCALE_COOKIE, normalizeLocale } from "./config";

let translationMap = {};
let currentLocale = DEFAULT_LOCALE;
let reloadCallbacks = [];
// Bumped whenever a translation map finishes loading, so components that build
// strings at render time (tf) re-render once the dictionary is actually there.
let translationsVersion = 0;

// Read locale from cookie
function getLocaleFromCookie() {
  if (typeof document === "undefined") return DEFAULT_LOCALE;
  const cookie = document.cookie
    .split(";")
    .find((c) => c.trim().startsWith(`${LOCALE_COOKIE}=`));
  const value = cookie ? decodeURIComponent(cookie.split("=")[1]) : DEFAULT_LOCALE;
  return normalizeLocale(value);
}

// Load translation map
async function loadTranslations(locale) {
  if (locale === "en") {
    translationMap = {};
    return;
  }
  
  try {
    const response = await fetch(`/i18n/literals/${locale}.json`);
    translationMap = await response.json();
  } catch (err) {
    console.error("Failed to load translations:", err);
    translationMap = {};
  }
}

// Translate text - exported for use in components
export function translate(text) {
  if (!text || typeof text !== "string") return text;
  const trimmed = text.trim();
  if (!trimmed) return text;
  if (currentLocale === "en") return text;
  const translated = translationMap[trimmed];
  if (!translated) return text;
  // Keep the surrounding spaces: "Created " + date must not become "Oluşturuldu23.11.2026".
  return text.slice(0, text.indexOf(trimmed)) + translated + text.slice(text.indexOf(trimmed) + trimmed.length);
}

/**
 * Translate a sentence that carries values: the locale file holds the pattern
 * ("Last synced {when} · {count} providers" → "Son eşitleme {when} · {count} sağlayıcı")
 * and the values are filled in after translation. Use this instead of building
 * English strings with template literals, which the DOM pass can never match.
 */
export function tf(pattern, vars = {}) {
  const translated = translate(pattern);
  return String(translated).replace(/\{(\w+)\}/g, (match, key) => (Object.hasOwn(vars, key) ? String(vars[key]) : match));
}

/** tf for components: re-renders when translations load or the locale changes. */
export function useTf() {
  useSyncExternalStore(onLocaleChange, () => `${currentLocale}:${translationsVersion}`, () => "en:0");
  return tf;
}

// Get current locale - exported for use in components
export function getCurrentLocale() {
  return currentLocale;
}

// Register callback for locale changes
export function onLocaleChange(callback) {
  reloadCallbacks.push(callback);
  return () => {
    reloadCallbacks = reloadCallbacks.filter(cb => cb !== callback);
  };
}

// Process text node
function processTextNode(node) {
  const current = node.nodeValue;
  if (!current || !current.trim()) return;

  // Skip if parent is script, style, code, or structural elements
  const parent = node.parentElement;
  if (!parent) return;

  // Skip if parent or any ancestor has data-i18n-skip attribute
  let element = parent;
  while (element) {
    if (element.hasAttribute && element.hasAttribute('data-i18n-skip')) {
      return;
    }
    element = element.parentElement;
  }

  const tagName = parent.tagName?.toLowerCase();

  // Skip elements that don't allow text nodes
  const skipTags = [
    "script", "style", "code", "pre",
    "colgroup", "table", "thead", "tbody", "tfoot", "tr",
    "select", "datalist", "optgroup"
  ];

  if (skipTags.includes(tagName)) return;

  // React reuses text nodes and rewrites their value on re-render (a
  // characterData mutation, no childList event). When the current value is
  // neither our last translation nor the recorded original, it is fresh
  // source text — re-capture it as the new original before translating.
  const isOurTranslation = node._translated != null && current === node._translated;
  const isSameAsOriginal = current === node._originalText;
  if (!isOurTranslation && !isSameAsOriginal) {
    node._originalText = current;
  }
  if (node._originalText == null) node._originalText = current;

  // Translate from the recorded original so locale switches stay idempotent
  const translated = translate(node._originalText);
  node._translated = translated;

  // Only update if different to avoid unnecessary DOM mutations
  if (translated !== node.nodeValue) {
    node.nodeValue = translated;
  }
}

// User-facing attributes translated alongside text nodes: search placeholders,
// tooltips (title / data-tip, which the CSS tooltip reads via attr()) and
// accessible names. Same exact-match lookup as text, so values that are not in
// the locale file (model ids, emails …) are left alone.
const I18N_ATTRS = ["placeholder", "title", "aria-label", "data-tip"];

function insideSkip(element) {
  for (let el = element; el; el = el.parentElement) {
    if (el.hasAttribute && el.hasAttribute("data-i18n-skip")) return true;
  }
  return false;
}

function processAttribute(element, attr) {
  const current = element.getAttribute(attr);
  if (current == null || !current.trim()) return;
  const store = element.__i18nAttrs || (element.__i18nAttrs = {});
  const entry = store[attr] || (store[attr] = { original: current, translated: null });
  // A value that is neither ours nor the recorded original is fresh source text.
  if (current !== entry.translated && current !== entry.original) entry.original = current;
  const translated = translate(entry.original);
  entry.translated = translated;
  if (translated !== current) element.setAttribute(attr, translated);
}

function processAttributes(root) {
  if (!root || root.nodeType !== Node.ELEMENT_NODE) return;
  const selector = I18N_ATTRS.map((a) => `[${a}]`).join(",");
  const elements = root.matches?.(selector) ? [root] : [];
  root.querySelectorAll?.(selector).forEach((el) => elements.push(el));
  for (const el of elements) {
    if (insideSkip(el)) continue;
    for (const attr of I18N_ATTRS) if (el.hasAttribute(attr)) processAttribute(el, attr);
  }
}

// Process all text nodes in element
function processElement(element) {
  if (!element) return;
  processAttributes(element);
  
  const walker = document.createTreeWalker(
    element,
    NodeFilter.SHOW_TEXT,
    null,
    false
  );
  
  let node;
  const nodesToProcess = [];
  
  // Collect all nodes first to avoid live collection issues
  while ((node = walker.nextNode())) {
    nodesToProcess.push(node);
  }
  
  // Process collected nodes
  nodesToProcess.forEach(processTextNode);
}

// Initialize runtime i18n
export async function initRuntimeI18n() {
  if (typeof window === "undefined") return;
  
  currentLocale = getLocaleFromCookie();
  await loadTranslations(currentLocale);
  translationsVersion += 1;
  reloadCallbacks.forEach((callback) => callback());

  // Process existing DOM
  processElement(document.body);
  
  // Watch for new nodes AND in-place text rewrites. React reuses text nodes on
  // re-render (only nodeValue changes → a characterData mutation with no
  // childList event), so observing childList alone leaves later-updated labels
  // untranslated.
  const observer = new MutationObserver((mutations) => {
    mutations.forEach((mutation) => {
      if (mutation.type === "characterData") {
        processTextNode(mutation.target);
        return;
      }
      if (mutation.type === "attributes") {
        if (!insideSkip(mutation.target)) processAttribute(mutation.target, mutation.attributeName);
        return;
      }
      mutation.addedNodes.forEach((node) => {
        if (node.nodeType === Node.ELEMENT_NODE) {
          processElement(node);
        } else if (node.nodeType === Node.TEXT_NODE) {
          processTextNode(node);
        }
      });
    });
  });
  
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: I18N_ATTRS,
  });
}

// Reload translations when locale changes
export async function reloadTranslations() {
  currentLocale = getLocaleFromCookie();
  await loadTranslations(currentLocale);
  translationsVersion += 1;

  // Notify all registered callbacks
  reloadCallbacks.forEach(callback => callback());
  
  // Re-process entire DOM (will use stored original text)
  processElement(document.body);
}
