import assert from "node:assert/strict";
import { test } from "node:test";
import { contentKey, createEntry, groupRecords } from "../scripts/capture/grouping.mjs";
import { parentChain, planRestore } from "../scripts/restore/planner.mjs";
import { decode, encode } from "../scripts/store/format.mjs";
import { selectExpired, selectForSpace } from "../scripts/store/retention.mjs";
import { imageOf, nameOf, summarize } from "../scripts/ui/describe.mjs";
import { categoryOf, recordableTypes } from "../scripts/constants.mjs";

const raw = (uuid, operation, { owners = [], userId = "gm", at = 1000 } = {}) => ({
  operation, userId, userName: userId, at, uuid, owners: owners.length ? [owners] : [], json: "{}",
  meta: { id: uuid.split(".").at(-1), type: uuid.split(".").at(-2) }
});
const uuids = groups => groups.map(g => g.map(r => r.uuid).sort());

/* ---- Grouping ---- */

test("1: 300 walls in one operation are one entry", () => {
  const operation = {};
  const groups = groupRecords(Array.from({ length: 300 }, (_, i) => raw(`Scene.s.Wall.w${i}`, operation)));
  assert.equal(groups.length, 1);
  const { entry, payloads } = createEntry(groups[0], { id: "e", worldId: "w", userId: "u" });
  assert.equal(entry.records.length, 300);
  assert.equal(payloads.length, 300);
  assert.deepEqual(entry.records.map(r => r.index), Array.from({ length: 300 }, (_, i) => i));
  assert.equal(entry.bytes, 600);
});

test("2: a folder with subfolders and contents is one entry, in any order", () => {
  const sub = {}, contents = {}, main = {};
  const records = [
    raw("Folder.b", sub, { owners: ["Folder.a"] }), raw("Folder.c", sub, { owners: ["Folder.b"] }),
    raw("Actor.1", contents, { owners: ["Folder.a"] }), raw("Actor.2", contents, { owners: ["Folder.c"] }),
    raw("Folder.a", main, { owners: ["Folder.outside"] })
  ];
  for ( let i = 0; i < 60; i++ ) {
    const shuffled = [...records].sort(() => Math.random() - 0.5);
    assert.equal(groupRecords(shuffled).length, 1);
  }
});

test("2b: folders of another user or another compendium don't merge", () => {
  assert.equal(groupRecords([raw("Folder.a", {}), raw("Actor.1", {}, { owners: ["Folder.a"], userId: "other" })]).length, 2);
  assert.equal(groupRecords([
    raw("Compendium.world.x.Folder.a", {}), raw("Actor.1", {}, { owners: ["Folder.a"] })
  ]).length, 2);
});

test("2c: a level takes along what is only on it", () => {
  const level = raw("Scene.s.Level.one", {});
  const only = raw("Scene.s.Tile.t", {}, { owners: ["Scene.s.Level.one"] });
  const both = raw("Scene.s.Tile.u", {}, { owners: ["Scene.s.Level.one", "Scene.s.Level.two"] });
  assert.deepEqual(uuids(groupRecords([only, both, level])), [["Scene.s.Level.one", "Scene.s.Tile.t"], ["Scene.s.Tile.u"]]);
});

test("3: unrelated deletions at almost the same time stay separate", () => {
  assert.equal(groupRecords([raw("Actor.1", {}, { at: 1 }), raw("Item.2", {}, { at: 9 })]).length, 2);
});

test("content keys don't depend on the order", () => {
  assert.equal(contentKey(["b", "a"]), contentKey(["a", "b"]));
  assert.notEqual(contentKey(["a", "b"]), contentKey(["a", "c"]));
});

/* ---- Retention ---- */

const DAY = 86_400_000;
const entry = (id, age, bytes = 1) => ({ id, deletedAt: 1000 * DAY - (age * DAY), bytes });
const limits = { days: 0, entries: 1000, bytes: 1000 };
const NOW = 1000 * DAY;

