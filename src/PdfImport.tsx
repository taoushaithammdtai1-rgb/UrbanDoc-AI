import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { InferenceSource } from "firebase/ai";
import type { PdfPage } from "./lib/pdf";
import { describeDocumentScope, namedDocuments, summarizeDocuments, type DocumentCitation, type ProjectDocument } from "./lib/documentAnalysis";
import { converse, type ConversationProject } from "./lib/conversation";
import DiscussionText from "./DiscussionText";
import WebResearchResult from "./WebResearchResult";
import { cloudQuotaMessage } from "./lib/cloudQuota";
import { appCheckErrorMessage } from "./lib/appCheckSetup";
import { assistantProfile, assistantSkills, type AssistantPreferences, type AssistantSkill } from "./lib/assistantPrompt";
import { researchPublicWeb } from "./lib/webResearch";
import { downloadFile } from "./lib/download";
import { isProjectNoteCommand, readDocumentAnalysisIntent, readViewCommand, readWebQuery } from "./lib/projectCommands";
import { resourceExtensions, extractResource, isPdf, resourceLocation } from "./lib/resources";
import type { ProjectLayer, ZoneLayer } from "./lib/geojsonResource";
import { createWorkspaceId, appendWorkspace, legacyProjectId, readWorkspace, removeWorkspaceEntry, saveWorkspace } from "./lib/workspace";
import ZoningMap, { type ZoneSelection, type ZoningInventory } from "./ZoningMap";
import type { WorkspaceView } from "./WorkspaceNavigation";
import uploadIcon from "./assets/urbandoc/upload.svg";
import chatIcon from "./assets/urbandoc/chat.svg";
import documentIcon from "./assets/urbandoc/documents.svg";
import mapIcon from "./assets/urbandoc/map.svg";

function normalize(text: string) {
  return text.toLocaleLowerCase("fr").normalize("NFD").replace(/\p{M}/gu, "");
}

