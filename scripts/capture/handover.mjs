/**
 * What another client is responsible for, until it is known to be stored. That client may still be loading, or have
 * lost its connection without the server noticing: that can take ten minutes. Then this one stores it.
 *
 * Every GM's client but the responsible one holds on to a deletion. It lets go as soon as the bin learns of an entry
 * with the same documents. If that doesn't happen in time, it looks at the server once more and then stores them.
 */

/** The GMs' clocks may differ a little, and an entry can be known here before the deletion is. */
const SAME_TIME = 10_000;

export class Handover {
  #bin;

  #delay;

  #store;

  /** @type {Set<{records: RawRecord[], known: Set<string>, timer: number}>} */
  #held = new Set();

  /**
   * @param {object} config
   * @param {Bin} config.bin
   * @param {() => number} config.delay   How long to wait, in milliseconds. Different for every client, so that not all
   *                                      of them step in at once.
   * @param {(group: RawRecord[]) => void} config.store
   */
  constructor({ bin, delay, store }) {
    this.#bin = bin;
    this.#delay = delay;
    this.#store = store;
    bin.addEventListener("stored", () => this.#check());
  }

  /** @returns {number}   How many deletions are held */
  get size() {
    return this.#held.size;
  }

  /* -------------------------------------------- */

  /** @param {RawRecord[]} records   The records of one entry */
  hold(records) {
    // Entries of earlier deletions of the same documents say nothing about this one
    const known = new Set();
    for ( const { uuid, at } of records ) {
      for ( const entry of this.#bin.entriesWith(uuid) ) if ( entry.deletedAt < at - SAME_TIME ) known.add(entry.id);
    }
    const held = { records, known };
    if ( this.#isStored(held) ) return;
    held.timer = setTimeout(() => this.#release(held), this.#delay());
    this.#held.add(held);
  }

  /* -------------------------------------------- */

  /**
   * A document is back, so its deletion doesn't have to be stored anymore.
   * @returns {boolean}   Whether it was held
   */
  forget(uuid) {
    for ( const held of Array.from(this.#held).reverse() ) {
      const index = held.records.findIndex(r => r.uuid === uuid);
      if ( index < 0 ) continue;
      held.records.splice(index, 1);
      if ( !held.records.length ) this.#drop(held);
      return true;
    }
    return false;
  }

  /* -------------------------------------------- */

  #check() {
    for ( const held of this.#held ) if ( this.#isStored(held) ) this.#drop(held);
  }

  #isStored({ records, known }) {
    return records.every(r => this.#bin.entriesWith(r.uuid).some(e => this.#bin.isShared(e.id) && !known.has(e.id)));
  }

  #drop(held) {
    clearTimeout(held.timer);
    this.#held.delete(held);
  }

  async #release(held) {
    await this.#bin.reload(); // The message about it may have been lost
    if ( !this.#held.has(held) ) return;
    this.#drop(held);
    console.warn("Nik's Recycling Bin | Another GM's client did not store a deletion. This one does it instead.");
    this.#store(held.records);
  }
}