test("4: age, count and size remove exactly the oldest", () => {
  const list = [entry("c", 3), entry("a", 1), entry("d", 40), entry("b", 2)];
  assert.deepEqual(selectExpired(list, { ...limits, days: 30 }, NOW), ["d"]);
  assert.deepEqual(selectExpired(list, limits, NOW), []); // 0 days: no age limit
  assert.deepEqual(selectExpired(list, { ...limits, entries: 2 }, NOW), ["c", "d"]);
  assert.deepEqual(selectExpired([entry("a", 1, 400), entry("b", 2, 400), entry("c", 3, 400)], limits, NOW), ["c"]);
  assert.deepEqual(selectExpired([entry("a", 1, 400), entry("b", 2, 400), entry("c", 3, 400)], { ...limits, bytes: 500 }, NOW),
    ["b", "c"]); // Lowered
  assert.deepEqual(selectExpired([], limits, NOW), []);
});

test("5: the newest entry stays even if it is too large, the older ones go", () => {
  assert.deepEqual(selectExpired([entry("big", 1, 5000), entry("b", 2), entry("c", 3)], limits, NOW), ["b", "c"]);
});

test("making room frees enough, oldest first", () => {
  const list = [entry("a", 1, 100), entry("b", 2, 100), entry("c", 3, 100), entry("d", 4, 100)];
  assert.deepEqual(selectForSpace(list, 10), ["d"]);
  assert.deepEqual(selectForSpace(list, 150), ["d", "c"]);
  assert.deepEqual(selectForSpace([], 150), []);
});

/* ---- Planner ---- */

let clock = 0;
const target = (uuid, extra = {}) => {
  const parts = uuid.split(".");
  const pack = parts[0] === "Compendium" ? `${parts[1]}.${parts[2]}` : null;
  const embedded = (pack ? parts.length - 3 : parts.length) > 2;
  return {
    entryId: extra.entryId ?? `e-${uuid}`, deletedAt: extra.deletedAt ?? ++clock,
    record: { index: 0, uuid, id: parts.at(-1), type: parts.at(-2), pack, folderId: null, name: uuid,
      parentUuid: embedded ? parts.slice(0, -2).join(".") : null, ...extra.record }
  };
};
const world = ({ there = [], bin = [], locked = [], packs = [], forbidden = [] } = {}) => {
  let n = 0;
  return {
    exists: async uuid => there.includes(uuid),
    inBin: uuid => bin.find(t => t.record.uuid === uuid) ?? null,
    packState: pack => locked.includes(pack) ? "locked" : (packs.includes(pack) ? "ready" : "missing"),
    canCreate: record => !forbidden.includes(record.type),
    newId: () => `new${++n}`
  };
};
const kinds = plan => plan.problems.map(p => p.kind);
const created = plan => plan.steps.map(s => s.docs.map(d => d.uuid));

test("6: nothing in the way", async () => {
  const plan = await planRestore([target("Actor.a"), target("Actor.b"), target("Item.c")], world());
  assert.deepEqual(kinds(plan), []);
  assert.equal(plan.steps.length, 2); // Batched by type
  assert.equal(plan.steps.find(s => s.type === "Actor").docs.length, 2);
});

test("6: id in use", async () => {
  const w = { there: ["Actor.a"] };
  let plan = await planRestore([target("Actor.a")], world(w));
  assert.deepEqual(plan.problems[0].choices, ["copy", "skip"]);
  assert.deepEqual([plan.steps[0].docs[0].id, plan.steps[0].docs[0].copy], ["new1", true]);
  plan = await planRestore([target("Actor.a")], world(w), { [plan.problems[0].id]: "skip" });
  assert.deepEqual(plan.steps, []);
});

test("6: parent missing, but in the bin", async () => {
  const token = target("Scene.s.Token.t");
  const bin = [target("Scene.s")];
  let plan = await planRestore([token], world({ bin }));
  assert.deepEqual(kinds(plan), ["parentInBin"]);
  assert.deepEqual(plan.problems[0].choices, ["restore", "skip"]);
  assert.deepEqual(created(plan), [["Scene.s"], ["Scene.s.Token.t"]]);
  assert.deepEqual(plan.steps[1].docs[0].needs, ["Scene.s"]);
  plan = await planRestore([token], world({ bin }), { "parentInBin:Scene.s": "skip" });
  assert.deepEqual(plan.steps, []);
});

