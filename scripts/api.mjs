import { restoreAndReport } from "./ui/actions.mjs";
import { openBin } from "./ui/bin-window.mjs";

/**
 * The public API: `game.modules.get("niks-recycling-bin").api`. Only there for GMs.
 * @param {{bin: Bin, restorer: Restorer}} services
 */
export function createApi(services) {
  const { bin, restorer } = services;
  return Object.freeze({
    /** Open the window. */
    open: () => openBin(services),

    /** Copies of all entries, newest first. Metadata only, without the documents' data. */
    list: () => bin.entries.map(entry => structuredClone(entry)),

    /**
     * Restore an entry, with the same questions and messages as in the window.
     * @param {string} entryId
     * @param {{recordIndexes?: number[]}} [options]   Only these records, by their `index`
     * @returns {Promise<RestoreResult>}
     */
    restore: (entryId, { recordIndexes } = {}) => {
      if ( !bin.get(entryId) ) throw new Error(`There is no entry "${entryId}" in the recycling bin.`);
      return restoreAndReport(restorer, [{ entryId, indexes: recordIndexes }]);
    }
  });
}
