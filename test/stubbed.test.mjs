import assert from "node:assert/strict";
import { test } from "node:test";
import { callHook, put, remove, start, undo, world } from "./stubs.mjs";
import { confirmRemove, restoreAndReport } from "../scripts/ui/actions.mjs";
import { prepareData } from "../scripts/restore/executor.mjs";
import { MemoryStore } from "../scripts/store/memory.mjs";

test("8: the server refuses: the entry is unchanged, a second try works", async () => {
  const { bin, restorer, settle } = await start();
  remove([put("Actor", { _id: "a", name: "Orc" }), put("Actor", { _id: "b", name: "Elf" })]);
  await settle();
  const before = structuredClone(bin.entries);
  world.refuse = () => true;
  let result = await restoreAndReport(restorer, [{ entryId: before[0].id }]);
  await settle();
  assert.equal(result.failed.length, 2);
  assert.match(result.failed[0].reason, /server said no/);
  assert.equal(world.notes[0][1], "NRB.Report.None");
  assert.deepEqual(structuredClone(bin.entries), before);
  world.refuse = null;
  result = await restoreAndReport(restorer, [{ entryId: before[0].id }]);
  assert.equal(result.restored.length, 2);
  assert.equal("cleaned" in world.creations[1].data[0], false); // Parsed fresh, not the object Foundry changed
  assert.equal(world.creations[1].operation.keepId, true);
  assert.deepEqual(bin.entries, []);
});

test("9: fewer documents than requested: only the confirmed ones are cleared", async () => {
  const { bin, restorer, settle } = await start();
  remove(["a", "b", "c"].map(id => put("Actor", { _id: id, name: id })));
  await settle();
  world.skip = (type, d) => d._id === "b";
  const result = await restorer.restore([{ entryId: bin.entries[0].id }]);
  await settle();
  assert.deepEqual(result.failed.map(f => f.uuid), ["Actor.b"]);
  assert.deepEqual(bin.entries[0].records.map(r => !!r.restored), [true, false, true]);
  assert.equal(bin.has("Actor.a"), false);
  assert.equal(bin.has("Actor.b"), true);
});

test("10: deleted, undone, edited, deleted again: the newest version is offered", async () => {
  const { bin, restorer, settle } = await start();
  remove([put("Actor", { _id: "a", name: "Old" })]);
  await settle();
  undo(put("Actor", { _id: "a", name: "Old" }));
  await settle();
  assert.equal(bin.entries.length, 0);
  remove([put("Actor", { _id: "a", name: "New" })]);
  await settle();
  assert.deepEqual(bin.entries.map(e => e.records[0].name), ["New"]);
  await restorer.restore([{ entryId: bin.entries[0].id }]);
  assert.equal(world.docs.get("Actor.a").name, "New");
});

test("10b: undone before the deletion was even written", async () => {
  const { bin, settle } = await start();
  remove([put("Wall", { _id: "w" }, { parent: put("Scene", { _id: "s" }) })]);
  undo(put("Wall", { _id: "w" }, { parent: world.docs.get("Scene.s") }));
  await settle();
  assert.equal(bin.entries.length, 0);
});

test("10c: a deletion after the undo stays, even if both are handled together", async () => {
  const { bin, collector, settle } = await start();
  remove([put("Actor", { _id: "a", name: "One" })]);
  collector.flush();
  await bin.settled();
  undo(put("Actor", { _id: "a" }));
  await new Promise(resolve => setTimeout(resolve, 5));
  remove([put("Actor", { _id: "a", name: "Two" })]);
  await settle();
  assert.deepEqual(bin.entries.map(e => e.records[0].name), ["Two"]);
});

test("11: dialog dismissed: nothing created, nothing removed", async () => {
  let asked = 0;
  const { bin, restorer, settle } = await start({ ask: () => {
    asked++;
    return null;
  } });
  const actor = put("Actor", { _id: "a", name: "Orc" });
  remove([actor]);
  await settle();
  world.docs.set("Actor.a", actor); // The id is in use again, without a hook
  const result = await restoreAndReport(restorer, [{ entryId: bin.entries[0].id }]);
  assert.deepEqual([result.cancelled, asked, world.creations.length, bin.entries.length, world.notes.length], [true, 1, 0, 1, 0]);
  world.confirm = async () => null;
  assert.equal(await confirmRemove(bin, [bin.entries[0].id], { title: "", text: "" }), false);
  assert.equal(bin.entries.length, 1);
});

