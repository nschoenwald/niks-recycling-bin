import { MemoryStore } from "./memory.mjs";
import { decode, encode } from "./format.mjs";
import { selectExpired, selectForSpace, sizeOf } from "./retention.mjs";

/** Two clients record the same deletion at almost the same time. */
const DUPLICATE_WINDOW = 10_000;

/**
 * @typedef Outcome   What became of a change. The promises never reject, so that nobody has to handle errors twice, but
 *   whoever tells the user about a change has to look at it.
 * @property {boolean} ok
 * @property {any} [value]
 * @property {Error} [error]
 *
 * @typedef {"world"|"browser"|"memory"} Place
 * - world: the compendium on the server, shared by all GMs
 * - browser: this user's entries in this browser
 * - memory: until the tab is closed
 */

/**
 * The deleted documents of one world, as one GM sees them. Entries can be in three places. Their metadata is kept in
 * memory, the documents' data in its place. New entries go to the first place in the list above that accepts them,
 * or skip the world if the settings say so. Entries stuck in the browser follow once the world accepts them.
 *
 * Knows nothing about the window: it dispatches "change" when its content changes, "stored" when it has learned of
 * entries in the world, and "trouble" when a place refuses to store something.
 */
export class Bin extends EventTarget {
  #entries = new Map();

  /** Entry id → where it is. @type {Map<string, Place>} */
  #places = new Map();

  /** Document uuid → entry id → its record, without the restored ones. @type {Map<string, Map<string, object>>} */
  #index = new Map();

  /** Document uuid → number of entries that are being written. */
  #incoming = new Map();

  /** Entry id → number of restores that need it. Neither the user nor the limits may remove it meanwhile. */
  #reserved = new Map();

  /** Entries this client has stored itself, wherever they are. */
  #own = new Set();

  #stores;

  #usesWorld;

  #isRecorder;

  #isGM;

  #queue = Promise.resolve();

  #limits;

  #now;

  #channel;

  #tell;

  /** Whether new entries last only for this session, because the browser refused to store them. */
  volatile = false;

  /** Whether new entries are only in this browser, because the world refused to store them. */
  detached = false;

  /** Whether the entries haven't been read yet. */
  loading = true;

  /** Places whose entries could not be read the last time. @type {Set<Place>} */
  unreadable = new Set();

  /**
   * @param {object} config
   * @param {string} config.worldId
   * @param {string} config.userId
   * @param {Database} config.database
   * @param {WorldStore} [config.worldStore]
   * @param {() => boolean} [config.usesWorld]    Whether the settings want new entries in the world
   * @param {() => boolean} [config.isRecorder]   Whether this client is the one GM that looks after the world's entries
   * @param {(userId: string) => boolean} [config.isGM]
   * @param {(message: object) => void} [config.tell]   Passes changes of the world's entries on to the other GMs
   * @param {() => {days: number, entries: number, bytes: number}} config.limits
   * @param {() => number} [config.now]
   * @param {BroadcastChannel} [config.channel]   Tells this user's other tabs about changes in the browser
   */
  constructor({ worldId, userId, database, limits, worldStore = null, usesWorld = () => false, isRecorder = () => true,
    isGM = () => false, tell = () => {}, now = Date.now, channel = null }) {
    super();
    this.worldId = worldId;
    this.userId = userId;
    this.#stores = { world: worldStore, browser: database, memory: new MemoryStore() };
    this.#usesWorld = () => !!worldStore && usesWorld();
    this.#isRecorder = isRecorder;
    this.#isGM = isGM;
    this.#tell = tell;
    this.#limits = limits;
    this.#now = now;
    this.#channel = channel;
    if ( channel ) {
      channel.onmessage = ({ data }) => {
        if ( (data?.worldId === worldId) && (data?.userId === userId) ) this.#enqueue(() => this.#load(["browser"]));
      };
    }
  }

  /* -------------------------------------------- */
  /*  Reading                                     */
  /* -------------------------------------------- */

