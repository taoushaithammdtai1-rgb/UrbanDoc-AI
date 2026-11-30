import { Schema, type InferenceSource } from "firebase/ai";
import { cloudModel } from "./ai";
import type { PdfPage } from "./pdf";
import { resourceLocation } from "./resources";
import { urbanDocSystemPrompt } from "./assistantPrompt";
import { withCloudQuotaRetry } from "./cloudQuota";

export type ProjectDocument = { id: string; name: string; pages: PdfPage[]; original?: File };
export type DocumentCitation = { id: string; documentId: string; filename: string; page: number; text: string };
export type ConversationTurn = { question: string; text: string };

function resourceWords(text: string) {
  return text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").match(/[\p{L}\p{N}]+/gu) ?? [];
}

export function namedDocuments(question: string, documents: ProjectDocument[]) {
  const query = new Set(resourceWords(question));
  const generic = new Set(["annexe", "amenagement", "document", "dossier", "rapport", "reglement", "version"]);
  const keywords = documents.map((document) => new Set(resourceWords(document.name)
    .filter((word) => word.length >= 4 && !generic.has(word))));
  return documents.filter((_, index) => [...keywords[index]].some((word) =>
    query.has(word) && keywords.every((other, otherIndex) => index === otherIndex || !other.has(word))));
}

async function request(instruction: string, data: unknown, sourceIds?: string[], onQuotaWait?: (seconds: number) => void,
  signal?: AbortSignal) {
  const responseSchema = sourceIds && Schema.object({
    properties: {
      answer: Schema.string(),
      sources: Schema.array({ items: Schema.enumString({ enum: sourceIds }) }),
    },
  });
  const { response } = await withCloudQuotaRetry(async () => {
    signal?.throwIfAborted();
    return cloudModel.generateContent({
      systemInstruction: instruction,
      generationConfig: responseSchema ? { responseMimeType: "application/json", responseSchema } : undefined,
      contents: [{ role: "user", parts: [{ type: "text", text: JSON.stringify(data) }] }],
    });
  }, onQuotaWait, signal);
  signal?.throwIfAborted();
  return response;
}

type GroundedSource = { id: string; filename: string; page: number; text: string; article?: string };

export async function groundedAnswer<T extends GroundedSource>(
  instruction: string,
  context: Record<string, unknown>,
  passages: T[],
  requiredCoverage?: (citations: T[]) => boolean,
  onQuotaWait?: (seconds: number) => void,
  signal?: AbortSignal,
): Promise<{ text: string; sources: T[]; inferenceSource?: InferenceSource } | undefined> {
  const data = { ...context, sources: passages.map(({ id, filename, page, text, article }) => ({
    id, filename, location: `${resourceLocation(filename)} ${page}`, text, article,
  })) };
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await request(
      `${urbanDocSystemPrompt}\n\n${instruction} Distingue la date imprimée sur une couverture de la date d’approbation ou d’homologation, qui doit être explicitement attestée. Renvoie answer et sources, une liste des identifiants exacts des sources justificatives. Relie les affirmations aux passages avec les identifiants entre crochets, par exemple [S1]. Reprends ces identifiants dans sources. Si les données sont insuffisantes, renvoie une liste sources vide.`,
      attempt ? { ...data, correction: "La réponse précédente avait une citation invalide ou omettait un document demandé. Reprends uniquement des identifiants exacts fournis dans sources et respecte le périmètre demandé." } : data,
      passages.map(({ id }) => id),
      onQuotaWait,
      signal,
    );
  const result: unknown = JSON.parse(response.text());
  if (!result || typeof result !== "object" || !("answer" in result) ||
      typeof result.answer !== "string" || !result.answer.trim() ||
      !("sources" in result) || !Array.isArray(result.sources)) {
    throw new Error("Réponse documentaire illisible.");
  }
  const inlineIds = [...result.answer.matchAll(/\[((?:[PS]\d+)(?:\s*,\s*[PS]\d+)*)\]/g)]
    .flatMap((match) => match[1].split(/\s*,\s*/));
  const ids = [...new Set<unknown>([...result.sources, ...inlineIds])];
  const citations = passages.filter((passage) => ids.includes(passage.id));
    const invalid = ids.some((id) => !citations.some((citation) => citation.id === id));
    if (!invalid && (!requiredCoverage || requiredCoverage(citations))) {
      return citations.length ? { text: result.answer, sources: citations, inferenceSource: response.inferenceSource } : undefined;
    }
  }
  throw new Error(requiredCoverage
    ? "Impossible de vérifier un résultat pour tous les documents du projet. La portée de l’ensemble reste indéterminée."
    : "Gemini a renvoyé une citation hors des passages transmis, y compris après une nouvelle tentative.");
}

