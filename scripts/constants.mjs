/**
 * Versions 14.0.0 and 14.0.1 counted the time of a deletion from the launch of the world (`game.time.serverTime`).
 * Anything below this (September 2001) is such a time and not a date.
 */
export const EARLIEST_DATE = 1e12;

export const MODULE_ID = "niks-recycling-bin";

/** Key in an operation's options: `{niksRecyclingBin: {skip: true}}` keeps a deletion out of the bin. */
export const OPTION_KEY = "niksRecyclingBin";

export const SETTINGS = Object.freeze({
  categories: "capturedCategories",
  compendiums: "captureCompendiums",
  storage: "storage",
  days: "retentionDays",
  entries: "maxEntries",
  megabytes: "maxMegabytes"
});

export const LIMITS = Object.freeze({
  days: { min: 0, max: 3650, initial: 90 },
  entries: { min: 10, max: 5000, initial: 1000 },
  megabytes: { min: 10, max: 2000, initial: 200 }
});

export const MEGABYTE = 1024 * 1024;

/** Never recorded: account data, settings, large fog images, and token deltas (they are part of their token). */
export const EXCLUDED_TYPES = Object.freeze(new Set(["User", "Setting", "FogExploration", "ActorDelta"]));

/** What a GM can switch on and off. Types that aren't listed belong to "other". */
export const CATEGORIES = Object.freeze({
  actors: { initial: true, types: ["Actor", "Item"] },
  scenes: {
    initial: true,
    types: ["Scene", "Level", "Token", "Tile", "Wall", "AmbientLight", "AmbientSound", "Drawing", "Note", "Region",
      "RegionBehavior"]
  },
  journals: { initial: true, types: ["JournalEntry", "JournalEntryPage", "JournalEntryCategory"] },
  tables: { initial: true, types: ["RollTable", "TableResult", "Cards"] },
  audio: { initial: true, types: ["Playlist", "PlaylistSound"] },
  macros: { initial: true, types: ["Macro"] },
  folders: { initial: true, types: ["Folder"] },
  other: { initial: true, types: ["Adventure"] },
  combat: { initial: false, types: ["Combat", "Combatant", "CombatantGroup"] },
  effects: { initial: false, types: ["ActiveEffect"] },
  cards: { initial: false, types: ["Card"] }, // Passing or recalling a card deletes it from a hand
  chat: { initial: false, types: ["ChatMessage"] }
});

const CATEGORY_BY_TYPE = new Map(Object.entries(CATEGORIES).flatMap(([id, { types }]) => types.map(t => [t, id])));

/**
 * The category a document type belongs to.
 * @param {string} type
 * @returns {string}
 */
export function categoryOf(type) {
  return CATEGORY_BY_TYPE.get(type) ?? "other";
}

/**
 * All types the bin can record. Built from Foundry's own lists, because a type can be primary, embedded or both.
 * @param {Iterable<string>} primary
 * @param {Iterable<string>} embedded
 * @returns {string[]}
 */
export function recordableTypes(primary, embedded) {
  return Array.from(new Set([...primary, ...embedded])).filter(type => !EXCLUDED_TYPES.has(type));
}

/** Within one parent, these are created first because their siblings refer to them. */
export const CREATE_FIRST = Object.freeze(["Level", "JournalEntryCategory", "CombatantGroup", "Token"]);
