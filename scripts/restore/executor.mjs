import { OPTION_KEY } from "../constants.mjs";
import { isGeneratedThumb } from "../ui/describe.mjs";
import { planRestore } from "./planner.mjs";
import { worldState } from "./world.mjs";

/**
 * @typedef RestoreResult
 * @property {boolean} cancelled                             The user backed out: nothing was changed
 * @property {{uuid: string, name: string|null}[]} restored
 * @property {{uuid: string, name: string|null, reason: string}[]} failed
 * @property {number} uncleared   How many of the restored ones could not be taken out of the bin
 */

/** The most to create in one operation. The server cuts the connection at messages of 100 MB. */
const DOCUMENTS_AT_ONCE = 500;
const CHARACTERS_AT_ONCE = 10_000_000;

/** Brings documents back: plans, asks, creates, and clears only what Foundry confirmed. */
export class Restorer {
  #bin;

  #ask;

  #running = new Set();

  /**
   * @param {object} config
   * @param {Bin} config.bin
   * @param {(plan: object) => Promise<Record<string, string>|null>} config.ask
   *   Shows a plan's problems, and resolves to the choices by problem id, or null if the user backs out
   */
  constructor({ bin, ask }) {
    this.#bin = bin;
    this.#ask = ask;
  }

  /* -------------------------------------------- */

  /** Whether an entry is being restored right now. */
  isRunning(entryId) {
    return this.#running.has(entryId);
  }

  /* -------------------------------------------- */

