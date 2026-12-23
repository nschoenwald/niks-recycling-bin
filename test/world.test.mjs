import assert from "node:assert/strict";
import { test } from "node:test";
import { put, remove, resetServer, server, world } from "./stubs.mjs";
import { browser, client, old, sent, settle, stored } from "./clients.mjs";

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
