// Structured IndexedDB store for persisting wwwet client configuration:
// 1. `targets` — Per-target config (SSH username, pinned host key fingerprint)
// 2. `prefs`   — Global preferences & shared WebAuthn public key metadata (NO private keys!)

import type { WebAuthnKeyMeta } from './webauthn-ssh.ts';

export const DB_NAME = 'wwwet-state';
export const DB_VERSION = 2;

export const STORE_TARGETS = 'targets';
export const STORE_PREFS = 'prefs';
const LEGACY_STORE_KV = 'kv';

export interface TargetState {
  /** Matches TargetConfig.id from config.json. */
  targetId: string;
  /** Per-target SSH username (e.g. "blmarket" for localhost, "blemx" for bf). */
  username?: string;
  /** Per-target pinned SSH host key fingerprint (SHA256:...). */
  hostKeyFingerprint?: string;
  /** Last modified timestamp (epoch ms). */
  updatedAt: number;
}

export type TargetStatePatch = Partial<Omit<TargetState, 'targetId' | 'updatedAt'>>;

export interface AppPrefs {
  webauthnKey: WebAuthnKeyMeta;
  lastTargetId: string;
  terminalFontSize: number;
}

export interface StateStore {
  listTargetStates(): Promise<TargetState[]>;
  getTargetState(targetId: string): Promise<TargetState | null>;
  saveTargetState(targetId: string, patch: TargetStatePatch): Promise<TargetState>;
  deleteTargetState(targetId: string): Promise<void>;
  getPref<K extends keyof AppPrefs>(key: K): Promise<AppPrefs[K] | null>;
  setPref<K extends keyof AppPrefs>(key: K, value: AppPrefs[K]): Promise<void>;
  deletePref<K extends keyof AppPrefs>(key: K): Promise<void>;
  close(): Promise<void>;
}

const LEGACY_KEY_WEBAUTHN = 'webauthn_key_meta';
const LEGACY_KEY_USER = 'ssh_username';
const LEGACY_KEY_TARGET = 'ssh_target_id';
const LEGACY_KEY_HOSTFP_PREFIX = 'ssh_host_fingerprint:';
const LEGACY_KEY_FONT_SIZE = 'terminal_font_size';

function isLegacyWebAuthnKeyMeta(value: unknown): value is WebAuthnKeyMeta {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.rpId === 'string' &&
    typeof v.credentialIdB64Url === 'string' &&
    v.credentialIdB64Url.length > 0 &&
    typeof v.qBytesB64 === 'string' &&
    typeof v.publicKeyBlobB64 === 'string' &&
    typeof v.authorizedKeysLine === 'string'
  );
}

