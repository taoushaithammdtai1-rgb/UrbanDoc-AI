import { strFromU8, unzipSync } from "fflate";

const archiveLimit = 25 * 1024 * 1024;
const extractedLimit = 64 * 1024 * 1024;

const elements = (root: Document | Element, name: string) =>
  Array.from(root.getElementsByTagNameNS("*", name));

function parseXml(text: string) {
  if (/<!ENTITY|<!DOCTYPE/i.test(text)) throw new Error("Ce document contient une déclaration XML externe non prise en charge.");
  const parsed = new DOMParser().parseFromString(text, "application/xml");
  if (elements(parsed, "parsererror").length) throw new Error("Une partie XML du document est illisible.");
  return parsed;
}

function paragraphs(root: Document | Element, names: string[]) {
  return Array.from(root.getElementsByTagName("*"))
    .filter((element) => names.includes(element.localName))
    .map((element) => element.textContent?.trim() ?? "").filter(Boolean).join("\n");
}

export async function extractOffice(file: File) {
  if (file.size > archiveLimit) throw new Error("Le fichier bureautique dépasse la limite locale de 25 Mio.");
  let total = 0;
  let archive: Record<string, Uint8Array>;
  try {
    archive = unzipSync(new Uint8Array(await file.arrayBuffer()), {
      filter: ({ name, originalSize }) => {
        if (!/^(?:word\/document\.xml|xl\/(?:workbook\.xml|sharedStrings\.xml|_rels\/workbook\.xml\.rels|worksheets\/[^/]+\.xml)|ppt\/(?:presentation\.xml|_rels\/presentation\.xml\.rels|slides\/[^/]+\.xml)|content\.xml)$/.test(name)) return false;
        total += originalSize;
        if (total > extractedLimit) throw new Error("Les parties textuelles décompressées dépassent la limite locale.");
        return true;
      },
    });
  } catch (error) {
    throw new Error("Impossible de lire cette archive bureautique. Vérifie le format, la taille et la protection du fichier.", { cause: error });
  }
  const xml = (name: string) => {
    const bytes = archive[name];
    return bytes ? parseXml(strFromU8(bytes)) : undefined;
  };
  const required = (name: string) => {
    const doc = xml(name);
    if (!doc) throw new Error("Le fichier ne contient pas les parties attendues pour ce format.");
    return doc;
  };
  const ext = file.name.toLowerCase().split(".").at(-1);

  function orderedParts(main: string, rels: string, element: string, base: string) {
    const relationships = elements(required(rels), "Relationship")
      .filter((entry) => entry.getAttribute("TargetMode") !== "External")
      .map((entry) => [entry.getAttribute("Id"), entry.getAttribute("Target")] as const);
    const targets = new Map(relationships);
    return elements(required(main), element).flatMap((entry) => {
      const id = Array.from(entry.attributes).find((attribute) => attribute.localName === "id" && attribute.namespaceURI);
      const target = id && targets.get(id.value);
      if (!target) return [];
      const url = new URL(target, `https://archive.invalid/${base}/`);
      if (url.origin !== "https://archive.invalid") return [];
      return [{ name: entry.getAttribute("name"), path: url.pathname.slice(1) }];
    });
  }

  if (ext === "docx") {
    return elements(required("word/document.xml"), "p")
      .map((paragraph) => elements(paragraph, "t").map((text) => text.textContent).join(""))
      .join("\n");
  }
  if (ext === "xlsx") {
    const shared = xml("xl/sharedStrings.xml");
    const strings = shared ? elements(shared, "si").map((value) => elements(value, "t").map((node) => node.textContent).join("")) : [];
    return orderedParts("xl/workbook.xml", "xl/_rels/workbook.xml.rels", "sheet", "xl").map(({ name, path }) => {
      const sheet = xml(path);
      if (!sheet) return "";
      const rows = elements(sheet, "row").map((row) => elements(row, "c").flatMap((cell) => {
        const value = elements(cell, "v")[0]?.textContent;
        const text = cell.getAttribute("t") === "s" && value !== undefined ? strings[Number(value)]
          : cell.getAttribute("t") === "inlineStr" ? elements(cell, "t").map((entry) => entry.textContent).join("")
          : value ?? elements(cell, "f")[0]?.textContent;
        return text ? [`${cell.getAttribute("r") ?? "Cellule"}=${text}`] : [];
      }).join(" | ")).filter(Boolean);
      return rows.length ? `Feuille ${name ?? ""}\n${rows.join("\n")}` : "";
    }).filter(Boolean).join("\n\n");
  }
  if (ext === "pptx") {
    return orderedParts("ppt/presentation.xml", "ppt/_rels/presentation.xml.rels", "sldId", "ppt").map(({ path }, index) => {
      const slide = xml(path);
      const text = slide ? paragraphs(slide, ["t"]) : "";
      return text ? `Diapositive ${index + 1}\n${text}` : "";
    }).filter(Boolean).join("\n\n");
  }
  const content = required("content.xml");
  if (ext === "ods") {
    return elements(content, "table").map((table) => {
      const name = Array.from(table.attributes).find((attribute) => attribute.localName === "name")?.value ?? "";
      const rows = elements(table, "table-row").map((row) => elements(row, "table-cell").map((cell) => paragraphs(cell, ["p"])).join(" | "));
      return `Feuille ${name}\n${rows.join("\n")}`;
    }).join("\n\n");
  }
  if (ext === "odp") return elements(content, "page").map((page, index) => `Diapositive ${index + 1}\n${paragraphs(page, ["h", "p"])}`).join("\n\n");
  return paragraphs(content, ["h", "p"]);
}
