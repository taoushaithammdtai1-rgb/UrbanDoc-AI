import { strFromU8, strToU8, unzip, zip } from "fflate";
import type { ConversationProject } from "./conversation";
import { snapshotProject, type ProjectRecord } from "./workspace";
import { downloadFile } from "./download";

const manifestName = "projet.json";
const maxBytes = 512 * 1024 * 1024;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function exportProject(project: ConversationProject & { id: string }) {
  const records = await snapshotProject(project.id);
  const files: Record<string, Uint8Array> = {};
  let missingOriginals = records.some(({ collection }) => collection === "zoning") ? 1 : 0;
  for (const [index, record] of records.entries()) {
    if (record.collection !== "documents" && record.collection !== "layers") continue;
    if (!Array.isArray(record.value)) continue;
    record.value = await Promise.all(record.value.map(async (item) => {
      const { original, ...metadata } = item;
      if (!(original instanceof Blob)) {
        missingOriginals++;
        return metadata;
      }
      const path = `originaux/${index}-${metadata.id}`;
      files[path] = new Uint8Array(await original.arrayBuffer());
      return { ...metadata, originalPath: path, originalType: original.type,
        originalModified: original instanceof File ? original.lastModified : undefined };
    }));
  }
  const { name, territory, description } = project;
  files[manifestName] = strToU8(JSON.stringify({ format: "urbandoc-project", version: 1, project: { name, territory, description }, records }));
  if (Object.values(files).reduce((total, data) => total + data.byteLength, 0) > maxBytes) {
    throw new Error("Le projet dépasse la limite de 512 Mo par archive.");
  }
  const bytes = await new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
    zip(files, { level: 1 }, (error, data) => error ? reject(error) : resolve(new Uint8Array(data)));
  });
  downloadFile(new Blob([bytes], { type: "application/zip" }),
    `${name.replace(/[^\p{L}\p{N}_-]+/gu, "-") || "projet"}.urbandoc.zip`);
  return missingOriginals;
}

