import { getGenerativeModel, InferenceMode, Schema, type FunctionDeclaration, type FunctionResponsePart } from "firebase/ai";
import { ai } from "./ai";
import type { ConversationTurn, DocumentCitation, ProjectDocument } from "./documentAnalysis";
import { resourceLocation } from "./resources";
import type { ZoneSelection, ZoningInventory } from "../ZoningMap";
import { urbanDocSystemPrompt } from "./assistantPrompt";
import { withCloudQuotaRetry } from "./cloudQuota";

const toolDeclarations: FunctionDeclaration[] = [
  { name: "list_project_resources", description: "Liste les fichiers et la couche active du projet. À utiliser pour un inventaire." },
  { name: "search_documents", description: "Recherche les passages des documents du projet. Reformule query en requête autonome avec les entités et la zone pertinentes. Pour une comparaison, fais deux recherches si nécessaire.",
    parameters: Schema.object({ properties: { query: Schema.string() } }) },
  { name: "get_document_page", description: "Lit une page PDF ou une section de texte d’un fichier du projet. Utilise son identifiant exact de l’inventaire.",
    parameters: Schema.object({ properties: { documentId: Schema.string(), page: Schema.integer() } }) },
  { name: "get_zone_information", description: "Consulte les codes et les quantités de polygones et d’objets ponctuels de la couche GeoJSON active. Pour des prescriptions, utilise search_documents.",
    parameters: Schema.object({ properties: { code: Schema.string() }, optionalProperties: ["code"] }) },
  { name: "display_zone_map", description: "Prépare une carte réelle filtrée sur un code de la couche active, uniquement si l’utilisateur demande une carte.",
    parameters: Schema.object({ properties: { code: Schema.string() }, optionalProperties: ["code"] }) },
];

export type ConversationProject = { name: string; territory?: string; description?: string };

type ConversationContext = {
  project: ConversationProject;
  profile?: Record<string, unknown>;
  documents: ProjectDocument[];
  activeDocument?: ProjectDocument;
  selectedZone?: ZoneSelection;
  inventory?: ZoningInventory;
  inventories?: ZoningInventory[];
  history: (ConversationTurn & { sources?: DocumentCitation[]; contextZone?: ZoneSelection; mapCode?: string })[];
  search: (query: string) => DocumentCitation[];
};

