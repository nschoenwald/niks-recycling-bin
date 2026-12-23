import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { put, remove, resetServer, server, undo } from "./stubs.mjs";
import { browser, client, old, sent, settle, stored } from "./clients.mjs";
import { entryId } from "../scripts/capture/grouping.mjs";
import { BIN_PACK, hideCompendium } from "../scripts/store/world-store.mjs";

test("26: undo: only the recording client clears the entry. Deleted again: it is back", async () => {
  resetServer();
  const net = [];
  const { bin, settle: done } = await client(net);
  await client(net, { recorder: false, userId: "gm2" });
  for ( const name of ["one", "two"] ) {
    remove([put("Actor", { _id: "a", name })]);
    await settle(net);
    assert.equal(bin.entries[0].records[0].name, name);
    if ( name === "one" ) undo(put("Actor", { _id: "a", name }));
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
