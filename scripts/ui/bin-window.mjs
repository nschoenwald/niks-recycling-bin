import { CATEGORIES, MODULE_ID } from "../constants.mjs";
import { confirmRemove, restoreAndReport } from "./actions.mjs";
import {
  categoriesOf, childSummary, entryTitle, formatBytes, iconOf, placeOf, recordName, summarize, typeLabel
} from "./describe.mjs";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

/** At most one update of the open window in this time. */
const REFRESH = 100;

/** Longer JSON is cut off in the window. Copying always gives all of it. */
const JSON_SHOWN = 100_000;

/** The parts that depend on the bin's content. The toolbar stays, so the search field keeps its text and focus. */
const CONTENT_PARTS = ["notice", "list", "details", "footer"];

/** @type {BinWindow|null} */
let instance = null;

/** Open the window, or bring it to the front. */
export async function openBin(services) {
  instance ??= new BinWindow(services);
  if ( !instance.rendered ) services.bin.reload(); // The list shows up at once, and is updated if something was missed
  await instance.render({ force: true });
  instance.bringToFront();
  return instance;
}

export function toggleBin(services) {
  return instance?.rendered ? instance.close() : openBin(services);
}

/** Copy the JSON of records: one object, or a list if there are several. */
export async function copyRecords(bin, targets) {
  let all;
  try {
    all = await Promise.all(targets.map(({ entryId, record }) => bin.payload(entryId, record.index)));
  } catch(err) {
    console.error("Nik's Recycling Bin | Could not read the stored data.", err);
    ui.notifications.error("NRB.Unavailable", { localize: true });
    return;
  }
  const data = all.filter(Boolean).map(json => JSON.parse(json));
  if ( !data.length ) return void ui.notifications.warn("NRB.Reason.NoData", { localize: true });
  await game.clipboard.copyPlainText(JSON.stringify(data.length === 1 ? data[0] : data, null, 2));
  ui.notifications.info("NRB.Copied", { localize: true });
}

/* -------------------------------------------- */

