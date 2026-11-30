export function readViewCommand(question: string, previousCode?: string) {
  const text = question.trim().toLowerCase().normalize("NFD").replace(/\p{M}/gu, "")
    .replace(/^[¿?!\s]+|[?!.,\s]+$/g, "");
  const command = text.replace(/^(?:et\s+)?(?:(?:peux|pourrais)[- ]tu\s+)?/, "");
  if (/\b(?:cette|la meme) zone\b/.test(command) && /\bcarte\b/.test(command)) {
    return { kind: "map", code: previousCode, needsZone: !previousCode } as const;
  }
  const imperative = command.replace(/^(?:affich(?:e|er)|ouvr(?:e|ir)|montr(?:e|er)|cre(?:e|er)|fais|faire|gener(?:e|er)|dessin(?:e|er))(?:[- ]moi)?\s+/, "");
  const mappedZone = imperative.match(/^(?:la\s+)?zone\s+[\p{L}\p{N}][\p{L}\p{N}_-]{0,31}\s+sur\s+la\s+carte$/u);
  const code = question.match(/\bzone\s+["«]?([\p{L}\p{N}][\p{L}\p{N}_-]{0,31})(?![\p{L}\p{N}_-])/iu)?.[1]?.toUpperCase();
  if (mappedZone && imperative !== command) return { kind: "map", code } as const;
  const view = imperative.match(/^(?:(?:la|une|un|le)\s+)?(carte|tableau de bord)\b/);
  if (!view) return;
  const remainder = imperative.slice(view[0].length);
  if (imperative === command && remainder && !/^\s+(?:de|du|des|pour|sur|avec|stp)\b/.test(remainder)) return;
  if (view[1] === "tableau de bord") return { kind: "dashboard" } as const;
  return { kind: "map", code } as const;
}

export function isProjectNoteCommand(question: string) {
  const text = question.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").trim();
  return /^(?:(?:peux[- ]tu|tu peux)\s+)?(?:\/(?:note)(?:\s|$)|(?:prepare|redige|cree|enregistre|fais)(?:[- ]moi)?\s+(?:une|la)\s+note\b)/.test(text);
}

export function readDocumentAnalysisIntent(question: string) {
  const text = question.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "")
    .replace(/[’‘]/g, "'").trim()
    .replace(/^(?:(?:est-ce que\s+)?(?:tu peux|peux[- ]tu|pourrais[- ]tu|pouvez[- ]vous)\s+|s'il te plait[,.]?\s+)/, "")
    .replace(/^(analys(?:e|er|ez)|resume(?:r|z)?)(?=(?:ces|les|mes|ce|un|le|l'un|l'une)\b)/, "$1 ");
  if (/\barticle\b/.test(text)) return;
  const explicitSummary = /^(?:resume(?:r|z)?|synthes(?:e|es)?|synthetis(?:e|er|ez)|summari[sz]e)\b/.test(text) ||
    /^(?:fais|faire|redig(?:e|er|ez)|prepar(?:e|er|ez)|produi[st]|produire|donn(?:e|er|ez))\b.{0,35}\b(?:un resume(?:r)?|une synthese)\b/.test(text);
  const analysis = /^analys(?:e|er|ez)\b/.test(text) &&
    /\b(?:resume(?:r)?|synthese|(?:les|ces|mes) (?:fichiers|documents|ressources)|(?:ce|un) (?:document|fichier)|(?:un|une) de ces|le projet)\b/.test(text);
  if (!explicitSummary && !analysis) return;
  const oneDocument = /\b(?:l'un|un|l'une|une) (?:de ces|des|de mes|d'entre eux)\b|\b(?:ce|du|un|le) (?:document|pdf|fichier)(?:\s+(?:actif|ouvert|selectionne))?\b|\b(?:this|the active|the current) (?:document|pdf|file)\b/.test(text);
  return oneDocument ? "active" : "project";
}

export function readWebQuery(question: string) {
  const text = question.trim();
  const trigger = text.match(/^\/web(?=\s|$)\s*|^(?:(?:peux[- ]tu|tu peux)\s+)?(?:rechercher?|recherche|chercher?|cherche)\s+sur\s+(?:le\s+web|internet|le\s+net)\b\s*[:–-]?\s*/i);
  return trigger ? text.slice(trigger[0].length).trim() : undefined;
}
