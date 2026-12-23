/**
 * Works out how to bring documents back, and what stands in the way. Changes nothing.
 * No Foundry or DOM access in this file: the state of the world comes in through lookup functions.
 */

import { CREATE_FIRST } from "../constants.mjs";

/**
 * @typedef Target          A record of the bin
 * @property {string} entryId
 * @property {number} deletedAt
 * @property {object} record
 *
 * @typedef WorldState
 * @property {(uuid: string) => Promise<boolean>|boolean} exists
 * @property {(uuid: string) => Target|null} inBin          The newest record of a document that is in the bin
 * @property {(pack: string) => "ready"|"locked"|"missing"} packState
 * @property {(record: object, pack: string|null) => boolean} canCreate
 * @property {() => string} newId
 *
 * @typedef Problem
 * @property {string} id           Stable between two plans, so answers can be matched
 * @property {string} kind
 * @property {string[]} choices    Empty if there is nothing to decide
 * @property {string|null} choice  The choice this plan was made with
 * @property {boolean} blocked     These documents can't be restored
 * @property {Target[]} targets    The documents concerned
 * @property {Target|null} missing The bin's record of the missing parent, folder or link, if it has one
 * @property {string|null} linkType  Type of a missing link
 */

/**
 * The uuid of a document in the given place.
 * @param {string} type
 * @param {string} id
 * @param {string|null} pack
 */
export function primaryUuid(type, id, pack) {
  return pack ? `Compendium.${pack}.${type}.${id}` : `${type}.${id}`;
}

/**
 * The documents that must exist before something can be created in this parent, outermost first.
 * The actor of an unlinked token (`Scene.s.Token.t.Actor.a`) isn't stored itself: it needs the token and the world
 * actor the token is based on.
 * @param {string} parentUuid
 * @returns {string[]}
 */
export function parentChain(parentUuid) {
  const parts = parentUuid.split(".");
  const prefix = parts[0] === "Compendium" ? parts.splice(0, 3) : [];
  const chain = [];
  for ( let i = 0; i < parts.length; i += 2 ) {
    if ( (parts[i] === "Actor") && (parts[i - 2] === "Token") ) chain.push(`Actor.${parts[i + 1]}`);
    else chain.push([...prefix, ...parts.slice(0, i + 2)].join("."));
  }
  return chain;
}

class Plan {
  constructor(targets, world, answers) {
    this.world = world;
    this.answers = answers;
    /** Every document looked at, by its original uuid. `null` means it won't be restored. */
    this.items = new Map();
    this.problems = new Map();
    this.selected = new Map();
    this.claimed = new Set();
    this.duplicates = [];
    /** Whether documents that others refer to exist. Many refer to the same one. */
    this.there = new Map();
    for ( const target of [...targets].sort((a, b) => b.deletedAt - a.deletedAt) ) {
      const uuid = target.record.uuid;
      if ( this.selected.has(uuid) ) this.duplicates.push(target);
      else this.selected.set(uuid, target);
    }
  }

  /* -------------------------------------------- */

  /** Note a problem. Documents with the same one share a question. Returns the choice that applies. */
  problem(target, kind, key, { choices = [], fallback = null, blocked = false, missing = null, linkType = null } = {}) {
    const id = `${kind}:${key}`;
    if ( !this.problems.has(id) ) {
      const answer = this.answers[id];
      const choice = choices.includes(answer) ? answer : fallback;
      this.problems.set(id, { id, kind, choices, choice, blocked, missing, linkType, targets: [] });
    }
    const problem = this.problems.get(id);
    problem.targets.push(target);
    return problem.choice;
  }

  /** Add a document to a question that came up already. */
  join(target, kind, key) {
    const problem = this.problems.get(`${kind}:${key}`);
    if ( problem && !problem.targets.includes(target) ) problem.targets.push(target);
    return problem ?? null;
  }

  /* -------------------------------------------- */

