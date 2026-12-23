/**
 * Names, images and summaries of deleted documents, taken from their raw data.
 * The first half is free of Foundry access; the functions that need translations come after it.
 */

import { categoryOf } from "../constants.mjs";

const IMAGE = /\.(apng|avif|bmp|gif|jpe?g|png|svg|tiff?|webp)(\?.*)?$/i;

/** Raw text of a field that may contain HTML, shortened. Only for display as text. */
export function plainText(html, max = 80) {
  const text = String(html ?? "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/**
 * The document's own name, or null if its type has none (walls, lights…).
 * @param {string} type
 * @param {object} data
 * @returns {string|null}
 */
export function nameOf(type, data) {
  if ( data.name ) return String(data.name).slice(0, 200); // As it is: a name is text, not HTML
  let text = "";
  switch ( type ) {
    case "ChatMessage": text = data.flavor || data.speaker?.alias || data.content; break;
    case "Drawing":
    case "Note": text = data.text?.text ?? data.text; break;
    case "TableResult": text = data.description ?? data.text; break;
  }
  return (typeof text === "string" ? plainText(text) : "") || null;
}

/** Foundry stores generated scene thumbnails here, and the server deletes them together with the scene. */
export function isGeneratedThumb(path) {
  return (typeof path === "string") && path.includes("/assets/scenes/");
}

/**
 * The path of an image that stands for the document, or null. Videos and embedded image data are left out.
 * @param {object} data
 * @returns {string|null}
 */
export function imageOf(data) {
  const texture = data.texture?.src;
  const page = data.type === "image" ? data.src : null;
  for ( const path of [isGeneratedThumb(data.thumb) ? null : data.thumb, data.img, texture, page] ) {
    if ( (typeof path === "string") && !path.startsWith("data:") && IMAGE.test(path) ) return path;
  }
  return null;
}

/**
 * What an entry is about, without the records that were restored already.
 * @param {object} entry
 * @returns {{kind: "single"|"container"|"same"|"mixed", count: number, record: object, type: string}}
 *   `record` is the one that stands for the entry. For a container, `count` is the number of its contents.
 */
export function summarize(entry) {
  const open = entry.records.filter(r => !r.restored);
  const records = open.length ? open : entry.records;
  if ( records.length === 1 ) return { kind: "single", count: 1, record: records[0], type: records[0].type };
  const containers = records.filter(r => ["Folder", "Scene", "Level"].includes(r.type));
  const folderIds = new Set(containers.filter(r => r.type === "Folder").map(r => r.id));
  const roots = containers.filter(r => !r.folderId || !folderIds.has(r.folderId));
  if ( (roots.length === 1) && (records.length > 1) ) {
    return { kind: "container", count: records.length - 1, record: roots[0], type: roots[0].type };
  }
  // A container with its contents, or a token with its attached regions: all but one refer to another one
  const uuids = new Set(records.map(r => r.uuid));
  const outer = records.filter(r => !r.links?.some(link => link.some(uuid => uuids.has(uuid))));
  if ( outer.length === 1 ) return { kind: "container", count: records.length - 1, record: outer[0], type: outer[0].type };
  const types = new Set(records.map(r => r.type));
  const record = records.find(r => r.img) ?? records[0];
  if ( types.size === 1 ) return { kind: "same", count: records.length, record, type: records[0].type };
  return { kind: "mixed", count: records.length, record, type: records[0].type };
}

/** @returns {Set<string>}   The categories of everything still in the entry */
export function categoriesOf(entry) {
  return new Set(entry.records.filter(r => !r.restored).map(r => categoryOf(r.type)));
}

/* -------------------------------------------- */
/*  With translations                           */
/* -------------------------------------------- */

const ICONS = { Level: "fa-solid fa-layer-group", JournalEntryCategory: "fa-solid fa-bookmark",
  CombatantGroup: "fa-solid fa-people-group", AmbientLight: "fa-solid fa-lightbulb", Wall: "fa-solid fa-block-brick" };

/** @returns {string}   Icon classes of a document type */
export function iconOf(type) {
  const configured = CONFIG[type]?.sidebarIcon;
  return configured || ICONS[type] || "fa-solid fa-file";
}

/** @returns {string}   Foundry's name for a document type */
export function typeLabel(type, count = 1) {
  const metadata = CONFIG[type]?.documentClass?.metadata;
  const key = (count === 1 ? metadata?.label : metadata?.labelPlural) ?? `DOCUMENT.${type}${count === 1 ? "" : "s"}`;
  return game.i18n.has(key) ? _loc(key) : type;
}

/** @returns {string}   Name of a record, or its type if it has no name */
export function recordName(record) {
  return record.name || typeLabel(record.type);
}

/** @returns {string}   The title of an entry */
export function entryTitle(entry) {
  const { kind, count, record, type } = summarize(entry);
  if ( kind === "single" ) return recordName(record);
  if ( kind === "container" ) {
    return _loc(count === 1 ? "NRB.Summary.ContainerOne" : "NRB.Summary.Container",
      { type: typeLabel(type), name: recordName(record), count });
  }
  return kind === "same"
    ? _loc("NRB.Summary.Same", { count, type: typeLabel(type, count) })
    : _loc("NRB.Summary.Mixed", { count });
}

/** @returns {string}   Where a record was, from the outside in */
export function placeOf(record) {
  const parts = [record.packLabel ?? record.pack, record.folderName, record.rootName, record.parentName];
  return parts.filter((part, i) => part && (part !== parts[i - 1])).join(" › ");
}

/** @returns {string}   For example "12 Items, 3 Active Effects" */
export function childSummary(record) {
  return Object.entries(record.childCounts ?? {}).map(([type, count]) => `${count} ${typeLabel(type, count)}`).join(", ");
}

/** @returns {string} */
export function formatBytes(bytes) {
  const units = ["byte", "kilobyte", "megabyte", "gigabyte"];
  const power = bytes < 1024 ? 0 : Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return new Intl.NumberFormat(game.i18n.lang, {
    style: "unit", unit: units[power], unitDisplay: "short", maximumFractionDigits: power > 1 ? 1 : 0
  }).format(bytes / (1024 ** power));
}