test("6: parent missing and not in the bin", async () => {
  const plan = await planRestore([target("Scene.s.Token.t")], world());
  assert.deepEqual(kinds(plan), ["parentGone"]);
  assert.equal(plan.problems[0].blocked, true);
  assert.deepEqual(plan.steps, []);
});

test("6: folder missing, but in the bin", async () => {
  const actor = target("Actor.a", { record: { folderId: "f" } });
  const bin = [target("Folder.f")];
  let plan = await planRestore([actor], world({ bin }));
  assert.deepEqual(plan.problems[0].choices, ["restore", "top"]);
  assert.deepEqual(created(plan), [["Folder.f"], ["Actor.a"]]);
  assert.equal("folder" in plan.steps[1].docs[0], false);
  plan = await planRestore([actor], world({ bin }), { "folderInBin:Folder.f": "top" });
  assert.equal(plan.steps[0].docs[0].folder, null);
});

test("6: folder missing and not in the bin", async () => {
  const plan = await planRestore([target("Actor.a", { record: { folderId: "f" } })], world());
  assert.deepEqual(kinds(plan), ["folderGone"]);
  assert.deepEqual(plan.problems[0].choices, []);
  assert.equal(plan.problems[0].blocked, false);
  assert.equal(plan.steps[0].docs[0].folder, null);
});

test("6: compendium missing", async () => {
  const actor = target("Compendium.world.x.Actor.a", { record: { folderId: "f" } });
  let plan = await planRestore([actor], world());
  assert.deepEqual(kinds(plan), ["packMissing", "folderGone"]);
  assert.equal(plan.steps[0].pack, null);
  assert.equal(plan.steps[0].docs[0].folder, null);
  plan = await planRestore([actor], world(), { "packMissing:world.x": "skip" });
  assert.deepEqual([plan.steps, kinds(plan)], [[], ["packMissing"]]);
  // In the world, the id may be taken
  plan = await planRestore([actor], world({ there: ["Actor.a"] }));
  assert.deepEqual(kinds(plan), ["packMissing", "idInUse", "folderGone"]);
  // Embedded documents can't move into the world
  plan = await planRestore([target("Compendium.world.x.Actor.a.Item.i")], world());
  assert.deepEqual([kinds(plan), plan.steps], [["packGone"], []]);
});

test("6: compendium locked, creation not allowed", async () => {
  let plan = await planRestore([target("Compendium.world.x.Actor.a")], world({ locked: ["world.x"] }));
  assert.deepEqual([kinds(plan), plan.problems[0].blocked, plan.steps], [["packLocked"], true, []]);
  plan = await planRestore([target("Actor.a"), target("Item.b")], world({ forbidden: ["Actor"] }));
  assert.deepEqual([kinds(plan), created(plan)], [["notAllowed"], [["Item.b"]]]);
});

test("6: same problem, one question", async () => {
  const walls = Array.from({ length: 50 }, (_, i) => target(`Scene.s.Wall.w${i}`));
  const plan = await planRestore(walls, world({ there: ["Scene.s", ...walls.map(w => w.record.uuid)] }));
  assert.equal(plan.problems.length, 1);
  assert.equal(plan.problems[0].targets.length, 50);
});

test("6: a parent that can't come back blocks its children", async () => {
  const plan = await planRestore([target("Actor.a.Item.i")], world({ bin: [target("Actor.a")], forbidden: ["Actor"] }));
  assert.deepEqual(kinds(plan), ["parentInBin", "notAllowed", "parentSkipped"]);
  assert.deepEqual(plan.steps, []);
});

test("7: nested folders, parents before children", async () => {
  const c = target("Folder.c", { record: { folderId: "b" } });
  const b = target("Folder.b", { record: { folderId: "a" } });
  const a = target("Folder.a");
  const actor = target("Actor.x", { record: { folderId: "c" } });
  const item = target("Actor.x.Item.i");
  for ( let i = 0; i < 40; i++ ) {
    const list = [a, b, c, actor, item].sort(() => Math.random() - 0.5);
    const plan = await planRestore(list, world());
    assert.deepEqual(kinds(plan), []);
    assert.deepEqual(created(plan), [["Folder.a"], ["Folder.b"], ["Folder.c"], ["Actor.x"], ["Actor.x.Item.i"]]);
  }
});

