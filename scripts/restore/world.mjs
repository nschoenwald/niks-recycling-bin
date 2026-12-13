/** Answers the planner's questions about the current state of the world. Reads only. */

/**
 * @param {Bin} bin
 * @returns {WorldState}
 */
export function worldState(bin) {
  return {
    exists, packState, canCreate,
    inBin: uuid => bin.find(uuid),
    newId: () => foundry.utils.randomID()
  };
}

/* -------------------------------------------- */

async function exists(uuid) {
  const { collection, primaryId, id, type } = foundry.utils.parseUuid(uuid) ?? {};
  if ( !collection ) return false;
  if ( uuid.startsWith("Compendium.") && !primaryId ) { // The index is enough, no need to load the document
    return type === "Folder" ? collection.folders.has(id) : collection.index.has(id);
  }
  try {
    return !!await fromUuid(uuid, { invalid: true }); // A document that failed validation still occupies its id
  } catch {
    return false;
  }
}

/* -------------------------------------------- */

function packState(id) {
  const pack = game.packs.get(id);
  if ( !pack ) return "missing";
  return pack.locked ? "locked" : "ready";
}

/* -------------------------------------------- */

/**
 * `canUserCreate` is only right for documents directly in the world. Embedded ones mostly need ownership of the parent,
 * which every GM has, and in a compendium only the ownership of the compendium counts.
 */
function canCreate(record, packId) {
  const user = game.user;
  if ( packId ) {
    return game.packs.get(packId)?.getUserLevel(user) === CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER;
  }
  const documentClass = getDocumentClass(record.type);
  if ( (record.type === "Macro") && (record.subtype === "script") && !user.can("MACRO_SCRIPT") ) return false;
  if ( !record.parentUuid ) return documentClass.canUserCreate(user);
  const permission = documentClass.metadata.permissions.create;
  return (typeof permission === "string") && (permission in CONST.USER_PERMISSIONS) ? user.can(permission) : true;
}