test("12: 1000 chat messages: nothing with chat off, one entry and one write with chat on", async () => {
  for ( const off of [["ChatMessage"], []] ) {
    const { bin, database, settle } = await start({ off });
    remove(Array.from({ length: 1000 }, (_, i) => put("ChatMessage", { _id: `m${i}`, content: "hi" })));
    await settle();
    assert.equal(bin.entries.length, off.length ? 0 : 1);
    assert.equal(database.writes, off.length ? 0 : 1);
    if ( !off.length ) assert.equal(bin.entries[0].records.length, 1000);
  }
});

test("13: region behavior, and an item in a compendium actor", async () => {
  const { bin, restorer, settle, loaded } = await start();
  const scene = put("Scene", { _id: "s", name: "Cave" });
  const region = put("Region", { _id: "r", name: "Trap" }, { parent: scene });
  const actor = put("Actor", { _id: "a", name: "Orc" }, { pack: "world.monsters" });
  remove([put("RegionBehavior", { _id: "b", name: "Teleport", type: "teleportToken" }, { parent: region })]);
  remove([put("Item", { _id: "i", name: "Axe" }, { parent: actor })], { userId: "player" }); // Not loaded here: nobody can record it
  loaded.add("Compendium.world.monsters.Actor.a.Item.i");
  remove([put("Item", { _id: "i", name: "Axe" }, { parent: actor })], { userId: "player" });
  await settle();
  const [item, behavior] = ["Item", "RegionBehavior"].map(t => bin.entries.find(e => e.records[0].type === t));
  const { uuid, parentUuid, parentName, rootName, pack, subtype } = behavior.records[0];
  assert.deepEqual({ uuid, parentUuid, parentName, rootName, pack, subtype }, {
    uuid: "Scene.s.Region.r.RegionBehavior.b", parentUuid: "Scene.s.Region.r", parentName: "Trap", rootName: "Cave",
    pack: null, subtype: "teleportToken"
  });
  assert.equal(item.deletedByName, "Pat");
  assert.deepEqual([item.records[0].pack, item.records[0].packLabel, item.records[0].parentUuid],
    ["world.monsters", "Monsters", "Compendium.world.monsters.Actor.a"]);
  const result = await restorer.restore(bin.entries.map(e => ({ entryId: e.id })));
  assert.equal(result.restored.length, 2);
  assert.ok(world.docs.has("Compendium.world.monsters.Actor.a.Item.i"));
});

test("14: users and settings are never recorded", async () => {
  const { bin, settle } = await start();
  remove(["User", "Setting", "FogExploration", "ActorDelta"].map((type, i) => put(type, { _id: `x${i}`, name: "x" })));
  await settle();
  assert.deepEqual(bin.entries, []);
});

test("15: a double click restores once", async () => {
  const { bin, restorer, settle } = await start();
  remove([put("Actor", { _id: "a", name: "Orc" })]);
  await settle();
  const requests = [{ entryId: bin.entries[0].id }];
  const [first, second] = await Promise.all([restorer.restore(requests), restorer.restore(requests)]);
  assert.deepEqual([first.restored.length, second.cancelled, world.creations.length], [1, true, 1]);
  assert.equal(restorer.isRunning(requests[0].entryId), false);
});

test("16: a deletion that arrives while the dialog is open isn't removed", async () => {
  const { bin, collector, settle } = await start();
  remove([put("Actor", { _id: "a", name: "Chosen" })]);
  await settle();
  const ids = bin.entries.map(e => e.id);
  world.confirm = async () => {
    remove([put("Actor", { _id: "b", name: "Later" })]);
    collector.flush();
    await bin.settled();
    ids.push(bin.entries[0].id); // Not even if the caller's list changes
    return true;
  };
  assert.equal(await confirmRemove(bin, ids, { title: "", text: "" }), true);
  assert.deepEqual(bin.entries.map(e => e.records[0].name), ["Later"]);
});