test("7b: a copied folder takes its contents along, a skipped one leaves them in the original", async () => {
  const folder = target("Folder.f");
  const actor = target("Actor.a", { record: { folderId: "f" } });
  const w = { there: ["Folder.f"] };
  let plan = await planRestore([actor, folder], world(w), { "idInUse:Folder:": "copy" });
  assert.equal(plan.steps[1].docs[0].folder, "new1");
  plan = await planRestore([actor, folder], world(w)); // Default for folders: skip
  assert.deepEqual(created(plan), [["Actor.a"]]);
  assert.equal("folder" in plan.steps[0].docs[0], false);
});

test("the same document twice: only the newest", async () => {
  const old = target("Actor.a", { entryId: "old", deletedAt: 1 });
  const recent = target("Actor.a", { entryId: "new", deletedAt: 2 });
  const plan = await planRestore([old, recent], world());
  assert.equal(plan.steps[0].docs.length, 1);
  assert.equal(plan.steps[0].docs[0].entryId, "new");
  assert.equal(plan.duplicates.length, 1);
});

test("levels and tokens come before their siblings", async () => {
  const list = ["Scene.s.Wall.w", "Scene.s.Token.t", "Scene.s.Level.l"].map(u => target(u));
  const plan = await planRestore(list, world({ there: ["Scene.s"] }));
  assert.deepEqual(plan.steps.map(s => s.type), ["Level", "Token", "Wall"]);
});

test("an unlinked token's actor needs the token and the world actor", async () => {
  assert.deepEqual(parentChain("Scene.s.Token.t.Actor.a"), ["Scene.s", "Scene.s.Token.t", "Actor.a"]);
  assert.deepEqual(parentChain("Compendium.world.x.Actor.a"), ["Compendium.world.x.Actor.a"]);
  assert.deepEqual(parentChain("Scene.s.Region.r"), ["Scene.s", "Scene.s.Region.r"]);
  const item = target("Scene.s.Token.t.Actor.a.Item.i");
  const plan = await planRestore([item], world({ there: ["Scene.s"], bin: [target("Actor.a"), target("Scene.s.Token.t")] }));
  assert.deepEqual(kinds(plan), ["parentInBin", "parentInBin"]);
  assert.deepEqual(created(plan), [["Actor.a"], ["Scene.s.Token.t"], ["Scene.s.Token.t.Actor.a.Item.i"]]);
});

test("38: links: a missing actor or level is offered or reported, siblings of a restored parent aren't", async () => {
  const token = target("Scene.s.Token.t", { record: { links: [["Actor.a"], ["Scene.s.Level.l"]] } });
  const there = ["Scene.s", "Scene.s.Level.l"];
  assert.deepEqual(kinds(await planRestore([token], world({ there: [...there, "Actor.a"] }))), []);
  let plan = await planRestore([token], world({ there }));
  assert.deepEqual([kinds(plan), plan.problems[0].linkType, plan.problems[0].blocked, created(plan)],
    [["linkGone"], "Actor", false, [["Scene.s.Token.t"]]]);
  const bin = [target("Actor.a")];
  plan = await planRestore([token], world({ there, bin }));
  assert.deepEqual([kinds(plan), created(plan)], [["linkInBin"], [["Actor.a"], ["Scene.s.Token.t"]]]);
  plan = await planRestore([token], world({ there, bin }), { "linkInBin:Actor.a": "without" });
  assert.deepEqual(created(plan), [["Scene.s.Token.t"]]);
  plan = await planRestore([token], world({ bin: [target("Scene.s")], there: ["Actor.a"] })); // The scene brings the level
  assert.deepEqual(kinds(plan), ["parentInBin"]);
  // One of several levels is enough, and many walls are one question
  const walls = [1, 2, 3].map(i => target(`Scene.s.Wall.w${i}`, { record: { links: [["Scene.s.Level.x", "Scene.s.Level.l"]] } }));
  assert.deepEqual(kinds(await planRestore(walls, world({ there }))), []);
  plan = await planRestore(walls, world({ there: ["Scene.s"], bin: [target("Scene.s.Level.x")] }));
  assert.deepEqual([kinds(plan), plan.problems[0].targets.length], [["linkInBin"], 3]);
  assert.deepEqual(plan.steps.map(s => s.type), ["Level", "Wall"]);
  // What refers to each other doesn't run in circles
  const pair = ["a", "b"].map((id, i) => target(`Item.${id}`, { record: { links: [[`Item.${i ? "a" : "b"}`]] } }));
  assert.equal((await planRestore([pair[0]], world({ bin: pair }))).steps[0].docs.length, 2);
});