  /**
   * Whether this client has to record a deletion. With a common bin, one GM does it for all. The exception are
   * compendiums: only the client that deletes from one is sure to have the documents loaded.
   * @param {{pack: string|null, userId: string}} deletion   Where from, and who deleted it
   */
  isResponsible({ pack, userId }) {
    if ( !this.#usesWorld() ) return true;
    return (pack && this.#isGM(userId)) ? (userId === this.userId) : this.#isRecorder();
  }

  /** @returns {object[]}   Newest first. Treat as read-only. */
  get entries() {
    return Array.from(this.#entries.values()).sort((a, b) => (b.deletedAt - a.deletedAt) || a.id.localeCompare(b.id));
  }

  /** @returns {number}   Characters of stored data, close to the bytes used */
  get bytes() {
    let sum = 0;
    for ( const entry of this.#entries.values() ) sum += sizeOf(entry);
    return sum;
  }

  get(id) {
    return this.#entries.get(id) ?? null;
  }

  /** Whether an entry is on the server, where all GMs see it. */
  isShared(id) {
    return this.#places.get(id) === "world";
  }

  /** Whether an entry should be on the server, but is only here. */
  isStranded(id) {
    return this.#usesWorld() && this.#isLocal(id);
  }

  /** Whether a document is in the bin and not restored, or just on its way into it. */
  has(uuid) {
    return this.#index.has(uuid) || this.#incoming.has(uuid);
  }

  /** @returns {object[]}   The entries a document is in, without those it was restored from */
  entriesWith(uuid) {
    return Array.from(this.#index.get(uuid)?.keys() ?? [], id => this.#entries.get(id));
  }

  /**
   * The newest record of a document that hasn't been restored.
   * @returns {{entryId: string, deletedAt: number, record: object}|null}
   */
  find(uuid) {
    let newest = null;
    for ( const [id, record] of this.#index.get(uuid) ?? [] ) {
      const { deletedAt } = this.#entries.get(id);
      if ( !newest || (newest.deletedAt < deletedAt) ) newest = { entryId: id, deletedAt, record };
    }
    return newest;
  }

  /** @returns {Promise<string|undefined>}   A record's JSON */
  async payload(id, index) {
    await this.#queue;
    return this.#stores[this.#places.get(id)]?.payload(id, index);
  }

  /** @returns {Promise<void>}   Resolves once all changes so far are done */
  settled() {
    return this.#queue;
  }

  /* -------------------------------------------- */
  /*  Writing                                     */
  /* -------------------------------------------- */

  /** Open the stores and load the metadata. Never throws: without a store, the bin works in memory. */
  open() {
    this.#enqueue(async () => {
      try {
        await this.#stores.browser.open();
      } catch(err) {
        this.#stores.browser = null;
        if ( this.#usesWorld() ) console.warn("Nik's Recycling Bin | This browser can't store anything.", err);
        else this.#trouble("memory", err);
      }
      await this.#load();
      await this.#applyLimits();
    });
    return this.moveToWorld();
  }

  /** Read everything again, in case this client has missed a change. Also tries again what the world has refused. */
  async reload() {
    const outcome = await this.#enqueue(() => this.#load());
    if ( this.detached && !this.unreadable.has("world") ) {
      this.detached = false;
      this.moveToWorld();
    }
    return outcome;
  }

  /**
   * @param {{entry: object, payloads: string[]}[]} additions
   * @returns {Promise<Outcome>}
   */
  add(additions) {
    const uuids = additions.flatMap(({ entry }) => entry.records.map(r => r.uuid));
    count(this.#incoming, uuids, 1);
    return this.#enqueue(async () => {
      const wasDetached = this.detached;
      try {
        for ( const { entry, payloads } of additions ) await this.#write(entry, payloads);
      } finally {
        count(this.#incoming, uuids, -1);
      }
      try {
        await this.#applyLimits();
      } finally {
        this.#changed();
      }
      if ( wasDetached && !this.detached ) this.moveToWorld();
    });
  }

  /**
   * The page is about to close, and there is no time to wait for the server. The browser is fast enough. From there,
   * the entries go to the world the next time.
   */
  addWhileLeaving(additions) {
    for ( const { entry, payloads } of additions ) {
      this.#stores.browser?.add(entry, payloads, DUPLICATE_WINDOW)
        .catch(err => console.error("Nik's Recycling Bin |", err));
    }
  }

  /**
   * Keep entries from being removed by this client.
   * @param {string[]} ids
   * @returns {() => void}   Ends it
   */
  reserve(ids) {
    ids = Array.from(new Set(ids));
    count(this.#reserved, ids, 1);
    return () => count(this.#reserved, ids, -1);
  }

  /**
   * @param {string[]} ids
   * @returns {Promise<Outcome>}   The value is the number of entries that stay because they are being restored
   */
  remove(ids) {
    return this.#enqueue(async () => {
      const free = ids.filter(id => !this.#reserved.has(id));
      try {
        await this.#remove(free);
      } finally {
        this.#changed();
      }
      return ids.length - free.length;
    });
  }

  /** Apply the limits again, after they were changed. */
  applyLimits() {
    return this.#enqueue(async () => {
      if ( await this.#applyLimits() ) this.#changed();
    });
  }

  /**
   * @param {{entryId: string, indexes: number[]}[]} marks
   * @returns {Promise<Outcome>}
   */
  markRestored(marks) {
    return this.#enqueue(() => this.#mark(marks));
  }

  /**
   * Documents came back by an undo, or another client has restored them with this module. Anything else that creates a
   * document with a known id, such as importing an adventure again, leaves the bin alone: it may be another version.
   * @param {Map<string, {at: number, restored: {contentKey: string, deletedAt: number}[]|null}>} created
   *   By uuid: when it was created, and the deletions it was restored from, or null for an undo
   */
  markCreated(created) {
    return this.#enqueue(async () => {
      const marks = new Map();
      const mark = (id, record) => {
        if ( !marks.has(id) ) marks.set(id, []);
        marks.get(id).push(record.index);
      };
      for ( const [uuid, { at, restored }] of created ) {
        const candidates = this.entriesWith(uuid).filter(e => e.deletedAt <= at);
        if ( restored ) { // Whoever restored it takes care of the world's entry
          for ( const deletion of restored ) {
            const distance = entry => Math.abs(entry.deletedAt - deletion.deletedAt);
            const [closest] = candidates.filter(e => this.#isLocal(e.id) && isSameDeletion(e, deletion))
              .sort((a, b) => distance(a) - distance(b));
            if ( closest ) mark(closest.id, this.#index.get(uuid).get(closest.id));
          }
          continue;
        }
        // An undo brings back what was deleted last
        const newest = candidates.reduce((a, b) => (a && (a.deletedAt >= b.deletedAt)) ? a : b, null);
        if ( !newest || (this.isShared(newest.id) && !this.#isRecorder()) ) continue;
        mark(newest.id, this.#index.get(uuid).get(newest.id));
      }
      if ( marks.size ) await this.#mark(Array.from(marks, ([entryId, indexes]) => ({ entryId, indexes })));
    });
  }

  /**
   * Another GM has changed the world's entries.
   * @param {{stored?: object[], gone?: string[]}} message   The entries as `encode` writes them
   */
  receive({ stored = [], gone = [] }) {
    return this.#enqueue(async () => {
      for ( const data of stored ) if ( !this.#isLocal(data.id) ) this.#remember(decode(data), "world");
      if ( stored.length ) this.dispatchEvent(new Event("stored"));
      for ( const id of gone ) if ( !this.#isLocal(id) ) this.#forget(id);
      this.dispatchEvent(new Event("change"));
    });
  }

  /**
   * Bring this user's entries from the browser into the world: from before the world was used, or from while it
   * couldn't be. One after the other, so that new deletions and restores don't have to wait for all of them.
   */
  async moveToWorld() {
    await this.#queue;
    if ( !this.#usesWorld() ) return;
    const waiting = this.entries.filter(e => this.#isLocal(e.id) && this.#stores.world.fits(e)).map(e => e.id).reverse();
    for ( const id of waiting ) {
      if ( !this.#usesWorld() || this.detached ) return;
      await this.#enqueue(() => this.#moveEntry(id));
    }
    if ( waiting.length ) await this.applyLimits();
  }

  /* -------------------------------------------- */
  /*  Internals: everything below runs in the queue */
  /* -------------------------------------------- */

  /**
   * One change after the other. A failed one is logged and doesn't stop the next.
   * @returns {Promise<Outcome>}
   */
  #enqueue(work) {
    const outcome = this.#queue.then(work).then(value => ({ ok: true, value }), error => {
      console.error("Nik's Recycling Bin |", error);
      return { ok: false, error };
    });
    this.#queue = outcome;
    return outcome;
  }

  #isLocal(id) {
    const place = this.#places.get(id);
    return (place === "browser") || (place === "memory");
  }

  #remember(entry, place) {
    this.#forget(entry.id);
    this.#entries.set(entry.id, entry);
    this.#places.set(entry.id, place);
    for ( const record of entry.records ) {
      if ( record.restored ) continue;
      if ( !this.#index.has(record.uuid) ) this.#index.set(record.uuid, new Map());
      this.#index.get(record.uuid).set(entry.id, record);
    }
  }

  #forget(id) {
    for ( const { uuid } of this.#entries.get(id)?.records ?? [] ) {
      const ids = this.#index.get(uuid);
      ids?.delete(id);
      if ( ids?.size === 0 ) this.#index.delete(uuid);
    }
    this.#entries.delete(id);
    this.#places.delete(id);
  }

  /**
   * Read the metadata. The world's entries are always shown, even if new ones go to the browser. If a place can't be
   * read, its entries stay as they are.
   * @param {Place[]} places
   */
  async #load(places = ["world", "browser"]) {
    for ( const place of places ) {
      const store = this.#stores[place];
      if ( !store ) continue;
      let entries;
      try {
        entries = await store.list(this.worldId, this.userId);
      } catch(err) {
        console.error(`Nik's Recycling Bin | Could not read the entries (${place}).`, err);
        this.unreadable.add(place);
        continue;
      }
      this.unreadable.delete(place);
      for ( const [id, where] of [...this.#places] ) if ( where === place ) this.#forget(id);
      const moved = []; // In the world already, but the tab was closed before they were removed here
      for ( const entry of entries ) {
        if ( (place === "browser") && this.isShared(entry.id) ) moved.push(entry.id);
        else this.#remember(entry, place);
      }
      if ( moved.length ) await store.remove(moved);
      if ( (place === "world") && entries.length ) this.dispatchEvent(new Event("stored"));
    }
    this.loading = false;
    this.dispatchEvent(new Event("change"));
  }

  #changed() {
    this.#channel?.postMessage({ worldId: this.worldId, userId: this.userId });
    this.dispatchEvent(new Event("change"));
  }

  /** @param {"browser"|"memory"} place   Where new entries go instead */
  #trouble(place, error) {
    if ( place === "memory" ) this.volatile = true;
    else this.detached = true;
    this.dispatchEvent(new CustomEvent("trouble", { detail: { place, error } }));
  }

  /* -------------------------------------------- */

  async #write(entry, payloads) {
    // The same documents once more, a moment later: they came back in between, and may have been another version
    const isRepeated = this.entries.some(e => this.#own.has(e.id) && isSameDeletion(e, entry));
    if ( isRepeated ) entry = { ...entry, id: foundry.utils.randomID() };
    if ( this.#usesWorld() && this.#stores.world.fits(entry) ) {
      try {
        await this.#writeToWorld(entry, payloads);
        this.detached = false;
        this.volatile = false;
        return;
      } catch(err) {
        this.#trouble("browser", err);
      }
    }
    if ( this.#stores.browser ) {
      try {
        const stored = await this.#writeToBrowser(entry, payloads, isRepeated ? 0 : DUPLICATE_WINDOW);
        if ( stored === entry ) this.#own.add(entry.id);
        return this.#remember(stored, "browser");
      } catch(err) {
        this.#trouble("memory", err);
      }
    }
    this.#own.add(entry.id);
    this.#remember(await this.#stores.memory.add(entry, payloads), "memory");
  }

  /**
   * Usually one client records, but a GM can have several tabs or computers open. They give the same deletion the same
   * id, and the server takes only the first.
   */
  async #writeToWorld(entry, payloads) {
    const others = this.entries.filter(e => (this.#places.get(e.id) === "world") && !this.#own.has(e.id));
    if ( others.some(e => isSameDeletion(e, entry) || this.#covers(e, entry)) ) return;
    const stored = await this.#stores.world.add(entry, payloads);
    if ( stored === entry ) this.#own.add(entry.id);
    this.#remember(stored, "world");
    this.#tell({ stored: [encode(stored)] });
    this.dispatchEvent(new Event("stored"));
  }

  /** Whether an entry holds all of what another one of the same time does. Not every client sees every document. */
  #covers(entry, other) {
    return (Math.abs(entry.deletedAt - other.deletedAt) < DUPLICATE_WINDOW)
      && other.records.every(r => this.#index.get(r.uuid)?.has(entry.id));
  }

  /**
   * If there is no room, make some once.
   * @param {object} entry
   * @param {string[]} payloads
   * @param {number} duplicateWindow   In this time, the same documents count as recorded by another tab
   */
  async #writeToBrowser(entry, payloads, duplicateWindow) {
    const { browser } = this.#stores;
    try {
      return await browser.add(entry, payloads, duplicateWindow);
    } catch(err) {
      // Older entries are only given up where that can help. It didn't help before if the bin is volatile.
      if ( this.volatile || (err.name !== "QuotaExceededError") ) throw err;
      const removable = this.entries.filter(e => (this.#places.get(e.id) === "browser") && !this.#reserved.has(e.id));
      await this.#remove(selectForSpace(removable, entry.bytes));
      return browser.add(entry, payloads, duplicateWindow);
    }
  }

  async #moveEntry(id) {
    const entry = this.#entries.get(id);
    const place = this.#places.get(id);
    if ( !entry || !this.#isLocal(id) ) return;
    const store = this.#stores[place];
    const isKnown = this.entries.some(e => this.isShared(e.id) && !this.#own.has(e.id) && isSameDeletion(e, entry));
    if ( !isKnown ) {
      const payloads = [];
      for ( const { index } of entry.records ) payloads[index] = await store.payload(id, index) ?? null;
      let stored;
      try {
        stored = await this.#stores.world.add(entry, payloads);
      } catch(err) {
        return this.#trouble("browser", err);
      }
      if ( stored === entry ) this.#own.add(id);
      this.#tell({ stored: [encode(stored)] });
      this.#remember(stored, "world");
    }
    else this.#forget(id);
    await store.remove([id]);
    this.#changed();
  }

  /* -------------------------------------------- */

  /** One place that fails doesn't keep the others from removing theirs. */
  async #remove(ids) {
    const errors = [];
    for ( const [place, store] of Object.entries(this.#stores) ) {
      const here = ids.filter(id => this.#places.get(id) === place);
      if ( !here.length || !store ) continue;
      try {
        await store.remove(here);
      } catch(err) {
        errors.push(err);
        continue;
      }
      for ( const id of here ) this.#forget(id);
      if ( place === "world" ) this.#tell({ gone: here });
    }
    if ( errors.length ) throw errors[0];
  }

  /** The limits count for the world's entries and for this browser's separately. One client clears up in the world. */
  async #applyLimits() {
    const groups = [this.entries.filter(e => this.#isLocal(e.id))];
    if ( this.#isRecorder() ) groups.push(this.entries.filter(e => !this.#isLocal(e.id)));
    const expired = groups.flatMap(entries => selectExpired(entries, this.#limits(), this.#now()))
      .filter(id => !this.#reserved.has(id));
    if ( expired.length ) await this.#remove(expired);
    return expired.length > 0;
  }

  async #mark(marks) {
    const news = { stored: [], gone: [] };
    try {
      for ( const { entryId: id, indexes } of marks ) {
        const place = this.#places.get(id);
        if ( !place ) continue;
        const entry = await this.#stores[place].markRestored(id, indexes);
        if ( entry ) this.#remember(entry, place);
        else this.#forget(id);
        if ( place !== "world" ) continue;
        if ( entry ) news.stored.push(encode(entry));
        else news.gone.push(id);
      }
    } finally {
      if ( news.stored.length || news.gone.length ) this.#tell(news);
      this.#changed();
    }
  }
}

/* -------------------------------------------- */

/** Count keys up or down. Those at zero are gone. */
function count(map, keys, step) {
  for ( const key of keys ) {
    const value = (map.get(key) ?? 0) + step;
    if ( value > 0 ) map.set(key, value);
    else map.delete(key);
  }
}

function isSameDeletion(a, b) {
  return (a.contentKey === b.contentKey) && (Math.abs(a.deletedAt - b.deletedAt) < DUPLICATE_WINDOW);
}