function searchPattern(term: string) {
  const letters = Array.from(term);
  const variants = [term];
  if (letters.length >= 5) {
    for (let split = 2; split <= letters.length - 2; split++) {
      variants.push(`${letters.slice(0, split).join("")}\\s+${letters.slice(split).join("")}`);
    }
  }
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${variants.join("|")})(?![\\p{L}\\p{N}])`, "u");
}

const questionStopWords = new Set([
  "article", "avec", "combien", "comment", "dans", "elle", "elles", "etre", "pour",
  "quand", "quel", "quelle", "quelles", "quels", "selon", "sont", "sous", "tous", "tout", "trouve",
]);

function findArticlePages(pages: PdfPage[], code?: string, zone?: string) {
  let currentArticle: string | undefined;
  return pages.flatMap(({ number, text }) => {
    const headings = [...text.matchAll(/\barticle\s+(?:([a-z](?:[^\S\r\n]*[a-z]){0,5})\s*[-–]?\s*)?(\d{1,3})\s*:/gi)];
    const isContents = /^\d+$/.test(code ?? "") &&
      (/\bsommaire\b/i.test(text) || headings.length >= 6);
    let start = currentArticle ? 0 : undefined;
    const excerpts: (PdfPage & { article: string })[] = [];
    for (const heading of headings) {
      if (start !== undefined && currentArticle) {
        excerpts.push({ number, text: text.slice(start, heading.index), article: currentArticle });
      }
      const prefix = (heading[1] ?? "").replace(/\s+/g, "").toLowerCase();
      const headingCode = prefix + heading[2];
      currentArticle = !isContents && (code ? headingCode === code : prefix === zone) ? headingCode : undefined;
      start = currentArticle ? heading.index : undefined;
    }
    if (start !== undefined && currentArticle) {
      excerpts.push({ number, text: text.slice(start), article: currentArticle });
    }
    return excerpts;
  });
}

function findPassages(question: string, pages: PdfPage[], scope?: ZoneSelection) {
  const normalizedQuestion = normalize(question);
  const article = normalizedQuestion.match(/\barticle\s+(?:([a-z]{1,6})\s*[-–]?\s*)?(\d{1,3})(?:\s*\.\s*(\d+))?\b/)
    ?? normalizedQuestion.match(/\b([a-z]{1,6})(\d{1,3})\s*\.\s*(\d+)\b/);
  const explicitCode = question.match(/\bzone\s+["«]?([\p{L}\p{N}][\p{L}\p{N}_-]{0,31})(?![\p{L}\p{N}_-])/iu)?.[1];
  const zone = explicitCode && (/\d/.test(explicitCode) || explicitCode === explicitCode.toUpperCase()) ? normalize(explicitCode)
    : normalizedQuestion.match(/\bzone\s+((?:au|u)[a-z]{0,2}|[na][a-z]?)\b/)?.[1];
  const scopeCode = scope ? normalize(scope.code) : undefined;
  if (scopeCode && ((zone && zone !== scopeCode) || (article && article[1] !== scopeCode))) return [];
  const eligiblePages = scope ? pages.slice(Math.max(0, (scope.firstPage ?? 1) - 1)) : pages;
  const scopedPages = article || zone || scopeCode
    ? findArticlePages(eligiblePages, article ? (article[1] ?? "") + article[2] : undefined, scopeCode ?? zone)
    : undefined;
  const requestedZone = scopeCode ?? zone;
  const zonePattern = !article && requestedZone && /^[\p{L}\p{N}_-]+$/u.test(requestedZone) && !scopedPages?.length
    ? new RegExp("(?<![\\p{L}\\p{N}_-])" + requestedZone + "(?![\\p{L}\\p{N}_-])", "u")
    : undefined;
  const namedSection = normalizedQuestion.match(/\bsection\s+(\d{1,3})\s*\.\s*(\d+)\b/);
  const subsection = article && (article[3] ?? (namedSection?.[1] === article[2] ? namedSection[2] : undefined));
  const sectionPattern = article && subsection
    ? new RegExp(`\\b${article[2]}\\s*\\.\\s*${subsection}\\b`)
    : undefined;
  const terms = new Set((normalizedQuestion.match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((word) => word.length >= 3 && !questionStopWords.has(word)));
  const patterns = [...terms].map(searchPattern);
  if (!patterns.length && !article) return [];

  return (zonePattern ? eligiblePages : scopedPages ?? eligiblePages).flatMap((page) => {
    const words = page.text.split(/\s+/).filter(Boolean);
    const sectionStart = sectionPattern && page.text.search(sectionPattern);
    const sectionWord = sectionStart !== undefined && sectionStart >= 0
      ? page.text.slice(0, sectionStart).split(/\s+/).filter(Boolean).length
      : -1;
    const starts = Array.from({ length: Math.ceil(words.length / 65) }, (_, index) => index * 65);
    if (sectionWord >= 0) starts.unshift(sectionWord);
    const passages: { page: number; text: string; score: number; article?: string }[] = [];
    for (const start of starts) {
      const text = words.slice(start, start + 105).join(" ");
      const searchable = normalize(text);
      if (zonePattern && !zonePattern.test(searchable)) continue;
      const score = patterns.filter((pattern) => pattern.test(searchable)).length
        + (sectionPattern?.test(searchable) ? patterns.length + 1 : 0)
        + (start === sectionWord ? patterns.length + 1 : 0)
        + (article ? 1 : 0);
      if (score) passages.push({
        page: page.number, text, score,
        article: "article" in page ? String(page.article).toUpperCase() : undefined,
      });
    }
    return passages.sort((left, right) => right.score - left.score).slice(0, 1);
  }).sort((left, right) => right.score - left.score || left.page - right.page)
    .filter((passage, index, ranked) => ranked.findIndex((item) => item.page === passage.page) === index)
    .slice(0, 5);
}

type Regulation = { name: string; pages: PdfPage[] };
type Discussion = { id: string; title: string };
type ProjectNote = {
  id: string; title: string; markdown: string; createdAt: string; discussionId: string;
  mapCode?: string; mapLayerId?: string; sources: DocumentCitation[];
};
type DiscussionTurn = {
  id: string; question: string; text: string; sources: DocumentCitation[]; layer?: string;
  view?: "map" | "dashboard";
  mapCode?: string;
  mapLayerId?: string;
  contextZone?: ZoneSelection;
  inferenceSource?: InferenceSource;
  web?: Omit<Awaited<ReturnType<typeof researchPublicWeb>>, "suggestions">;
};

function findProjectPassages(question: string, documents: ProjectDocument[], scope?: ZoneSelection) {
  const groups = documents.map((document) => findPassages(question, document.pages, scope).map((passage) => ({
    ...passage, documentId: document.id, filename: document.name,
  }))).filter((passages) => passages.length > 0);
  groups.sort((left, right) => right[0].score - left[0].score);
  const firstPassages = groups.map(([first]) => first);
  const otherPassages = groups.flatMap((group) => group.slice(1)).sort((left, right) => right.score - left.score);
  return [...firstPassages, ...otherPassages].slice(0, 5).map((passage, index) => ({ ...passage, id: `S${index + 1}` }));
}

export default function PdfImport({ projectId, project, view, onNavigate, discussionTarget }: {
  projectId: string; project: ConversationProject; view: WorkspaceView;
  onNavigate: (view: WorkspaceView) => void; discussionTarget: HTMLElement | null;
}) {
  const pageViewer = useRef<HTMLDivElement>(null);
  const summaryController = useRef<AbortController | null>(null);
  const [canStopSummary, setCanStopSummary] = useState(false);
  const deleteDialog = useRef<HTMLDialogElement>(null);
  const questionInput = useRef<HTMLInputElement>(null);
  const thread = useRef<HTMLDivElement>(null);
  const [inspecting, setInspecting] = useState(false);
  const [resourceQuery, setResourceQuery] = useState("");
  const [dragging, setDragging] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<ProjectDocument>();
  const [documents, setDocuments] = useState<ProjectDocument[]>([]);
  const [layers, setLayers] = useState<ProjectLayer[]>([]);
  const [inventories, setInventories] = useState<ZoningInventory[]>([]);
  const [activeDocumentId, setActiveDocumentId] = useState("");
  const [restoring, setRestoring] = useState(true);
  const [storageError, setStorageError] = useState("");
  const [pageNumber, setPageNumber] = useState(1);
  const [query, setQuery] = useState("");
  const [showAllMatches, setShowAllMatches] = useState(false);
  const [selectedZone, setSelectedZone] = useState<ZoneSelection>();
  const [status, setStatus] = useState("");
  const [importErrors, setImportErrors] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [question, setQuestion] = useState("");
  const [questionZone, setQuestionZone] = useState<ZoneSelection>();
  const [inventory, setInventory] = useState<ZoningInventory>();
  const [mapCode, setMapCode] = useState<string>();
  const [mapLayerId, setMapLayerId] = useState<string>();
  const [asking, setAsking] = useState(false);
  const [analysisStatus, setAnalysisStatus] = useState("");
  const [draft, setDraft] = useState("");
  const [webMode, setWebMode] = useState(false);
  const [webSuggestions, setWebSuggestions] = useState<{ id: string; html: string }>();
  const [preferences, setPreferences] = useState<AssistantPreferences>();
  const [preferencesStatus, setPreferencesStatus] = useState("");
  const [cloudAllowed, setCloudAllowed] = useState(() => {
    try { return localStorage.getItem(`urbandoc.cloud:${projectId}`) !== "off"; } catch { return false; }
  });
  const [discussions, setDiscussions] = useState<Discussion[]>([]);
  const [discussionId, setDiscussionId] = useState("");
  const [turns, setTurns] = useState<DiscussionTurn[]>([]);
  const [notes, setNotes] = useState<ProjectNote[]>([]);
  const [noteError, setNoteError] = useState("");
  const [notesReady, setNotesReady] = useState(false);
  const [discussionBusy, setDiscussionBusy] = useState(true);
  const [discussionError, setDiscussionError] = useState("");
  const [answerError, setAnswerError] = useState("");
  const document = documents.find((item) => item.id === activeDocumentId) ?? documents[0];
  const visibleDocuments = documents.filter((item) => normalize(item.name).includes(normalize(resourceQuery.trim())));
  const visibleLayers = layers.filter((item) => normalize(item.name).includes(normalize(resourceQuery.trim())));
  const pageCount = documents.reduce((sum, item) => sum + (isPdf(item.name) ? item.pages.length : 0), 0);
  const sectionCount = documents.reduce((sum, item) => sum + (isPdf(item.name) ? 0 : item.pages.length), 0);
  const location = document ? resourceLocation(document.name) : "Page";

  useEffect(() => {
    const element = thread.current;
    if (view === "assistant" && element) element.scrollTop = element.scrollHeight;
  }, [discussionId, turns, view]);

  useEffect(() => {
    let active = true;
    void readWorkspace<AssistantPreferences>(`assistant-settings:${projectId}`).then((saved) => {
      if (active) setPreferences(saved ?? { territory: project.territory ?? "", description: project.description ?? "", instructions: "", skills: [] });
    }).catch(() => {
      if (active) setPreferencesStatus("Impossible de lire les réglages du projet.");
    });
    return () => { active = false; };
  }, [projectId, project.territory, project.description]);

  useEffect(() => {
    let active = true;
    void Promise.all([
      readWorkspace<ProjectDocument[]>(`documents:${projectId}`),
      readWorkspace<ProjectLayer[]>(`layers:${projectId}`),
    ]).then(async ([saved, savedLayers]) => {
      if (!saved && projectId === legacyProjectId) {
        const legacy = await readWorkspace<Regulation>("regulation");
        if (legacy) saved = [{ ...legacy, id: legacyProjectId }];
      }
      if (!savedLayers) {
        const legacy = await readWorkspace<ZoneLayer>(`zoning:${projectId}`)
          ?? (projectId === legacyProjectId ? await readWorkspace<ZoneLayer>("zoning") : undefined);
        if (legacy) savedLayers = [{ ...legacy, id: "legacy-layer" }];
      }
      if (active) {
        setDocuments(saved ?? []);
        setLayers(savedLayers ?? []);
      }
    }).catch(() => {
      if (active) setStorageError("Impossible de restaurer les documents de ce projet.");
    }).finally(() => {
      if (active) setRestoring(false);
    });
    return () => { active = false; };
  }, [projectId]);

  useEffect(() => {
    let active = true;
    void readWorkspace<Discussion[]>(`discussions:${projectId}`).then(async (saved) => {
      if (!active) return;
      setDiscussions(saved ?? []);
      let lastId: string | null = null;
      try { lastId = localStorage.getItem(`urbandoc.discussion:${projectId}`); } catch { /* Optional browser preference. */ }
      const discussion = saved?.find(({ id }) => id === lastId) ?? saved?.at(-1);
      if (!discussion) return;
      const history = await readWorkspace<DiscussionTurn[]>(`messages:${projectId}:${discussion.id}`);
      if (!active) return;
      setDiscussionId(discussion.id);
      setTurns(history ?? []);
      const previousMap = history?.findLast((turn) => turn.view === "map");
      setMapCode(previousMap?.mapCode);
      setMapLayerId(previousMap?.mapLayerId);
    }).catch(() => {
      if (active) setDiscussionError("Impossible de restaurer les discussions du projet.");
    }).finally(() => {
      if (active) setDiscussionBusy(false);
    });
    return () => { active = false; };
  }, [projectId]);

  async function openDiscussion(id: string, zone?: ZoneSelection) {
    setDiscussionBusy(true);
    setDiscussionError("");
    try {
      const saved = await readWorkspace<DiscussionTurn[]>(`messages:${projectId}:${id}`);
      const previousMap = saved?.findLast((turn) => turn.view === "map");
      setMapCode(previousMap?.mapCode);
      setMapLayerId(previousMap?.mapLayerId);
      setSelectedZone(undefined);
      setTurns(saved ?? []);
      setWebSuggestions(undefined);
      setWebMode(false);
      setDiscussionId(id);
      try { localStorage.setItem(`urbandoc.discussion:${projectId}`, id); } catch { /* Optional browser preference. */ }
      setQuestion("");
      setAnswerError("");
      setQuestionZone(zone);
      onNavigate("assistant");
    } catch {
      setDiscussionError("Impossible d’ouvrir cette discussion.");
    } finally {
      setDiscussionBusy(false);
    }
  }

  async function createDiscussion(zone?: ZoneSelection) {
    setDiscussionBusy(true);
    setDiscussionError("");
    try {
      const discussion = { id: createWorkspaceId(), title: `Discussion ${discussions.length + 1}` };
      const saved = await appendWorkspace(`discussions:${projectId}`, discussion);
      setDiscussions(saved);
      await openDiscussion(discussion.id, zone);
    } catch {
      setDiscussionError("Impossible de créer la discussion.");
      setDiscussionBusy(false);
    }
  }

  async function recordAnswer(answer: Omit<DiscussionTurn, "id" | "question">) {
    const turn = { contextZone: answer.web ? undefined : inferredZone, ...answer, id: createWorkspaceId(), question: question.trim() };
    setQuestion("");
    try {
      const saved = await appendWorkspace(`messages:${projectId}:${discussionId}`, turn, turns);
      setTurns(saved);
    } catch {
      setTurns([...turns, turn]);
      setDiscussionError("La réponse est affichée, mais elle n’a pas pu être sauvegardée.");
    }
    return turn.id;
  }
  const previousZone = turns.findLast((turn) => turn.contextZone || turn.mapCode);
  const rememberedZone = previousZone?.mapCode ? { code: previousZone.mapCode } : previousZone?.contextZone;
  const mentionedCode = question.match(/\b(?:zone|secteur)\s+[«"]?([\p{L}\p{N}_-]+)/iu)?.[1];
  const explicitCode = mentionedCode && (inventories.some(({ codes }) => codes.includes(mentionedCode.toUpperCase())) ||
    /^[A-Z][A-Z0-9_-]{0,7}$/.test(mentionedCode)) ? mentionedCode.toUpperCase() : undefined;
  const inferredZone = explicitCode ? { code: explicitCode } : questionZone ?? rememberedZone ?? selectedZone;

  useEffect(() => {
    let active = true;
    void readWorkspace<ProjectNote[]>(`notes:${projectId}`).then((saved) => {
      if (active) { setNotes(saved ?? []); setNotesReady(true); }
    }).catch(() => {
      if (active) setNoteError("Impossible de restaurer les notes du projet.");
    });
    return () => { active = false; };
  }, [projectId]);

  async function saveNote(answer: DiscussionTurn) {
    const map = turns.findLast((turn) => turn.view === "map" && turn.mapLayerId &&
      (!answer.contextZone || !turn.mapCode || turn.mapCode === answer.contextZone.code));
    const sources = answer.sources.map((source) =>
      `- [${source.id}] ${source.filename} · ${resourceLocation(source.filename)} ${source.page} · ${source.documentId}\n\n> ${source.text.replace(/\n/g, "\n> ")}`);
    const title = answer.question;
    const markdown = [`# ${title}`, `Projet · ${project.name}`, answer.text,
      map && `## Carte\n\n${map.text}\n\nCouche · ${map.mapLayerId}`,
      sources.length > 0 && `## Sources\n\n${sources.join("\n\n")}`,
      "## Points à vérifier\n\n- Confirmer le périmètre et la version des documents cités.\n- Relire les conditions et exceptions applicables dans les articles complets."].filter(Boolean).join("\n\n");
    const note: ProjectNote = { id: createWorkspaceId(), title, markdown, createdAt: new Date().toISOString(),
      discussionId, mapCode: map?.mapCode, mapLayerId: map?.mapLayerId, sources: answer.sources };
    setNotes(await appendWorkspace(`notes:${projectId}`, note));
    return note;
  }
  const page = document?.pages[pageNumber - 1];
  const unreadablePages = useMemo(() => document?.pages.flatMap(({ text, number }, index) =>
    text.trim() ? [] : [{ index, number }]) ?? [], [document]);
  const matchingRegulation = !selectedZone?.filename || document?.name.toLowerCase() === selectedZone.filename.toLowerCase();
  const matchingDocument = selectedZone?.filename
    ? documents.find((item) => item.name.toLowerCase() === selectedZone.filename?.toLowerCase())
    : undefined;
  const zoneArticles = useMemo(() => {
    if (!document || !selectedZone?.code || !matchingRegulation) return [];
    const articles = new Map<string, number>();
    const pages = document.pages.slice(Math.max(0, (selectedZone.firstPage ?? 1) - 1));
    for (const page of findArticlePages(pages, undefined, normalize(selectedZone.code))) {
      if (!articles.has(page.article)) articles.set(page.article, page.number);
    }
    return [...articles];
  }, [document, selectedZone, matchingRegulation]);
  const searchablePages = useMemo(
    () => document?.pages.map((item) => ({ number: item.number, text: normalize(item.text) })) ?? [],
    [document],
  );
  const patterns = (normalize(query).match(/[\p{L}\p{N}]+/gu) ?? []).map(searchPattern);
  const matches = patterns.length
    ? searchablePages.filter((item) => patterns.every((pattern) => pattern.test(item.text)))
    : [];
  const visibleMatches = showAllMatches ? matches : matches.slice(0, 10);

  function openDocument(id: string) {
    setActiveDocumentId(id);
    setPageNumber(1);
    setQuery("");
    setShowAllMatches(false);
    setAnswerError("");
    setQuestionZone(undefined);
  }

  function openCitation(source: DocumentCitation) {
    const cited = documents.find((item) => item.id === source.documentId);
    if (!cited) {
      setAnswerError("Le document de cette citation n’est plus dans le projet.");
      return;
    }
    const index = cited.pages.findIndex(({ number }) => number === source.page);
    if (index < 0) {
      setAnswerError("La page citée est absente de cette version du document.");
      return;
    }
    setAnswerError("");
    setActiveDocumentId(source.documentId);
    setPageNumber(index + 1);
    setQuery("");
    showReader();
  }

  function showReader() {
    setInspecting(true);
    requestAnimationFrame(() => pageViewer.current?.focus());
  }

  async function removeDocument() {
    if (!pendingDelete || loading || asking) return;
    setLoading(true);
    setStorageError("");
    try {
      const remaining = await removeWorkspaceEntry(`documents:${projectId}`, pendingDelete.id, documents);
      setDocuments(remaining);
      if (document?.id === pendingDelete.id) {
        openDocument(remaining[0]?.id ?? "");
        setInspecting(false);
      }
      deleteDialog.current?.close();
      setPendingDelete(undefined);
    } catch {
      setStorageError("Impossible de retirer ce document du projet.");
    } finally {
      setLoading(false);
    }
  }

  async function importResources(files: File[]) {
    setLoading(true);
    setStatus("Ouverture des ressources…");
    setImportErrors([]);
    setStorageError("");
    const failures: string[] = [];
    let library = documents;
    let layerLibrary = layers;
    let lastImportedId: string | undefined;
    let lastImportedLayerId: string | undefined;
    try {
      for (const [index, file] of files.entries()) {
        try {
          setStatus(`Fichier ${index + 1}/${files.length} · Ouverture de ${file.name}…`);
          const resource = await extractResource(file, (current, total) => {
            setStatus(`Fichier ${index + 1}/${files.length} · ${file.name} · ${resourceLocation(file.name)} ${current}/${total}`);
          });
          if (resource.kind === "layer") {
            const layer = { ...resource.layer, id: createWorkspaceId(), original: file };
            layerLibrary = await appendWorkspace(`layers:${projectId}`, layer, layerLibrary);
            setLayers(layerLibrary);
            lastImportedLayerId = layer.id;
            continue;
          }
          const regulation: ProjectDocument = { id: createWorkspaceId(), name: file.name, pages: resource.pages, original: file };
          try {
            const saved = await appendWorkspace(`documents:${projectId}`, regulation, library);
            const savedIds = new Set(saved.map(({ id }) => id));
            library = [...saved, ...library.filter(({ id }) => !savedIds.has(id))];
          } catch {
            library = [...library, regulation];
            setStorageError("Certains documents sont consultables, mais n’ont pas pu être sauvegardés pour le prochain chargement.");
          }
          setDocuments(library);
          lastImportedId = regulation.id;
        } catch (error) {
          failures.push(`${file.name} — ${error instanceof Error ? error.message : "Impossible de lire ce fichier."}`);
        }
      }
      if (lastImportedId) openDocument(lastImportedId);
      if (lastImportedLayerId) {
        setMapLayerId(lastImportedLayerId);
        setMapCode(undefined);
        setSelectedZone(undefined);
      }
    } finally {
      setImportErrors(failures);
      setLoading(false);
      setStatus("");
    }
  }

  async function askDocument() {
    if (!discussionId || !question.trim() || asking || loading || discussionBusy) return;
    setAnswerError("");
    const webQuery = readWebQuery(question);
    if (webMode || webQuery !== undefined) {
      if (!cloudAllowed) {
        setAnswerError("Active Gemini Cloud pour lancer une recherche web.");
        return;
      }
      const query = webQuery ?? question.trim();
      if (!query) {
        setAnswerError("Saisis une question à rechercher sur le web.");
        return;
      }
      setAsking(true);
      setAnalysisStatus("Recherche sur le web public…");
      try {
        const { suggestions, ...web } = await researchPublicWeb(query);
        const id = await recordAnswer({ text: web.text, sources: [], inferenceSource: web.inferenceSource, web });
        setWebSuggestions(suggestions ? { id, html: suggestions } : undefined);
        setWebMode(false);
      } catch (error) {
        setAnswerError(appCheckErrorMessage(error) ?? cloudQuotaMessage(error) ?? (error instanceof Error ? error.message : "La recherche web a échoué."));
      } finally {
        setAsking(false);
        setAnalysisStatus("");
      }
      return;
    }
    setWebSuggestions(undefined);
    const cleaned = normalize(question.trim());
    if (isProjectNoteCommand(question)) {
      const evidence = turns.findLast((turn) => !turn.web && !turn.view && turn.sources.length > 0);
      if (!evidence || !notesReady) {
        setAnswerError(evidence ? "Les notes du projet sont indisponibles." : "Pose d’abord une question documentaire pour obtenir une réponse sourcée à reprendre dans la note.");
        return;
      }
      setAsking(true);
      try {
        await saveNote(evidence);
        await recordAnswer({ text: "La note est enregistrée dans les livrables du projet.", sources: [], view: "dashboard" });
      } catch {
        setAnswerError("Impossible d’enregistrer la note. La question reste disponible.");
      } finally {
        setAsking(false);
      }
      return;
    }
    const viewRequest = readViewCommand(question, inferredZone?.code);
    if (viewRequest) {
      const isMap = viewRequest.kind === "map";
      if (isMap && "needsZone" in viewRequest && viewRequest.needsZone) {
        setAnswerError("Quel code de zone souhaites-tu afficher sur la carte ?");
        return;
      }
      if (isMap && !inventory) {
        setAnswerError("Ajoute un GeoJSON aux ressources pour afficher une carte du projet.");
        return;
      }
      const requestedCode = isMap ? viewRequest.code : undefined;
      const alternatives = requestedCode ? inventories.filter(({ codes }) => codes.includes(requestedCode)) : [];
      const mapInventory = !requestedCode || inventory?.codes.includes(requestedCode) ? inventory
        : alternatives.length === 1 ? alternatives[0] : undefined;
      if (requestedCode && !mapInventory) {
        setAnswerError(alternatives.length
          ? `Le code ${requestedCode} figure dans plusieurs couches. Ouvre la couche voulue depuis Ressources.`
          : `Le code ${requestedCode} ne figure dans aucune couche du projet.`);
        return;
      }
      setAsking(true);
      const asksForPage = isMap && /\b(?:page|article|citation|source)\b/.test(cleaned);
      const previousEvidence = asksForPage && requestedCode ? turns.findLast((turn) =>
        turn.contextZone?.code === requestedCode && turn.sources.some((source) =>
          documents.some((item) => item.id === source.documentId && item.pages.some(({ number }) => number === source.page)))) : undefined;
      await recordAnswer({
        text: isMap ? `Carte ${requestedCode ? `de la zone ${requestedCode} (${mapInventory?.counts[requestedCode]} ${mapInventory?.pointCount ? "objet(s)" : "polygone(s)"})` : "du zonage"} à partir de ${mapInventory?.filename}.`
          + (asksForPage ? previousEvidence ? " Les passages cités lors de l’analyse de cette zone sont disponibles ci-dessous."
            : " Aucune citation antérieure de cette zone n’a pu être retrouvée dans la discussion." : "")
          : `Le projet contient ${documents.length} document(s), ${pageCount} page(s) PDF et ${sectionCount} section(s) de texte.${inventory ? ` La couche ${inventory.filename} contient ${inventory.polygonCount} polygone(s), ${inventory.pointCount} objet(s) ponctuel(s) et ${inventory.codes.length} code(s) distinct(s).` : ""}`,
        sources: previousEvidence?.sources.filter((source) => documents.some((item) =>
          item.id === source.documentId && item.pages.some(({ number }) => number === source.page))) ?? [],
        view: isMap ? "map" : "dashboard",
        mapCode: requestedCode,
        mapLayerId: isMap ? mapInventory?.layerId : undefined,
        layer: isMap ? mapInventory?.filename : undefined,
      });
      setAsking(false);
      return;
    }
    const countQuestion = /^(?:combien (?:y a[- ]t[- ]il )?de|(?:quel est le )?nombre (?:total )?de) (?:zones?|polygones?)(?:\s+(?:dans|pour) (?:la (?:commune|ville)|le (?:projet|zonage)).*|\s+la (?:commune|ville)(?:\s+(?:cont\w*|compte|possede))?)?[\s?!.]*$/i;
    if (!questionZone && inventory && countQuestion.test(cleaned)) {
      setAsking(true);
      await recordAnswer({
        text: `La couche importée contient ${inventory.codes.length} codes de zone distincts (${inventory.codes.join(", ")}) et ${inventory.polygonCount} polygones.${inventory.pointCount ? ` Elle contient aussi ${inventory.pointCount} objet(s) ponctuel(s).` : ""}${inventory.uncoded ? ` ${inventory.uncoded} objet(s) sans code.` : ""}`,
        sources: [],
        layer: inventory.filename,
      });
      setAsking(false);
      return;
    }
    if (!cloudAllowed) {
      setAnswerError("Active Gemini Cloud pour discuter avec l’assistant. Les cartes et les comptages du projet restent disponibles.");
      return;
    }
    const candidates = questionZone?.filename
      ? documents.filter((item) => item.name.toLowerCase() === questionZone.filename?.toLowerCase())
      : questionZone && document ? [document] : documents;
    setAsking(true);
    try {
      const activeProject = preferences ? { name: project.name, territory: preferences.territory, description: preferences.description } : project;
      const profile = preferences && { project: activeProject, ...assistantProfile(preferences) };
      const standalone = question.trim();
      const normalizedQuestion = normalize(standalone);
      const scopeQuestion = !questionZone &&
        /\b(?:documents|fichiers|ressources|corpus|bibliotheque)\b/.test(normalizedQuestion) &&
        /\b(?:communes?|villes?|territoires?|perimetres?)\b/.test(normalizedQuestion) &&
        /\b(?:quell?e?s?|concern\w*|portee|couvr\w*)\b/.test(normalizedQuestion);
      const analysis = readDocumentAnalysisIntent(standalone);
      let result;
      if (analysis) {
        const named = namedDocuments(standalone, documents);
        const target = named.length ? named : analysis === "active" && document ? [document] : documents;
        const task = analysis === "active" && target.length === 1
          ? standalone + "\nLe document retenu est " + target[0].name + ". Identifie-le au début du compte rendu."
          : standalone;
        const controller = new AbortController();
        summaryController.current = controller;
        setCanStopSummary(true);
        result = await summarizeDocuments(task, target, (status) => {
          if (!controller.signal.aborted) setAnalysisStatus(status);
        }, profile, controller.signal);
        controller.signal.throwIfAborted();
        if (result) {
          const citedDocuments = new Set(result.sources.map(({ documentId }) => documentId));
          const uncited = target.filter(({ id }) => !citedDocuments.has(id));
          if (uncited.length) {
            result = { ...result, text: `${result.text}\n\nDocuments sans passage cité dans cette synthèse : ${uncited.map(({ name }) => name).join(", ")}.` };
          }
        }
      } else if (scopeQuestion) {
        result = await describeDocumentScope(standalone, candidates, profile);
      } else {
        result = await converse(standalone, {
          project: activeProject, profile, documents: candidates, activeDocument: document,
          selectedZone: inferredZone, inventory, inventories, history: turns.filter((turn) => !turn.web),
          search: (query) => {
            const matches = questionZone ? [] : namedDocuments(query, candidates);
            return findProjectPassages(query, matches.length ? matches : candidates, questionZone);
          },
        }, setDraft, (seconds) => setAnalysisStatus(`Quota Cloud · nouvelle tentative dans ${seconds} s…`));
      }
      if (!result) {
        await recordAnswer({ text: "Les passages sélectionnés ne suffisent pas pour donner une réponse sourcée.", sources: [] });
        return;
      }
      await recordAnswer(result);
    } catch (err) {
      setAnswerError(summaryController.current?.signal.aborted
        ? "Synthèse interrompue. La question est disponible pour une nouvelle tentative."
        : appCheckErrorMessage(err) ?? cloudQuotaMessage(err) ?? (err instanceof Error ? err.message : "L’analyse Cloud a échoué."));
    } finally {
      summaryController.current = null;
      setCanStopSummary(false);
      setAsking(false);
      setAnalysisStatus("");
      setDraft("");
    }
  }

  return (
    <section className={`project-workspace ${inspecting && document && ["resources", "assistant", "map"].includes(view) ? "with-inspector" : ""}`}
      aria-label="Espace de travail du projet">
      <section className="work-screen resource-screen" hidden={view !== "resources"} aria-label="Bibliothèque du projet">
      <div className={`upload-zone panel${dragging ? " is-dragging" : ""}`}
        onDragOver={(event) => { event.preventDefault(); if (!restoring && !loading && !asking) setDragging(true); }}
        onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          if (restoring || loading || asking) return;
          const files = Array.from(event.dataTransfer.files);
          if (files.length) void importResources(files);
        }}>
      <img src={uploadIcon} alt="" />
      <h2>Ajouter des ressources</h2>
      <p>Dépose tes documents et tes GeoJSON ensemble. Les couches géographiques sont détectées automatiquement.</p>
      <label className="button button-primary upload-label" htmlFor="project-documents">Choisir des fichiers</label>
      <input className="upload-input" id="project-documents" aria-label="Choisir les ressources à importer"
        type="file" multiple accept={resourceExtensions} disabled={restoring || loading || asking}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          if (files.length) void importResources(files);
        }} />
      </div>
      <p role="status">{restoring ? "Restauration des ressources…" : status}</p>
      {storageError && <p role="alert">{storageError}</p>}
      {importErrors.length > 0 && (
        <ul role="alert">{importErrors.map((message, index) => <li key={index}>{message}</li>)}</ul>
      )}
      <div className="panel resource-library">
        <div className="panel-heading"><h2>Bibliothèque</h2><span className="status-pill">{documents.length + layers.length} ressource(s)</span></div>
        <label htmlFor="resource-filter">Filtrer les ressources</label>
        <input id="resource-filter" type="search" value={resourceQuery} placeholder="Nom de fichier"
          onChange={(event) => setResourceQuery(event.target.value)} />
        {!visibleDocuments.length && !visibleLayers.length && <p className="muted">{documents.length + layers.length ? "Aucun fichier ne correspond au filtre." : "Aucune ressource ajoutée."}</p>}
        {visibleDocuments.length + visibleLayers.length > 0 && <div className="table-scroll"><table>
          <thead><tr><th scope="col">Ressource</th><th scope="col">Contenu</th><th scope="col">État</th><th scope="col">Actions</th></tr></thead>
          <tbody>{visibleDocuments.map((item) => <tr key={item.id}>
            <td><span className="file-label"><img src={documentIcon} alt="" />{item.name}</span></td>
            <td>{item.pages.length} {resourceLocation(item.name).toLowerCase()}(s)</td>
            <td>{(() => {
              const blank = item.pages.filter(({ text }) => !text.trim()).length;
              if (blank === 0 && item.pages.length) return "Prêt";
              if (blank === item.pages.length) return "Aucun texte extrait";
              return `${blank} ${isPdf(item.name) ? "page(s)" : "section(s)"} sans texte`;
            })()}</td>
            <td><div className="button-row">
              <button type="button" disabled={loading || asking} onClick={() => { openDocument(item.id); showReader(); }}>Aperçu</button>
              <button type="button" className="button-danger" disabled={loading || asking}
                aria-label={`Retirer ${item.name}`} onClick={() => {
                  setPendingDelete(item);
                  setStorageError("");
                  deleteDialog.current?.showModal();
                }}>Retirer</button>
            </div></td>
          </tr>)}
          {visibleLayers.map((layer) => <tr key={layer.id}>
            <td><span className="file-label"><img src={mapIcon} alt="" />{layer.name}</span></td>
            <td>{layer.data.features.length} objet(s) géographique(s)</td>
            <td>Prête pour la carte</td>
            <td><button type="button" onClick={() => {
              setMapLayerId(layer.id);
              setMapCode(undefined);
              setSelectedZone(undefined);
              onNavigate("map");
            }}>Afficher sur la carte</button></td>
          </tr>)}</tbody>
        </table></div>}
      </div>
      </section>
      {document && (
        <aside className="source-inspector panel" aria-label="Aperçu documentaire"
          hidden={!inspecting || !["resources", "assistant", "map"].includes(view)}>
          <div className="panel-heading"><h2>Aperçu du document</h2>
            <button type="button" onClick={() => setInspecting(false)}>Fermer</button>
          </div>
          <label htmlFor="active-document">Document ouvert</label>{" "}
          <select id="active-document" value={document.id} disabled={loading || asking}
            onChange={(event) => openDocument(event.target.value)}>
            {documents.map((item) => (
              <option key={item.id} value={item.id}>{item.name} · {item.pages.length} {resourceLocation(item.name).toLowerCase()}(s)</option>
            ))}
          </select>
          <h3>{document.name}</h3>
          {document.original && <button type="button" onClick={() => {
            if (document.original) downloadFile(document.original, document.name);
          }}>Télécharger l’original</button>}
          {document.original && isPdf(document.name) && page && <button type="button" onClick={() => {
            if (!document.original) return;
            const url = URL.createObjectURL(document.original.slice(0, document.original.size, "application/pdf"));
            window.open(`${url}#page=${page.number}`, "_blank", "noopener,noreferrer");
            setTimeout(() => URL.revokeObjectURL(url), 60_000);
          }}>Ouvrir la page dans le PDF</button>}
          {!document.pages.some((item) => item.text) && (
            <p>Aucun texte extractible. Ce document peut être un PDF numérisé.</p>
          )}
          {unreadablePages.length > 0 && <details>
            <summary>{unreadablePages.length} {location.toLowerCase()}(s) sans texte extrait</summary>
            <div className="button-row">{unreadablePages.map(({ index, number }) => (
              <button key={index} type="button" aria-current={pageNumber === index + 1 ? "page" : undefined}
                onClick={() => { setPageNumber(index + 1); pageViewer.current?.focus(); }}>{location} {number}</button>
            ))}</div>
          </details>}
          <p><label htmlFor="pdf-search">Rechercher dans le document</label></p>
          <input id="pdf-search" type="search" value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setShowAllMatches(false);
            }} />
          {patterns.length > 0 && (
            <div style={{ marginBlock: "0.5rem" }}>
              <p role="status">{matches.length ? `${matches.length} ${location.toLowerCase()}(s) trouvée(s)` : "Aucun résultat."}</p>
              {visibleMatches.map((item) => (
                <button key={item.number} type="button" aria-current={pageNumber === item.number ? "page" : undefined}
                  onClick={() => setPageNumber(item.number)} style={{ margin: "0.2rem" }}>
                  {location} {item.number}
                </button>
              ))}
              {matches.length > 10 && (
                <button type="button" onClick={() => setShowAllMatches(!showAllMatches)}>
                  {showAllMatches ? "Afficher moins de résultats" : `Afficher les ${matches.length} résultats`}
                </button>
              )}
            </div>
          )}
          <button disabled={pageNumber === 1} onClick={() => setPageNumber(pageNumber - 1)}>{location} précédente</button>{" "}
          <span>{location} {pageNumber} sur {document.pages.length}</span>{" "}
          <button disabled={pageNumber === document.pages.length} onClick={() => setPageNumber(pageNumber + 1)}>{location} suivante</button>
          <div ref={pageViewer} tabIndex={-1} className="document-paper">
            {page?.text || "Aucun texte extractible ici."}
          </div>
        </aside>
      )}
      <section className="work-screen map-screen" hidden={view !== "map"} aria-label="Carte du projet">
      <div className="panel map-panel">
        <ZoningMap projectId={projectId} layers={layers} onAddResources={() => onNavigate("resources")}
          onZoneChange={setSelectedZone} onInventoryChange={setInventory} onInventoriesChange={setInventories}
          layerId={mapLayerId} onLayerChange={setMapLayerId} filterCode={mapCode} onFilterChange={setMapCode} />
      </div>
      {selectedZone?.code && (
        <section className="panel zone-articles" aria-labelledby="zone-articles">
          <h3 id="zone-articles">Articles de la zone {selectedZone.code}</h3>
          {!document && <p>Importe le règlement PDF correspondant pour rechercher les articles de cette zone.</p>}
          {document && (
            <>
              {!matchingRegulation && (matchingDocument
                ? <button type="button" disabled={loading || asking} onClick={() => openDocument(matchingDocument.id)}>
                  Ouvrir le règlement associé
                </button>
                : <p>La couche référence le règlement {selectedZone.filename}.</p>)}
              {matchingRegulation && zoneArticles.length === 0 && <p>Aucun titre d’article correspondant à ce code dans le PDF importé.</p>}
              {zoneArticles.length > 0 && (
                <p><button type="button" disabled={asking || loading || discussionBusy} onClick={() => {
                  if (!discussionId) {
                    void createDiscussion(selectedZone);
                    return;
                  }
                  onNavigate("assistant");
                  setQuestionZone(selectedZone);
                  setAnswerError("");
                  requestAnimationFrame(() => questionInput.current?.focus());
                }}>Poser une question sur la zone {selectedZone.code}</button></p>
              )}
              {zoneArticles.map(([article, number]) => (
                <button type="button" key={article} style={{ margin: "0.2rem" }} onClick={() => {
                  setPageNumber(number);
                  showReader();
                }}>
                  {article.toUpperCase()} · Page {number}
                </button>
              ))}
            </>
          )}
        </section>
      )}
      </section>
      <section className="work-screen overview-screen" hidden={view !== "overview"} aria-label="Vue d’ensemble du projet">
        <dl className="stat-grid">
          <div><dt>Documents</dt><dd>{documents.length}</dd></div>
          <div><dt>Pages PDF</dt><dd>{pageCount}</dd></div>
          {sectionCount > 0 && <div><dt>Sections de texte</dt><dd>{sectionCount}</dd></div>}
          <div><dt>Discussions</dt><dd>{discussions.length}</dd></div>
          {inventory && (
            <>
              <div><dt>Polygones importés</dt><dd>{inventory.polygonCount}</dd></div>
              {inventory.pointCount > 0 && <div><dt>Objets ponctuels</dt><dd>{inventory.pointCount}</dd></div>}
              <div><dt>Codes de zone distincts</dt><dd>{inventory.codes.length}</dd></div>
            </>
          )}
        </dl>
        <div className="shortcut-grid">
          <button type="button" onClick={() => onNavigate("resources")}><img src={uploadIcon} alt="" /> Gérer les ressources</button>
          <button type="button" onClick={() => onNavigate("assistant")}><img src={chatIcon} alt="" /> Ouvrir l’assistant</button>
          <button type="button" onClick={() => onNavigate("map")}><img src={mapIcon} alt="" /> Consulter la carte</button>
        </div>
        {documents.length > 0 && (
          <div className="panel table-scroll activity-panel">
          <h2>Documents du projet</h2>
          <table>
            <thead><tr><th scope="col">Document</th><th scope="col">Contenu</th></tr></thead>
            <tbody>{documents.map((item) => <tr key={item.id}><td>{item.name}</td><td>{item.pages.length} {resourceLocation(item.name).toLowerCase()}(s)</td></tr>)}</tbody>
          </table></div>
        )}
        {turns.length > 0 && <div className="panel activity-panel">
          <h2>Dernier échange de la discussion ouverte</h2>
          <p>{turns.at(-1)?.question}</p>
          <button type="button" onClick={() => onNavigate("assistant")}>Reprendre la discussion</button>
        </div>}
        {(notes.length > 0 || noteError) && <section className="panel activity-panel" aria-label="Livrables du projet">
          <h2>Livrables</h2>
          {noteError && <p role="alert">{noteError}</p>}
          {notes.map((note) => <details key={note.id}>
            <summary>{note.title} · {new Date(note.createdAt).toLocaleDateString("fr-FR")}</summary>
            <DiscussionText text={note.markdown} renderInline={(line) => line} />
            <div className="button-row">
              <button type="button" onClick={() => downloadFile(
                new Blob([note.markdown], { type: "text/markdown;charset=utf-8" }), `note-${note.id}.md`
              )}>Télécharger la note</button>
              {discussions.some(({ id }) => id === note.discussionId) &&
                <button type="button" disabled={asking || discussionBusy}
                  onClick={() => void openDiscussion(note.discussionId)}>Reprendre la discussion</button>}
              {note.mapLayerId && <button type="button" onClick={() => {
                setMapLayerId(note.mapLayerId);
                setMapCode(note.mapCode);
                onNavigate("map");
              }}>Ouvrir la carte</button>}
              {note.sources.map((source) => <button type="button" key={source.id} disabled={loading || asking || restoring}
                onClick={() => { onNavigate("resources"); openCitation(source); }}>
                {source.filename} · {resourceLocation(source.filename)} {source.page}
              </button>)}
            </div>
          </details>)}
        </section>}
        <details className="panel activity-panel">
          <summary>Contexte et compétences de l’assistant</summary>
          {preferences && <form className="assistant-settings" onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            const next = {
              territory: String(data.get("territory") ?? "").trim(),
              description: String(data.get("description") ?? "").trim(),
              instructions: String(data.get("instructions") ?? "").trim(),
              skills: data.getAll("skills").filter((skill): skill is AssistantSkill => typeof skill === "string" && Object.hasOwn(assistantSkills, skill)),
            };
            setPreferencesStatus("Enregistrement…");
            void saveWorkspace(`assistant-settings:${projectId}`, next).then(() => {
              setPreferences(next);
              setPreferencesStatus("Réglages enregistrés.");
            }).catch(() => setPreferencesStatus("Impossible d’enregistrer les réglages."));
          }}>
            <label htmlFor="assistant-territory">Territoire</label>
            <input id="assistant-territory" name="territory" maxLength={120} defaultValue={preferences.territory} />
            <label htmlFor="assistant-description">Contexte du projet</label>
            <textarea id="assistant-description" name="description" rows={3} maxLength={1000} defaultValue={preferences.description} />
            <label htmlFor="assistant-instructions">Consignes de réponse</label>
            <textarea id="assistant-instructions" name="instructions" rows={3} maxLength={1000} defaultValue={preferences.instructions}
              placeholder="Ex. Sépare les règles, les exceptions et les points à vérifier." />
            <fieldset><legend>Compétences à mobiliser</legend>
              {Object.entries(assistantSkills).map(([id, skill]) => <label key={id}>
                <input type="checkbox" name="skills" value={id} defaultChecked={preferences.skills.includes(id as AssistantSkill)} /> {skill.label}
              </label>)}
            </fieldset>
            <p className="muted">Ces réglages sont propres au projet et accompagnent les demandes envoyées à Gemini Cloud.</p>
            <button type="submit" disabled={asking} className="button-primary">Enregistrer les réglages</button>
          </form>}
          {preferencesStatus && <p role="status">{preferencesStatus}</p>}
        </details>
      </section>

      {discussionTarget && createPortal(<div className="discussion-navigation">
        <button className="button-primary" type="button" disabled={discussionBusy || asking} onClick={() => void createDiscussion()}>＋ Nouvelle discussion</button>
        {discussions.length > 0 && <nav aria-label="Historique des discussions">
          {discussions.map((discussion) => <button className="nav-button" type="button" key={discussion.id}
            disabled={discussionBusy || asking} aria-current={view === "assistant" && discussionId === discussion.id ? "page" : undefined}
            onClick={() => void openDiscussion(discussion.id)}><img src={chatIcon} alt="" />{discussion.title}</button>)}
        </nav>}
      </div>, discussionTarget)}
      <section className="work-screen assistant-screen" hidden={view !== "assistant"} aria-label="Discussions du projet">
        {discussionError && <p role="alert">{discussionError}</p>}
        {!discussionId && <div className="empty-state panel">
          <img src={chatIcon} alt="" /><h2>Ouvre une discussion</h2>
          <p>Pose une question sur le projet, compare tes documents ou demande une synthèse.</p>
          <button className="button-primary" type="button" disabled={discussionBusy || asking} onClick={() => void createDiscussion()}>Nouvelle discussion</button>
        </div>}
        {discussionId && (
          <>
          <div className="assistant-heading"><h2 id="discussion-title">{discussions.find((item) => item.id === discussionId)?.title}</h2></div>
          <div ref={thread} className="discussion-thread" role="region" aria-labelledby="discussion-title" tabIndex={0} aria-live="polite">
            {!turns.length && !asking && <p className="thread-empty">Pose une question sur le projet ou demande une synthèse de ses documents.</p>}
            {turns.map((answer) => answer.web
              ? <WebResearchResult key={answer.id} question={answer.question}
                result={{ ...answer.web, suggestions: webSuggestions?.id === answer.id ? webSuggestions.html : undefined }} />
              : (
            <article className="discussion-turn" key={answer.id}>
              <p className="question-bubble">{answer.question}</p>
              <div className="answer-card panel"><div className="panel-heading">
                <small className="answer-label">UrbanDoc Assistant</small>
                {answer.inferenceSource && <span className="status-pill">Source réelle · {answer.inferenceSource.toUpperCase()}</span>}
              </div>
              <DiscussionText text={answer.text} renderInline={(line) =>
                line.split(/(\[(?:[PS]\d+)(?:\s*,\s*[PS]\d+)*\]|\*\*[^*\n]+\*\*)/g).map((part, index) => {
                  if (part.startsWith("**") && part.endsWith("**")) return <strong key={index}>{part.slice(2, -2)}</strong>;
                  const references = /^\[([PS]\d+(?:\s*,\s*[PS]\d+)*)\]$/.exec(part);
                  if (!references) return part;
                  const ids = references[1].split(/\s*,\s*/);
                  const sources = ids.map((id) => answer.sources.find((source) => source.id === id))
                    .filter((source) => source !== undefined);
                  if (!sources.length) return part;
                  return <Fragment key={index}>{sources.map((source) => (
                    <button key={source.id} type="button" title={source.filename}
                      aria-label={`${source.filename}, ${resourceLocation(source.filename).toLowerCase()} ${source.page}`}
                      disabled={loading || asking || restoring}
                      onClick={() => openCitation(source)}>
                      [{answer.sources.indexOf(source) + 1}]
                    </button>
                  ))}</Fragment>;
                })} />
              {answer.view && <button type="button" onClick={() => {
                if (answer.view === "map") {
                  setMapCode(answer.mapCode);
                  if (answer.mapLayerId) setMapLayerId(answer.mapLayerId);
                  setSelectedZone(undefined);
                  onNavigate("map");
                } else {
                  onNavigate("overview");
                }
              }}>{answer.view === "map" ? "Ouvrir la carte" : "Ouvrir le tableau de bord"}</button>}
              {answer.layer && <p>Source · {answer.layer} · Calcul local</p>}
              <button type="button" onClick={() => {
                const citations = answer.sources.map((source) =>
                  `- [${source.id}] ${source.filename} · ${resourceLocation(source.filename)} ${source.page} · référence ${source.documentId}\n\n> ${source.text.replace(/\n/g, "\n> ")}`);
                const note = [`# ${project.name}`, answer.question, answer.text,
                  answer.layer ? `Couche · ${answer.layer}` : "",
                  citations.length ? `## Sources\n\n${citations.join("\n\n")}` : ""].filter(Boolean).join("\n\n");
                downloadFile(new Blob([note], { type: "text/markdown;charset=utf-8" }), `note-${answer.id}.md`);
              }}>Exporter la réponse</button>
              {answer.sources.length > 0 && (
                <details>
                  <summary>Passages cités</summary>
                  {answer.sources.map((source) => (
                    <div key={source.id}>
                      <button type="button" disabled={loading || asking || restoring}
                        onClick={() => openCitation(source)}>{source.filename} · {resourceLocation(source.filename)} {source.page}</button>
                      <details>
                        <summary>Voir l’extrait</summary>
                        <blockquote>{source.text}</blockquote>
                      </details>
                    </div>
                  ))}
                </details>
              )}
              </div>
            </article>
            ))}
            {draft && <div aria-live="off">
              <p>Réponse en cours de rédaction</p>
              <p style={{ whiteSpace: "pre-wrap" }}>{draft}</p>
            </div>}
          </div>
          <form className="composer panel" onSubmit={(event) => { event.preventDefault(); void askDocument(); }}>
            {questionZone && (
              <p>Zone de recherche <strong>{questionZone.code}</strong>{" "}
                <button type="button" disabled={asking} onClick={() => {
                  setQuestionZone(undefined);
                  setAnswerError("");
                }}>Retirer le filtre</button>
              </p>
            )}
            <label htmlFor="pdf-question">Poser une question</label>
            <div className="composer-entry">
              <input ref={questionInput} id="pdf-question" value={question} maxLength={300}
                disabled={asking || loading || discussionBusy}
                onChange={(event) => setQuestion(event.target.value)}
                placeholder="Ex. Résume les documents du projet" />
              <button className="button-primary" disabled={asking || loading || discussionBusy || !question.trim()}>
                {asking ? "Analyse en cours…" : "Envoyer"}
              </button>
            </div>
            <div className="composer-options"><label>
              <input type="checkbox" checked={cloudAllowed} disabled={asking} onChange={(event) => {
                const allowed = event.target.checked;
                setCloudAllowed(allowed);
                if (!allowed) setWebMode(false);
                try { localStorage.setItem(`urbandoc.cloud:${projectId}`, allowed ? "on" : "off"); } catch { /* Session preference remains active. */ }
              }} /> Autoriser Gemini Cloud
            </label>
            <label><input type="checkbox" checked={cloudAllowed && webMode} disabled={!cloudAllowed || asking}
              onChange={(event) => setWebMode(event.target.checked)} /> Recherche web</label>
            <details className="composer-privacy">
              <summary>Données envoyées</summary>
              <p>{cloudAllowed && webMode
                ? "La recherche web reçoit le texte de la question. La réponse et ses liens sont enregistrés dans la discussion."
                : "L’autorisation Gemini Cloud s’applique à ce projet. Gemini peut recevoir le contexte, les échanges récents et des extraits. Une synthèse peut transmettre les documents concernés par lots."}</p>
            </details></div>
            {analysisStatus && <p role="status">{analysisStatus}</p>}
            {asking && canStopSummary &&
              <button type="button" onClick={() => {
                summaryController.current?.abort();
                setCanStopSummary(false);
                setAnalysisStatus("Arrêt demandé. Le lot déjà envoyé peut se terminer.");
              }}>Arrêter la synthèse</button>}
            {answerError && <p role="alert">{answerError}</p>}
          </form>
          </>
        )}
      </section>
      <dialog ref={deleteDialog} className="project-dialog" aria-labelledby="delete-document-heading">
        <h2 id="delete-document-heading">Retirer ce document ?</h2>
        <p>{pendingDelete?.name}</p>
        <p>Les discussions restent accessibles. Les citations de ce document ne pourront plus ouvrir la source.</p>
        {storageError && <p role="alert">{storageError}</p>}
        <div className="button-row dialog-actions">
          <button type="button" disabled={loading} onClick={() => deleteDialog.current?.close()}>Annuler</button>
          <button type="button" className="button-danger" disabled={loading} onClick={() => void removeDocument()}>Retirer du projet</button>
        </div>
      </dialog>
    </section>
  );
}
