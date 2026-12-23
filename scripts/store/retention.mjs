/** Decides which entries have to go. No Foundry, DOM or database access in this file. */

const DAY = 24 * 60 * 60 * 1000;

const newestFirst = entries => [...entries].sort((a, b) => b.deletedAt - a.deletedAt);

/** Roughly what a record's metadata takes up, in characters. Matters for thousands of small documents. */
const RECORD = 50;

/** @returns {number}   Characters an entry takes up: the documents' data and its own metadata */
export function sizeOf(entry) {
  return entry.bytes + (RECORD * (entry.records?.length ?? 0));
}

/**
 * Age first, then count, then size, always the oldest first.
 * The newest entry stays even if it is larger than the size limit on its own.
 * @param {{id: string, deletedAt: number, bytes: number}[]} entries
 * @param {{days: number, entries: number, bytes: number}} limits   0 days means no age limit
 * @param {number} now
 * @returns {string[]}   Ids of the entries to remove
 */
export function selectExpired(entries, limits, now) {
  const sorted = newestFirst(entries);
  let keep = sorted.length;
  if ( limits.days > 0 ) {
    const oldest = now - (limits.days * DAY);
    keep = sorted.filter(e => e.deletedAt >= oldest).length;
  }
  keep = Math.min(keep, Math.max(1, limits.entries));
  let bytes = 0;
  for ( let i = 0; i < keep; i++ ) {
    bytes += sizeOf(sorted[i]);
    if ( (i > 0) && (bytes > limits.bytes) ) keep = i;
  }
  return sorted.slice(keep).map(e => e.id);
}

/**
 * After a failed write: which entries to give up so that a new one fits. Frees what is needed, at least a quarter of
 * the used space, so the next deletion doesn't fail again right away.
 * @param {{id: string, deletedAt: number, bytes: number}[]} entries
 * @param {number} needed
 * @returns {string[]}
 */
export function selectForSpace(entries, needed) {
  const total = entries.reduce((sum, e) => sum + e.bytes, 0);
  const target = Math.max(needed, total / 4);
  const ids = [];
  let freed = 0;
  for ( const entry of newestFirst(entries).reverse() ) {
    if ( freed >= target ) break;
    freed += entry.bytes;
    ids.push(entry.id);
  }
  return ids;
}
