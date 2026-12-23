/** Just enough of Foundry for the capture and restore code to run in Node. */
import assert from "node:assert/strict";
import { recordableTypes } from "../scripts/constants.mjs";
import { Collector } from "../scripts/capture/collector.mjs";
import { Restorer } from "../scripts/restore/executor.mjs";
import { Bin } from "../scripts/store/bin.mjs";
import { MemoryStore } from "../scripts/store/memory.mjs";

const PRIMARY = ["ActiveEffect", "Actor", "Adventure", "Cards", "ChatMessage", "Combat", "FogExploration", "Folder", "Item",
  "JournalEntry", "Macro", "Playlist", "RollTable", "Scene", "Setting", "User"];
const EMBEDDED = ["ActiveEffect", "ActorDelta", "Item", "Level", "Region", "RegionBehavior", "Token", "Wall", "PlaylistSound"];

/** A document in the fake world. `world.docs` is the truth: uuid → document. */
export class FakeDoc {
  constructor(type, data, { parent = null, pack = null } = {}) {
    Object.assign(this, { documentName: type, data, parent, pack: parent?.pack ?? pack });
    this.id = data._id;
    this.name = data.name;
    this.collections = {};
    this.uuid = parent ? `${parent.uuid}.${type}.${this.id}` : `${this.pack ? `Compendium.${this.pack}.` : ""}${type}.${this.id}`;
  }

  get folder() {
    return this.data.folder ? world.docs.get(`Folder.${this.data.folder}`) : null;
  }

  toObject() {
    return structuredClone(this.data);
  }

  createEmbeddedDocuments(type, data, operation) {
    return create(type, data, { ...operation, parent: this });
  }
}

export const world = { docs: new Map(), hooks: new Map(), creations: [], refuse: null, skip: null, notes: [] };

async function create(type, data, operation) {
  world.creations.push({ type, data: structuredClone(data), operation });
  if ( world.refuse?.(type, data) ) throw new Error("The server said no");
  const docs = [];
  for ( const d of data ) {
    d.cleaned = true; // Foundry cleans the passed data in place
    if ( world.skip?.(type, d) ) continue;
    const doc = new FakeDoc(type, d, { parent: operation.parent, pack: operation.pack });
    if ( world.docs.has(doc.uuid) ) throw new Error(`The _id [${doc.id}] already exists`);
    world.docs.set(doc.uuid, doc);
    docs.push(doc);
  }
  for ( const doc of docs ) callHook(`create${type}`, doc, operation, "gm");
  return docs;
}

export function callHook(name, ...args) {
  for ( const { fn } of world.hooks.get(name) ?? [] ) fn(...args);
}

/**
 * Delete documents the way the client backend reports it: one hook call per document, the same options object. From a
 * compendium, only clients that have the document loaded hear of it. The one that deletes loads it first, except for a
 * side effect, which the server did on its own.
 */
export function remove(docs, { userId = "gm", options = {}, sideEffect = false } = {}) {
  for ( const doc of docs ) world.docs.delete(doc.uuid);
  for ( const doc of docs ) {
    for ( const { fn, client } of world.hooks.get(`delete${doc.documentName}`) ?? [] ) {
      const isLoaded = client.loaded.has(doc.uuid) || (!sideEffect && (client.userId === userId));
      if ( !doc.pack || (doc.documentName === "Folder") || isLoaded ) fn(doc, options, userId);
    }
  }
}

/** Ctrl+Z */
export function undo(doc, userId = "gm") {
  callHook(`create${doc.documentName}`, put(doc.documentName, doc.data, { parent: doc.parent, pack: doc.pack }),
    { keepId: true, isUndo: true }, userId);
}

export function put(type, data, context) {
  const doc = new FakeDoc(type, data, context);
  world.docs.set(doc.uuid, doc);
  return doc;
}

let id = 0;
let current = null; // The client whose module is registering its hooks
globalThis.window = { addEventListener() {} };
globalThis.document = { createElement: () => ({ append() {} }) };
globalThis.Hooks = { on: (name, fn) => {
  if ( !world.hooks.has(name) ) world.hooks.set(name, []);
  world.hooks.get(name).push({ fn, client: current });
} };
globalThis.CONST = { DOCUMENT_OWNERSHIP_LEVELS: { OWNER: 3 }, USER_PERMISSIONS: {}, PRIMARY_DOCUMENT_TYPES: PRIMARY,
  EMBEDDED_DOCUMENT_TYPES: EMBEDDED };