function migrateV1KvToV2(db: IDBDatabase, tx: IDBTransaction): void {
  const kvStore = tx.objectStore(LEGACY_STORE_KV);
  const targetsStore = tx.objectStore(STORE_TARGETS);
  const prefsStore = tx.objectStore(STORE_PREFS);

  let legacyKeyMeta: WebAuthnKeyMeta | null = null;
  let legacyUser: string | null = null;
  let legacyTargetId: string | null = null;
  let legacyFontSize: number | null = null;
  const legacyHostFps = new Map<string, string>();

  const cursorReq = kvStore.openCursor();
  cursorReq.onsuccess = () => {
    const cursor = cursorReq.result;
    if (cursor) {
      const k = typeof cursor.key === 'string' ? cursor.key : '';
      const v: unknown = cursor.value;

      if (k === LEGACY_KEY_WEBAUTHN && isLegacyWebAuthnKeyMeta(v)) {
        legacyKeyMeta = v;
      } else if (k === LEGACY_KEY_USER && typeof v === 'string' && v.trim()) {
        legacyUser = v.trim();
      } else if (k === LEGACY_KEY_TARGET && typeof v === 'string' && v.trim()) {
        legacyTargetId = v.trim();
      } else if (k === LEGACY_KEY_FONT_SIZE && typeof v === 'number') {
        legacyFontSize = v;
      } else if (k.startsWith(LEGACY_KEY_HOSTFP_PREFIX) && typeof v === 'string' && v.trim()) {
        const targetId = k.slice(LEGACY_KEY_HOSTFP_PREFIX.length);
        if (targetId) {
          legacyHostFps.set(targetId, v.trim());
        }
      }

      cursor.continue();
      return;
    }

    const now = Date.now();

    if (legacyKeyMeta) {
      prefsStore.put(legacyKeyMeta, 'webauthnKey');
    }

    if (legacyTargetId) {
      prefsStore.put(legacyTargetId, 'lastTargetId');
    }

    if (legacyFontSize !== null) {
      prefsStore.put(legacyFontSize, 'terminalFontSize');
    }

    const userTargetId =
      legacyTargetId || (legacyHostFps.size === 1 ? [...legacyHostFps.keys()][0] : 'localhost');

    const targetIds = new Set<string>(legacyHostFps.keys());
    if (legacyUser) {
      targetIds.add(userTargetId);
    }

    for (const targetId of targetIds) {
      const state: TargetState = {
        targetId,
        updatedAt: now,
      };
      const fp = legacyHostFps.get(targetId);
      if (fp) state.hostKeyFingerprint = fp;
      if (legacyUser && targetId === userTargetId) state.username = legacyUser;
      targetsStore.put(state);
    }

    db.deleteObjectStore(LEGACY_STORE_KV);
  };
}

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export function createStateStore(dbName = DB_NAME): StateStore {
  let dbPromise: Promise<IDBDatabase> | null = null;

  function openDb(): Promise<IDBDatabase> {
    if (!dbPromise) {
      dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(dbName, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_TARGETS)) {
            db.createObjectStore(STORE_TARGETS, { keyPath: 'targetId' });
          }
          if (!db.objectStoreNames.contains(STORE_PREFS)) {
            db.createObjectStore(STORE_PREFS);
          }
          if (db.objectStoreNames.contains(LEGACY_STORE_KV) && req.transaction) {
            migrateV1KvToV2(db, req.transaction);
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => {
            db.close();
            dbPromise = null;
          };
          db.onclose = () => {
            dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => {
          dbPromise = null;
          reject(req.error);
        };
      });
    }
    return dbPromise;
  }

  async function listTargetStates(): Promise<TargetState[]> {
    const db = await openDb();
    const tx = db.transaction(STORE_TARGETS, 'readonly');
    const all = await reqToPromise(tx.objectStore(STORE_TARGETS).getAll());
    return all as TargetState[];
  }

  async function getTargetState(targetId: string): Promise<TargetState | null> {
    const db = await openDb();
    const tx = db.transaction(STORE_TARGETS, 'readonly');
    const res = await reqToPromise(tx.objectStore(STORE_TARGETS).get(targetId));
    return (res as TargetState | undefined) ?? null;
  }

  async function saveTargetState(
    targetId: string,
    patch: TargetStatePatch
  ): Promise<TargetState> {
    const db = await openDb();
    const tx = db.transaction(STORE_TARGETS, 'readwrite');
    const store = tx.objectStore(STORE_TARGETS);
    const existing = (await reqToPromise(store.get(targetId))) as TargetState | undefined;

    const next: TargetState = {
      ...(existing ?? { targetId, updatedAt: 0 }),
      targetId,
      updatedAt: Date.now(),
    };

    if ('username' in patch) {
      if (patch.username) {
        next.username = patch.username;
      } else {
        delete next.username;
      }
    }
    if ('hostKeyFingerprint' in patch) {
      if (patch.hostKeyFingerprint) {
        next.hostKeyFingerprint = patch.hostKeyFingerprint;
      } else {
        delete next.hostKeyFingerprint;
      }
    }

    store.put(next);
    await txDone(tx);
    return next;
  }

  async function deleteTargetState(targetId: string): Promise<void> {
    const db = await openDb();
    const tx = db.transaction(STORE_TARGETS, 'readwrite');
    tx.objectStore(STORE_TARGETS).delete(targetId);
    await txDone(tx);
  }

  async function getPref<K extends keyof AppPrefs>(key: K): Promise<AppPrefs[K] | null> {
    const db = await openDb();
    const tx = db.transaction(STORE_PREFS, 'readonly');
    const res = await reqToPromise(tx.objectStore(STORE_PREFS).get(key));
    return (res as AppPrefs[K] | undefined) ?? null;
  }

  async function setPref<K extends keyof AppPrefs>(key: K, value: AppPrefs[K]): Promise<void> {
    const db = await openDb();
    const tx = db.transaction(STORE_PREFS, 'readwrite');
    tx.objectStore(STORE_PREFS).put(value, key);
    await txDone(tx);
  }

  async function deletePref<K extends keyof AppPrefs>(key: K): Promise<void> {
    const db = await openDb();
    const tx = db.transaction(STORE_PREFS, 'readwrite');
    tx.objectStore(STORE_PREFS).delete(key);
    await txDone(tx);
  }

  async function close(): Promise<void> {
    if (!dbPromise) return;
    const db = await dbPromise;
    db.close();
    dbPromise = null;
  }

  return {
    listTargetStates,
    getTargetState,
    saveTargetState,
    deleteTargetState,
    getPref,
    setPref,
    deletePref,
    close,
  };
}

const defaultStore = createStateStore();

export const listTargetStates = defaultStore.listTargetStates;
export const getTargetState = defaultStore.getTargetState;
export const saveTargetState = defaultStore.saveTargetState;
export const deleteTargetState = defaultStore.deleteTargetState;
export const getPref = defaultStore.getPref;
export const setPref = defaultStore.setPref;
export const deletePref = defaultStore.deletePref;