test("a folder with contents comes back, its failure stops its contents but nothing else", async () => {
  const { bin, restorer, settle } = await start();
  const folder = put("Folder", { _id: "f", name: "Villains", folder: null });
  const inside = put("Actor", { _id: "a", name: "Orc", folder: "f" });
  remove([inside]);
  remove([folder]);
  await settle();
  remove([put("Item", { _id: "i", name: "Axe" })]);
  await settle();
  assert.equal(bin.entries.length, 2);
  world.refuse = type => type === "Folder";
  const result = await restorer.restore(bin.entries.map(e => ({ entryId: e.id })));
  assert.deepEqual(result.restored.map(r => r.uuid), ["Item.i"]);
  assert.deepEqual(result.failed.map(r => r.uuid), ["Folder.f", "Actor.a"]);
  world.refuse = null;
  await restorer.restore(bin.entries.map(e => ({ entryId: e.id })));
  assert.deepEqual(bin.entries, []);
  assert.equal(world.docs.get("Actor.a").data.folder, "f");
});

test("skipped deletions of other modules aren't recorded", async () => {
  const { bin, settle } = await start();
  remove([put("Actor", { _id: "a" })], { options: { niksRecyclingBin: { skip: true } } });
  await settle();
  assert.deepEqual(bin.entries, []);
});

test("nothing becomes active or starts playing", () => {
  const doc = { id: "x" };
  const scene = prepareData("Scene", { active: true, thumb: "worlds/w/assets/scenes/x-thumb.webp" }, doc);
  assert.deepEqual(scene, { active: false, _id: "x" });
  assert.equal(prepareData("Scene", { thumb: "my/own.webp" }, doc).thumb, "my/own.webp");
  assert.equal(prepareData("Combat", { active: true }, doc).active, false);
  const playlist = prepareData("Playlist", { playing: true, sounds: [{ playing: true }] }, doc);
  assert.deepEqual([playlist.playing, playlist.sounds[0].playing], [false, false]);
  assert.equal(prepareData("Actor", { folder: "f" }, { id: "y", folder: null }).folder, null);
});

/* ---- A store that refuses ---- */

for ( const [name, left] of [["QuotaExceededError", 1], ["UnknownError", 2]] ) {
  test(`17: older entries are given up only once, and only for room (${name})`, async () => {
    const store = Object.assign(new MemoryStore(), { open: async () => {} });
    const { bin, settle } = await start({ store });
    const entry = (id, at) => ({ entry: { id, contentKey: id, deletedAt: at, bytes: 1, records: [{ index: 0, uuid: `Macro.${id}`, bytes: 1 }] },
      payloads: ["{}"] });
    bin.add([entry("a", 1), entry("b", 2)]);
    await settle();
    store.add = async () => { throw Object.assign(new Error("refused"), { name }); };
    bin.add([entry("c", 3), entry("d", 4), entry("e", 5)]);
    await settle();
    const ids = bin.entries.map(e => e.id);
    assert.deepEqual(ids.slice(0, 3), ["e", "d", "c"]);
    assert.equal(ids.length, 3 + left);
    assert.ok(bin.volatile);
  });
}

/* ---- Clearing, relations and failures ---- */

test("40: another version with the same id doesn't clear the bin, a restore clears only what it restored", async () => {
  const { bin, restorer, settle } = await start();
  const scene = (name, uses) => put("Scene", { _id: "s", name, uses });
  remove([scene("Mine")]);
  await settle();
  callHook("createScene", scene("Pristine"), { keepId: true }, "gm"); // Importing the adventure again
  await settle();
  assert.deepEqual(bin.entries.map(e => e.records[0].name), ["Mine"]);
  remove([world.docs.get("Scene.s")]);
  await settle();
  assert.equal(bin.entries.length, 2);
  await restorer.restore([{ entryId: bin.entries.find(e => e.records[0].name === "Mine").id }]);
  await settle();
  assert.equal(world.docs.get("Scene.s").name, "Mine");
  assert.deepEqual(bin.entries.map(e => e.records[0].name), ["Pristine"]);
});

