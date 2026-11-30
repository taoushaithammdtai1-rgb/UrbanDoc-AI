export type WorkspaceView = "projects" | "overview" | "resources" | "assistant" | "map" | "lab";

export const workspaceTitles: Record<WorkspaceView, string> = {
  projects: "Projets",
  overview: "Vue d’ensemble",
  resources: "Ressources",
  assistant: "Assistant",
  map: "Carte de zonage",
  lab: "Laboratoire IA",
};
