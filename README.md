# UrbanDoc AI

UrbanDoc AI is a Chrome workspace for examining planning regulations and zoning data. Create a project, import PDFs and GeoJSON together, ask questions with page-level citations, explore a zoning layer, and save a sourced note. Projects are stored in the browser and can be exported and restored as an archive.

## Run in Chrome

1. Install a Node.js version supported by the Vite dependency in this project and run `npm ci`.
2. Copy `.env.example` to `.env.local`. Fill in the Web app configuration from your Firebase project and its reCAPTCHA Enterprise site key. Enable Firebase AI Logic with the Gemini Developer API backend and register the Web app with Firebase App Check.
3. Run `npm run dev` and open the displayed localhost URL in Chrome.
4. For Cloud requests on localhost, create an App Check debug token for that Firebase Web app. In **Laboratoire IA → Configurer App Check pour le test local**, enter the registered token and apply it. The token is scoped to the browser tab session. Keep `.env.local` and debug credentials out of the repository.
5. Run `npm run build` to produce the static site in `dist/`. For deployment, register the deployed domain for the production App Check provider. The normal production build disables the local debug-token configuration.

Firebase setup references: [AI Logic](https://firebase.google.com/docs/ai-logic/get-started?api=web), [App Check for Web](https://firebase.google.com/docs/app-check/web/recaptcha-enterprise-provider), and [local debug provider](https://firebase.google.com/docs/app-check/web/debug-provider).

## Firebase AI Logic in the application

- `src/lib/ai.ts` initializes Firebase AI Logic and creates local-only, Cloud-only, and hybrid generative models.
- The lab sends the same short extraction task in each mode and displays the actual inference source. Hybrid requests prefer the on-device model and can fall back to Cloud when it is unavailable.
- Project document analysis and web research use Cloud inference. The user controls Cloud access per project. Resource storage and map operations run in the browser.

## Reproduce the demonstration

1. Create a project named Vitré and import the regulation PDF and the zoning GeoJSON in **Ressources**. [Official planning documents](https://www.geoportail-urbanisme.gouv.fr/document/by-id/b96b8626a70c9bd6f8ef92fe054e1ba2) · [IGN GeoJSON](https://apicarto.ign.fr/api/gpu/zone-urba?partition=DU_35360&limit=1000)
2. Enable Cloud for that project, open a discussion, and ask for the general height limit in zone UEB. Open the supporting citation and compare it with PDF page 28.
3. Ask UrbanDoc to display the zone on the map and create a note with the citations. Open the saved note in the project overview.
4. In the lab, run the sample passage with the local and hybrid controls and verify the actual source. To demonstrate Cloud fallback, run hybrid mode on a Chrome profile or device where the local model is unavailable and Cloud access is configured.

## Checks

Run `npm run lint` and `npm run build`.