/** The window: what was deleted, what was in it, and the way back. */
export class BinWindow extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: MODULE_ID,
    classes: ["nrb-window"],
    window: { title: "NRB.Title", icon: "fa-solid fa-trash-arrow-up", resizable: true },
    position: { width: 960, height: 680 },
    actions: {
      inspect: BinWindow.#onInspect,
      inspectRecord: BinWindow.#onInspectRecord,
      closeDetails: BinWindow.#onCloseDetails,
      restoreEntry: BinWindow.#onRestoreEntry,
      restoreRecords: BinWindow.#onRestoreRecords,
      restoreChecked: BinWindow.#onRestoreChecked,
      removeEntry: BinWindow.#onRemoveEntry,
      removeChecked: BinWindow.#onRemoveChecked,
      uncheck: BinWindow.#onUncheck,
      emptyBin: BinWindow.#onEmptyBin,
      copyJson: BinWindow.#onCopyJson
    }
  };

  static PARTS = {
    toolbar: { template: `modules/${MODULE_ID}/templates/toolbar.hbs` },
    notice: { template: `modules/${MODULE_ID}/templates/notice.hbs` },
    list: { template: `modules/${MODULE_ID}/templates/list.hbs`, scrollable: [""] },
    details: { template: `modules/${MODULE_ID}/templates/details.hbs`, scrollable: [".nrb-details-body", ".nrb-records"] },
    footer: { template: `modules/${MODULE_ID}/templates/footer.hbs` }
  };

  #bin;

  #restorer;

  #filter = { text: "", category: "" };

  /** Ids of the entries checked for a common action. */
  #checked = new Set();

  /** The entry whose checkbox was clicked last, and whether Shift was held: that checks everything in between. */
  #range = { from: null, shift: false };

  /** The entry shown in the details, the record whose facts are shown, and the records checked for restoring. */
  #details = { entryId: null, index: null, checked: new Set() };

  /** The entry the keyboard is at, and its place in the list in case it disappears. */
  #cursor = { entryId: null, position: 0, focused: false };

  /** What the search looks at, by entry id. */
  #searchTexts = new Map();

  #refreshTimer = null;

  #onChange = () => this.#refreshSoon();

  /** Once the user goes elsewhere, such as to the canvas or the chat, updates must not bring the focus back. */
  #onElsewhere = ({ target }) => {
    if ( !this.element.contains(target) && !target.closest?.("dialog") ) this.#cursor.focused = false;
  };

  /** Nothing in the window can have the focus while a modal dialog is open. */
  #dialogHook = null;

  constructor({ bin, restorer }, options) {
    super(options);
    this.#bin = bin;
    this.#restorer = restorer;
  }

  /* -------------------------------------------- */
  /*  Rendering                                   */
  /* -------------------------------------------- */

  #refreshSoon() {
    this.#refreshTimer ??= setTimeout(() => {
      this.#refreshTimer = null;
      if ( this.rendered ) this.render({ parts: CONTENT_PARTS });
    }, REFRESH);
  }

  /** @inheritDoc */
  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const entries = this.#bin.entries;
    this.#forgetMissing(entries);
    const checkedCount = this.#checkedShown().length;
    return Object.assign(context, {
      trouble: this.#trouble(),
      isEmpty: !entries.length,
      isLoading: this.#bin.loading,
      isUnreadable: this.#bin.unreadable.size > 0,
      ...this.#toolbarContext(),
      ...(options.parts.includes("list") ? this.#listContext(entries) : {}),
      details: this.#detailsContext(),
      checkedCount,
      checkedLabel: _loc("NRB.Checked", { count: checkedCount }),
      usage: _loc(entries.length === 1 ? "NRB.UsageOne" : "NRB.Usage",
        { count: entries.length, size: formatBytes(this.#bin.bytes) })
    });
  }

  #trouble() {
    if ( this.#bin.volatile ) return "NRB.Trouble.memory";
    if ( this.#bin.unreadable.size ) return "NRB.Trouble.unreadable";
    return this.#bin.detached ? "NRB.Trouble.browser" : null;
  }

  /** Drop selections of entries and records that are gone. */
  #forgetMissing(entries) {
    const ids = new Set(entries.map(e => e.id));
    for ( const id of this.#checked ) if ( !ids.has(id) ) this.#checked.delete(id);
    for ( const id of this.#searchTexts.keys() ) if ( !ids.has(id) ) this.#searchTexts.delete(id);
    const entry = this.#bin.get(this.#details.entryId);
    if ( !entry ) this.#details = { entryId: null, index: null, checked: new Set() };
    else {
      const open = entry.records.filter(r => !r.restored);
      const indexes = new Set(open.map(r => r.index));
      for ( const index of this.#details.checked ) if ( !indexes.has(index) ) this.#details.checked.delete(index);
      if ( !indexes.has(this.#details.index) ) this.#details.index = summarize(entry).record.index;
    }
  }

  /* -------------------------------------------- */

  #toolbarContext() {
    return {
      filter: this.#filter,
      categories: Object.keys(CATEGORIES).map(id => ({
        id, label: `NRB.Category.${id}`, selected: id === this.#filter.category
      }))
    };
  }

  /* -------------------------------------------- */

  #listContext(entries) {
    const language = game.i18n.lang;
    const day = new Intl.DateTimeFormat(language, { dateStyle: "full" });
    const time = new Intl.DateTimeFormat(language, { timeStyle: "short" });
    const dateTime = new Intl.DateTimeFormat(language, { dateStyle: "long", timeStyle: "medium" });
    const today = new Date();
    const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
    const days = [];
    for ( const entry of entries ) {
      const date = new Date(entry.deletedAt);
      const key = date.toDateString();
      if ( days.at(-1)?.key !== key ) {
        const label = key === today.toDateString() ? _loc("NRB.Today")
          : (key === yesterday.toDateString() ? _loc("NRB.Yesterday") : day.format(date));
        days.push({ key, label, entries: [] });
      }
      const { record, kind, type } = summarize(entry);
      const title = entryTitle(entry);
      days.at(-1).entries.push({
        id: entry.id, title,
        img: record.img, icon: iconOf(type),
        type: kind === "single" ? typeLabel(type) : "",
        place: placeOf(record),
        user: entry.deletedByName,
        time: time.format(date), dateTime: dateTime.format(date),
        checked: this.#checked.has(entry.id),
        active: entry.id === this.#details.entryId,
        busy: this.#restorer.isRunning(entry.id),
        checkLabel: _loc("NRB.CheckEntry", { name: title }),
        restoreLabel: _loc("NRB.RestoreEntry", { name: title })
      });
    }
    return { days };
  }

  /* -------------------------------------------- */

  #detailsContext() {
    const entry = this.#bin.get(this.#details.entryId);
    if ( !entry ) return null;
    const { index, checked } = this.#details;
    const record = entry.records.find(r => r.index === index);
    const date = new Date(entry.deletedAt);
    const subtype = record.subtype && CONFIG[record.type]?.typeLabels?.[record.subtype];
    const facts = [
      ["Type", [typeLabel(record.type), subtype && game.i18n.has(subtype) ? _loc(subtype) : null].filter(Boolean).join(" · ")],
      ["Place", placeOf(record)],
      ["Contains", childSummary(record)],
      ["DeletedBy", entry.deletedByName],
      ["DeletedAt", `${new Intl.DateTimeFormat(game.i18n.lang, { dateStyle: "long", timeStyle: "medium" }).format(date)} (${
        foundry.utils.timeSince(date)})`],
      ["Size", formatBytes(record.bytes)],
      ["Stored", this.#bin.isStranded(entry.id) ? _loc("NRB.OnlyHere") : null]
    ];
    const open = entry.records.filter(r => !r.restored);
    const first = summarize(entry).record; // A folder or scene goes above what was in it
    return {
      id: entry.id,
      title: entryTitle(entry),
      name: recordName(record),
      img: record.img,
      icon: iconOf(record.type),
      facts: facts.filter(([, value]) => value).map(([key, value]) => ({ label: `NRB.Fact.${key}`, value })),
      busy: this.#restorer.isRunning(entry.id),
      existsAgain: existsAgain(record),
      emptyFolder: (record.type === "Folder") && (open.length === 1),
      records: entry.records.length === 1 ? null : [first, ...entry.records.filter(r => r !== first)].map(r => ({
        index: r.index, name: recordName(r), type: typeLabel(r.type), icon: iconOf(r.type), restored: r.restored,
        checked: checked.has(r.index), active: r.index === index,
        checkLabel: _loc("NRB.CheckEntry", { name: recordName(r) })
      }))
    };
  }

  /* -------------------------------------------- */

  /** @inheritDoc */
  async _onFirstRender(context, options) {
    await super._onFirstRender(context, options);
    this.#bin.addEventListener("change", this.#onChange);
    this.#dialogHook = Hooks.on("closeDialogV2", () => this.#keepFocus());
    const element = this.element;
    for ( const type of ["pointerdown", "focusin"] ) {
      document.addEventListener(type, this.#onElsewhere, { capture: true });
    }
    element.addEventListener("keydown", event => this.#onKeyDown(event));
    element.addEventListener("click", ({ target, shiftKey }) => { // Before "change", which doesn't know about Shift
      if ( target.matches(".nrb-entry input") ) this.#range.shift = shiftKey;
    });
    element.addEventListener("change", event => this.#onCheck(event));
    element.addEventListener("focusin", event => this.#onFocus(event));
    // Images that can't be loaded give way to the icon behind them. "error" doesn't bubble, so capture it.
    element.addEventListener("error", event => {
      if ( event.target.matches?.("img") ) event.target.remove();
    }, { capture: true });
  }

  /** @inheritDoc */
  async _onRender(context, options) {
    await super._onRender(context, options);
    if ( options.parts.includes("toolbar") ) {
      this.element.querySelector("[name=nrb-search]").addEventListener("input", ({ target }) => {
        this.#filter.text = target.value;
        this.#changeFilter();
      });
    }
    if ( options.parts.includes("list") ) {
      this.#applyFilter();
      this.#keepFocus();
    }
    if ( options.parts.includes("details") ) {
      this.element.classList.toggle("nrb-has-details", !!context.details);
      const json = this.element.querySelector(".nrb-json");
      json?.addEventListener("toggle", () => this.#showJson(json));
      if ( json?.open ) this.#showJson(json);
      this.#updateRecordButtons();
      rove(this.#recordRows, this.#recordRows.find(row => Number(row.dataset.index) === this.#details.index));
    }
  }

  /** @inheritDoc */
  _onClose(options) {
    super._onClose(options);
    Hooks.off("closeDialogV2", this.#dialogHook);
    for ( const type of ["pointerdown", "focusin"] ) document.removeEventListener(type, this.#onElsewhere, { capture: true });
    this.#bin.removeEventListener("change", this.#onChange);
    clearTimeout(this.#refreshTimer);
    this.#refreshTimer = null;
  }

  /* -------------------------------------------- */

  /** Fill in the JSON when it is opened. Until then, the document's data isn't even read. */
  async #showJson(details) {
    const pre = details.querySelector("pre");
    if ( !details.open || pre.dataset.loaded ) return;
    pre.dataset.loaded = "true";
    const { entryId, index } = this.#details;
    let json;
    try {
      json = await this.#bin.payload(entryId, index);
    } catch(err) {
      console.error("Nik's Recycling Bin | Could not read the stored data.", err);
      pre.textContent = _loc("NRB.Unavailable");
      delete pre.dataset.loaded; // Opening it again tries again
      return;
    }
    const text = json ? JSON.stringify(JSON.parse(json), null, 2) : _loc("NRB.Reason.NoData");
    pre.textContent = text.length > JSON_SHOWN ? `${text.slice(0, JSON_SHOWN)}\n\n${_loc("NRB.JsonCut")}` : text;
  }

  /* -------------------------------------------- */
  /*  Filter                                      */
  /* -------------------------------------------- */

  /** Show and hide rows in place, without a new render. */
  #applyFilter() {
    const matches = this.#matcher();
    let visible = 0;
    for ( const day of this.element.querySelectorAll(".nrb-day") ) {
      let inDay = 0;
      for ( const row of day.querySelectorAll(".nrb-entry") ) {
        const entry = this.#bin.get(row.dataset.entryId);
        row.hidden = !entry || !matches(entry);
        if ( !row.hidden ) inDay++;
      }
      day.hidden = !inDay;
      visible += inDay;
    }
    const nothing = this.element.querySelector(".nrb-no-match");
    if ( nothing ) nothing.hidden = visible > 0;
    this.#roveList();
    this.#updateCheckShown();
  }

  /** The user has changed it: also show how many of the selected entries are still in sight. */
  #changeFilter() {
    this.#applyFilter();
    if ( this.#checked.size ) this.render({ parts: ["footer"] });
  }

  /** @returns {(entry: object) => boolean}   Whether the search and the category show an entry */
  #matcher() {
    const words = this.#filter.text.toLowerCase().split(/\s+/).filter(Boolean);
    const category = this.#filter.category;
    return entry => (!category || categoriesOf(entry).has(category))
      && words.every(word => this.#searchText(entry).includes(word));
  }

  /** The selected entries, without those the filter hides: nothing happens to what the user can't see. */
  #checkedShown() {
    const matches = this.#matcher();
    return Array.from(this.#checked).filter(id => {
      const entry = this.#bin.get(id);
      return entry && matches(entry);
    });
  }

  #searchText(entry) {
    let text = this.#searchTexts.get(entry.id);
    if ( text === undefined ) {
      const words = new Set([entryTitle(entry), entry.deletedByName]);
      for ( const r of entry.records ) words.add(recordName(r)).add(typeLabel(r.type)).add(placeOf(r));
      text = Array.from(words).join("\n").toLowerCase();
      this.#searchTexts.set(entry.id, text);
    }
    return text;
  }

  /* -------------------------------------------- */
  /*  Keyboard                                    */
  /* -------------------------------------------- */

  get #listRows() {
    return Array.from(this.element.querySelectorAll(".nrb-entry")).filter(row => !row.hidden);
  }

  get #recordRows() {
    return Array.from(this.element.querySelectorAll(".nrb-record"));
  }

  /** Only one row of the list can be reached with Tab; the arrow keys go from row to row. */
  #roveList() {
    const rows = this.#listRows;
    for ( const row of this.element.querySelectorAll(".nrb-entry") ) setTabbable(row, false);
    const current = rows.find(row => row.dataset.entryId === this.#cursor.entryId) ?? rows[0];
    if ( current ) setTabbable(current, true);
  }

  /** If the row with the focus is gone after an update, go to the one in its place. */
  #keepFocus() {
    const { activeElement, body } = this.element.ownerDocument; // Its own one, if the window is detached
    if ( !this.#cursor.focused || (activeElement && (activeElement !== body)) ) return;
    const rows = this.#listRows;
    const row = rows.find(r => r.dataset.entryId === this.#cursor.entryId)
      ?? rows[Math.min(this.#cursor.position, rows.length - 1)];
    if ( row ) row.querySelector(".nrb-open").focus();
    else this.element.querySelector("[name=nrb-search]").focus();
  }

  #onFocus({ target }) {
    const row = target.closest(".nrb-entry");
    this.#cursor.focused = !!row;
    if ( row ) {
      const rows = this.#listRows;
      Object.assign(this.#cursor, { entryId: row.dataset.entryId, position: rows.indexOf(row) });
      rove(rows, row);
    }
    const record = target.closest(".nrb-record");
    if ( record ) rove(this.#recordRows, record);
  }

  /**
   * Keys that do something here must not reach Foundry, where arrows pan the canvas, Space pauses the game and Delete
   * deletes the selected tokens.
   */
  #onKeyDown(event) {
    const { key, target } = event;
    if ( event.ctrlKey || event.metaKey || event.altKey ) return;
    const row = target.closest(".nrb-entry, .nrb-record");
    if ( (key === "Enter") || (key === " ") ) {
      if ( target.closest("button, input, summary, select") ) event.stopPropagation();
      return;
    }
    if ( target.matches("select, [type=search]") ) {
      if ( (key === "ArrowDown") && target.matches("[type=search]") ) {
        event.preventDefault();
        event.stopPropagation();
        this.#listRows[0]?.querySelector(".nrb-open").focus();
      }
      return;
    }
    if ( !row ) return;
    const isEntry = row.matches(".nrb-entry");
    const rows = isEntry ? this.#listRows : this.#recordRows;
    const index = rows.indexOf(row);
    const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: rows.length - 1,
      PageDown: Math.min(index + 10, rows.length - 1), PageUp: Math.max(index - 10, 0) }[key];
    if ( next !== undefined ) {
      event.preventDefault();
      event.stopPropagation();
      rows[next]?.querySelector(".nrb-open").focus();
    }
    else if ( (key === "Delete") || (key === "Backspace") ) {
      event.preventDefault();
      event.stopPropagation();
      if ( isEntry ) this.#remove([row.dataset.entryId]);
    }
  }

  /* -------------------------------------------- */
  /*  Checkboxes                                  */
  /* -------------------------------------------- */

  #onCheck({ target }) {
    if ( target.name === "nrb-category" ) {
      this.#filter.category = target.value;
      return this.#changeFilter();
    }
    if ( target.name === "nrb-check-shown" ) {
      this.#checkRows(this.#listRows, target.checked);
      return this.render({ parts: ["footer"] });
    }
    if ( target.matches(".nrb-entry input") ) {
      const rows = this.#listRows;
      const row = target.closest(".nrb-entry");
      const from = this.#range.shift ? rows.findIndex(r => r.dataset.entryId === this.#range.from) : -1;
      const to = rows.indexOf(row);
      this.#checkRows(from < 0 ? [row] : rows.slice(Math.min(from, to), Math.max(from, to) + 1), target.checked);
      this.#range = { from: row.dataset.entryId, shift: false };
      return this.render({ parts: ["footer"] });
    }
    const { checked } = this.#details;
    if ( target.matches(".nrb-record input") ) {
      toggle(checked, Number(target.closest(".nrb-record").dataset.index), target.checked);
    }
    else if ( target.matches(".nrb-check-all") ) {
      for ( const input of this.element.querySelectorAll(".nrb-record input:not(:disabled)") ) {
        input.checked = target.checked;
        toggle(checked, Number(input.closest(".nrb-record").dataset.index), target.checked);
      }
    }
    this.#updateRecordButtons();
  }

  #checkRows(rows, on) {
    for ( const row of rows ) {
      row.querySelector("input").checked = on;
      toggle(this.#checked, row.dataset.entryId, on);
    }
    this.#updateCheckShown();
  }

  /** The checkbox in the toolbar, for all entries in sight. */
  #updateCheckShown() {
    const all = this.element.querySelector("[name=nrb-check-shown]");
    const rows = this.#listRows;
    const count = rows.filter(row => this.#checked.has(row.dataset.entryId)).length;
    all.disabled = !rows.length;
    all.checked = (count > 0) && (count === rows.length);
    all.indeterminate = (count > 0) && (count < rows.length);
  }

  #updateRecordButtons() {
    const count = this.#details.checked.size;
    const button = this.element.querySelector("[data-action=restoreRecords]");
    if ( !button ) return;
    button.disabled = !count || this.#restorer.isRunning(this.#details.entryId);
    button.querySelector("span").textContent = _loc("NRB.Action.RestoreChecked", { count });
    const all = this.element.querySelector(".nrb-check-all");
    const boxes = this.element.querySelectorAll(".nrb-record input:not(:disabled)").length;
    all.checked = count === boxes;
    all.indeterminate = (count > 0) && (count < boxes);
  }

  /* -------------------------------------------- */
  /*  Actions                                     */
  /* -------------------------------------------- */

  #showEntry(entryId) {
    const entry = this.#bin.get(entryId);
    if ( !entry ) return;
    this.#details = { entryId, index: summarize(entry).record.index, checked: new Set() };
    this.render({ parts: ["list", "details"] });
  }

  async #restore(requests) {
    const running = restoreAndReport(this.#restorer, requests);
    this.#refreshSoon(); // Shows the entries as busy
    await running;
    this.#refreshSoon();
  }

  #remove(ids) {
    const entry = ids.length === 1 ? this.#bin.get(ids[0]) : null;
    return confirmRemove(this.#bin, ids, {
      title: "NRB.Remove.Title",
      text: entry ? _loc("NRB.Remove.One", { name: entryTitle(entry) }) : _loc("NRB.Remove.Many", { count: ids.length })
    });
  }

  /** @this {BinWindow} */
  static #onInspect(event, target) {
    this.#showEntry(target.closest(".nrb-entry").dataset.entryId);
  }

  /** @this {BinWindow} */
  static #onInspectRecord(event, target) {
    this.#details.index = Number(target.closest(".nrb-record").dataset.index);
    this.render({ parts: ["details"] });
  }

  /** @this {BinWindow} */
  static async #onCloseDetails() {
    const { entryId } = this.#details;
    this.#details = { entryId: null, index: null, checked: new Set() };
    await this.render({ parts: ["list", "details"] });
    this.#listRows.find(row => row.dataset.entryId === entryId)?.querySelector(".nrb-open").focus();
  }

  /** @this {BinWindow} */
  static #onRestoreEntry(event, target) {
    return this.#restore([{ entryId: target.closest("[data-entry-id]").dataset.entryId }]);
  }

  /** @this {BinWindow} */
  static #onRestoreRecords() {
    const { entryId, checked } = this.#details;
    return this.#restore([{ entryId, indexes: Array.from(checked) }]);
  }

  /** @this {BinWindow} */
  static #onRestoreChecked() {
    return this.#restore(this.#checkedShown().map(entryId => ({ entryId })));
  }

  /** @this {BinWindow} */
  static #onRemoveEntry(event, target) {
    return this.#remove([target.closest("[data-entry-id]").dataset.entryId]);
  }

  /** @this {BinWindow} */
  static #onRemoveChecked() {
    return this.#remove(this.#checkedShown());
  }

  /** @this {BinWindow} */
  static #onUncheck() {
    this.#checked.clear();
    this.render({ parts: ["list", "footer"] });
  }

  /** @this {BinWindow} */
  static #onEmptyBin() {
    const ids = this.#bin.entries.map(e => e.id);
    return confirmRemove(this.#bin, ids, {
      title: "NRB.Action.Empty", text: _loc("NRB.Remove.All", { count: ids.length })
    });
  }

  /** @this {BinWindow} */
  static #onCopyJson() {
    const { entryId, index } = this.#details;
    const record = this.#bin.get(entryId)?.records.find(r => r.index === index);
    if ( record ) return copyRecords(this.#bin, [{ entryId, record }]);
  }
}

/* -------------------------------------------- */

/** Whether a document with this id is there, for example because an adventure was imported again. */
function existsAgain(record) {
  try {
    return !!fromUuidSync(record.uuid, { strict: false, invalid: true });
  } catch {
    return false;
  }
}

function toggle(set, value, on) {
  if ( on ) set.add(value);
  else set.delete(value);
}

function setTabbable(row, on) {
  for ( const control of row.querySelectorAll("button, input") ) control.tabIndex = on ? 0 : -1;
}

function rove(rows, current) {
  for ( const row of rows ) setTabbable(row, row === (current ?? rows[0]));
}
