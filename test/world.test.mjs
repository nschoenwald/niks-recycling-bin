import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { put, remove, resetServer, server, start, world } from "./stubs.mjs";
import { createEntry, entryId } from "../scripts/capture/grouping.mjs";
import { MemoryStore } from "../scripts/store/memory.mjs";
import { BIN_PACK, hideCompendium, WorldStore } from "../scripts/store/world-store.mjs";

const browser = () => Object.assign(new MemoryStore(), { open: async () => {} });
const sent = action => server.requests.filter(r => r.action === action);
const stored = () => server.packs.get(BIN_PACK);

/** One GM's client with the bin in the world. `tell` passes messages on to the other clients in `network`. */
async function client(network, { recorder = true, userId = "gm", store = browser(), usesWorld = () => true, keep = network.length > 0, limits } = {}) {
  const self = { recorder };
  const shared = { worldStore: new WorldStore(), usesWorld, isRecorder: () => self.recorder, userId,
    tell: message => { for ( const c of network ) if ( c !== self ) c.bin.receive(structuredClone(message)); } };
  if ( limits ) shared.limits = limits;
  Object.assign(self, await start({ store, shared, keep }));
  network.push(self);
  await self.bin.settled();
  return self;
}
const settle = async network => {
  for ( let i = 0; i < 2; i++ ) for ( const c of network ) await c.settle();
};
const old = (id, at, uuid = `Macro.${id}`) => createEntry([{ uuid, at, userId: "gm", userName: "GM", json: JSON.stringify({ _id: id, name: id }),
  meta: { id, type: "Macro", name: id } }], { worldId: "w", userId: "gm" });

test("21: an entry goes to the server, and comes back from there", async () => {
  resetServer();
  const net = [];
  const { bin, restorer } = await client(net);
  assert.equal(server.requests.length, 0); // No compendium, no request
  remove([put("Actor", { _id: "a", name: "Secret villain", text: "<b>\"x\"</b>" })]);
  await settle(net);
  const [doc] = stored().values();
  assert.doesNotMatch(doc.name, /villain/);
  assert.equal(JSON.parse(doc.pages[0].flags["niks-recycling-bin"].payloads[0]).name, "Secret villain");
  assert.doesNotMatch(JSON.stringify(doc.flags), /<b>/); // The data is not in what gets listed
  assert.ok(bin.isShared(doc._id));
  // After a reload
  const again = await client([], { keep: true });
  assert.equal(again.bin.entries.length, 1);
  const result = await restorer.restore([{ entryId: doc._id }]);
  assert.equal(result.restored.length, 1);
  assert.equal(world.docs.get("Actor.a").data.text, "<b>\"x\"</b>");
  assert.equal(stored().size, 0);
});

test("22: two GMs: one records, both see it, either can restore", async () => {
  resetServer();
  const net = [];
  const first = await client(net);
  const second = await client(net, { recorder: false, userId: "gm2" });
  remove([put("Actor", { _id: "a", name: "A" }), put("Actor", { _id: "b", name: "B" })]);
  await settle(net);
  assert.equal(sent("create").length, 1);
  assert.deepEqual(second.bin.entries, first.bin.entries);
  const { id } = first.bin.entries[0];
  await second.restorer.restore([{ entryId: id, indexes: [0] }]);
  await settle(net);
  assert.equal(first.bin.get(id).records[0].restored, true);
  assert.equal(stored().size, 1);
  await second.restorer.restore([{ entryId: id }]);
  await settle(net);
  assert.deepEqual([first.bin.entries.length, second.bin.entries.length, stored().size], [0, 0, 0]);
});

test("23: the same GM twice: the server takes one entry", async () => {
  resetServer();
  const net = [];
  const first = await client(net);
  const second = await client([], { keep: true }); // Doesn't hear from the first
  remove([put("Actor", { _id: "a", name: "A" })]);
  await Promise.all([first.settle(), second.settle()]);
  assert.equal(stored().size, 1);
  assert.deepEqual([first.bin.detached, second.bin.detached], [false, false]);
  assert.equal(second.bin.entries.length, 1);
});

