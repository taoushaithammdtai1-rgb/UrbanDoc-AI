import { useEffect, useRef, useState, type ReactNode } from "react";
import PdfImport from "./PdfImport";
import { createWorkspaceId, workspaceErrorMessage, appendWorkspace, legacyProjectId, readWorkspace, restoreProject } from "./lib/workspace";
import type { ConversationProject } from "./lib/conversation";
import { workspaceTitles, type WorkspaceView } from "./WorkspaceNavigation";
import logo from "./assets/urbandoc/logo-horizontal.svg";
import projectsIcon from "./assets/urbandoc/projects.svg";
import documentsIcon from "./assets/urbandoc/documents.svg";
import chatIcon from "./assets/urbandoc/chat.svg";
import mapIcon from "./assets/urbandoc/map.svg";
import labIcon from "./assets/urbandoc/lab.svg";

const icons = { projects: projectsIcon, overview: projectsIcon, resources: documentsIcon,
  assistant: chatIcon, map: mapIcon, lab: labIcon };
const navigation: WorkspaceView[] = ["overview", "resources", "assistant", "map", "lab"];

type Project = ConversationProject & { id: string };
const existingProject: Project = { id: legacyProjectId, name: "Dossier importé" };
const activeProjectKey = "urbandoc.activeProject";

function storedProject() {
  try {
    return localStorage.getItem(activeProjectKey) ?? "";
  } catch {
    return "";
  }
}