/* ---- Format ---- */

test("39: metadata survives the compact format, which is much smaller for many small documents", () => {
  const id = i => String(i).padStart(16, "0");
  const wall = i => ({ index: i, uuid: `Scene.${id(1)}.Wall.${id(i)}`, id: id(i), type: "Wall", pack: null, folderId: null,
    childCounts: {}, subtype: null, name: null, img: null, parentUuid: `Scene.${id(1)}`, parentType: "Scene",
    parentName: "Cave", rootName: "Cave", packLabel: null, folderName: null, bytes: 240, links: [[`Scene.${id(1)}.Level.l`]] });
  const e = { id: "e", bytes: 5, records: Array.from({ length: 5000 }, (_, i) => wall(i)) };
  Object.assign(e.records[1], { restored: true });
  Object.assign(e.records[2], { name: "Gate \"x\"", type: "Tile", uuid: `Scene.${id(1)}.Tile.${id(2)}` });
  Object.assign(e.records[3], { img: "a.webp", childCounts: { Item: 2 } });
  const text = JSON.stringify(encode(e));
  assert.deepEqual(decode(JSON.parse(text)), e);
  assert.ok(text.length * 10 < JSON.stringify(e).length);
  assert.equal(decode(e), e); // From before 14.1.0
  const odd = { records: [{ index: 4, uuid: "Macro.x", id: "y" }] };
  assert.equal(encode(odd), odd);
});

/* ---- Descriptions and types ---- */

test("names, images and summaries", () => {
  assert.equal(nameOf("Actor", { name: "<b>Bob</b> & \"Co\"" }), "<b>Bob</b> & \"Co\"");
  assert.equal(nameOf("ChatMessage", { flavor: "", speaker: { alias: "Orc" }, content: "x" }), "Orc");
  assert.equal(nameOf("Note", { text: "Cave" }), "Cave");
  assert.equal(nameOf("Wall", {}), null);
  assert.equal(imageOf({ img: "it's/a b.webp" }), "it's/a b.webp");
  assert.equal(imageOf({ img: "fa-solid fa-user" }), null);
  assert.equal(imageOf({ img: "", texture: { src: "t.webm" } }), null);
  assert.equal(imageOf({ img: "data:image/png;base64,AAAA" }), null);
  assert.equal(imageOf({ thumb: "worlds/w/assets/scenes/abc-thumb.webp" }), null);
  const e = types => ({ records: types.map((t, i) => ({ type: t, id: `${i}`, index: i, folderId: i ? "0" : "elsewhere" })) });
  assert.equal(summarize(e(["Wall"])).kind, "single");
  assert.deepEqual([summarize(e(["Wall", "Wall"])).kind, summarize(e(["Wall", "Wall"])).count], ["same", 2]);
  const folder = summarize(e(["Folder", "Actor", "Folder"]));
  assert.deepEqual([folder.kind, folder.count, folder.record.id], ["container", 2, "0"]);
  const bag = summarize({ records: [{ uuid: "Item.x", type: "Item", links: [["Item.bag"]] }, { uuid: "Item.bag", type: "Item" }] });
  assert.deepEqual([bag.kind, bag.record.uuid], ["container", "Item.bag"]);
});

test("recordable types come from both lists, without the excluded ones", () => {
  const types = recordableTypes(["Actor", "User", "Setting", "FogExploration", "Item"], ["Item", "ActorDelta", "RegionBehavior"]);
  assert.deepEqual(types, ["Actor", "Item", "RegionBehavior"]);
  assert.equal(categoryOf("SomethingNew"), "other");
});
