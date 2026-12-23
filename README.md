# Nik's Recycling Bin

[![Latest Downloads](https://img.shields.io/github/downloads/nschoenwald/niks-recycling-bin/latest/module.zip?label=latest%20downloads)](https://github.com/nschoenwald/niks-recycling-bin/releases/latest)
[![Total Downloads](https://img.shields.io/github/downloads/nschoenwald/niks-recycling-bin/module.zip?label=total%20downloads)](https://github.com/nschoenwald/niks-recycling-bin/releases)

A [Foundry VTT](https://foundryvtt.com/) module that remembers what was deleted. GMs can look at it, search it and bring it back to its original place.

---

## Compatibility

- **Foundry VTT:** V14 (14.371 or newer)
- **Game System:** System-agnostic
- **Required modules:** none

---

## Installation

This module isn't in Foundry's package browser. To install it, open **Add-on Modules** on Foundry's setup screen, click **Install Module**, paste this URL into **Manifest URL** and click **Install**:

```
https://github.com/nschoenwald/niks-recycling-bin/releases/latest/download/module.json
```

---

## Features

- **Remembers deletions of everyone.** Actors, items, scenes, tokens, walls, journals, tables, playlists, macros, folders and more, whether you, another GM or a player deleted them. Documents in compendiums count too.
- **One deletion is one entry.** Deleting 300 walls, a folder with everything in it, a token with its attached regions or a D&D 5e container with its contents is a single row in the list.
- **Back to its original place.** Documents return with their original ids, so links to them work again. You can restore a whole entry, several entries, or only some documents of an entry.
- **Asks before it changes anything.** If the folder, scene or actor a document belongs to is gone as well, you decide what happens, for example restoring both. The same goes for a token whose actor is missing, or a wall whose level is. Closing the question cancels everything.
- **Nothing starts by itself.** Restored scenes and combats aren't active, and restored playlists don't play.
- **Search, filter, inspect.** See what an entry contained, where it was, and who deleted it when. You can copy a document's data as JSON.
- **One bin for all GMs.** It is stored in your world, so it doesn't matter which computer or browser you use.
- **Cleans up after itself.** Old entries go by age, number and size. What you undo with Ctrl+Z leaves the bin too.

## How to use it

Open the bin with the **Recycling Bin** button in the settings sidebar, or assign a key under *Configure Controls*. It is there for Gamemasters and Assistant GMs.

To select several entries, check them, hold Shift and click to select a range, or use the checkbox next to the search for all entries shown. Selected entries that the search hides are left alone.

In the list, the arrow keys go from entry to entry, Enter opens the details and Delete removes an entry from the bin. Removing an entry is final.

## Good to know

**This is not a backup.** The bin is part of your world. If the world is lost, so is the bin. Keep making backups.

- Deletions are recorded **only while a GM is connected**. What gets deleted while no GM is online can't be restored.
- If several GMs are connected, one of them saves the deletions. If that doesn't work, another one steps in after about half a minute.
- **Compendiums:** deletions in them are recorded if a GM deletes, usually not if a player does. If you delete a **whole compendium**, its documents are not recorded.
- If a document with the same id is created again, for example by importing an adventure once more, the deleted one stays in the bin: it may be another version.
- The bin is stored **in your world**, in a compendium. All GMs share it, and it is included in backups of the world. The compendium is hidden in Foundry, because the bin's own window shows the same and more. Someone with technical knowledge could still read it, players too.
- To get rid of the bin for good, disable or remove the module. The compendium "Recycling Bin" then appears in the sidebar, where you can delete it.
- If the server can't save an entry, or it is extremely large (about 50 MB), it stays in the GM's browser. It moves to the world as soon as that works, except if it is too large.
- If you prefer the browser, change *Where to keep deleted documents*. Every GM then has their own bin, which nobody else can see. Clearing the browser's data empties it.
- If you delete a folder but keep its contents, the restored folder is empty. The contents had moved to the folder above.
- Images pasted directly into a text are deleted by Foundry together with the document. They don't come back.
- A document restored as a copy, because its id is in use again, gets a new id. Links to the original don't lead to the copy.
- An item that a token inherited from its actor becomes the token's own item when it is restored. It no longer follows changes to the actor.

## Settings

| Setting | Default | Description |
|---------|---------|-------------|
| **What to remember** | All except combat, active effects, single cards and chat messages | Which kinds of deleted documents go into the bin. This is about documents deleted on their own: what belongs to a deleted document is always kept with it |
| **Remember compendium documents** | ✅ On | Also keep documents that are deleted from compendiums |
| **Where to keep deleted documents** | In the world | In the world, shared by all GMs, or in each GM's browser. Entries that are already in the world stay there |
| **Keep for days** | 90 | Older entries are removed automatically. 0 means no age limit |
| **Maximum number of entries** | 1000 | The oldest entries are removed first |
| **Maximum size in MB** | 200 | The oldest entries are removed first. The newest one always stays |

All settings apply to the whole world.

## For module and macro authors

The API is available to GMs once the `ready` hook has run:

```js
const bin = game.modules.get("niks-recycling-bin").api;

bin.open();                                     // Open the window
const entries = bin.list();                     // All entries, newest first, without the documents' data
await bin.restore(entries[0].id);               // Restore an entry, with the same questions as in the window
await bin.restore(entries[0].id, { recordIndexes: [0, 2] }); // Only some of its records, by their "index"
```

`restore` resolves to `{ cancelled, restored, failed, uncleared }`. `uncleared` is the number of restored documents that could not be taken out of the bin.

To keep a deletion out of the bin, for example of temporary documents, pass this option:

```js
await token.delete({ niksRecyclingBin: { skip: true } });
```

## Languages

🇬🇧 English · 🇩🇪 Deutsch

Translations into other languages by native speakers are welcome as an issue or pull request.

---

## Modules by Nik

All modules by Nik, with what they do: **[nschoenwald.github.io](https://nschoenwald.github.io/)**
