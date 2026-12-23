import { OPTION_KEY } from "../constants.mjs";
import { BIN_PACK } from "../store/world-store.mjs";
import { imageOf, nameOf } from "../ui/describe.mjs";
import { createEntry, groupRecords } from "./grouping.mjs";
import { Handover } from "./handover.mjs";

const QUIET = 250;
const LONGEST = 2000;

/** How long to wait for deletions that a client requests only after this one. */
const FOLLOWING = 1500;

/**
 * Listens to Foundry's delete and create hooks on this client, and passes what was deleted to the bin.
 * The hooks only take notes. Grouping and writing happen a moment later. What another client is responsible for goes to
 * the handover.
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

  /** Until when to wait for deletions that follow. */
  #followedUntil = 0;

  #handover;

  /**
   * @param {object} config
   * @param {Bin} config.bin
   * @param {(type: string, pack: string|null) => boolean} config.captures   Whether the settings include this document
   * @param {() => number} [config.backupDelay]   How long to wait for the client that is responsible, in milliseconds
   * @param {() => number} [config.now]
   */
  constructor({ bin, captures, backupDelay = () => 30_000, now = Date.now }) {
    this.#bin = bin;
    this.#captures = captures;
    this.#now = now;
    this.#handover = new Handover({ bin, delay: backupDelay, store: group => this.#store([group]) });
  }

  /** @returns {number}   How many deletions wait for another client to store them */
  get held() {
    return this.#handover.size;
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
      if ( (pack === BIN_PACK) || !this.#captures(doc.documentName, pack) ) return;
      this.#records.push(createRecord(doc, options, userId, this.#now()));
      this.#schedule(isFollowed(doc, options));
    } catch(err) {
      console.error(`Nik's Recycling Bin | Could not record the deletion of ${doc?.uuid}`, err);
    }
  }

  /* -------------------------------------------- */

  /**
   * An undo or this module's own restore brings the same document back: its record isn't needed anymore. Other
   * documents with the same id may have other contents, so they leave the bin alone.
   */
  #onCreate(doc, options, userId) {
    const restore = options?.[OPTION_KEY]?.restore;
    if ( restore ? (userId === this.#bin.userId) : (options?.isUndo !== true) ) return; // A restore clears its own records
    const uuid = doc.uuid;
    if ( !restore ) {
      const index = this.#records.findLastIndex(record => record.uuid === uuid);
      if ( index >= 0 ) {
        this.#records.splice(index, 1);
        return;
      }
      if ( this.#handover.forget(uuid) ) return;
    }
    if ( !this.#bin.has(uuid) ) return;
    this.#created.set(uuid, { at: this.#now(), restored: restore ? (Array.isArray(restore) ? restore : []) : null });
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

  /**
   * Wait until no more deletions come in, but not forever.
   * @param {boolean} followed   Whether another deletion belongs to this one, but is requested only now
   */
  #schedule(followed) {
    const now = this.#now();
    if ( this.#timer === null ) this.#firstAt = now;
    if ( followed ) this.#followedUntil = now + FOLLOWING;
    clearTimeout(this.#timer);
    const due = Math.max(Math.min(now + QUIET, this.#firstAt + LONGEST), this.#followedUntil);
    this.#timer = setTimeout(() => this.flush(), Math.max(0, due - now));
  }

  /* -------------------------------------------- */

  /**
   * Pass on everything noted so far.
   * @param {object} [options]
   * @param {boolean} [options.leaving]   The page is about to close
   */
  flush({ leaving = false } = {}) {
    clearTimeout(this.#timer);
    this.#timer = null;
    this.#followedUntil = 0;
    this.#flushCreated();
    const records = this.#records;
    this.#records = [];
    const own = [];
    for ( const group of groupRecords(records) ) {
      if ( this.#bin.isResponsible({ pack: group[0].meta.pack, userId: group[0].userId }) ) own.push(group);
      else if ( !leaving ) this.#handover.hold(group);
    }
    this.#store(own, leaving);
  }

  /* -------------------------------------------- */

  /**
   * @param {RawRecord[][]} groups
   * @param {boolean} [leaving]
   */
  #store(groups, leaving = false) {
    const { worldId, userId } = this.#bin;
    const additions = [];
    for ( const group of groups ) {
      const complete = group.filter(record => {
        try {
          record.json = JSON.stringify(record.data);
          return true;
        } catch(err) {
          console.error(`Nik's Recycling Bin | Could not save the data of ${record.uuid}`, err);
          return false;
        }
      });
      if ( complete.length ) additions.push(createEntry(complete, { worldId, userId }));
    }
    if ( !additions.length ) return;
    if ( leaving ) this.#bin.addWhileLeaving(additions);
    else this.#bin.add(additions);
  }
}

/* -------------------------------------------- */

/**
 * Whether Foundry or the system goes on to delete what belongs to this document, with a request of its own: the regions
 * attached to a token, or the contents of a container in D&D 5e.
 */
function isFollowed(doc, options) {
  if ( doc.documentName === "Token" ) return doc.attachments?.regions?.size > 0;
  return (doc.documentName === "Item") && (options?.deleteContents === true);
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
  const { owners, attachedTo, links } = relationsOf(type, data, { pack, folderId, parentUuid: parent?.uuid });
  return {
    operation, userId, at, data, owners, attachedTo,
    userName: game.users.get(userId)?.name ?? "",
    uuid: doc.uuid,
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
      folderName: parent ? null : (doc.folder?.name ?? null),
      ...(links.length ? { links } : {})
    }
  };
}

/**
 * The documents this one refers to.
 * @returns {{owners: string[][], attachedTo: string|null, links: string[][]}}
 *   - owners: whose deletion takes this one with it, if all documents of one of the lists are deleted. Foundry and the
 *     systems send that as separate operations.
 *   - attachedTo: the same, but the deletion may be requested by another user
 *   - links: what this one needs to be useful, one document of each list
 */
function relationsOf(type, data, { pack, folderId, parentUuid }) {
  const owners = [];
  const links = [];
  let attachedTo = null;
  const sibling = parentUuid ? `${parentUuid}.` : (pack ? `Compendium.${pack}.` : "");
  if ( folderId ) owners.push([pack ? `Compendium.${pack}.Folder.${folderId}` : `Folder.${folderId}`]);
  if ( (type === "Combat") && data.scene ) owners.push([`Scene.${data.scene}`]);
  if ( (type === "Item") && data.system?.container && (typeof data.system.container === "string") ) { // D&D 5e
    const container = [`${sibling}Item.${data.system.container}`];
    owners.push(container);
    links.push(container);
  }
  if ( parentUuid && (type !== "Level") ) {
    const ids = Array.isArray(data.levels) ? data.levels : (data.level ? [data.level] : []);
    const levels = ids.filter(id => typeof id === "string").map(id => `${sibling}Level.${id}`);
    if ( levels.length ) {
      owners.push(levels);
      links.push(levels);
    }
  }
  if ( (type === "Token") && data.actorId && !pack ) links.push([`Actor.${data.actorId}`]);
  if ( (type === "Region") && data.attachment?.token ) {
    attachedTo = `${sibling}Token.${data.attachment.token}`;
    links.push([attachedTo]);
  }
  return { owners, attachedTo, links };
}
