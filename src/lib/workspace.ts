type WorkspaceKey = "regulation" | "zoning" | "projects" | `documents:${string}` | `zoning:${string}`
  | `layers:${string}` | `layer-code:${string}:${string}` | `discussions:${string}` | `messages:${string}:${string}`
  | `assistant-settings:${string}` | `notes:${string}`;
export const legacyProjectId = "legacy";
const storeName = "workspace";
const projectCollections = ["documents", "zoning", "layers", "layer-code", "discussions", "messages", "assistant-settings", "notes"] as const;
type Collection = (typeof projectCollections)[number];
export type ProjectRecord = { collection: Collection; entry?: string; value: unknown };

export async function snapshotProject(id: string): Promise<ProjectRecord[]> {
  const database = await openWorkspace();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(storeName, "readonly");
      const store = transaction.objectStore(storeName);
      const records: ProjectRecord[] = [];
      for (const collection of projectCollections) {
        const key = `${collection}:${id}`;
        if (collection === "messages" || collection === "layer-code") {
          const prefix = key + ":";
          const request = store.openCursor(IDBKeyRange.bound(prefix, key + ";", false, true));
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) return;
            records.push({ collection, entry: String(cursor.key).slice(prefix.length), value: cursor.value });
            cursor.continue();
          };
        } else {
          const request = store.get(key);
          request.onsuccess = () => {
            if (request.result !== undefined) records.push({ collection, value: request.result });
          };
        }
      }
      if (id === legacyProjectId) {
        const regulation = store.get("regulation");
        const zoning = store.get("zoning");
        transaction.oncomplete = () => {
          if (regulation.result && !records.some(({ collection }) => collection === "documents")) {
            records.push({ collection: "documents", value: [{ ...regulation.result, id: legacyProjectId }] });
          }
          if (zoning.result && !records.some(({ collection }) => collection === "layers" || collection === "zoning")) {
            records.push({ collection: "zoning", value: zoning.result });
          }
          resolve(records);
        };
      } else transaction.oncomplete = () => resolve(records);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
}

export async function restoreProject<T extends { id: string }>(project: T, records: ProjectRecord[]): Promise<T[]> {
  const database = await openWorkspace();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(storeName, "readwrite");
      const store = transaction.objectStore(storeName);
      for (const { collection, entry, value } of records) {
        store.put(value, entry === undefined ? `${collection}:${project.id}` : `${collection}:${project.id}:${entry}`);
      }
      const request = store.get("projects");
      let projects: T[] = [];
      request.onsuccess = () => {
        projects = [...(request.result ?? []), project];
        store.put(projects, "projects");
      };
      transaction.oncomplete = () => resolve(projects);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
}

export function createWorkspaceId(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

export function workspaceErrorMessage(error: unknown, fallback: string): string {
  if (!(error instanceof DOMException)) return fallback;
  switch (error.name) {
    case "SecurityError":
    case "NotAllowedError":
      return "Le navigateur bloque le stockage local. Autorise les données de site pour cette adresse, puis réessaie.";
    case "QuotaExceededError":
      return "Le stockage disponible est insuffisant. Libère de l’espace sans effacer les données UrbanDoc, puis réessaie.";
    case "InvalidStateError":
      return "Le stockage UrbanDoc est momentanément indisponible. Recharge la page, puis réessaie.";
    default:
      return fallback;
  }
}

function openWorkspace(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("urbandoc");
    let blocked = false;
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onblocked = () => {
      blocked = true;
      reject(new DOMException("Stockage UrbanDoc bloqué.", "InvalidStateError"));
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      if (blocked) database.close();
      else resolve(database);
    };
    request.onerror = () => reject(request.error);
  });
}

async function accessWorkspace<T>(
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const database = await openWorkspace();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(storeName, mode);
      const request = operation(transaction.objectStore(storeName));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error ?? request.error ?? new Error("Transaction annulée."));
    });
  } finally {
    database.close();
  }
}

export function readWorkspace<T>(key: WorkspaceKey): Promise<T | undefined> {
  return accessWorkspace("readonly", (store) => store.get(key));
}

export async function saveWorkspace(key: WorkspaceKey, value: unknown) {
  await accessWorkspace("readwrite", (store) => store.put(value, key));
}

export async function appendWorkspace<T>(key: WorkspaceKey, value: T, initial: T[] = []): Promise<T[]> {
  const database = await openWorkspace();
  try {
    return await new Promise<T[]>((resolve, reject) => {
      const transaction = database.transaction(storeName, "readwrite");
      const store = transaction.objectStore(storeName);
      const request = store.get(key);
      let updated: T[] = [];
      request.onsuccess = () => {
        updated = [...(request.result ?? initial), value];
        store.put(updated, key);
      };
      transaction.oncomplete = () => resolve(updated);
      transaction.onabort = () => reject(transaction.error ?? new Error("Transaction annulée."));
    });
  } finally {
    database.close();
  }
}

export async function removeWorkspaceEntry<T extends { id: string }>(key: WorkspaceKey, id: string, initial: T[]) {
  const database = await openWorkspace();
  try {
    return await new Promise<T[]>((resolve, reject) => {
      const transaction = database.transaction(storeName, "readwrite");
      const store = transaction.objectStore(storeName);
      const request = store.get(key);
      let remaining: T[] = [];
      request.onsuccess = () => {
        remaining = (request.result as T[] | undefined ?? initial).filter((entry) => entry.id !== id);
        store.put(remaining, key);
      };
      transaction.oncomplete = () => resolve(remaining);
      transaction.onabort = () => reject(transaction.error ?? new Error("Transaction annulée."));
    });
  } finally {
    database.close();
  }
}