export async function readProjectArchive(file: File): Promise<{ project: ConversationProject; records: ProjectRecord[] }> {
  const invalid = () => new Error("Archive UrbanDoc invalide ou incompatible.");
  if (file.size > maxBytes) throw new Error("L’archive dépasse 512 Mo.");
  const data = new Uint8Array(await file.arrayBuffer());
  let total = 0;
  let oversized = false;
  const files = await new Promise<Record<string, Uint8Array>>((resolve, reject) => {
    unzip(data, { filter: ({ name, originalSize }) => {
      total += originalSize;
      oversized ||= total > maxBytes;
      return !oversized && (name === manifestName || /^originaux\/[a-z\d-]+$/i.test(name));
    } }, (error, result) => error || oversized ? reject(invalid()) : resolve(result));
  });
  if (!files[manifestName]) throw invalid();
  let manifest: unknown;
  try { manifest = JSON.parse(strFromU8(files[manifestName])); } catch { throw invalid(); }
  if (!object(manifest) || manifest.format !== "urbandoc-project" || manifest.version !== 1 ||
      !object(manifest.project) || !Array.isArray(manifest.records)) throw invalid();
  const { name, territory, description } = manifest.project;
  if (typeof name !== "string" || !name.trim() ||
      (territory !== undefined && typeof territory !== "string") ||
      (description !== undefined && typeof description !== "string")) throw invalid();

  const records: ProjectRecord[] = [];
  const seen = new Set<string>();
  for (const record of manifest.records as unknown[]) {
    if (!object(record) || typeof record.collection !== "string") throw invalid();
    const { collection, entry, value } = record;
    if (collection === "layer-code" || collection === "messages") {
      if (typeof entry !== "string" || !/^[\w-]+$/.test(entry)) throw invalid();
    } else if (entry !== undefined) throw invalid();
    const key = `${collection}:${entry ?? ""}`;
    if (seen.has(key)) throw invalid();
    seen.add(key);
    switch (collection) {
      case "layer-code":
        if (typeof value !== "string") throw invalid();
        break;
      case "assistant-settings":
        if (!object(value) || !Array.isArray(value.skills) || typeof value.instructions !== "string" ||
            typeof value.territory !== "string" || typeof value.description !== "string") throw invalid();
        break;
      case "zoning":
        if (!validLayer(value)) throw invalid();
        break;
      case "documents":
      case "layers":
      case "discussions":
      case "notes":
      case "messages": {
        if (!Array.isArray(value)) throw invalid();
        const ids = new Set<string>();
        for (const item of value as unknown[]) {
          if (!object(item) || typeof item.id !== "string" || !item.id || ids.has(item.id)) throw invalid();
          ids.add(item.id);
          if (collection === "documents" && (typeof item.name !== "string" || !Array.isArray(item.pages) ||
              !item.pages.every((page: unknown) => object(page) && Number.isSafeInteger(page.number) && typeof page.text === "string"))) throw invalid();
          if (collection === "layers" && !validLayer(item)) throw invalid();
          if (collection === "discussions" && typeof item.title !== "string") throw invalid();
          if (collection === "notes" && (typeof item.title !== "string" || typeof item.markdown !== "string" ||
              typeof item.createdAt !== "string" || !Number.isFinite(Date.parse(item.createdAt)) ||
              typeof item.discussionId !== "string" || !validSources(item.sources) ||
              (item.mapLayerId !== undefined && typeof item.mapLayerId !== "string") ||
              (item.mapCode !== undefined && typeof item.mapCode !== "string"))) throw invalid();
          if (collection === "messages" && (typeof item.question !== "string" || typeof item.text !== "string" ||
              !validSources(item.sources) ||
              (item.contextZone !== undefined && (!object(item.contextZone) || typeof item.contextZone.code !== "string" ||
                (item.contextZone.filename !== undefined && typeof item.contextZone.filename !== "string") ||
                (item.contextZone.firstPage !== undefined && !Number.isSafeInteger(item.contextZone.firstPage)))))) throw invalid();
          if (collection === "messages" && item.web !== undefined) {
            const web = item.web;
            if (!object(web) || typeof web.text !== "string" || !Array.isArray(web.sources) ||
                !web.sources.every((source: unknown) => object(source) && typeof source.url === "string" &&
                  /^https:\/\//i.test(source.url) && typeof source.title === "string" && Number.isSafeInteger(source.id))) throw invalid();
          }
          if ((collection === "documents" || collection === "layers") && item.originalPath !== undefined) {
            if (typeof item.originalPath !== "string" || !Object.hasOwn(files, item.originalPath) ||
                !item.originalPath.startsWith("originaux/") || typeof item.name !== "string") throw invalid();
            item.original = new File([new Uint8Array(files[item.originalPath])], item.name, {
              type: typeof item.originalType === "string" ? item.originalType : "",
              lastModified: typeof item.originalModified === "number" ? item.originalModified : undefined,
            });
            delete item.originalPath;
            delete item.originalType;
            delete item.originalModified;
          }
        }
        break;
      }
      default: throw invalid();
    }
    records.push({ collection, entry: typeof entry === "string" ? entry : undefined, value });
  }
  return { project: { name, territory, description }, records };
}

function validSources(value: unknown): boolean {
  return Array.isArray(value) && value.every((source: unknown) => object(source) &&
    typeof source.filename === "string" && typeof source.documentId === "string" &&
    typeof source.id === "string" && Number.isSafeInteger(source.page) && typeof source.text === "string");
}

function validLayer(value: unknown): boolean {
  return object(value) && typeof value.name === "string" && Array.isArray(value.bounds) &&
    object(value.data) && value.data.type === "FeatureCollection" && Array.isArray(value.data.features) &&
    value.data.features.every((feature: unknown) => object(feature) && object(feature.geometry) && object(feature.properties));
}