  /**
   * Plan one document and everything it depends on.
   * @param {Target} target
   * @returns {Promise<object|null>}
   */
  async add(target) {
    const uuid = target.record.uuid;
    if ( this.items.has(uuid) ) return this.items.get(uuid);
    this.items.set(uuid, null); // Not planned, unless it gets to the end
    const item = await (target.record.parentUuid ? this.#embedded(target) : this.#primary(target));
    this.items.set(uuid, item);
    if ( item ) await this.#links(item);
    return item;
  }

  /* -------------------------------------------- */

  /**
   * Look for documents this one refers to: a token's actor, the level of a wall. It can be restored without them, but
   * may not be of much use then.
   */
  async #links({ target, pack, needs }) {
    const { record } = target;
    if ( (record.pack ?? null) !== pack ) return; // It goes somewhere else anyway
    for ( const uuids of record.links ?? [] ) {
      // Its siblings come back inside of the parent
      if ( needs.includes(record.parentUuid) && uuids[0].startsWith(`${record.parentUuid}.`) ) continue;
      const key = uuids[0];
      if ( this.join(target, "linkInBin", key) || this.join(target, "linkGone", key) ) continue;
      if ( await this.#isThere(uuids) ) continue;
      const missing = uuids.map(uuid => this.world.inBin(uuid)).find(Boolean) ?? null;
      const linkType = key.split(".").at(-2);
      if ( !missing ) this.problem(target, "linkGone", key, { linkType });
      else {
        const choice = this.problem(target, "linkInBin", key, {
          choices: ["restore", "without"], fallback: "restore", missing, linkType
        });
        if ( choice === "restore" ) await this.add(missing);
      }
    }
  }

  /** Whether one of the documents exists, or will. */
  async #isThere(uuids) {
    for ( const uuid of uuids ) {
      if ( this.selected.has(uuid) || this.items.get(uuid) ) return true;
      if ( !this.there.has(uuid) ) this.there.set(uuid, await this.world.exists(uuid));
      if ( this.there.get(uuid) ) return true;
    }
    return false;
  }

  /* -------------------------------------------- */

  async #primary(target) {
    const { record } = target;
    let pack = record.pack ?? null;
    if ( pack ) {
      const state = this.world.packState(pack);
      if ( state === "locked" ) return this.#blocked(target, "packLocked", pack);
      if ( state === "missing" ) {
        // Adventures only exist in compendiums
        if ( record.type === "Adventure" ) return this.#blocked(target, "packGone", pack);
        const choice = this.problem(target, "packMissing", pack, { choices: ["world", "skip"], fallback: "world" });
        if ( choice === "skip" ) return null;
        pack = null;
      }
    }
    if ( !this.world.canCreate(record, pack) ) return this.#blocked(target, "notAllowed", record.type);

    const item = { target, type: record.type, pack, parentUuid: null, needs: [], depth: 0 };
    if ( !await this.#claimId(item, primaryUuid(record.type, record.id, pack), `${record.type}:${pack ?? ""}`) ) return null;
    if ( record.folderId ) await this.#folder(item);
    return item;
  }

  /* -------------------------------------------- */

