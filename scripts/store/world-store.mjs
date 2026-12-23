import { EARLIEST_DATE, MODULE_ID } from "../constants.mjs";
import { applyRestored } from "./database.mjs";
import { decode, encode } from "./format.mjs";

/**
 * Entries in a world compendium: on the server, shared by all GMs. The only file that talks to that compendium.
 *
 * An entry is a journal entry. Its flag holds the metadata, and the flag of its only page the documents' data. Foundry
 * stores pages apart, so listing the entries never reads that data, on the server neither.
 *
 * The requests go to the server directly instead of through JournalEntry's methods, because those
 * - download a document completely before changing or deleting it, which can be hundreds of megabytes here,
 * - keep created documents in memory and call hooks in which other modules react to journal entries.
 * `broadcast: false` keeps the answers from being sent to everybody else.
 */

const PACK_NAME = MODULE_ID;

/** The compendium's id. Deletions in it are never recorded. */
export const BIN_PACK = `world.${PACK_NAME}`;

/** How long the server may take, in milliseconds, plus the time to send large data over a slow line. */
const TIMEOUT = 30_000;
const CHARACTERS_PER_MS = 100;

/** The server cuts the connection at messages of 100 MB. The first limit is in characters, the second in bytes sent. */
const LARGEST = 50_000_000;
const LARGEST_SENT = 90_000_000;

/**
 * Hide the compendium in Foundry's interface while the module is active. It shows nothing useful there, and is easily
 * damaged. Has to run in "init", before Foundry lists the compendiums.
 * - Without a permission level it is missing in the sidebar, in searches and in compendium browsers, also right after
 *   another GM's client has created it.
 * - A folder of journals can be exported to every compendium that isn't locked, visible or not.
 */
export function hideCompendium() {
  const prototype = foundry.documents.collections.CompendiumCollection.prototype;
  const getUserLevel = prototype.getUserLevel;
  prototype.getUserLevel = function(...args) {
    if ( this.collection === BIN_PACK ) return CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE;
    return getUserLevel.apply(this, args);
  };
  const locked = Object.getOwnPropertyDescriptor(prototype, "locked");
  Object.defineProperty(prototype, "locked", { ...locked, get() {
    return (this.collection === BIN_PACK) || locked.get.call(this);
  } });
}

const ENTRY_FIELD = `flags.${MODULE_ID}.entry`;

/** When the server created the document, which is a moment after the deletion. */
const CREATED_FIELD = "_stats.createdTime";

const read = data => {
  try {
    const entry = decode(JSON.parse(foundry.utils.getProperty(data, ENTRY_FIELD)));
    if ( entry.deletedAt < EARLIEST_DATE ) {
      entry.deletedAt = foundry.utils.getProperty(data, CREATED_FIELD) ?? entry.deletedAt;
    }
    return entry;
  } catch {
    return null; // Not from this module: somebody put a journal entry into the compendium
  }
};

const write = entry => JSON.stringify(encode(entry));

export class WorldStore {
  /** The documents' data of the entry read last: a restore asks for one record after the other. */
  #last = { id: null, payloads: null };

  get exists() {
    return game.packs.has(BIN_PACK);
  }

  /** Whether an entry can be sent to the server at all. */
  fits(entry) {
    return (entry.bytes <= LARGEST) && ((entry.sent ?? 0) <= LARGEST_SENT);
  }

  /* -------------------------------------------- */

