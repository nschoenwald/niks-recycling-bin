import { createApi } from "./api.mjs";
import { Collector } from "./capture/collector.mjs";
import { loadBeforeDeletion } from "./capture/compendium.mjs";
import { MODULE_ID, recordableTypes } from "./constants.mjs";
import { Restorer } from "./restore/executor.mjs";
import { captures, registerSettings, retentionLimits, storesInWorld } from "./settings.mjs";
import { Bin } from "./store/bin.mjs";
import { Database, protectStorage } from "./store/database.mjs";
import { BIN_PACK, hideCompendium, WorldStore } from "./store/world-store.mjs";
import { copyRecords, openBin, toggleBin } from "./ui/bin-window.mjs";
import { askAboutProblems } from "./ui/restore-dialog.mjs";

/** How long the other GMs wait for the one who stores deletions, and how much longer each further one, in milliseconds */
const BACKUP_DELAY = 30_000;
const BACKUP_STEP = 5_000;

/** Filled in "ready", and only for GMs. */
let services = null;

Hooks.once("init", () => {
  hideCompendium();
  game.keybindings.register(MODULE_ID, "toggle", {
    name: "NRB.Keybinding.Name",
    hint: "NRB.Keybinding.Hint",
    editable: [],
    restricted: true,
    onDown: () => {
      if ( services ) toggleBin(services);
      return true;
    }
  });
});

Hooks.once("setup", () => {
  registerSettings({
    onLimits: () => services?.bin.applyLimits(),
    onStorage: () => services?.bin.moveToWorld()
  });
  loadBeforeDeletion(CONFIG.Folder.documentClass, pack => services && captures(pack.documentName, pack.collection));
});

Hooks.once("ready", () => {
  if ( !game.user.isGM ) return;
  const channel = `module.${MODULE_ID}`;
  const tab = foundry.utils.randomID(); // The server also sends messages back to their sender
  const bin = new Bin({
    worldId: game.world.id,
    userId: game.user.id,
    database: new Database(MODULE_ID),
    worldStore: new WorldStore(),
    usesWorld: storesInWorld,
    isRecorder: () => game.users.activeGM?.isSelf === true,
    isGM: userId => game.users.get(userId)?.isGM === true,
    tell: message => {
      const recipients = game.users.filter(user => user.isGM && user.active).map(user => user.id);
      game.socket.emit(channel, { ...message, tab }, { recipients });
    },
    limits: retentionLimits,
    channel: new BroadcastChannel(MODULE_ID)
  });
  game.socket.on(channel, (message, senderId) => {
    if ( (message?.tab !== tab) && game.users.get(senderId)?.isGM ) bin.receive(message);
  });
  const reported = new Set();
  bin.addEventListener("trouble", ({ detail: { place, error } }) => {
    console.error("Nik's Recycling Bin | Deleted documents can't be stored where they should. Used instead:", place, error);
    if ( !reported.has(place) ) ui.notifications.warn(`NRB.Trouble.${place}`, { localize: true });
    reported.add(place);
  });
  bin.addEventListener("change", function onChange() {
    if ( storesInWorld() || !bin.entries.length ) return; // Don't bother the user before there is something to protect
    bin.removeEventListener("change", onChange);
    protectStorage();
  });
  bin.open();

  const restorer = new Restorer({ bin, ask: plan => askAboutProblems(plan, targets => copyRecords(bin, targets)) });
  services = { bin, restorer };
  new Collector({ bin, captures, backupDelay }).register(
    recordableTypes(CONST.PRIMARY_DOCUMENT_TYPES, CONST.EMBEDDED_DOCUMENT_TYPES)
  );
  Hooks.on("deleteJournalEntry", doc => { // By another module or a macro
    if ( doc.pack === BIN_PACK ) bin.reload();
  });
  game.modules.get(MODULE_ID).api = createApi(services);
  for ( const app of [ui.settings, ui.settings?.popout] ) if ( app?.rendered ) addOpener(app.element);
});

Hooks.on("renderSettings", (app, element) => addOpener(element));

/** Every GM's client waits for a different time, so that usually only one steps in. */
function backupDelay() {
  const gms = game.users.filter(user => user.isGM && user.active).map(user => user.id).sort();
  return BACKUP_DELAY + (BACKUP_STEP * Math.max(0, gms.indexOf(game.user.id)));
}

/** Add the button to the settings sidebar, for GMs and only once. Also runs for the popped-out tab. */
function addOpener(element) {
  const section = element.querySelector("section.settings");
  if ( !services || !section || section.querySelector(".nrb-opener") ) return;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "nrb-opener";
  const icon = document.createElement("i");
  icon.className = "fa-solid fa-trash-arrow-up";
  icon.inert = true;
  button.append(icon, ` ${_loc("NRB.Title")}`);
  button.addEventListener("click", () => openBin(services));
  section.append(button);
}