export default function Projects({ availability, laboratory }: { availability: string; laboratory: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const screenTitle = useRef<HTMLHeadingElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const [view, setView] = useState<WorkspaceView>("projects");
  const [workspaceOpened, setWorkspaceOpened] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [discussionTarget, setDiscussionTarget] = useState<HTMLDivElement | null>(null);
  const [resourceCounts, setResourceCounts] = useState<Record<string, number>>({});
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeId, setActiveId] = useState(storedProject);
  const [name, setName] = useState("");
  const [territory, setTerritory] = useState("");
  const [description, setDescription] = useState("");
  const [restoring, setRestoring] = useState(true);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [hasExisting, setHasExisting] = useState(false);
  const archiveInput = useRef<HTMLInputElement>(null);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveError, setArchiveError] = useState("");
  const [archiveStatus, setArchiveStatus] = useState("");
  const activeProject = projects.find((project) => project.id === activeId) ?? projects[0];

  useEffect(() => {
    let active = true;
    void Promise.all([
      readWorkspace<Project[]>("projects"),
      readWorkspace("regulation"),
      readWorkspace("zoning"),
    ]).then(([saved, regulation, zoning]) => {
      if (!active) return;
      const legacy = Boolean(regulation || zoning);
      setHasExisting(legacy);
      setProjects([...(legacy ? [existingProject] : []), ...(saved ?? [])]);
    }).catch((cause: unknown) => {
      if (active) setError(workspaceErrorMessage(cause, "Impossible de restaurer les projets enregistrés."));
    }).finally(() => {
      if (active) setRestoring(false);
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (view !== "projects") return;
    let active = true;
    void Promise.allSettled(projects.map(async ({ id }) => {
      const [docs, layers] = await Promise.all([
        readWorkspace<unknown[]>(`documents:${id}`),
        readWorkspace<unknown[]>(`layers:${id}`),
      ]);
      const documentCount = docs?.length ?? Number(id === legacyProjectId && Boolean(await readWorkspace("regulation")));
      const layerCount = layers?.length ?? Number(Boolean(await readWorkspace(`zoning:${id}`)
        ?? (id === legacyProjectId ? await readWorkspace("zoning") : undefined)));
      return [id, documentCount + layerCount] as const;
    })).then((results) => {
      if (active) setResourceCounts(Object.fromEntries(results.flatMap((result) => result.status === "fulfilled" ? [result.value] : [])));
    });
    return () => { active = false; };
  }, [projects, view]);

  function navigate(next: WorkspaceView) {
    setView(next);
    if (next !== "projects" && next !== "lab") setWorkspaceOpened(true);
    setMobileOpen(false);
    requestAnimationFrame(() => screenTitle.current?.focus());
  }

  function openProject(id: string) {
    setActiveId(id);
    navigate("overview");
    try {
      localStorage.setItem(activeProjectKey, id);
      localStorage.setItem(`urbandoc.opened:${id}`, new Date().toISOString());
    } catch {
      // The current selection remains usable if browser storage is restricted.
    }
  }

  async function createProject() {
    if (!name.trim() || restoring || creating) return;
    setCreating(true);
    setError("");
    try {
      const project = { id: createWorkspaceId(), name: name.trim(),
        territory: territory.trim() || undefined, description: description.trim() || undefined };
      const saved = await appendWorkspace("projects", project);
      setProjects([...(hasExisting ? [existingProject] : []), ...saved]);
      openProject(project.id);
      dialog.current?.close();
      setName("");
      setTerritory("");
      setDescription("");
    } catch (cause) {
      console.error("Échec de l’enregistrement du projet UrbanDoc", cause);
      setError(workspaceErrorMessage(cause, "Impossible d’enregistrer ce projet dans le navigateur."));
    } finally {
      setCreating(false);
    }
  }

  async function transferProject(file?: File) {
    if (archiveBusy || (!file && !activeProject)) return;
    setArchiveBusy(true);
    setArchiveError("");
    setArchiveStatus(file ? "Restauration du projet…" : "Préparation de l’archive…");
    try {
      const { exportProject, readProjectArchive } = await import("./lib/projectArchive");
      if (file) {
        const { project, records } = await readProjectArchive(file);
        const restored = { ...project, id: createWorkspaceId() };
        const saved = await restoreProject(restored, records);
        setProjects([...(hasExisting ? [existingProject] : []), ...saved]);
        openProject(restored.id);
        setArchiveStatus("Projet restauré.");
      } else if (activeProject) {
        const missing = await exportProject(activeProject);
        setArchiveStatus(missing
          ? `Archive prête. ${missing} ressource(s) incluse(s) sous forme de texte extrait ou de géométrie, car leur original n’a pas été conservé.`
          : "Téléchargement de l’archive lancé.");
      }
    } catch (cause) {
      setArchiveError(workspaceErrorMessage(cause, cause instanceof Error ? cause.message : "Le transfert du projet a échoué."));
      setArchiveStatus("");
    } finally {
      setArchiveBusy(false);
    }
  }

  return (
    <div className="workspace" onKeyDown={(event) => {
      if (event.key === "Escape" && mobileOpen) {
        setMobileOpen(false);
        menuButton.current?.focus();
      }
    }}>
      <a className="skip-link" href="#workspace-main">Aller au contenu</a>
      <header className="workspace-header">
        <button ref={menuButton} type="button" className="mobile-menu" aria-expanded={mobileOpen}
          aria-controls="workspace-sidebar" onClick={() => setMobileOpen(!mobileOpen)}>Navigation</button>
        <button type="button" className="brand" onClick={() => navigate("projects")}>
          <img src={logo} alt="UrbanDoc AI · Projets" />
        </button>
        <nav className="breadcrumbs" aria-label="Fil d’Ariane">
          <button type="button" onClick={() => navigate("projects")}>Projets</button>
          {view !== "projects" && activeProject && <span> / {activeProject.name}</span>}
          {view !== "projects" && <span aria-current="page"> / {workspaceTitles[view]}</span>}
        </nav>
        <span className="status-pill header-status" title={`Gemini Nano · ${availability}`}>
          <span className={`status-dot ${availability === "Disponible" ? "is-ready" : ""}`}/> Gemini Nano · {availability}
        </span>
      </header>
      <aside id="workspace-sidebar" className={`workspace-sidebar${mobileOpen ? " is-open" : ""}`}>
        <nav aria-label="Espace de travail">
          <button type="button" className="nav-button" aria-current={view === "projects" ? "page" : undefined}
            onClick={() => navigate("projects")}><img src={projectsIcon} alt="" /> Tous les projets</button>
          {activeProject && <p className="sidebar-project">{activeProject.name}</p>}
          {(activeProject ? navigation : ["lab"] as WorkspaceView[]).map((item) => (
            <button type="button" key={item} className="nav-button" aria-current={view === item ? "page" : undefined}
              onClick={() => navigate(item)}><img src={icons[item]} alt="" />{workspaceTitles[item]}</button>
          ))}
        </nav>
        <div ref={setDiscussionTarget} className="sidebar-discussions" />
      </aside>
      {mobileOpen && <button type="button" className="mobile-scrim" aria-label="Fermer la navigation" onClick={() => {
        setMobileOpen(false);
        menuButton.current?.focus();
      }} />}
      <main className={view === "assistant" ? "workspace-main workspace-main--assistant" : "workspace-main"} id="workspace-main" tabIndex={-1}>
        <div className="screen-heading">
          <div><h1 ref={screenTitle} tabIndex={-1}>{workspaceTitles[view]}</h1>
          {view === "projects" && <p>Retrouve et organise tes dossiers d’urbanisme.</p>}
          {view === "overview" && activeProject?.description && <p>{activeProject.description}</p>}</div>
          {view === "projects" && <div className="button-row">
            <input ref={archiveInput} hidden type="file" accept=".zip" aria-label="Archive de projet UrbanDoc"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) void transferProject(file);
              }} />
            <button type="button" disabled={restoring || archiveBusy || creating}
              onClick={() => archiveInput.current?.click()}>Restaurer un projet</button>
            <button className="button-primary" type="button" disabled={restoring || archiveBusy}
              onClick={() => { setError(""); dialog.current?.showModal(); }}>＋ Nouveau projet</button>
          </div>}
          {view === "overview" && activeProject && <button type="button" disabled={archiveBusy}
            onClick={() => void transferProject()}>Exporter le projet</button>}
        </div>
        {(view === "projects" || view === "overview") && archiveStatus && <p role="status">{archiveStatus}</p>}
        {(view === "projects" || view === "overview") && archiveError && <p role="alert">{archiveError}</p>}
        {view === "projects" && (
          <>
            {restoring && <p role="status">Restauration des projets…</p>}
            {error && <p role="alert">{error}</p>}
            {!restoring && !projects.length && <div className="empty-state panel">
              <img src={projectsIcon} alt="" /><h2>Aucun projet pour le moment</h2>
              <p>Crée un projet pour réunir tes documents et lancer une discussion.</p>
              <button className="button-primary" type="button" onClick={() => dialog.current?.showModal()}>Créer un projet</button>
            </div>}
            <div className="project-grid">
              {projects.map((project) => {
                let opened: string | null = null;
                try { opened = localStorage.getItem(`urbandoc.opened:${project.id}`); } catch { /* Optional metadata. */ }
                return <article className="panel project-card" key={project.id}>
                  <div className="card-icon"><img src={projectsIcon} alt="" /></div>
                  <h2>{project.name}</h2>
                  {project.territory && <p>{project.territory}</p>}
                  <div className="project-card-meta">
                    {resourceCounts[project.id] !== undefined && <span>{resourceCounts[project.id]} ressource(s)</span>}
                    {opened && <span>Ouvert le {new Date(opened).toLocaleDateString("fr-FR")}</span>}
                  </div>
                  <button type="button" onClick={() => openProject(project.id)}>Ouvrir le projet <span aria-hidden="true">→</span></button>
                </article>;
              })}
            </div>
          </>
        )}
        {activeProject && workspaceOpened && (
          <div className="workspace-project-content" hidden={view === "projects" || view === "lab"}>
            <PdfImport key={activeProject.id} projectId={activeProject.id}
              project={{ name: activeProject.name, territory: activeProject.territory, description: activeProject.description }}
              view={view} onNavigate={navigate} discussionTarget={discussionTarget} />
          </div>
        )}
        {view === "lab" && laboratory}
      </main>
      <dialog ref={dialog} className="project-dialog" aria-labelledby="project-dialog-title">
      <form onSubmit={(event) => { event.preventDefault(); void createProject(); }}>
        <h2 id="project-dialog-title">Nouveau projet</h2>
        <label htmlFor="project-name">Nom du projet</label>
        <input id="project-name" placeholder="Nom de la commune ou de l’étude" value={name} maxLength={100}
          onChange={(event) => setName(event.target.value)} />{" "}
        <details>
          <summary>Préciser le territoire ou la description</summary>
          <p><label htmlFor="project-territory">Territoire</label>{" "}
            <input id="project-territory" value={territory} maxLength={120}
              onChange={(event) => setTerritory(event.target.value)} />
          </p>
          <p><label htmlFor="project-description">Description</label>{" "}
            <textarea id="project-description" value={description} maxLength={500}
              onChange={(event) => setDescription(event.target.value)} />
          </p>
        </details>
        {error && <p role="alert">{error}</p>}
        <div className="button-row dialog-actions">
          <button type="button" disabled={creating} onClick={() => dialog.current?.close()}>Annuler</button>
          <button className="button-primary" disabled={restoring || creating || !name.trim()}>
            {creating ? "Création…" : "Créer le projet"}</button>
        </div>
      </form>
      </dialog>
    </div>
  );
}