  /**
   * @param {{entryId: string, indexes?: number[]}[]} requests   Without indexes, everything in the entry
   * @returns {Promise<RestoreResult>}
   */
  async restore(requests) {
    const free = requests.filter(({ entryId }) => !this.#running.has(entryId));
    const result = { cancelled: false, restored: [], failed: [], uncleared: 0 };
    if ( !free.length ) return { ...result, cancelled: true };
    for ( const { entryId } of free ) this.#running.add(entryId);
    const releases = [this.#bin.reserve(free.map(r => r.entryId))];
    try {
      const plan = await this.#plan(free);
      if ( !plan ) return { ...result, cancelled: true };
      releases.push(this.#bin.reserve(plan.steps.flatMap(step => step.docs.map(d => d.entryId)))); // Parents, folders
      await this.#execute(plan, result);
      return result;
    } finally {
      for ( const release of releases ) release();
      for ( const { entryId } of free ) this.#running.delete(entryId);
    }
  }

  /* -------------------------------------------- */

  /** The requested records that are still in the bin. */
  #targets(requests) {
    return requests.flatMap(({ entryId, indexes }) => {
      const entry = this.#bin.get(entryId);
      const wanted = indexes ? new Set(indexes) : null;
      return (entry?.records ?? [])
        .filter(record => !record.restored && (!wanted || wanted.has(record.index)))
        .map(record => ({ entryId, deletedAt: entry.deletedAt, record }));
    });
  }

  /* -------------------------------------------- */

  /** Plan, and ask until there is an answer to everything. The world may change while the dialog is open. */
  async #plan(requests) {
    const answers = {};
    for ( ;; ) {
      const plan = await planRestore(this.#targets(requests), worldState(this.#bin), answers);
      if ( plan.problems.every(problem => problem.id in answers) ) return plan;
      const choices = await this.#ask(plan);
      if ( !choices ) return null;
      for ( const problem of plan.problems ) answers[problem.id] = choices[problem.id] ?? problem.choice;
    }
  }

  /* -------------------------------------------- */

  async #execute({ steps }, result) {
    const missing = new Set(); // Documents others depend on that could not be restored
    for ( const step of steps ) {
      const docs = [];
      for ( const doc of step.docs ) {
        if ( doc.needs.some(uuid => missing.has(uuid)) ) fail(doc, _loc("NRB.Reason.Dependency"));
        else docs.push(doc);
      }
      for ( const part of inParts(docs) ) await this.#createPart(step, part, result, fail);
    }

    function fail(doc, reason) {
      missing.add(doc.uuid);
      result.failed.push({ uuid: doc.uuid, name: doc.name, reason });
    }
  }

  /* -------------------------------------------- */

  /** Create documents, and clear those from the bin that Foundry confirmed. */
  async #createPart(step, docs, result, fail) {
    const open = new Set(docs); // Without a result yet
    let ids = new Set();
    let reason = _loc("NRB.Reason.Refused");
    try {
      const ready = [];
      for ( const doc of docs ) {
        const data = await this.#read(step.type, doc);
        if ( data ) ready.push({ doc, data });
        else {
          open.delete(doc);
          fail(doc, _loc("NRB.Reason.NoData"));
        }
      }
      if ( ready.length ) ids = await this.#create(step, ready);
    } catch(err) {
      console.error(`Nik's Recycling Bin | Could not restore ${docs.length} × ${step.type}`, err, step);
      reason = err.message;
    }
    const confirmed = [];
    for ( const doc of open ) {
      if ( ids.has(doc.id) ) confirmed.push(doc);
      else fail(doc, reason);
    }
    if ( !confirmed.length ) return;
    for ( const doc of confirmed ) result.restored.push({ uuid: doc.uuid, name: doc.name });
    if ( !(await this.#clear(confirmed)).ok ) result.uncleared += confirmed.length;
  }

  /* -------------------------------------------- */

  /**
   * A document's data, ready for its return. Fresh from the store, because Foundry changes it in place.
   * @returns {Promise<object|null>}   Null if this one's data is missing or damaged
   */
  async #read(type, doc) {
    const json = await this.#bin.payload(doc.entryId, doc.index);
    try {
      return json ? prepareData(type, JSON.parse(json), doc) : null;
    } catch(err) {
      console.error(`Nik's Recycling Bin | The stored data of ${doc.uuid} can't be read`, err);
      return null;
    }
  }

  /* -------------------------------------------- */

  /**
   * Create documents in one operation.
   * @returns {Promise<Set<string>>}   The ids Foundry confirmed
   */
  async #create({ type, pack, parentUuid }, ready) {
    const data = ready.map(r => r.data);
    const operation = { keepId: true, renderSheet: false, [OPTION_KEY]: { restore: this.#deletionsOf(ready) } };
    if ( type === "ChatMessage" ) Object.assign(operation, { notify: false, scroll: false });
    let created;
    if ( parentUuid ) {
      const parent = await fromUuid(parentUuid);
      if ( !parent ) throw new Error(_loc("NRB.Reason.Parent"));
      created = await parent.createEmbeddedDocuments(type, data, operation);
    }
    else {
      if ( pack ) operation.pack = pack;
      created = await getDocumentClass(type).createDocuments(data, operation);
    }
    return new Set((created ?? []).filter(Boolean).map(doc => doc.id));
  }

  /* -------------------------------------------- */

  /** Tells other GMs which of their own entries, kept in their browsers, are about the same deletion. */
  #deletionsOf(ready) {
    return Array.from(new Set(ready.map(r => r.doc.entryId))).flatMap(id => {
      const entry = this.#bin.get(id);
      return entry ? [{ contentKey: entry.contentKey, deletedAt: entry.deletedAt }] : [];
    });
  }

  /* -------------------------------------------- */

  /** @returns {Promise<Outcome>} */
  #clear(docs) {
    const marks = new Map();
    for ( const { entryId, index } of docs ) {
      if ( !marks.has(entryId) ) marks.set(entryId, []);
      marks.get(entryId).push(index);
    }
    return this.#bin.markRestored(Array.from(marks, ([entryId, indexes]) => ({ entryId, indexes })));
  }
}

/* -------------------------------------------- */

/** Split documents so that no operation gets too large. */
function inParts(docs) {
  const parts = [];
  let size = 0;
  for ( const doc of docs ) {
    if ( !parts.length || (parts.at(-1).length >= DOCUMENTS_AT_ONCE) || (size + doc.bytes > CHARACTERS_AT_ONCE) ) {
      parts.push([]);
      size = 0;
    }
    parts.at(-1).push(doc);
    size += doc.bytes;
  }
  return parts;
}

/* -------------------------------------------- */

/**
 * Adjust a copy of the stored data for its return: nothing starts playing, no scene or combat becomes active.
 * @param {string} type
 * @param {object} data                             Changed in place
 * @param {{id: string, folder?: string|null}} doc
 */
export function prepareData(type, data, doc) {
  data._id = doc.id;
  if ( "folder" in doc ) data.folder = doc.folder;
  switch ( type ) {
    case "Scene":
      data.active = false;
      if ( isGeneratedThumb(data.thumb) ) delete data.thumb; // The file is gone. Without a path, Foundry makes a new one.
      break;
    case "Combat":
      data.active = false;
      break;
    case "Playlist":
      data.playing = false;
      for ( const sound of data.sounds ?? [] ) sound.playing = false;
      break;
    case "PlaylistSound":
      data.playing = false;
      break;
  }
  return data;
}
