const tokenKey = "urbandoc.appCheckDebugToken";
const onLocalHost = ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
export const privateAppCheckSetup = onLocalHost && (import.meta.env.DEV || import.meta.env.MODE === "local-test");

export function readDebugToken() {
  if (!privateAppCheckSetup) return;
  try { return sessionStorage.getItem(tokenKey)?.trim() || undefined; } catch { return undefined; }
}

export function configureDebugToken(token: string) {
  if (!privateAppCheckSetup) return;
  if (token.trim()) sessionStorage.setItem(tokenKey, token.trim());
  else sessionStorage.removeItem(tokenKey);
  window.location.reload();
}

export function appCheckErrorMessage(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (!/app\s*check|recaptcha-error/i.test(message)) return;
  if (privateAppCheckSetup) {
    return "Gemini Cloud requiert un jeton App Check valide. Dans Laboratoire IA, renseigne le jeton enregistré pour cette application Firebase, puis réessaie.";
  }
  return onLocalHost
    ? "Firebase App Check n’a pas validé Gemini Cloud sur cette adresse locale. Pour ce test, utilise la version privée Windows et configure App Check dans Laboratoire IA."
    : "Firebase App Check n’a pas validé Gemini Cloud. Vérifie la configuration reCAPTCHA du domaine de l’application.";
}
