import { useEffect, useState } from "react";
import { InferenceSource } from "firebase/ai";
import { cloudModel, hybridModel, localModel } from "./lib/ai";
import { appCheckErrorMessage, configureDebugToken, privateAppCheckSetup, readDebugToken } from "./lib/appCheckSetup";
import Projects from "./Projects";

const models = {
  ONLY_ON_DEVICE: localModel,
  ONLY_IN_CLOUD: cloudModel,
  PREFER_ON_DEVICE: hybridModel,
};

type Mode = keyof typeof models;

const example = "Exemple fictif : dans la zone UA, la hauteur maximale des constructions est de 12 mètres.";
const instruction = "Extrais le code de zone et la hauteur maximale du passage affiché.";
const localInitializationTimeoutMs = 5 * 60 * 1000;

const availabilityLabels: Record<string, string> = {
  available: "Disponible",
  downloadable: "À télécharger",
  downloading: "Téléchargement en cours",
  unavailable: "Indisponible",
};

async function readLocalAvailability() {
  const { LanguageModel } = globalThis as typeof globalThis & {
    LanguageModel?: { availability(): Promise<string> };
  };
  if (!LanguageModel) return "Prompt API non disponible dans ce navigateur";
  try {
    const status = await LanguageModel.availability();
    return availabilityLabels[status] ?? "État inconnu";
  } catch {
    return "Impossible de vérifier la disponibilité";
  }
}

function App() {
  const [passage, setPassage] = useState(example);
  const [availability, setAvailability] = useState("Vérification…");
  const [mode, setMode] = useState<Mode | null>(null);
  const [result, setResult] = useState("");
  const [source, setSource] = useState<InferenceSource>();
  const [duration, setDuration] = useState<number>();
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState<number>();
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void readLocalAvailability().then((status) => {
      if (active) setAvailability(status);
    });
    return () => { active = false; };
  }, []);

  async function testInference(requestedMode: Mode) {
    setMode(requestedMode);
    setLoading(true);
    setResult("");
    setError("");
    setSource(undefined);
    setDuration(undefined);
    setProgress(undefined);

    const start = performance.now();
    const model = models[requestedMode];

    try {
      if (requestedMode === "ONLY_ON_DEVICE") {
        let waitingForModel = true;
        let timeoutId: number | undefined;
        try {
          const initialization = model.initializeDeviceModel((value) => {
            if (waitingForModel) setProgress(Math.round(value * 100));
          });
          const timeout = new Promise<never>((_, reject) => {
            timeoutId = window.setTimeout(() => {
              reject(new Error("Chrome n’a pas préparé Gemini Nano en 5 minutes. Le téléchargement peut continuer en arrière-plan. Réessaie quand le modèle est disponible."));
            }, localInitializationTimeoutMs);
          });
          await Promise.race([initialization, timeout]);
        } finally {
          waitingForModel = false;
          window.clearTimeout(timeoutId);
        }
      } else if (requestedMode === "PREFER_ON_DEVICE") {
        // Let Firebase select the cloud when the device model is still downloading.
        void model.initializeDeviceModel().catch(() => {});
      }

      const { response } = await model.generateContent(
        `Analyse le passage ci-dessous, même s’il s’agit d’un exemple fictif. ` +
        `Réponds en français sur deux lignes : « Code de zone » et « Hauteur maximale ». ` +
        `Si une information est absente, indique « non précisé ».\n\n` +
        `Passage à analyser :\n${passage.trim()}`,
      );
      setSource(response.inferenceSource);
      setResult(response.text());
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(
        appCheckErrorMessage(err) ?? (requestedMode === "ONLY_ON_DEVICE" ? `Inférence locale impossible. ${message}` : message),
      );
    } finally {
      setDuration(Math.round(performance.now() - start));
      setLoading(false);
      if (requestedMode !== "ONLY_IN_CLOUD") void readLocalAvailability().then(setAvailability);
    }
  }

  const fallback = mode === "PREFER_ON_DEVICE" && source === InferenceSource.IN_CLOUD;

  return (
    <Projects availability={availability} laboratory={
      <div className="lab-grid">
      <section className="panel lab-input" aria-labelledby="lab-input-heading">
      <h2 id="lab-input-heading">Tester une inférence</h2>
      <p className="status-pill">Gemini Nano · {availability}</p>
      <p><label htmlFor="passage">Passage à analyser</label></p>
      <textarea id="passage" rows={4} maxLength={1000} value={passage} disabled={loading}
        onChange={(event) => setPassage(event.target.value)} />
      <p>{instruction}</p>
      <p>En mode Cloud ou hybride, le passage peut être envoyé à Gemini.</p>
      {privateAppCheckSetup && <details>
        <summary>Configurer App Check pour le test local</summary>
        <form onSubmit={(event) => {
          event.preventDefault();
          const token = String(new FormData(event.currentTarget).get("debug-token") ?? "").trim();
          if (!token) return;
          try { configureDebugToken(token); } catch { setError("Impossible d’enregistrer le jeton dans cette session du navigateur."); }
        }}>
          <p>Colle un jeton de débogage enregistré dans Firebase App Check. Il est conservé dans cet onglet.</p>
          <label htmlFor="debug-token">Jeton App Check </label>
          <input id="debug-token" name="debug-token" type="password" autoComplete="off" required />
          <button type="submit">Appliquer et recharger</button>
          {readDebugToken() && <button type="button" onClick={() => {
            try { configureDebugToken(""); } catch { setError("Impossible de retirer le jeton de cette session."); }
          }}>Retirer le jeton</button>}
        </form>
      </details>}

      <div className="button-row">
      <button className="button-primary" disabled={loading || !passage.trim()} onClick={() => void testInference("ONLY_ON_DEVICE")}>
        Tester IA locale
      </button>
      <button disabled={loading || !passage.trim()} onClick={() => void testInference("ONLY_IN_CLOUD")}>
        Tester IA Cloud
      </button>
      <button disabled={loading || !passage.trim()} onClick={() => void testInference("PREFER_ON_DEVICE")}>
        Tester IA hybride
      </button>
      </div>
      </section>

      <section className="panel lab-results" aria-live="polite">
        <h2>Diagnostic d’inférence</h2>
        <p>Mode demandé : {mode ?? "—"}</p>
        <p>État : {loading ? "En cours" : error ? "Échec" : mode ? "Terminé" : "Prêt"}</p>
        {loading && progress !== undefined && <p>Téléchargement du modèle local : {progress} %</p>}
        <p>Source réelle : {source?.toUpperCase() ?? (mode && !loading && !error ? "Non disponible" : "—")}</p>
        <p>Durée : {duration === undefined ? "—" : `${duration} ms`}</p>
        {fallback && <p>Basculement vers le Cloud utilisé.</p>}
        {error && <p role="alert">{error}</p>}
        {result && (
          <>
            <h3>Résultat</h3>
            <pre style={{ whiteSpace: "pre-wrap" }}>{result}</pre>
          </>
        )}
      </section>
      </div>
    } />
  );
}

export default App;