test("41: undone while the deletion is still being written", async () => {
  const { bin, collector, settle } = await start();
  const actor = put("Actor", { _id: "a", name: "A" });
  remove([actor]);
  collector.flush();
  undo(actor);
  await settle();
  assert.equal(bin.entries.length, 0);
});

test("42: attached regions and a container's contents are requested later, and still one entry", async () => {
  const { bin, collector } = await start();
  const scene = put("Scene", { _id: "s", name: "Cave" });
  const token = put("Token", { _id: "t", name: "Paladin", actorId: "p" }, { parent: scene });
  token.attachments = { regions: new Set(["aura"]) };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  remove([token], { userId: "player" });
  remove([put("Item", { _id: "bag", name: "Bag" })], { options: { deleteContents: true } });
  await wait(500); // Longer than the usual wait
  assert.equal(bin.entries.length, 0);
  remove([put("Region", { _id: "r", name: "Aura", attachment: { token: "t" } }, { parent: scene })]); // By the GM's client
  remove([put("Item", { _id: "i", name: "Rope", system: { container: "bag" } })]);
  collector.flush();
  await bin.settled();
  assert.deepEqual(bin.entries.map(e => e.records.map(r => r.name).join("+")).sort(), ["Bag+Rope", "Paladin+Aura"]);
  assert.deepEqual(bin.find("Scene.s.Token.t").record.links, [["Actor.p"]]);
});

test("43: one document without data doesn't stop the others", async () => {
  const { bin, restorer, settle } = await start();
  remove(["a", "b", "c"].map(id => put("Actor", { _id: id, name: id })));
  await settle();
  const payload = bin.payload.bind(bin);
  bin.payload = async (id, index) => index === 1 ? undefined : (index === 2 ? "{broken" : payload(id, index));
  let result = await restorer.restore([{ entryId: bin.entries[0].id }]);
  assert.deepEqual([result.restored.length, result.failed.map(f => f.reason)], [1, ["NRB.Reason.NoData", "NRB.Reason.NoData"]]);
  bin.payload = async () => { throw new Error("offline"); };
  result = await restorer.restore([{ entryId: bin.entries[0].id }]);
  assert.deepEqual(result.failed.map(f => f.reason), ["offline", "offline"]);
});

test("44: many documents are created in several operations", async () => {
  const { bin, restorer, settle } = await start();
  remove(Array.from({ length: 1200 }, (_, i) => put("Macro", { _id: `m${i}`, name: "m" })));
  await settle();
  const result = await restorer.restore([{ entryId: bin.entries[0].id }]);
  assert.deepEqual(world.creations.map(c => c.data.length), [500, 500, 200]);
  assert.deepEqual([result.restored.length, bin.entries.length], [1200, 0]);
});

test("45: what is being restored can't be removed", async () => {
  let removed;
  const { bin, restorer, settle } = await start({ ask: async () => {
    removed = await confirmRemove(bin, [bin.entries[0].id], { title: "", text: "" });
    return {};
  } });
  remove([put("Actor", { _id: "a", name: "Orc", folder: "gone" })]);
  await settle();
  const result = await restoreAndReport(restorer, [{ entryId: bin.entries[0].id }]);
  assert.deepEqual([removed, world.notes[0][1], result.restored.length, bin.entries.length], [false, "NRB.Remove.Busy", 1, 0]);
});

test("46: clearing thousands of documents doesn't block the browser", async () => {
  const { bin, collector } = await start();
  const walls = Array.from({ length: 5000 }, (_, i) => put("Macro", { _id: `w${i}` }));
  remove(walls);
  collector.flush();
  await bin.settled();
  const created = new Map(walls.map(w => [w.uuid, { at: Date.now() + 1, restored: null }]));
  const begin = performance.now();
  await bin.markCreated(created);
  assert.equal(bin.entries.length, 0);
  assert.ok(performance.now() - begin < 150);
});