export function describeDocumentScope(question: string, documents: ProjectDocument[], profile?: Record<string, unknown>) {
  const passages: DocumentCitation[] = [];
  const readable = new Set<string>();
  for (const document of documents) {
    const pages = document.pages.filter((page) => page.text.trim()).slice(0, 4);
    if (pages.length) readable.add(document.id);
    for (const page of pages) {
      passages.push({
        id: `S${passages.length + 1}`, documentId: document.id, filename: document.name,
        page: page.number, text: page.text.slice(0, 1600),
      });
    }
  }
  if (!passages.length) return;
  return groundedAnswer(
    "Examine le périmètre des documents un par un. Donne une ligne par document, même lorsque son périmètre reste indéterminé. Distingue commune, territoire plus large, règlement national et guide général. Le nom du projet et le fichier seul ne prouvent pas un territoire. N’attribue pas tous les documents à une commune citée dans un seul document. Pour chaque document lisible, cite au moins un extrait ayant servi à ton examen et indique explicitement quand les premières pages ne permettent pas de conclure.",
    { question, profile, documents: documents.map(({ id, name }) => ({ filename: name, readable: readable.has(id) })) },
    passages,
    (citations) => new Set(citations.map(({ documentId }) => documentId)).size === readable.size,
  );
}

const summaryBatchSize = 35_000;

function summaryBatches(documents: ProjectDocument[]) {
  const batches: DocumentCitation[][] = [];
  let current: DocumentCitation[] = [];
  let size = 0;
  let nextId = 1;
  for (const document of documents) {
    for (const page of document.pages) {
      const text = page.text.replace(/\s+/g, " ").trim();
      for (let offset = 0; offset < text.length; offset += summaryBatchSize) {
        const excerpt = text.slice(offset, offset + summaryBatchSize);
        if (size + excerpt.length > summaryBatchSize) {
          batches.push(current);
          current = [];
          size = 0;
        }
        current.push({
          id: `P${nextId++}`, documentId: document.id, filename: document.name, page: page.number, text: excerpt,
        });
        size += excerpt.length;
      }
    }
  }
  if (current.length) batches.push(current);
  return batches;
}

export async function summarizeDocuments(question: string, documents: ProjectDocument[], progress: (text: string) => void,
  profile?: Record<string, unknown>, signal?: AbortSignal) {
  const batches = summaryBatches(documents);
  if (!batches.length) return;
  const summaries: { text: string; sources: DocumentCitation[]; inferenceSource?: InferenceSource }[] = [];
  for (const [index, batch] of batches.entries()) {
    signal?.throwIfAborted();
    progress(`Synthèse du document · lot ${index + 1} sur ${batches.length}`);
    const summary = await groundedAnswer(
      "Résume les faits et les points utiles à la demande pour ce lot de pages. Distingue les documents et conserve les valeurs, limites et réserves utiles.",
      { question, profile },
      batch,
      undefined,
      (seconds) => progress(`Quota Cloud · reprise du lot ${index + 1} sur ${batches.length} dans ${seconds} s…`),
      signal,
    );
    if (summary) summaries.push(summary);
  }
  if (!summaries.length) return;
  if (summaries.length === 1) {
    const [summary] = summaries;
    return batches.length === 1 ? summary : {
      ...summary, text: `${summary.text}\n\nSynthèse partielle : 1 lot sur ${batches.length} a fourni des références exploitables.`,
    };
  }
  progress("Assemblage de la synthèse…");
  const citations = summaries.flatMap(({ sources }) => sources);
  // The final request uses the summaries already grounded in excerpts, with their original source IDs.
  const result = await groundedAnswer(
    "Assemble les synthèses intermédiaires en une réponse cohérente et distingue les documents. Cite les identifiants de pages rattachés aux points retenus. Ne suppose pas que des pages absentes ont été traitées.",
    { question, profile, summaries: summaries.map(({ text, sources }) => ({ text, sourceIds: sources.map(({ id }) => id) })),
      processedBatches: summaries.length, totalBatches: batches.length },
    citations.map((citation) => ({ ...citation, text: citation.text.slice(0, 250) })),
    undefined,
    (seconds) => progress(`Quota Cloud · reprise de la synthèse finale dans ${seconds} s…`),
    signal,
  );
  if (!result) return;
  const selected = new Set(result.sources.map(({ id }) => id));
  return {
    inferenceSource: result.inferenceSource,
    text: summaries.length === batches.length ? result.text : `${result.text}\n\nSynthèse partielle : ${summaries.length} lots sur ${batches.length} ont fourni des références exploitables.`,
    sources: citations.filter(({ id }) => selected.has(id)),
  };
}