  /** @returns {Promise<object[]>}   The metadata of all entries */
  async list() {
    if ( !this.exists ) return [];
    return (await this.#index({})).map(read).filter(Boolean);
  }

  /** @returns {Promise<object|null>}   The metadata of one entry */
  async get(id) {
    if ( !this.exists ) return null;
    const [data] = await this.#index({ _id: id });
    return data ? read(data) : null;
  }

  /** @returns {Promise<string|undefined>} */
  async payload(entryId, index) {
    if ( this.#last.id !== entryId ) {
      const payloads = this.#request("get", { query: { _id: entryId } }).then(([data]) => {
        return data?.pages[0]?.flags[MODULE_ID]?.payloads ?? [];
      });
      this.#last = { id: entryId, payloads };
      payloads.catch(() => this.#forget(entryId));
    }
    return (await this.#last.payloads)[index] ?? undefined;
  }

  /* -------------------------------------------- */

  /**
   * Store an entry, unless another client already has.
   * @returns {Promise<object>}   The stored entry: the given one, or the one that was there already
   */
  async add(entry, payloads) {
    await this.#createPack();
    const data = {
      _id: entry.id,
      name: new Date(entry.deletedAt).toISOString(), // Every user gets the names in a compendium: give nothing away
      flags: { [MODULE_ID]: { entry: write(entry) } },
      pages: [{ name: "data", type: "text", flags: { [MODULE_ID]: { payloads } } }]
    };
    try {
      await this.#change("create", { data: [data], keepId: true }, entry.bytes);
      return entry;
    } catch(err) {
      const existing = await this.get(entry.id).catch(() => null);
      if ( existing ) return existing;
      throw err;
    }
  }

  /* -------------------------------------------- */

  /**
   * Mark records as restored. Removes the entry once all of its records are. Until then their data stays, because
   * changing it would mean sending all of it again. It also still counts for the size of the bin.
   * @returns {Promise<object|null>}   The entry as it is now, or null if it is gone
   */
  async markRestored(id, indexes) {
    const entry = await this.get(id);
    if ( !entry ) return null;
    if ( !applyRestored(entry, indexes, { freesData: false }) ) {
      await this.remove([id]);
      return null;
    }
    await this.#change("update", { updates: [{ _id: id, flags: { [MODULE_ID]: { entry: write(entry) } } }] });
    return entry;
  }

  /* -------------------------------------------- */

  /** Another client may have removed some already: the server refuses to delete what doesn't exist. */
  async remove(ids) {
    if ( !ids.length || !this.exists ) return;
    for ( const id of ids ) this.#forget(id);
    try {
      await this.#change("delete", { ids });
    } catch(err) {
      const present = new Set((await this.#index({})).map(data => data._id));
      const left = ids.filter(id => present.has(id));
      if ( left.length === ids.length ) throw err;
      if ( left.length ) await this.#change("delete", { ids: left });
    }
  }

  /* -------------------------------------------- */

  #forget(id) {
    if ( this.#last.id === id ) this.#last = { id: null, payloads: null };
  }

  #index(query) {
    return this.#request("get", { query, index: true, indexFields: ["_id", ENTRY_FIELD, CREATED_FIELD] });
  }

  /** The compendium is created with the first deletion. Only GMs can see it. */
  async #createPack() {
    if ( this.exists ) return;
    try {
      await foundry.documents.collections.CompendiumCollection.createCompendium({
        type: "JournalEntry", name: PACK_NAME, label: _loc("NRB.Title"),
        ownership: { PLAYER: "NONE", TRUSTED: "NONE", ASSISTANT: "OWNER", GAMEMASTER: "OWNER" }
      });
    } catch(err) {
      await new Promise(resolve => setTimeout(resolve, 1000)); // Perhaps another GM was faster
      if ( !this.exists ) throw err;
    }
  }

  /* -------------------------------------------- */

  /**
   * A request that changes something. The server refuses those if somebody locked the compendium while the module was
   * off. Hidden, it can't be unlocked by hand, and its own `configure` fails without a permission level.
   */
  async #change(action, operation, size) {
    if ( game.packs.get(BIN_PACK)?.config.locked ) {
      const configuration = foundry.utils.deepClone(game.settings.get("core", "compendiumConfiguration"));
      configuration[BIN_PACK].locked = false;
      await game.settings.set("core", "compendiumConfiguration", configuration);
    }
    return this.#request(action, operation, size);
  }

  /* -------------------------------------------- */

  /**
   * One request to the server's database.
   * @param {"get"|"create"|"update"|"delete"} action
   * @param {object} operation
   * @param {number} [size]   Characters of data sent along
   * @returns {Promise<object[]|string[]>}
   */
  #request(action, operation, size = 0) {
    return new Promise((resolve, reject) => {
      if ( !game.socket.connected ) return reject(new Error("There is no connection to the server."));
      const request = { type: "JournalEntry", action, operation: { ...operation, pack: BIN_PACK, broadcast: false } };
      const fail = message => {
        clearTimeout(timeout);
        game.socket.off("disconnect", onDisconnect);
        reject(new Error(message));
      };
      const onDisconnect = () => fail("The connection to the server was lost.");
      const timeout = setTimeout(() => fail("The server did not answer in time."), TIMEOUT + (size / CHARACTERS_PER_MS));
      game.socket.on("disconnect", onDisconnect);
      game.socket.emit("modifyDocument", request, response => {
        clearTimeout(timeout);
        game.socket.off("disconnect", onDisconnect);
        // An operation with side effects has several answers. The last one is its own.
        const { error, result } = response.results?.at(-1) ?? response;
        if ( error ) reject(new Error(error.message));
        else resolve(result ?? []);
      });
    });
  }
}
