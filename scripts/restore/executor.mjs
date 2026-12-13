import { OPTION_KEY } from "../constants.mjs";
import { isGeneratedThumb } from "../ui/describe.mjs";
import { planRestore } from "./planner.mjs";
import { worldState } from "./world.mjs";

/**
 * @typedef RestoreResult
 * @property {boolean} cancelled                             The user backed out: nothing was changed
 * @property {{uuid: string, name: string|null}[]} restored
 * @property {{uuid: string, name: string|null, reason: string}[]} failed
 */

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
    const result = { cancelled: false, restored: [], failed: [] };
    if ( !free.length ) return { ...result, cancelled: true };
    for ( const { entryId } of free ) this.#running.add(entryId);
    try {
      const plan = await this.#plan(free);
      if ( !plan ) return { ...result, cancelled: true };
      await this.#execute(plan, result);
      return result;
    } finally {
      for ( const { entryId } of free ) this.#running.delete(entryId);
    }
  }

  /* -------------------------------------------- */

  /** The requested records that are still in the bin. */
  #targets(requests) {
    return requests.flatMap(({ entryId, indexes }) => {
      const entry = this.#bin.get(entryId);
      return (entry?.records ?? [])
        .filter(record => !record.restored && (!indexes || indexes.includes(record.index)))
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
      if ( !docs.length ) continue;

      let confirmed = [];
      let reason = _loc("NRB.Reason.Refused");
      try {
        const ids = await this.#create(step, docs);
        confirmed = docs.filter(doc => ids.has(doc.id));
      } catch(err) {
        console.error(`Nik's Recycling Bin | Could not restore ${step.docs.length} × ${step.type}`, err, step);
        reason = err.message;
      }
      for ( const doc of docs ) {
        if ( confirmed.includes(doc) ) result.restored.push({ uuid: doc.uuid, name: doc.name });
        else fail(doc, reason);
      }
      if ( confirmed.length ) await this.#clear(confirmed);
    }

    function fail(doc, reason) {
      missing.add(doc.uuid);
      result.failed.push({ uuid: doc.uuid, name: doc.name, reason });
    }
  }

  /* -------------------------------------------- */

  /**
   * Create the documents of one step in one operation.
   * @returns {Promise<Set<string>>}   The ids Foundry confirmed
   */
  async #create({ type, pack, parentUuid }, docs) {
    const data = [];
    for ( const doc of docs ) {
      const json = await this.#bin.payload(doc.entryId, doc.index);
      if ( !json ) throw new Error(_loc("NRB.Reason.NoData"));
      data.push(prepareData(type, JSON.parse(json), doc)); // Fresh from the store: Foundry changes it in place
    }
    const operation = { keepId: true, renderSheet: false, [OPTION_KEY]: { restore: true } };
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
