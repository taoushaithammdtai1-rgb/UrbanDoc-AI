import type { PdfPage } from "./pdf";
import { readLayer, type ZoneLayer } from "./geojsonResource";

export const resourceExtensions = ".pdf,.txt,.md,.markdown,.csv,.tsv,.json,.geojson,.xml,.docx,.xlsx,.pptx,.odt,.ods,.odp";
const officeExtensions = /\.(?:docx|xlsx|pptx|odt|ods|odp)$/i;

export function isPdf(filename: string) {
  return /\.pdf$/i.test(filename);
}

export function resourceLocation(filename: string) {
  return isPdf(filename) ? "Page" : "Section";
}

function decodeText(data: ArrayBuffer) {
  const bytes = new Uint8Array(data);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(data);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(data);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return new TextDecoder("windows-1252").decode(data);
  }
}

export async function extractResource(file: File, onProgress: (current: number, total: number) => void):
  Promise<{ kind: "document"; pages: PdfPage[] } | { kind: "layer"; layer: ZoneLayer }> {
  if (isPdf(file.name)) {
    const { extractPdf } = await import("./pdf");
    return { kind: "document", pages: await extractPdf(file, onProgress) };
  }
  if (/\.(?:tab|dat|map|id)$/i.test(file.name)) {
    throw new Error("Fichier MapInfo. Convertis la couche complète en GeoJSON (WGS 84), puis ajoute le GeoJSON aux ressources.");
  }
  const office = officeExtensions.test(file.name);
  if (!office && !/\.(?:txt|md|markdown|csv|tsv|json|geojson|xml)$/i.test(file.name)) {
    throw new Error("Ce format n’est pas encore pris en charge. Convertis le fichier en PDF, TXT, CSV ou dans un format Office ou OpenDocument récent.");
  }

  let text = (office
    ? await (await import("./office")).extractOffice(file)
    : decodeText(await file.arrayBuffer())).replace(/\r\n?/g, "\n").trim();
  if (!text) throw new Error("Aucun texte exploitable n’a été trouvé dans le fichier.");
  if (text.includes("\0")) throw new Error("Le fichier ne semble pas être un document texte.");
  if (/\.(?:geo)?json$/i.test(file.name)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error("Le fichier JSON contient une erreur de syntaxe.", { cause: error });
    }
    if (/\.geojson$/i.test(file.name) ||
        (parsed && typeof parsed === "object" && "type" in parsed && parsed.type === "FeatureCollection")) {
      return { kind: "layer", layer: readLayer(file.name, parsed) };
    }
    text = JSON.stringify(parsed, null, 2);
  }

  const sections: PdfPage[] = [];
  const limit = 8000;
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + limit, text.length);
    if (end < text.length) {
      const lineEnd = text.lastIndexOf("\n", end);
      if (lineEnd > start + limit / 2) end = lineEnd + 1;
    }
    sections.push({ number: sections.length + 1, text: text.slice(start, end) });
    start = end;
  }
  onProgress(sections.length, sections.length);
  return { kind: "document", pages: sections };
}
