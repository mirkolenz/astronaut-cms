import type { SessionError, SignInError } from "@/shared/auth";

// The sign-in page has no access to the editor's translations or site configuration.
const en = {
  signIn: "Sign in",
  open: "Open editor",
  retry: "Try again",
  privacy: "Privacy notice",
  legal: "Legal notice",
  local: "You are editing local files. No account is required.",
  welcome: "Welcome! Sign in to start editing.",
  notice:
    "We use your account to check that you can edit this site. Signing in sets two cookies: one protects the sign-in for up to ten minutes, the other keeps you signed in.",
  errors: {
    expired: "The sign-in link expired. Try again.",
    denied: "Sign-in was cancelled.",
    access: "Ask the site owner for permission to edit this site.",
    failed: "Sign-in failed. Try again or contact the site owner.",
    remote: "Local files can only be edited on localhost.",
    misconfigured: "Sign-in is unavailable. Contact the site owner.",
    revoked: "You no longer have permission to edit this site.",
    load: "The CMS could not load. Try again or contact the site owner.",
  } satisfies Record<SignInError | SessionError | "load", string>,
};

const de: typeof en = {
  signIn: "Anmelden",
  open: "Editor öffnen",
  retry: "Erneut versuchen",
  privacy: "Datenschutz",
  legal: "Impressum",
  local: "Sie bearbeiten lokale Dateien. Dafür ist kein Konto erforderlich.",
  welcome: "Willkommen! Melden Sie sich an, um loszulegen.",
  notice:
    "Mit Ihrem Konto prüfen wir, ob Sie diese Website bearbeiten dürfen. Beim Anmelden werden zwei Cookies gesetzt: Eines schützt die Anmeldung für bis zu zehn Minuten, das andere hält Sie angemeldet.",
  errors: {
    expired: "Der Anmeldelink ist abgelaufen. Bitte erneut versuchen.",
    denied: "Die Anmeldung wurde abgebrochen.",
    access: "Bitten Sie den Betreiber um Bearbeitungsrechte.",
    failed:
      "Die Anmeldung ist fehlgeschlagen. Bitte erneut versuchen oder den Betreiber kontaktieren.",
    remote: "Lokale Dateien lassen sich nur über localhost bearbeiten.",
    misconfigured: "Die Anmeldung ist nicht verfügbar. Bitte kontaktieren Sie den Betreiber.",
    revoked: "Sie dürfen diese Website nicht mehr bearbeiten.",
    load: "Das CMS konnte nicht geladen werden. Bitte erneut versuchen oder den Betreiber kontaktieren.",
  },
};

export const signInText = { en, de };