export async function converse(
  question: string,
  context: ConversationContext,
  onDraft: (text: string) => void,
  onQuotaWait?: (seconds: number) => void,
) {
  const { documents, inventory, search } = context;
  const resources = documents.map(({ id, name, pages }) => ({ id, name, units: pages.length }));
  const layer = inventory && { filename: inventory.filename, polygons: inventory.polygonCount, pointObjects: inventory.pointCount, zoneCount: inventory.codes.length };
  const citations: DocumentCitation[] = [];
  let map: { layerId: string; code?: string } | undefined;
  let zoneSource: string | undefined;

  function evidence(passage: Omit<DocumentCitation, "id">) {
    const previous = citations.find((item) => item.documentId === passage.documentId && item.page === passage.page && item.text === passage.text);
    const citation = previous ?? { ...passage, id: `S${citations.length + 1}` };
    if (!previous) citations.push(citation);
    return { id: citation.id, documentId: citation.documentId, filename: citation.filename,
      location: `${resourceLocation(citation.filename)} ${citation.page}`, text: citation.text };
  }

  function execute(name: string, parameters: object): object {
    const args = parameters as Record<string, unknown>;
    switch (name) {
      case "list_project_resources":
        return { documents: resources, activeLayer: layer, layers: context.inventories?.map(({ filename, polygonCount, pointCount }) =>
          ({ filename, polygons: polygonCount, pointObjects: pointCount })) };
      case "search_documents":
        return typeof args.query === "string" && args.query.trim()
          ? { passages: search(args.query.slice(0, 600)).slice(0, 5).map(evidence) }
          : { error: "Requête de recherche vide." };
      case "get_document_page": {
        const document = documents.find(({ id }) => id === args.documentId);
        const page = document?.pages.find(({ number }) => number === args.page);
        if (!document || !page?.text.trim()) return { error: "Document ou page lisible introuvable dans le projet." };
        return { passage: evidence({ documentId: document.id, filename: document.name, page: page.number, text: page.text.slice(0, 3500) }) };
      }
      case "get_zone_information":
      case "display_zone_map": {
        if (!inventory) return { error: "Aucune couche GeoJSON active." };
        const code = typeof args.code === "string" ? args.code.trim().toUpperCase() : "";
        if (code && !inventory.codes.includes(code)) return { error: "Ce code ne figure pas dans la couche active." };
        if (name === "display_zone_map") map = { layerId: inventory.layerId, code: code || undefined };
        zoneSource = inventory.filename;
        return { ...layer, code: code || undefined, count: code ? inventory.counts[code] : inventory.polygonCount + inventory.pointCount,
          codes: code ? undefined : inventory.codes, mapReady: name === "display_zone_map" };
      }
      default:
        return { error: "Outil indisponible." };
    }
  }

  const model = getGenerativeModel(ai, {
    mode: InferenceMode.ONLY_IN_CLOUD,
    systemInstruction: urbanDocSystemPrompt,
    tools: [{ functionDeclarations: toolDeclarations }],
  });
  const chat = model.startChat();
  let message: string | FunctionResponsePart[] = JSON.stringify({
    question, project: context.project, assistantPreferences: context.profile, resourceCount: resources.length,
    resourceInventory: resources.slice(0, 50), inventoryTruncated: resources.length > 50,
    activeDocument: context.activeDocument && { id: context.activeDocument.id, name: context.activeDocument.name },
    selectedZone: context.selectedZone?.code, activeLayer: layer,
    history: context.history.slice(-8).map(({ question, text, sources, contextZone, mapCode }) => ({
      question: question.slice(0, 600), text: text.slice(0, 900), zone: mapCode ?? contextZone?.code,
      citedPages: sources?.slice(0, 5).map(({ documentId, filename, page }) => ({ documentId, filename, page })),
    })),
  });
  for (let round = 0; round < 4; round++) {
    let draft = "";
    const stream = await withCloudQuotaRetry(() => chat.sendMessageStream(message), onQuotaWait);
    for await (const chunk of stream.stream) {
      const text = chunk.functionCalls()?.length ? "" : chunk.text();
      if (text) {
        draft += text;
        onDraft(draft);
      }
    }
    const response = await stream.response;
    const calls = response.functionCalls();
    if (calls?.length) {
      onDraft("");
      if (calls.length > 5) throw new Error("La demande nécessite trop de recherches simultanées. Précise le périmètre.");
      message = calls.map(({ name, args, id }) => ({
        type: "functionResponse", functionResponse: { name, id, response: execute(name, args) },
      }));
      continue;
    }
    const text = response.text().trim();
    if (!text) throw new Error("Gemini n’a pas renvoyé de réponse.");
    const ids = new Set([...text.matchAll(/\[((?:S\d+)(?:\s*,\s*S\d+)*)\]/g)]
      .flatMap((match) => match[1].split(/\s*,\s*/)));
    if ([...ids].some((id) => !citations.some((citation) => citation.id === id))) {
      throw new Error("Une référence de la réponse ne correspond à aucun passage consulté.");
    }
    if (citations.length && !ids.size) {
      throw new Error("Gemini a consulté des passages sans citer les sources de sa réponse.");
    }
    const specificRule = /\b(?:zone|secteur)\s+[a-z][a-z0-9-]{0,5}\b/i.test(question) &&
      /hauteur|stationnement|obligation|interdit|autorise|implantation|retrait/i.test(question.normalize("NFD").replace(/\p{M}/gu, ""));
    if (specificRule && !ids.size && /\d+\s*(?:m(?:etres?)?\b|places?\b|%)/i.test(text)) {
      throw new Error("Aucun passage cité ne permet de confirmer cette valeur réglementaire.");
    }
    return { text, sources: citations.filter(({ id }) => ids.has(id)), layer: zoneSource, inferenceSource: response.inferenceSource,
      view: map ? "map" as const : undefined, mapCode: map?.code, mapLayerId: map?.layerId };
  }
  throw new Error("La demande nécessite trop d’étapes. Précise le document, la zone ou le sujet.");
}
