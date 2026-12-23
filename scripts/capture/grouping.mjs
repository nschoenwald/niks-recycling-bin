/**
 * Turns raw records of deleted documents into entries, so that one user action becomes one entry.
 * No Foundry or DOM access in this file.
 */

/**
 * @typedef RawRecord
 * @property {object} operation   The operation's options object: the same one for all documents of an operation
 * @property {string} userId      Who deleted it
 * @property {string} userName
 * @property {number} at          Timestamp
 * @property {string} uuid
 * @property {string[][]} [owners]   Documents that take this one with them, if all of one list are deleted: its folder,
 *                                   its container, its levels, a combat's scene
 * @property {string|null} [attachedTo]   A document that takes this one with it, but another user may request that
 * @property {object} meta        The metadata stored in the entry
 * @property {string} json        The document's data
 */

/**
 * @param {RawRecord[]} records
 * @returns {RawRecord[][]}   Groups in the order of their first record
 */
export function groupRecords(records) {
  const parent = [];
  const find = i => {
    while ( parent[i] !== i ) i = parent[i] = parent[parent[i]];
    return i;
  };
  const union = (a, b) => {
    a = find(a);
    b = find(b);
    if ( a !== b ) parent[Math.max(a, b)] = Math.min(a, b);
  };

  // 1. The same operation
  const operations = new Map();
  const groupOf = records.map(record => {
    if ( !operations.has(record.operation) ) {
      operations.set(record.operation, parent.length);
      parent.push(parent.length);
    }
    return operations.get(record.operation);
  });

  // 2. Deleted together with everything that owns it, by the same user, or with what it was attached to
  const key = (userId, uuid) => `${userId}|${uuid}`;
  const deleted = new Map(records.map((record, i) => [key(record.userId, record.uuid), groupOf[i]]));
  const byAnyone = new Map(records.map((record, i) => [record.uuid, groupOf[i]]));
  records.forEach((record, i) => {
    for ( const uuids of record.owners ?? [] ) {
      const owners = uuids.map(uuid => deleted.get(key(record.userId, uuid)));
      if ( !owners.length || owners.includes(undefined) ) continue;
      for ( const owner of owners ) union(groupOf[i], owner);
    }
    const token = byAnyone.get(record.attachedTo);
    if ( token !== undefined ) union(groupOf[i], token);
  });

  // 3. Everything else stays separate
  const groups = new Map();
  records.forEach((record, i) => {
    const root = find(groupOf[i]);
    if ( !groups.has(root) ) groups.set(root, []);
    groups.get(root).push(record);
  });
  return Array.from(groups.values());
}

/**
 * Identifies the same deletion recorded twice, e.g. by two tabs.
 * @param {string[]} uuids
 * @returns {string}
 */
export function contentKey(uuids) {
  const text = [...uuids].sort().join("|");
  let a = 0xcbf29ce4;
  let b = 0x84222325;
  for ( let i = 0; i < text.length; i++ ) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code, 0x5bd1e995);
    b ^= b >>> 13;
  }
  return `${uuids.length}-${(a >>> 0).toString(36)}-${(b >>> 0).toString(36)}`;
}

/**
 * An id that other clients also arrive at for the same deletion, so that the server takes it only once. If the same
 * documents are deleted again later, the id is a different one.
 * @param {string} key          The content key
 * @param {number} deletedAt
 * @returns {string}            16 letters and digits, like Foundry's own ids
 */
export function entryId(key, deletedAt) {
  const text = `${key}|${Math.floor(deletedAt / 10_000)}`;
  const hash = seed => {
    let a = 0xdeadbeef ^ seed;
    let b = 0x41c6ce57 ^ seed;
    for ( let i = 0; i < text.length; i++ ) {
      const code = text.charCodeAt(i);
      a = Math.imul(a ^ code, 2654435761);
      b = Math.imul(b ^ code, 1597334677);
    }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return ((4294967296 * (2097151 & b)) + (a >>> 0)).toString(36).padStart(8, "0").slice(-8);
  };
  return hash(1) + hash(2);
}

/** Below this many characters, no text can become too large for one message to the server. */
const HARMLESS = 15_000_000;

/** @returns {number}   Bytes a JSON text takes up inside a message, where it is a string itself. Rather too many. */
function sentSize(json) {
  let size = json.length;
  for ( let i = 0; i < json.length; i++ ) {
    const code = json.charCodeAt(i);
    if ( (code === 0x22) || (code === 0x5c) ) size++;
    else if ( code > 0x7ff ) size += 2;
    else if ( code > 0x7f ) size++;
  }
  return size;
}

/**
 * @param {RawRecord[]} group
 * @param {{id?: string, worldId: string, userId: string}} owner   Id of the new entry, and whose bin it goes into
 * @returns {{entry: object, payloads: string[]}}
 */
export function createEntry(group, { id, worldId, userId }) {
  const key = contentKey(group.map(r => r.uuid));
  const deletedAt = Math.min(...group.map(r => r.at));
  const records = group.map((record, index) => ({ ...record.meta, uuid: record.uuid, index, bytes: record.json.length }));
  const bytes = records.reduce((sum, r) => sum + r.bytes, 0);
  const sent = bytes > HARMLESS ? { sent: group.reduce((sum, r) => sum + sentSize(r.json), 0) } : {};
  return {
    entry: {
      id: id ?? entryId(key, deletedAt), worldId, userId, deletedAt,
      deletedBy: group[0].userId,
      deletedByName: group[0].userName,
      contentKey: key,
      bytes, ...sent,
      records
    },
    payloads: group.map(r => r.json)
  };
}
