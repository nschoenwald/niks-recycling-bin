import assert from "node:assert/strict";
import { test } from "node:test";
import { callHook, put, remove, resetServer, server, undo, world } from "./stubs.mjs";
import { client, sent, settle, stored } from "./clients.mjs";
import { loadBeforeDeletion } from "../scripts/capture/compendium.mjs";
import { createEntry } from "../scripts/capture/grouping.mjs";
import { WorldStore } from "../scripts/store/world-store.mjs";
import { confirmRemove } from "../scripts/ui/actions.mjs";

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test("47: from a compendium, the GM who deletes also records", async () => {
  resetServer();
  const net = [];
  const active = await client(net);
  const other = await client(net, { recorder: false, userId: "gm2" });
  remove([put("Actor", { _id: "a", name: "Orc" }, { pack: "world.monsters" })], { userId: "gm2" });
  await settle(net);
  assert.equal(stored().size, 1);
  assert.deepEqual(active.bin.entries, other.bin.entries);
  // The active GM has it loaded, too: still one entry, and nothing left to wait for
  active.loaded.add("Compendium.world.monsters.Actor.b");
  remove([put("Actor", { _id: "b", name: "Elf" }, { pack: "world.monsters" })], { userId: "gm2" });
  await settle(net);
  assert.deepEqual([stored().size, active.collector.held, other.collector.held], [2, 0, 0]);
});

test("48: the contents of a compendium folder are loaded before it is deleted", async () => {
  const log = [];
  class Folder {
    static async _preDeleteOperation() { log.push("original"); }
  }
  const wanted = { on: true };
  loadBeforeDeletion(Folder, () => wanted.on);
  const pack = {
    folders: [{ id: "sub", _source: { folder: "f" } }, { id: "deep", _source: { folder: "sub" } }, { id: "x", _source: { folder: null } }],
    index: [["a", "f"], ["b", "deep"], ["c", "x"], ["d", null], ["e", "f"]].map(([_id, folder]) => ({ _id, folder })),
    has: id => id === "e", getDocuments: async ({ _id__in: ids }) => log.push(ids)
  };
  game.packs.set("world.p", pack);
  const operation = { pack: "world.p", ids: ["f"], deleteContents: true, deleteSubfolders: true };
  await Folder._preDeleteOperation([], operation, {});
  await Folder._preDeleteOperation([], { ...operation, deleteSubfolders: false }, {});
  await Folder._preDeleteOperation([], { ...operation, deleteContents: false }, {});
  wanted.on = false;
  await Folder._preDeleteOperation([], operation, {});
  game.packs.delete("world.p");
  assert.deepEqual(log, ["original", ["a", "b"], "original", ["a"], "original", "original"]);
});

test("49: the responsible client is gone: another one steps in, only one of them, and not after an undo", async () => {
  resetServer();
  const net = [];
  const backups = [];
  for ( const [i, userId] of ["gm2", "gm3"].entries() ) {
    backups.push(await client(net, { recorder: false, userId, backupDelay: () => 700 + (i * 300) }));
  }
  const actor = put("Actor", { _id: "a", name: "Undone" });
  remove([put("Macro", { _id: "m", name: "Kept" })]);
  remove([actor]);
  await wait(350);
  assert.deepEqual([backups[0].collector.held, stored()], [2, undefined]);
  undo(actor);
  assert.equal(backups[0].collector.held, 1);
  await wait(1100);
  await settle(net);
  assert.equal(stored().size, 1);
  assert.equal(sent("create").length, 1);
  for ( const c of net ) assert.deepEqual([c.bin.entries.map(e => e.records[0].name), c.collector.held], [["Kept"], 0]);
});

test("50: a deletion that is stored is let go, also if the message about it was lost", async () => {
  resetServer();
  const active = await client([]);
  const deaf = await client([], { recorder: false, userId: "gm2", keep: true, backupDelay: () => 600 });
  remove([put("Macro", { _id: "m", name: "M" })]);
  await active.settle();
  assert.equal(deaf.collector.held, 1);
  await wait(900);
  await deaf.bin.settled();
  assert.deepEqual([deaf.collector.held, stored().size, sent("create").length, deaf.bin.entries.length], [0, 1, 1, 1]);
});

test("51: a refused removal is reported and changes nothing", async () => {
  resetServer();
  const { bin, settle: done } = await client([]);
  remove([put("Macro", { _id: "a" })]);
  await done();
  server.refuse = action => (action === "delete") && "no";
  assert.equal(await confirmRemove(bin, [bin.entries[0].id], { title: "", text: "" }), false);
  assert.deepEqual([world.notes[0], bin.entries.length], [["error", "NRB.Remove.Failed", undefined], 1]);
});

test("52: entries that can't be read are not the same as no entries", async () => {
  resetServer();
  const first = await client([]);
  remove([put("Macro", { _id: "a" })]);
  await first.settle();
  server.refuse = action => (action === "get") && "down";
  const { bin } = await client([], { keep: true });
  assert.deepEqual([bin.loading, bin.unreadable.has("world"), bin.entries.length], [false, true, 0]);
  server.refuse = null;
  await bin.reload();
  assert.deepEqual([bin.unreadable.size, bin.entries.length], [0, 1]);
});

test("53: after a partial restore, the data that stays on the server still counts", async () => {
  resetServer();
  const { bin, restorer, settle: done } = await client([]);
  remove([put("Actor", { _id: "a", text: "x".repeat(5000) }), put("Actor", { _id: "b" })]);
  await done();
  await restorer.restore([{ entryId: bin.entries[0].id, indexes: [0] }]);
  await done();
  assert.ok(bin.bytes > 5000);
  assert.equal(Array.isArray(JSON.parse(Array.from(stored().values())[0].flags["niks-recycling-bin"].entry).records), false);
});

test("54: each GM's own bin: a restore clears the same deletion there, but not another version", async () => {
  resetServer();
  const usesWorld = () => false;
  const net = [];
  const first = await client(net, { usesWorld });
  const second = await client(net, { usesWorld, userId: "gm2" });
  remove([put("Actor", { _id: "a", name: "Mine" })]);
  await settle(net);
  callHook("createActor", put("Actor", { _id: "a", name: "Other" }), {}, "gm");
  await wait(20);
  remove([world.docs.get("Actor.a")]);
  await settle(net);
  const names = c => c.bin.entries.map(e => e.records[0].name);
  assert.deepEqual([names(first), names(second)], [["Other", "Mine"], ["Other", "Mine"]]);
  await first.restorer.restore([{ entryId: first.bin.entries[1].id }]);
  await settle(net);
  assert.deepEqual([names(first), names(second)], [["Other"], ["Other"]]);
});

test("55: text that grows on its way counts for the server's limit", () => {
  const { entry } = createEntry([{ uuid: "Macro.a", at: 1, userId: "gm", userName: "GM", json: "漢".repeat(40_000_000),
    meta: { id: "a", type: "Macro" } }], { worldId: "w", userId: "gm" });
  const store = new WorldStore();
  assert.equal(store.fits(entry), false);
  assert.equal(store.fits({ ...entry, sent: 60_000_000 }), true);
});