test("24: the server refuses: kept in the browser, and moved when it works again", async () => {
  resetServer();
  const net = [];
  const store = browser();
  const { bin, settle: done } = await client(net, { store });
  const troubles = [];
  bin.addEventListener("trouble", e => troubles.push(e.detail.place));
  server.noPacks = true;
  remove([put("Macro", { _id: "a", name: "A" })]);
  await done();
  assert.deepEqual(troubles, ["browser"]);
  assert.equal((await store.list()).length, 1);
  assert.ok(bin.detached && bin.isStranded(bin.entries[0].id));
  server.noPacks = false;
  remove([put("Macro", { _id: "b", name: "B" })]);
  await done();
  await bin.moveToWorld();
  assert.equal(stored().size, 2);
  assert.equal((await store.list()).length, 0);
  assert.equal(bin.detached, false);
  assert.equal(JSON.parse(await bin.payload(bin.entries.find(e => e.records[0].name === "A").id, 0)).name, "A");
});

test("25: entries in the browser move into the world, duplicates of other GMs only once", async () => {
  resetServer();
  const now = Date.now();
  const stores = [browser(), browser()];
  for ( const store of stores ) for ( const id of ["x", "y"] ) {
    const { entry, payloads } = old(id, now - 5000);
    await store.add({ ...entry, id: `${stores.indexOf(store)}${id}`.padEnd(16, "0") }, payloads);
  }
  const net = [];
  for ( const store of stores ) {
    const { bin } = await client(net, { store, recorder: !net.length });
    await bin.moveToWorld();
  }
  await settle(net);
  assert.equal(stored().size, 2);
  for ( const store of stores ) assert.equal((await store.list()).length, 0);
  for ( const c of net ) assert.equal(c.bin.entries.length, 2);
});

test("26: undo: only the recording client clears the entry. Deleted again: it is back", async () => {
  resetServer();
  const net = [];
  const { bin, settle: done } = await client(net);
  await client(net, { recorder: false, userId: "gm2" });
  for ( const name of ["one", "two"] ) {
    remove([put("Actor", { _id: "a", name })]);
    await settle(net);
    assert.equal(bin.entries[0].records[0].name, name);
    if ( name === "one" ) world.hooks.get("createActor").forEach(fn => fn(put("Actor", { _id: "a", name }), {}, "gm"));
    await settle(net);
  }
  await done();
  assert.equal(sent("delete").length, 1);
  assert.equal(stored().size, 1);
});

test("27: removing what another GM has removed already works", async () => {
  resetServer();
  const { bin, settle: done } = await client([]);
  remove([put("Macro", { _id: "a" })]);
  remove([put("Macro", { _id: "b" })]);
  await done();
  stored().delete(bin.entries[0].id);
  await bin.remove(bin.entries.map(e => e.id));
  assert.equal(stored().size, 0);
  assert.equal(bin.entries.length, 0);
});

