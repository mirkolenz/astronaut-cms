import "@/client/i18n/types";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { config } from "@/client/lib/config";
import en from "@/client/i18n/locales/en";
import de from "@/client/i18n/locales/de";

const resources = {
  en: { translation: en },
  de: { translation: de },
};

export const uiLocales = Object.keys(resources);

const STORAGE_KEY = "astronaut-cms:ui-locale";

// Storage is blocked in some browser settings, where the choice is simply not remembered.
function storedLocale(): string | null {
  try {
    return sessionStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

const stored = storedLocale();

/** Switches the admin UI language and remembers the choice for the tab, since keeping it longer takes consent. */
export function setUiLocale(locale: string): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, locale);
  } catch {
    // Not remembered, the language still changes.
  }

  void i18n.changeLanguage(locale);
}

i18n.on("languageChanged", (lng) => {
  document.documentElement.lang = lng;
});

void i18n.use(initReactI18next).init({
  resources,
  // The configured `locale` is the default, a language picked in the header wins from then on.
  lng: stored && uiLocales.includes(stored) ? stored : config.locale,
  fallbackLng: "en",
  interpolation: { escapeValue: false },
});

export default i18n;
