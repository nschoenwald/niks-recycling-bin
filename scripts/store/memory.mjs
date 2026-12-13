import { applyRestored } from "./database.mjs";

/** The same interface as Database, kept in memory: the way out when the browser doesn't let us store anything. */
export class MemoryStore {
  #entries = new Map();

  #payloads = new Map();

  has(id) {
    return this.#entries.has(id);
  }

  async list() {
    return Array.from(this.#entries.values());
  }

  async payload(entryId, index) {
    return this.#payloads.get(entryId)?.[index];
  }

  async add(entry, payloads) {
    this.#entries.set(entry.id, entry);
    this.#payloads.set(entry.id, [...payloads]);
    return entry;
  }

  async markRestored(id, indexes) {
    const entry = this.#entries.get(id);
    if ( !entry ) return null;
    if ( !applyRestored(entry, indexes) ) {
      await this.remove([id]);
      return null;
    }
    for ( const index of indexes ) delete this.#payloads.get(id)[index];
    return entry;
  }

  async remove(ids) {
    for ( const id of ids ) {
      this.#entries.delete(id);
      this.#payloads.delete(id);
    }
  }
}