test("28: limits: one GM clears up in the world", async () => {
  resetServer();
  const net = [];
  const limits = () => ({ days: 0, entries: 2, bytes: 1e9 });
  await client(net, { limits });
  await client(net, { limits, recorder: false, userId: "gm2" });
  for ( const id of ["a", "b", "c"] ) {
    remove([put("Macro", { _id: id })]);
    await settle(net);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(stored().size, 2);
  assert.equal(sent("delete").length, 1);
  for ( const c of net ) assert.deepEqual(c.bin.entries.map(e => e.records[0].id), ["c", "b"]);
});

test("29: closing the page: the browser takes it, and it moves the next time", async () => {
  resetServer();
  const store = browser();
  const { collector } = await client([], { store });
  remove([put("Macro", { _id: "a", name: "A" })]);
  collector.flush({ leaving: true });
  assert.equal(sent("create").length, 0);
  const { bin } = await client([], { store, keep: true });
  await bin.moveToWorld();
  assert.equal(stored().size, 1);
  assert.equal((await store.list()).length, 0);
});

test("30: the bin's own compendium and other recorders' deletions are not recorded", async () => {
  resetServer();
  const { bin, settle: done } = await client([]);
  remove([put("JournalEntry", { _id: "j", name: "x" }, { pack: BIN_PACK })]);
  await done();
  assert.equal(bin.entries.length, 0);
});

test("31: too large for the server: stays in the browser, without a warning", async () => {
  resetServer();
  const store = browser();
  const { bin } = await client([], { store });
  const { entry, payloads } = old("big", Date.now());
  bin.add([{ entry: { ...entry, bytes: 60_000_000 }, payloads }]);
  await bin.settled();
  await bin.moveToWorld();
  assert.equal(bin.detached, false);
  assert.equal((await store.list()).length, 1);
  assert.equal(server.requests.length, 0);
});

test("32: the browser setting leaves the server alone, but still shows the world's entries", async () => {
  resetServer();
  const { settle: done } = await client([]);
  remove([put("Macro", { _id: "a" })]);
  await done();
  const second = await client([], { usesWorld: () => false });
  remove([put("Macro", { _id: "b" })]);
  await second.settle();
  assert.equal(second.bin.entries.length, 2);
  assert.equal(stored().size, 1);
});

test("33: ids are like Foundry's, the same for all clients, and different later", () => {
  const at = 1_800_000_000_000;
  assert.match(entryId("3-abc-def", at), /^[a-zA-Z0-9]{16}$/);
  assert.equal(entryId("3-abc-def", at), entryId("3-abc-def", at + 300));
  assert.notEqual(entryId("3-abc-def", at), entryId("3-abc-def", at + 20_000));
  const ids = new Set(Array.from({ length: 20_000 }, (_, i) => entryId(`1-${i.toString(36)}-x`, at)));
  assert.equal(ids.size, 20_000);
});

test("34: the bin's compendium is hidden and can't be exported to, others stay as they are", () => {
  class Pack {
    constructor(collection, isLocked) { Object.assign(this, { collection, isLocked }); }
    get locked() { return this.isLocked; }
    get visible() { return this.getUserLevel() >= 2; }
    getUserLevel(user = "gm") { return user === "gm" ? 3 : 0; }
  }
  const original = foundry.documents.collections.CompendiumCollection;
  globalThis.CONST = { ...globalThis.CONST, DOCUMENT_OWNERSHIP_LEVELS: { NONE: 0 } };
  foundry.documents.collections.CompendiumCollection = Pack;
  hideCompendium();
  foundry.documents.collections.CompendiumCollection = original;
  const [bin, open, closed] = [new Pack(BIN_PACK, false), new Pack("world.a", false), new Pack("world.b", true)];
  assert.deepEqual([bin.visible, bin.locked], [false, true]);
  assert.deepEqual([open.visible, open.locked, open.getUserLevel("player")], [true, false, 0]);
  assert.deepEqual([closed.visible, closed.locked], [true, true]);
});

test("35: a compendium that was locked by hand is unlocked before the next change", async () => {
  resetServer();
  const { settle: done } = await client([]);
  remove([put("Macro", { _id: "a" })]);
  await done();
  const pack = game.packs.get(BIN_PACK);
  let saved = { "world.a": { locked: true }, [BIN_PACK]: { locked: true, folder: "f" } };
  pack.config = saved[BIN_PACK];
  const settings = game.settings;
  game.settings = { get: () => saved, set: async (scope, key, value) => {
    assert.equal(`${scope}.${key}`, "core.compendiumConfiguration");
    saved = value;
    pack.config = value[BIN_PACK];
  } };
  server.refuse = action => (action !== "get") && pack.config.locked && "locked";
  remove([put("Macro", { _id: "b" })]);
  await done();
  game.settings = settings;
  assert.equal(stored().size, 2);
  assert.deepEqual(saved, { "world.a": { locked: true }, [BIN_PACK]: { locked: false, folder: "f" } });
});

test("36: entries that were stored with the time since the world's launch get their real date and place", async () => {
  resetServer();
  const { settle: done } = await client([]);
  const now = Date.now();
  for ( const [id, created, deletedAt] of [["early", now - 5000, 46_000_000], ["late", now - 1000, 2_000_000]] ) {
    const { entry } = old(id, deletedAt);
    remove([put("Macro", { _id: id })]);
    await done();
    const doc = Array.from(stored().values()).at(-1);
    doc.flags["niks-recycling-bin"].entry = JSON.stringify({ ...entry, id: doc._id });
    doc._stats.createdTime = created;
  }
  const { bin } = await client([]);
  assert.deepEqual(bin.entries.map(e => [e.records[0].name, e.deletedAt]), [["late", now - 1000], ["early", now - 5000]]);
  bin.applyLimits();
  await bin.settled();
  assert.equal(bin.entries.length, 2);
});

test("37: deletions get a real date, whatever Foundry's clock says", () => {
  for ( const file of ["main.mjs", "store/bin.mjs", "capture/collector.mjs"] ) {
    const code = readFileSync(new URL(`../scripts/${file}`, import.meta.url), "utf8");
    assert.ok(!code.includes("serverTime"), file);
  }
});
