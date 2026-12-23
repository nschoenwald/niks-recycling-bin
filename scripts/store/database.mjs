/* global IDBKeyRange */

import { EARLIEST_DATE } from "../constants.mjs";

/**
 * The only file that talks to IndexedDB. Two object stores: `entries` holds small metadata that is read as a whole,
 * `payloads` holds the documents' data as JSON, one string per record, read only when it is needed.
 */

const VERSION = 2;
const ENTRIES = "entries";
const PAYLOADS = "payloads";

const result = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

const payloadsOf = id => IDBKeyRange.bound([id, 0], [id, Infinity]);

export class Database {
  #db = null;

  #name;

  constructor(name) {
    this.#name = name;
  }

  /* -------------------------------------------- */

  async open() {
    const request = indexedDB.open(this.#name, VERSION);
    request.onupgradeneeded = ({ oldVersion }) => {
      if ( oldVersion === 1 ) return repairDates(request.transaction.objectStore(ENTRIES));
      const entries = request.result.createObjectStore(ENTRIES, { keyPath: "id" });
      entries.createIndex("owner", ["worldId", "userId", "deletedAt"]);
      entries.createIndex("contentKey", "contentKey");
      request.result.createObjectStore(PAYLOADS);
    };
    this.#db = await result(request);
    // Let a newer version of the module in another tab upgrade the database
    this.#db.onversionchange = () => this.close();
  }

  close() {
    this.#db?.close();
  }

  /* -------------------------------------------- */

  /**
   * Run one transaction. It counts only once it is complete: a full disk shows up at that point.
   * @param {string[]} stores
   * @param {"readonly"|"readwrite"} mode
   * @param {(...stores: IDBObjectStore[]) => Promise<any>} work   Must only await database requests
   */
  async #run(stores, mode, work) {
    const transaction = this.#db.transaction(stores, mode);
    const done = new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error ?? new Error("The database transaction was aborted."));
    });
    done.catch(() => {}); // Reported through the await below
    try {
      const value = await work(...stores.map(name => transaction.objectStore(name)));
      await done;
      return value;
    } catch(err) {
      try {
        transaction.abort();
      } catch { /* Already finished */ }
      throw err;
    }
  }

  /* -------------------------------------------- */

  /** @returns {Promise<object[]>}   The metadata of all entries in one bin, oldest first */
  list(worldId, userId) {
    const range = IDBKeyRange.bound([worldId, userId, 0], [worldId, userId, Infinity]);
    return this.#run([ENTRIES], "readonly", entries => result(entries.index("owner").getAll(range)));
  }

  /* -------------------------------------------- */

  /** @returns {Promise<string|undefined>} */
  payload(entryId, index) {
    return this.#run([PAYLOADS], "readonly", payloads => result(payloads.get([entryId, index])));
  }

  /* -------------------------------------------- */

  /**
   * Store an entry, unless another tab has just recorded the same deletion.
   * @param {object} entry
   * @param {string[]} payloads
   * @param {number} duplicateWindow   Milliseconds
   * @returns {Promise<object>}        The stored entry: the given one, or the one that was there already
   */
  add(entry, payloads, duplicateWindow) {
    return this.#run([ENTRIES, PAYLOADS], "readwrite", async (entryStore, payloadStore) => {
      const same = await result(entryStore.index("contentKey").getAll(entry.contentKey));
      const duplicate = same.find(other => (other.worldId === entry.worldId) && (other.userId === entry.userId)
        && (Math.abs(other.deletedAt - entry.deletedAt) < duplicateWindow));
      if ( duplicate ) return duplicate;
      entryStore.add(entry);
      payloads.forEach((json, index) => payloadStore.add(json, [entry.id, index]));
      return entry;
    });
  }

  /* -------------------------------------------- */

  /**
   * Mark records as restored and drop their data. Removes the entry once all of its records are.
   * @param {string} id
   * @param {number[]} indexes
   * @returns {Promise<object|null>}   The entry as it is now, or null if it is gone
   */
  markRestored(id, indexes) {
    return this.#run([ENTRIES, PAYLOADS], "readwrite", async (entryStore, payloadStore) => {
      const entry = await result(entryStore.get(id));
      if ( !entry ) return null;
      if ( applyRestored(entry, indexes) ) {
        entryStore.put(entry);
        for ( const index of indexes ) payloadStore.delete([id, index]);
        return entry;
      }
      entryStore.delete(id);
      payloadStore.delete(payloadsOf(id));
      return null;
    });
  }

  /* -------------------------------------------- */

  /** @param {string[]} ids */
  remove(ids) {
    return this.#run([ENTRIES, PAYLOADS], "readwrite", async (entryStore, payloadStore) => {
      for ( const id of ids ) {
        entryStore.delete(id);
        payloadStore.delete(payloadsOf(id));
      }
    });
  }
}

/* -------------------------------------------- */

/**
 * Give entries without a real date one. It is lost, so they count as deleted now, in their old order.
 * @param {IDBObjectStore} store
 */
async function repairDates(store) {
  const entries = (await result(store.getAll())).filter(entry => entry.deletedAt < EARLIEST_DATE);
  entries.sort((a, b) => a.deletedAt - b.deletedAt);
  const now = Date.now();
  entries.forEach((entry, i) => store.put({ ...entry, deletedAt: now - entries.length + i }));
}

/* -------------------------------------------- */

/**
 * Ask the browser not to clear this site's data when disk space runs low. Some browsers ask the user, and remember
 * the answer. Without HTTPS there is no such request.
 */
export async function protectStorage() {
  try {
    if ( await navigator.storage?.persisted() ) return;
    await navigator.storage?.persist();
  } catch(err) {
    console.warn("Nik's Recycling Bin | The browser could not be asked to protect the stored data.", err);
  }
}

/* -------------------------------------------- */

/**
 * Mark records of an entry as restored, in place.
 * @param {object} entry
 * @param {number[]} indexes
 * @param {object} [options]
 * @param {boolean} [options.freesData]   Whether the store drops their data, so that they don't take up room anymore
 * @returns {boolean}   Whether anything is left in the entry
 */
export function applyRestored(entry, indexes, { freesData = true } = {}) {
  const wanted = new Set(indexes);
  for ( const record of entry.records ) {
    if ( record.restored || !wanted.has(record.index) ) continue;
    record.restored = true;
    if ( freesData ) entry.bytes -= record.bytes;
  }
  return entry.records.some(r => !r.restored);
}
