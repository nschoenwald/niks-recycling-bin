import { CATEGORIES, LIMITS, MEGABYTE, MODULE_ID, SETTINGS, categoryOf } from "./constants.mjs";
import { CategoriesConfig } from "./ui/categories-config.mjs";

/** The values the hooks need, so that they never have to ask Foundry's settings. */
const current = { categories: {}, compendiums: true, storage: "world" };

/**
 * All settings belong to the world: the GMs share one bin.
 * @param {object} config
 * @param {() => void} config.onLimits    Called when a retention setting changes
 * @param {() => void} config.onStorage   Called when new entries go somewhere else
 */
export function registerSettings({ onLimits, onStorage }) {
  const { BooleanField, NumberField, SchemaField, StringField } = foundry.data.fields;

  game.settings.registerMenu(MODULE_ID, "categoriesMenu", {
    name: "NRB.Settings.Categories.Name",
    label: "NRB.Settings.Categories.Label",
    hint: "NRB.Settings.Categories.Hint",
    icon: "fa-solid fa-list-check",
    type: CategoriesConfig,
    restricted: true
  });
  game.settings.register(MODULE_ID, SETTINGS.categories, {
    name: "NRB.Settings.Categories.Name",
    scope: "world",
    config: false,
    type: new SchemaField(Object.fromEntries(Object.entries(CATEGORIES).map(([id, { initial }]) => {
      return [id, new BooleanField({ initial })];
    }))),
    onChange: readSettings
  });
  game.settings.register(MODULE_ID, SETTINGS.compendiums, {
    name: "NRB.Settings.Compendiums.Name",
    hint: "NRB.Settings.Compendiums.Hint",
    scope: "world",
    config: true,
    type: new BooleanField({ initial: true }),
    onChange: readSettings
  });

  game.settings.register(MODULE_ID, SETTINGS.storage, {
    name: "NRB.Settings.Storage.Name",
    hint: "NRB.Settings.Storage.Hint",
    scope: "world",
    config: true,
    type: new StringField({ required: true, blank: false, initial: "world",
      choices: { world: "NRB.Settings.Storage.World", browser: "NRB.Settings.Storage.Browser" } }),
    onChange: () => {
      readSettings();
      onStorage();
    }
  });

  const limit = (key, name, { min, max, initial }) => game.settings.register(MODULE_ID, key, {
    name: `NRB.Settings.${name}.Name`,
    hint: `NRB.Settings.${name}.Hint`,
    scope: "world",
    config: true,
    type: new NumberField({ min, max, initial, integer: true, nullable: false, required: true }),
    onChange: onLimits
  });
  limit(SETTINGS.days, "Days", LIMITS.days);
  limit(SETTINGS.entries, "Entries", LIMITS.entries);
  limit(SETTINGS.megabytes, "Megabytes", LIMITS.megabytes);
  readSettings();
}

function readSettings() {
  current.categories = game.settings.get(MODULE_ID, SETTINGS.categories);
  current.compendiums = game.settings.get(MODULE_ID, SETTINGS.compendiums);
  current.storage = game.settings.get(MODULE_ID, SETTINGS.storage);
}

/** @returns {boolean}   Whether new entries go into the world, and not into the browser */
export function storesInWorld() {
  return current.storage === "world";
}

/** @returns {boolean}   Whether the GM wants deletions like this one recorded */
export function captures(type, pack) {
  return (!pack || current.compendiums) && (current.categories[categoryOf(type)] === true);
}

/** @returns {{days: number, entries: number, bytes: number}} */
export function retentionLimits() {
  return {
    days: game.settings.get(MODULE_ID, SETTINGS.days),
    entries: game.settings.get(MODULE_ID, SETTINGS.entries),
    bytes: game.settings.get(MODULE_ID, SETTINGS.megabytes) * MEGABYTE
  };
}