  async #embedded(target) {
    const { record } = target;
    if ( record.pack ) {
      const state = this.world.packState(record.pack);
      if ( state === "locked" ) return this.#blocked(target, "packLocked", record.pack);
      if ( state === "missing" ) return this.#blocked(target, "packGone", record.pack);
    }
    const item = { target, type: record.type, pack: record.pack ?? null, parentUuid: record.parentUuid, needs: [] };
    const chain = parentChain(record.parentUuid);
    item.depth = chain.length;
    for ( const uuid of chain ) {
      const found = await this.#parent(uuid, target);
      if ( found === "there" ) continue;
      if ( !found ) return null;
      item.needs.push(uuid);
    }
    if ( !this.world.canCreate(record, record.pack ?? null) ) return this.#blocked(target, "notAllowed", record.type);
    const claimed = await this.#claimId(item, record.uuid, `${record.type}:${record.parentUuid}`);
    return claimed ? item : null;
  }

  /* -------------------------------------------- */

  /**
   * Make sure a parent will be there.
   * @returns {Promise<"there"|object|null>}   "there", the planned parent, or null if it won't exist
   */
  async #parent(uuid, target) {
    if ( await this.world.exists(uuid) ) return "there";
    let parent = this.items.get(uuid) ?? null;
    if ( parent ) this.join(target, "parentInBin", uuid);
    if ( !this.items.has(uuid) ) {
      let found = this.selected.get(uuid);
      if ( !found ) {
        const missing = this.world.inBin(uuid);
        if ( !missing ) return this.#blocked(target, "parentGone", uuid);
        const choice = this.problem(target, "parentInBin", uuid, {
          choices: ["restore", "skip"], fallback: "restore", missing
        });
        if ( choice === "skip" ) return null;
        found = missing;
      }
      parent = await this.add(found);
    }
    return parent ?? this.#blocked(target, "parentSkipped", uuid);
  }

  /* -------------------------------------------- */

  /** Find out which folder a document goes into: the original one, a copy of it, or the top level. */
  async #folder(item) {
    const { record } = item.target;
    const uuid = primaryUuid("Folder", record.folderId, record.pack);
    const movedOut = !!record.pack && !item.pack;

    // A selected folder goes first. If it is restored as a copy, its contents go into the copy.
    if ( !this.items.has(uuid) && this.selected.has(uuid) ) await this.add(this.selected.get(uuid));
    let folder = this.items.get(uuid) ?? null;
    if ( folder ) this.join(item.target, "folderInBin", uuid);
    if ( !folder && !movedOut && await this.world.exists(uuid) ) return;

    if ( !folder && !this.items.has(uuid) ) {
      const missing = this.world.inBin(uuid);
      if ( missing ) {
        const choice = this.problem(item.target, "folderInBin", uuid, {
          choices: ["restore", "top"], fallback: "restore", missing
        });
        if ( choice === "restore" ) folder = await this.add(missing);
      }
      else this.problem(item.target, "folderGone", uuid);
    }

    if ( !folder ) {
      item.folder = null;
      return;
    }
    item.needs.push(uuid);
    if ( item.type === "Folder" ) item.depth = folder.depth + 1;
    if ( folder.id !== record.folderId ) item.folder = folder.id;
  }

  /* -------------------------------------------- */

  /** Keep the original id if it is free. */
  async #claimId(item, uuid, key) {
    const { record } = item.target;
    item.id = record.id;
    item.copy = false;
    if ( !this.claimed.has(uuid) && !await this.world.exists(uuid) ) {
      this.claimed.add(uuid);
      return true;
    }
    const fallback = item.type === "Folder" ? "skip" : "copy";
    const choice = this.problem(item.target, "idInUse", key, { choices: ["copy", "skip"], fallback });
    if ( choice === "skip" ) return false;
    item.id = this.world.newId();
    item.copy = true;
    return true;
  }

  /* -------------------------------------------- */

  #blocked(target, kind, key) {
    this.problem(target, kind, key, { blocked: true });
    return null;
  }

  /* -------------------------------------------- */

  /** Order the planned documents, and put those that can be created together into one step. */
  steps() {
    const phase = item => item.type === "Folder" ? 0 : (item.parentUuid ? 2 : 1);
    const rank = item => {
      const index = CREATE_FIRST.indexOf(item.type);
      return index < 0 ? CREATE_FIRST.length : index;
    };
    const steps = new Map();
    for ( const item of this.items.values() ) {
      if ( !item ) continue;
      const key = [phase(item), item.depth, item.type, item.pack, item.parentUuid].join("|");
      if ( !steps.has(key) ) {
        steps.set(key, {
          order: [phase(item), item.depth, rank(item)],
          type: item.type, pack: item.pack, parentUuid: item.parentUuid, docs: []
        });
      }
      steps.get(key).docs.push({
        entryId: item.target.entryId, index: item.target.record.index, uuid: item.target.record.uuid,
        name: item.target.record.name, bytes: item.target.record.bytes ?? 0, id: item.id, copy: item.copy, needs: item.needs,
        ...("folder" in item ? { folder: item.folder } : {})
      });
    }
    return Array.from(steps.values())
      .sort((a, b) => (a.order[0] - b.order[0]) || (a.order[1] - b.order[1]) || (a.order[2] - b.order[2]))
      .map(({ order, ...step }) => step);
  }
}

/**
 * Plan how to restore documents.
 * @param {Target[]} targets
 * @param {WorldState} world
 * @param {Record<string, string>} [answers]   Choices by problem id. Without an answer, the plan uses the choice that
 *                                             restores the most, so that it shows every question that can come up.
 * @returns {Promise<{steps: object[], problems: Problem[], duplicates: Target[]}>}
 */
export async function planRestore(targets, world, answers = {}) {
  const plan = new Plan(targets, world, answers);
  const all = Array.from(plan.selected.values());
  const folders = all.filter(t => t.record.type === "Folder");
  for ( const target of [...folders, ...all.filter(t => t.record.type !== "Folder")] ) await plan.add(target);
  return { steps: plan.steps(), problems: Array.from(plan.problems.values()), duplicates: plan.duplicates };
}
