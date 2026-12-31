import { readStoredComposerDrafts, useComposerDraftStore } from "../composerDraftStore";
import { usePromptStashStore } from "../promptStashStore";

// The server deletes pending uploads after a day, and an in-app recording has no original file
// to attach again, so its bytes stay here (too large for the localStorage drafts) until
// no draft or stashed prompt names it.
const DATABASE_NAME = "t3code:voice-recordings";
const STORE_NAME = "recordings";
// Another tab may have saved a recording its draft has not persisted yet.
const PRUNE_MIN_AGE_MS = 60 * 60 * 1000;

interface StoredRecording {
  readonly file: File;
  readonly savedAt: number;
}

let database: Promise<IDBDatabase> | undefined;

function openDatabase() {
  return (database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.addEventListener("upgradeneeded", () => {
      request.result.createObjectStore(STORE_NAME);
    });
    request.addEventListener("success", () => {
      const db = request.result;
      const forget = () => {
        database = undefined;
        db.close();
      };
      db.addEventListener("close", forget);
      db.addEventListener("versionchange", forget);
      resolve(db);
    });
    request.addEventListener("error", () => {
      database = undefined;
      reject(request.error);
    });
  }));
}

async function withStore<A>(
  mode: IDBTransactionMode,
  use: (store: IDBObjectStore) => IDBRequest<A> | void,
): Promise<A | undefined> {
  const transaction = (await openDatabase()).transaction(STORE_NAME, mode);
  const request = use(transaction.objectStore(STORE_NAME));
  await new Promise<void>((resolve, reject) => {
    transaction.addEventListener("complete", () => resolve());
    transaction.addEventListener("abort", () => reject(transaction.error));
    transaction.addEventListener("error", () => reject(transaction.error));
  });
  return request?.result;
}

const draftFileKey = (id: string) => `draft/${id}`;

function referencedFileKeys(): Set<string> {
  const names = new Set<string>();
  const keep = (file: { readonly name: string; readonly id: string }) => {
    names.add(file.name);
    names.add(draftFileKey(file.id));
  };
  for (const draft of Object.values(useComposerDraftStore.getState().draftsByThreadKey)) {
    for (const file of draft.files) keep(file);
  }
  // Other tabs' drafts reach this tab only through storage.
  for (const draft of readStoredComposerDrafts()) {
    for (const file of draft.files ?? []) keep(file);
  }
  for (const entry of usePromptStashStore.getState().entries) {
    for (const file of entry.files ?? []) keep(file);
  }
  return names;
}

async function pruneRecordings(now: number): Promise<void> {
  const keep = referencedFileKeys();
  await withStore("readwrite", (store) => {
    const request = store.openCursor();
    request.addEventListener("success", () => {
      const cursor = request.result;
      if (!cursor) return;
      const entry = cursor.value as StoredRecording;
      if (!keep.has(String(cursor.key)) && now - entry.savedAt > PRUNE_MIN_AGE_MS) {
        cursor.delete();
      }
      cursor.continue();
    });
  });
}

/** Recording names are unique (`recording-<ms>.wav`), so the name keys the bytes. */
export function saveVoiceRecording(file: File): void {
  saveFile(file.name, file);
}

/** A file attached before the machine is ready has no server upload to restore after a reload. */
export function saveDraftFile(id: string, file: File): void {
  saveFile(draftFileKey(id), file);
}

function saveFile(key: string, file: File): void {
  if (typeof indexedDB === "undefined") return;
  const now = Date.now();
  const entry: StoredRecording = { file, savedAt: now };
  void withStore("readwrite", (store) => store.put(entry, key))
    .then(() => pruneRecordings(now))
    .catch(() => undefined);
}

export async function readDraftFile(file: {
  readonly id: string;
  readonly name: string;
  readonly sizeBytes: number;
}): Promise<File | null> {
  const saved = await readFile(draftFileKey(file.id), file.sizeBytes);
  return saved?.name === file.name ? saved : readVoiceRecording(file);
}

export function readVoiceRecording(file: {
  readonly name: string;
  readonly sizeBytes: number;
}): Promise<File | null> {
  return readFile(file.name, file.sizeBytes);
}

async function readFile(key: string, sizeBytes: number): Promise<File | null> {
  if (typeof indexedDB === "undefined") return null;
  try {
    const entry = await withStore<StoredRecording>("readonly", (store) => store.get(key));
    return entry?.file instanceof File && entry.file.size === sizeBytes ? entry.file : null;
  } catch {
    return null;
  }
}

export function forgetVoiceRecording(name: string, fileId?: string): void {
  if (typeof indexedDB === "undefined") return;
  void withStore("readwrite", (store) => {
    store.delete(name);
    if (fileId) store.delete(draftFileKey(fileId));
  }).catch(() => undefined);
}
