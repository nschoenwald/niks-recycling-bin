import { MemoryStore } from "./memory.mjs";
import { selectExpired, selectForSpace } from "./retention.mjs";

/** Two clients record the same deletion at almost the same time. */
const DUPLICATE_WINDOW = 10_000;

/**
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
 * Knows nothing about the window: it dispatches "change" when its content changes, and "trouble" when a place refuses
 * to store something.
 */
export class Bin extends EventTarget {
  #entries = new Map();

  /** Entry id → where it is. @type {Map<string, Place>} */
  #places = new Map();

  /** Document uuid → ids of the entries it is in. Keeps the create hooks cheap. */
  #index = new Map();

  /** Entries this client has put into the world. */
  #own = new Set();

  #stores;

  #usesWorld;

  #isRecorder;

  #queue = Promise.resolve();

  #limits;

  #now;

  #channel;

  #tell;

  /** Whether new entries last only for this session, because the browser refused to store them. */
  volatile = false;

  /** Whether new entries are only in this browser, because the world refused to store them. */
  detached = false;

  /**
   * @param {object} config
   * @param {string} config.worldId
   * @param {string} config.userId
   * @param {Database} config.database
   * @param {WorldStore} [config.worldStore]
   * @param {() => boolean} [config.usesWorld]    Whether the settings want new entries in the world
   * @param {() => boolean} [config.isRecorder]   Whether this client is the one GM that looks after the world's entries
   * @param {(message: object) => void} [config.tell]   Passes changes of the world's entries on to the other GMs
   * @param {() => {days: number, entries: number, bytes: number}} config.limits
   * @param {() => number} [config.now]
   * @param {BroadcastChannel} [config.channel]   Tells this user's other tabs about changes in the browser
   */
  constructor({ worldId, userId, database, limits, worldStore = null, usesWorld = () => false, isRecorder = () => true,
    tell = () => {}, now = Date.now, channel = null }) {
    super();
    this.worldId = worldId;
    this.userId = userId;
    this.#stores = { world: worldStore, browser: database, memory: new MemoryStore() };
    this.#usesWorld = () => !!worldStore && usesWorld();
    this.#isRecorder = isRecorder;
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

  /** Whether this client has to record deletions. With a common bin, one GM does it for all. */
  get records() {
    return !this.#usesWorld() || this.#isRecorder();
  }

  /** @returns {object[]}   Newest first. Treat as read-only. */
  get entries() {
    return Array.from(this.#entries.values()).sort((a, b) => (b.deletedAt - a.deletedAt) || a.id.localeCompare(b.id));
  }

  /** @returns {number}   Characters of stored data, close to the bytes used */
  get bytes() {
    let sum = 0;
    for ( const entry of this.#entries.values() ) sum += entry.bytes;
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

  has(uuid) {
    return this.#index.has(uuid);
  }

  /**
   * The newest record of a document that hasn't been restored.
   * @returns {{entryId: string, deletedAt: number, record: object}|null}
   */
  find(uuid) {
    let newest = null;
    for ( const id of this.#index.get(uuid) ?? [] ) {
      const entry = this.#entries.get(id);
      if ( newest && (newest.deletedAt >= entry.deletedAt) ) continue;
      const record = entry.records.find(r => (r.uuid === uuid) && !r.restored);
      if ( record ) newest = { entryId: id, deletedAt: entry.deletedAt, record };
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

  /** Read everything again, in case this client has missed a change. */
  reload() {
    return this.#enqueue(() => this.#load());
  }

  /** @param {{entry: object, payloads: string[]}[]} additions */
  add(additions) {
    return this.#enqueue(async () => {
      const wasDetached = this.detached;
      for ( const { entry, payloads } of additions ) await this.#write(entry, payloads);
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

  /** @param {string[]} ids */
  remove(ids) {
    return this.#enqueue(async () => {
      try {
        await this.#remove(ids);
      } finally {
        this.#changed();
      }
    });
  }

  /** Apply the limits again, after they were changed. */
  applyLimits() {
    return this.#enqueue(async () => {
      if ( await this.#applyLimits() ) this.#changed();
    });
  }

  /** @param {{entryId: string, indexes: number[]}[]} marks */
  markRestored(marks) {
    return this.#enqueue(() => this.#mark(marks));
  }

  /**
   * Documents exist again, no matter who or what brought them back: their records are done.
   * @param {Map<string, {at: number, restoredBy: string|null}>} created   By uuid: when it was created, and the user
   *   who restored it with this module. Later deletions stay in the bin.
   */
  markCreated(created) {
    return this.#enqueue(async () => {
      const marks = new Map();
      for ( const [uuid, { at, restoredBy }] of created ) {
        // One client updates the world's entries: the one that restored the document, or else the one that records
        const isMine = restoredBy ? (restoredBy === this.userId) : this.#isRecorder();
        for ( const id of this.#index.get(uuid) ?? [] ) {
          const entry = this.#entries.get(id);
          if ( (entry.deletedAt > at) || ((this.#places.get(id) === "world") && !isMine) ) continue;
          if ( !marks.has(id) ) marks.set(id, []);
          for ( const r of entry.records ) if ( r.uuid === uuid ) marks.get(id).push(r.index);
        }
      }
      if ( marks.size ) await this.#mark(Array.from(marks, ([id, indexes]) => ({ entryId: id, indexes })));
    });
  }

  /**
   * Another GM has changed the world's entries.
   * @param {{stored?: object[], gone?: string[]}} message
   */
  receive({ stored = [], gone = [] }) {
    return this.#enqueue(async () => {
      for ( const entry of stored ) if ( !this.#isLocal(entry.id) ) this.#remember(entry, "world");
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

  /** One change after the other. A failed one is logged and doesn't stop the next. */
  #enqueue(work) {
    this.#queue = this.#queue.then(work).catch(err => console.error("Nik's Recycling Bin |", err));
    return this.#queue;
  }

  #isLocal(id) {
    const place = this.#places.get(id);
    return (place === "browser") || (place === "memory");
  }

  #remember(entry, place) {
    this.#forget(entry.id);
    this.#entries.set(entry.id, entry);
    this.#places.set(entry.id, place);
    for ( const { uuid, restored } of entry.records ) {
      if ( restored ) continue;
      if ( !this.#index.has(uuid) ) this.#index.set(uuid, new Set());
      this.#index.get(uuid).add(entry.id);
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
        continue;
      }
      for ( const [id, where] of [...this.#places] ) if ( where === place ) this.#forget(id);
      const moved = []; // In the world already, but the tab was closed before they were removed here
      for ( const entry of entries ) {
        if ( (place === "browser") && this.isShared(entry.id) ) moved.push(entry.id);
        else this.#remember(entry, place);
      }
      if ( moved.length ) await store.remove(moved);
    }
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
        return this.#remember(await this.#writeToBrowser(entry, payloads), "browser");
      } catch(err) {
        this.#trouble("memory", err);
      }
    }
    this.#remember(await this.#stores.memory.add(entry, payloads), "memory");
  }

  /**
   * Usually one client records, but a GM can have several tabs or computers open. They give the same deletion the same
   * id, and the server takes only the first.
   */
  async #writeToWorld(entry, payloads) {
    const others = this.entries.filter(e => (this.#places.get(e.id) === "world") && !this.#own.has(e.id));
    if ( others.some(e => isSameDeletion(e, entry)) ) return;
    // An entry of its own with this id: the documents came back and were deleted again
    if ( this.#entries.has(entry.id) ) entry = { ...entry, id: foundry.utils.randomID() };
    const stored = await this.#stores.world.add(entry, payloads);
    if ( stored === entry ) this.#own.add(entry.id);
    this.#remember(stored, "world");
    this.#tell({ stored: [stored] });
  }

  /** If there is no room, make some once. */
  async #writeToBrowser(entry, payloads) {
    const { browser } = this.#stores;
    try {
      return await browser.add(entry, payloads, DUPLICATE_WINDOW);
    } catch(err) {
      // Older entries are only given up where that can help. It didn't help before if the bin is volatile.
      if ( this.volatile || (err.name !== "QuotaExceededError") ) throw err;
      await this.#remove(selectForSpace(this.entries.filter(e => this.#places.get(e.id) === "browser"), entry.bytes));
      return browser.add(entry, payloads, DUPLICATE_WINDOW);
    }
  }

  async #moveEntry(id) {
    const entry = this.#entries.get(id);
    const place = this.#places.get(id);
    if ( !entry || !this.#isLocal(id) ) return;
    const store = this.#stores[place];
    const isKnown = this.entries.some(e => (this.#places.get(e.id) === "world") && isSameDeletion(e, entry));
    if ( !isKnown ) {
      const payloads = [];
      for ( const { index } of entry.records ) payloads[index] = await store.payload(id, index) ?? null;
      let stored;
      try {
        stored = await this.#stores.world.add(entry, payloads);
      } catch(err) {
        return this.#trouble("browser", err);
      }
      this.#tell({ stored: [stored] });
      this.#remember(stored, "world");
    }
    else this.#forget(id);
    await store.remove([id]);
    this.#changed();
  }

  /* -------------------------------------------- */

  async #remove(ids) {
    for ( const [place, store] of Object.entries(this.#stores) ) {
      const here = ids.filter(id => this.#places.get(id) === place);
      if ( !here.length || !store ) continue;
      await store.remove(here);
      for ( const id of here ) this.#forget(id);
      if ( place === "world" ) this.#tell({ gone: here });
    }
  }

  /** The limits count for the world's entries and for this browser's separately. One client clears up in the world. */
  async #applyLimits() {
    const groups = [this.entries.filter(e => this.#isLocal(e.id))];
    if ( this.#isRecorder() ) groups.push(this.entries.filter(e => !this.#isLocal(e.id)));
    const expired = groups.flatMap(entries => selectExpired(entries, this.#limits(), this.#now()));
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
        if ( entry ) news.stored.push(entry);
        else news.gone.push(id);
      }
    } finally {
      if ( news.stored.length || news.gone.length ) this.#tell(news);
      this.#changed();
    }
  }
}

/* -------------------------------------------- */

function isSameDeletion(a, b) {
  return (a.contentKey === b.contentKey) && (Math.abs(a.deletedAt - b.deletedAt) < DUPLICATE_WINDOW);
}
