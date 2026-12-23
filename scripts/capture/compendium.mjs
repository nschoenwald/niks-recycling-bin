/** Documents of one request to the server */
const AT_ONCE = 200;

/**
 * Load what is in a compendium's folder before the folder is deleted with its contents. The server deletes those on its
 * own, and Foundry reports the deletion only of documents that are loaded. No hook is waited for, but this method is.
 * @param {typeof Folder} documentClass
 * @param {(pack: CompendiumCollection) => boolean} isWanted   Whether deletions in this compendium are recorded
 */
export function loadBeforeDeletion(documentClass, isWanted) {
  const original = documentClass._preDeleteOperation;
  documentClass._preDeleteOperation = async function(documents, operation, user) {
    const allowed = await original.call(this, documents, operation, user);
    if ( (allowed === false) || !operation.deleteContents || !operation.pack ) return allowed;
    try {
      const pack = game.packs.get(operation.pack);
      if ( isWanted(pack) ) await loadContents(pack, operation.ids, operation.deleteSubfolders);
    } catch(err) {
      console.error("Nik's Recycling Bin | Could not load the contents of a compendium folder before its deletion.", err);
    }
    return allowed;
  };
}

/* -------------------------------------------- */

async function loadContents(pack, folderIds, withSubfolders) {
  const folders = new Set(folderIds);
  if ( withSubfolders ) {
    let size;
    do {
      size = folders.size;
      for ( const folder of pack.folders ) if ( folders.has(folder._source.folder) ) folders.add(folder.id);
    } while ( folders.size > size );
  }
  const ids = [];
  for ( const { _id, folder } of pack.index ) if ( folders.has(folder) && !pack.has(_id) ) ids.push(_id);
  for ( let i = 0; i < ids.length; i += AT_ONCE ) await pack.getDocuments({ _id__in: ids.slice(i, i + AT_ONCE) });
}
