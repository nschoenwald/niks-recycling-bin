import { OPTION_KEY } from "../constants.mjs";
import { BIN_PACK } from "../store/world-store.mjs";
import { imageOf, nameOf } from "../ui/describe.mjs";
import { createEntry, groupRecords } from "./grouping.mjs";

const QUIET = 250;
const LONGEST = 2000;

/**
 * Listens to Foundry's delete and create hooks on this client, and passes what was deleted to the bin.
 * The hooks only take notes. Grouping and writing happen a moment later.
 */
export class Collector {
  #bin;

  #captures;

  #now;

  #records = [];

  #created = new Map();

  #timer = null;

  #createdTimer = null;

  #firstAt = 0;

  /**
   * @param {object} config
   * @param {Bin} config.bin
   * @param {(type: string, pack: string|null) => boolean} config.captures   Whether the settings include this document
   * @param {() => number} [config.now]
   */
  constructor({ bin, captures, now = Date.now }) {
    this.#bin = bin;
    this.#captures = captures;
    this.#now = now;
  }

  /* -------------------------------------------- */

  /** @param {string[]} types */
  register(types) {
    for ( const type of types ) {
      Hooks.on(`delete${type}`, (doc, options, userId) => this.#onDelete(doc, options, userId));
      Hooks.on(`create${type}`, (doc, options, userId) => this.#onCreate(doc, options, userId));
    }
    window.addEventListener("pagehide", () => this.flush({ leaving: true }));
  }

  /* -------------------------------------------- */

  #onDelete(doc, options, userId) {
    try {
      const pack = doc.pack ?? null;
      if ( options?.[OPTION_KEY]?.skip === true ) return;
      if ( (pack === BIN_PACK) || !this.#bin.records || !this.#captures(doc.documentName, pack) ) return;
      this.#records.push(createRecord(doc, options, userId, this.#now()));
      this.#schedule();
    } catch(err) {
      console.error(`Nik's Recycling Bin | Could not record the deletion of ${doc?.uuid}`, err);
    }
  }

  /* -------------------------------------------- */

  /** A document is there again: an undo, a restore, another GM. Its record isn't needed anymore. */
  #onCreate(doc, options, userId) {
    const uuid = doc.uuid;
    const before = this.#records.length;
    if ( before ) this.#records = this.#records.filter(record => record.uuid !== uuid);
    if ( (this.#records.length === before) && !this.#bin.has(uuid) ) return;
    this.#created.set(uuid, { at: this.#now(), restoredBy: options?.[OPTION_KEY]?.restore ? userId : null });
    this.#createdTimer ??= setTimeout(() => this.#flushCreated(), QUIET);
  }

  #flushCreated() {
    clearTimeout(this.#createdTimer);
    this.#createdTimer = null;
    if ( !this.#created.size ) return;
    this.#bin.markCreated(this.#created);
    this.#created = new Map();
  }

  /* -------------------------------------------- */

  /** Wait until no more deletions come in, but not forever. */
  #schedule() {
    const now = this.#now();
    if ( this.#timer === null ) this.#firstAt = now;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.flush(), Math.max(0, Math.min(QUIET, this.#firstAt + LONGEST - now)));
  }

  /* -------------------------------------------- */

  /**
   * Write everything noted so far.
   * @param {object} [options]
   * @param {boolean} [options.leaving]   The page is about to close
   */
  flush({ leaving = false } = {}) {
    clearTimeout(this.#timer);
    this.#timer = null;
    this.#flushCreated();
    const records = this.#records;
    this.#records = [];
    const complete = records.filter(record => {
      try {
        record.json = JSON.stringify(record.data);
        return true;
      } catch(err) {
        console.error(`Nik's Recycling Bin | Could not save the data of ${record.uuid}`, err);
        return false;
      }
    });
    if ( !complete.length ) return;
    const { worldId, userId } = this.#bin;
    const additions = groupRecords(complete).map(group => createEntry(group, { worldId, userId }));
    if ( leaving ) this.#bin.addWhileLeaving(additions);
    else this.#bin.add(additions);
  }
}

/* -------------------------------------------- */

/**
 * Note everything about a deleted document that needs the live document.
 * @returns {RawRecord}
 */
function createRecord(doc, operation, userId, at) {
  const type = doc.documentName;
  const data = doc.toObject();
  const pack = doc.pack ?? null;
  const parent = doc.parent ?? null;
  let root = parent;
  while ( root?.parent ) root = root.parent;
  const childCounts = {};
  for ( const collection of Object.values(doc.collections ?? {}) ) {
    if ( collection.size ) childCounts[collection.documentName] = collection.size;
  }
  const folderId = (!parent && data.folder) || null;
  return {
    operation, userId, at, data,
    userName: game.users.get(userId)?.name ?? "",
    uuid: doc.uuid,
    owners: ownersOf(type, data, { pack, folderId, parentUuid: parent?.uuid }),
    meta: {
      id: doc.id, type, pack, folderId, childCounts,
      subtype: typeof data.type === "string" ? data.type : null,
      name: nameOf(type, data),
      img: imageOf(data),
      parentUuid: parent?.uuid ?? null,
      parentType: parent?.documentName ?? null,
      parentName: parent?.name ?? null,
      rootName: root?.name ?? null,
      packLabel: pack ? (game.packs.get(pack)?.title ?? pack) : null,
      folderName: parent ? null : (doc.folder?.name ?? null)
    }
  };
}

/**
 * The documents whose deletion takes this one with it. Foundry sends that as separate operations.
 * @returns {string[]}
 */
function ownersOf(type, data, { pack, folderId, parentUuid }) {
  if ( folderId ) return [pack ? `Compendium.${pack}.Folder.${folderId}` : `Folder.${folderId}`];
  if ( (type === "Combat") && data.scene ) return [`Scene.${data.scene}`];
  if ( parentUuid && (type !== "Level") ) {
    const levels = Array.isArray(data.levels) ? data.levels : (data.level ? [data.level] : []);
    return levels.filter(id => typeof id === "string").map(id => `${parentUuid}.Level.${id}`);
  }
  return [];
}
