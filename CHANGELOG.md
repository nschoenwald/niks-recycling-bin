# Changelog

## 14.1.0

**Fewer lost deletions**

- **Compendiums:** what any GM deletes from a compendium is now recorded, not only what the first GM deletes. A compendium folder that is deleted with its contents brings its contents into the bin, too.
- **Several GMs:** if the GM whose browser saves the deletions is still loading or has lost the connection, another connected GM steps in after about half a minute.
- **Importing an adventure again no longer empties the bin.** Before, your deleted, customized scene disappeared from the bin as soon as another version of it was created. Now only Ctrl+Z and restoring take something out.
- If you delete two versions of the same document shortly after each other, both are kept.

**Restoring**

- You are asked if something is missing that a document needs, such as a token's actor or the level of a wall. If it is in the bin, you can restore it as well.
- A token and its attached regions are one entry now, and so are a D&D 5e container and its contents.
- One damaged document no longer stops the others, and very large entries come back in several steps.

**Window**

- Select all entries shown with the new checkbox next to the search, or a range with Shift and a click.
- "Restore" and "Remove" now only affect selected entries that you can see. Those hidden by the search are left alone.
- The bin tells you if something could not be removed or read, instead of doing nothing or looking empty.
- Entries that are being restored can't be removed by accident.

**Changed**

- Single cards have their own type under *What to remember*, and it is off by default: passing or recalling cards in a card game filled the bin. Card stacks are still recorded.
- Entries with thousands of documents take up much less space, and the size limit counts more precisely.

## 14.0.2

- **Fixed: new deletions could be missing from the top of the list.** They got a date in January 1970, and after a restart of the world they ended up below older entries. It looked as if a deleted item or feature couldn't be restored.
- What is already in the bin gets its real date back, and nothing is lost. Only entries that are kept in a browser count as deleted on the day of the update.
- The limits for days, entries and size now remove the oldest entries, as intended.

## 14.0.1

- **The bin's compendium is now hidden** in the sidebar, in searches and when you export a folder of journals, so nobody changes or deletes it by accident. Use the bin's own window to see what was deleted.
- To delete the bin for good, disable or remove the module. The compendium "Recycling Bin" then appears in the sidebar.
- If the compendium was locked, the module unlocks it, so that deleted documents can be saved in the world again.

## 14.0.0

First release.

- **Bring back what was deleted.** Actors, items, scenes, tokens, journals, folders and more, including documents in compendiums and deletions by players. They return to their original place, and links to them work again.
- **One deletion is one entry.** 300 deleted walls, or a folder with its contents, are a single row. You can restore all of it or only some documents.
- **No surprises.** If the folder, scene or actor a document belonged to is gone too, you are asked before anything changes.
- **Search, filter and inspect** what was deleted, where it was, by whom and when.
- **One bin for all GMs.** It is stored in your world, in a compendium that players don't see, so it is the same on every computer. If you prefer, each GM can have their own bin in the browser instead.
- **Cleans up after itself:** entries are kept for 90 days by default, up to 1000 entries and 200 MB.
- Open it with the button in the settings sidebar, or assign a key. For GMs and Assistant GMs.

The bin only records while a GM is connected. It doesn't replace backups of your world.