globalThis.CONFIG = {};
globalThis._loc = (key, data) => data ? `${key} ${JSON.stringify(data)}` : key;
globalThis.fromUuid = async uuid => world.docs.get(uuid) ?? null;
globalThis.getDocumentClass = type => ({
  metadata: { permissions: { create: "OWNER" } }, canUserCreate: () => true,
  createDocuments: (data, operation) => create(type, data, operation)
});
const packs = new Map([["world.monsters", {
  title: "Monsters", locked: false, getUserLevel: () => 3,
  index: { has: i => world.docs.has(`Compendium.world.monsters.Actor.${i}`) }, folders: new Map()
}]]);
globalThis.game = {
  users: new Map([["gm", { name: "The GM" }], ["player", { name: "Pat" }]]), user: { can: () => true }, packs,
  i18n: { lang: "en", has: () => false }
};
globalThis.ui = { notifications: {
  info: (key, options) => world.notes.push(["info", key, options?.format]),
  warn: (key, options) => world.notes.push(["warn", key, options?.format]),
  error: (key, options) => world.notes.push(["error", key, options?.format])
} };
globalThis.foundry = {
  utils: {
    deepClone: structuredClone,
    randomID: () => `id${++id}`.padEnd(16, "0"),
    parseUuid: uuid => {
      const parts = uuid.split(".");
      const pack = parts[0] === "Compendium" ? parts.splice(0, 3).slice(1).join(".") : null;
      return { collection: pack ? packs.get(pack) : {}, primaryId: parts.length > 2 ? parts[1] : undefined,
        id: parts.at(-1), type: parts.at(-2) };
    }
  },
  applications: { api: { DialogV2: {
    confirm: () => world.confirm(),
    wait: () => world.confirm()
  } } }
};

/** The part of the server that keeps the bin's compendium. `server.refuse` makes it fail, `server.requests` counts. */
export const server = { packs: new Map(), refuse: null, requests: [] };
const copy = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
function answer({ type, action, operation }) {
  assert.equal(type, "JournalEntry");
  assert.equal(operation.broadcast, false);
  server.requests.push({ action, operation: copy(operation) });
  const reason = server.refuse?.(action, operation);
  if ( reason ) throw new Error(reason);
  const docs = server.packs.get(operation.pack);
  if ( !docs ) throw new Error("no such pack");
  const one = id => {
    if ( !docs.has(id) ) throw new Error(`JournalEntry "${id}" does not exist!`);
    return docs.get(id);
  };
  switch ( action ) {
    case "get": {
      const found = Array.from(docs.values()).filter(d => !operation.query._id || (d._id === operation.query._id));
      return found.map(d => operation.index ? { _id: d._id, flags: d.flags, _stats: d._stats } : d);
    }
    case "create":
      for ( const d of operation.data ) {
        assert.match(d._id, /^[a-zA-Z0-9]{16}$/);
        if ( docs.has(d._id) ) throw new Error(`The _id [${d._id}] already exists`);
        docs.set(d._id, { ...copy(d), _stats: { createdTime: Date.now() } });
      }
      return operation.data;
    case "update":
      for ( const u of operation.updates ) Object.assign(one(u._id).flags["niks-recycling-bin"], copy(u.flags["niks-recycling-bin"]));
      return operation.updates;
    case "delete":
      operation.ids.forEach(one);
      for ( const i of operation.ids ) docs.delete(i);
      return operation.ids;
  }
}
game.socket = { connected: true, on() {}, off() {}, emit: (name, request, ack) => setTimeout(() => {
  let response;
  try {
    response = { result: copy(answer(copy(request))) };
  } catch(err) {
    response = { error: { message: err.message } };
  }
  ack(response);
}, 1) };
foundry.utils.getProperty = (object, path) => path.split(".").reduce((o, k) => o?.[k], object);
foundry.documents = { collections: { CompendiumCollection: { createCompendium: async ({ name, ownership }) => {
  if ( server.noPacks ) throw new Error("no new packs");
  assert.equal(ownership.PLAYER, "NONE");
  server.packs.set(`world.${name}`, new Map());
  packs.set(`world.${name}`, { config: {} });
} } } };

export function resetServer() {
  Object.assign(server, { refuse: null, requests: [], noPacks: false });
  server.packs.clear();
  packs.delete("world.niks-recycling-bin");
}

/** A fresh world with the module running in it. */
export async function start({ off = [], ask = () => ({}), store = null, shared = {}, keep = false, backupDelay } = {}) {
  Object.assign(world, { creations: [], refuse: null, skip: null, notes: [], confirm: async () => true });
  if ( !keep ) { // Otherwise another client in the same world
    world.docs.clear();
    world.hooks.clear();
  }
  const database = store ?? Object.assign(new MemoryStore(), { open: async () => {}, writes: 0 });
  if ( !store ) {
    const add = database.add.bind(database);
    database.add = (...args) => {
      database.writes++;
      return add(...args);
    };
  }
  const bin = new Bin({ worldId: "w", userId: "gm", database, limits: () => ({ days: 0, entries: 500, bytes: 1e9 }), isGM: user => user !== "player",
    ...shared });
  bin.open();
  const restorer = new Restorer({ bin, ask });
  const collector = new Collector({ bin, captures: type => !off.includes(type), backupDelay });
  current = { userId: bin.userId, loaded: new Set() };
  collector.register(recordableTypes(PRIMARY, EMBEDDED));
  return { loaded: current.loaded, bin, restorer, collector, database,
    settle: async () => {
      collector.flush();
      await bin.settled();
      await new Promise(resolve => setTimeout(resolve, 260)); // The create hook waits a moment
      await bin.settled();
    } };
}
