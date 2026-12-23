/**
 * How an entry's metadata is written for the server and for the other GMs. No Foundry, DOM or database access here.
 *
 * Every record repeats most of its metadata: 5000 walls of a scene differ only in their ids. What records have in
 * common is written once, which makes such an entry more than ten times smaller. Entries from before 14.1.0 hold the
 * plain list of records instead, and are read as they are.
 */

/** What differs from record to record. Everything else goes into the templates. */
const OWN = new Set(["index", "uuid", "id", "name", "img", "bytes", "restored"]);

/**
 * @param {object} entry
 * @returns {object}   The same entry with its records written in a compact way. Never changes the given one.
 */
export function encode(entry) {
  // True for everything the collector creates. Anything else is written as it is.
  if ( !entry.records.every((r, i) => (r.index === i) && r.id && r.uuid.endsWith(`.${r.id}`)) ) return entry;
  const templates = [];
  const known = new Map();
  const list = entry.records.map(record => {
    const template = { uuid: record.uuid.slice(0, -record.id.length) };
    for ( const [key, value] of Object.entries(record) ) if ( !OWN.has(key) ) template[key] = value;
    const text = JSON.stringify(template);
    if ( !known.has(text) ) known.set(text, templates.push(template) - 1);
    const row = [known.get(text), record.id, record.bytes, record.restored ? 1 : 0, record.name ?? null, record.img ?? null];
    while ( !row.at(-1) && (row.length > 3) ) row.pop();
    return row;
  });
  return { ...entry, records: { templates, list } };
}

/**
 * @param {object} data   From `encode`, or an entry with plain records
 * @returns {object}
 */
export function decode(data) {
  if ( Array.isArray(data.records) ) return data;
  const { templates, list } = data.records;
  const records = list.map(([template, id, bytes, restored, name, img], index) => {
    const { uuid, ...common } = templates[template];
    const record = { ...common, uuid: uuid + id, id, index, bytes, name: name ?? null, img: img ?? null };
    if ( restored ) record.restored = true;
    return record;
  });
  return { ...data, records };
}
