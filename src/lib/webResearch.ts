import { getGenerativeModel, InferenceMode, type GroundingMetadata } from "firebase/ai";
import { ai } from "./ai";
import { withCloudQuotaRetry } from "./cloudQuota";

export function webEvidence(text: string, metadata?: GroundingMetadata) {
  const sources = (metadata?.groundingChunks ?? []).flatMap(({ web }, index) => {
    if (!web?.uri) return [];
    try {
      const url = new URL(web.uri);
      return url.protocol === "https:" ? [{ id: index + 1, title: web.title || url.hostname, url: url.href }] : [];
    } catch {
      return [];
    }
  });
  const valid = new Set(sources.map(({ id }) => id));
  const citations = new Map<number, Set<number>>();
  for (const support of metadata?.groundingSupports ?? []) {
    const segment = support.segment?.text;
    if (!segment) continue;
    const start = text.indexOf(segment);
    if (start === -1) continue;
    const end = start + segment.length;
    const ids = citations.get(end) ?? new Set<number>();
    for (const index of support.groundingChunkIndices ?? []) if (valid.has(index + 1)) ids.add(index + 1);
    citations.set(end, ids);
  }
  let annotated = text;
  for (const [offset, ids] of [...citations.entries()].sort(([a], [b]) => b - a)) {
    const markers = [...ids].map((id) => ` [W${id}]`).join("");
    annotated = annotated.slice(0, offset) + markers + annotated.slice(offset);
  }
  return { text: annotated, sources, suggestions: metadata?.searchEntryPoint?.renderedContent };
}

export async function researchPublicWeb(question: string) {
  const model = getGenerativeModel(ai, {
    model: "gemini-2.5-flash-lite",
    mode: InferenceMode.ONLY_IN_CLOUD,
    tools: [{ googleSearch: {} }],
    systemInstruction: "Recherche sur le web public pour répondre à la question. Privilégie les sources officielles, date les informations qui évoluent et signale les incertitudes. Réponds dans la langue de la question. N’affirme pas avoir lu des documents privés. L’interface ajoute les citations à partir des métadonnées Google Search.",
  });
  const { response } = await withCloudQuotaRetry(() => model.generateContent(question));
  const result = webEvidence(response.text(), response.candidates?.[0]?.groundingMetadata);
  if (!result.sources.length) throw new Error("Google Search n’a renvoyé aucune source vérifiable pour cette question. Essaie une recherche plus précise.");
  return { ...result, inferenceSource: response.inferenceSource };
}
