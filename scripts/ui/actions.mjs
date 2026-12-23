/** What the window, the keyboard and the API have in common: questions before and reports after a change. */

/** A dialog's content. Passing text through the DOM escapes it. */
function paragraphs(...texts) {
  const content = document.createElement("div");
  for ( const text of texts ) {
    const p = document.createElement("p");
    p.textContent = text;
    content.append(p);
  }
  return content;
}

/**
 * Remove entries after asking. The ids are fixed when the question is asked, so deletions that come in meanwhile
 * can't change what is removed.
 * @param {Bin} bin
 * @param {string[]} ids
 * @param {{title: string, text: string}} question
 * @returns {Promise<boolean>}   Whether the entries were removed. If not all of them could be, the user is told.
 */
export async function confirmRemove(bin, ids, { title, text }) {
  ids = [...ids];
  if ( !ids.length ) return false;
  const confirmed = await foundry.applications.api.DialogV2.confirm({
    modal: true,
    window: { title, icon: "fa-solid fa-trash" },
    content: paragraphs(text, _loc(ids.some(id => bin.isShared(id)) ? "NRB.Remove.FinalShared" : "NRB.Remove.Final")),
    yes: { label: "NRB.Action.Remove", icon: "fa-solid fa-trash" },
    no: { label: "COMMON.Cancel" }
  });
  if ( confirmed !== true ) return false; // null: dismissed
  const { ok, value: kept } = await bin.remove(ids);
  if ( !ok ) ui.notifications.error("NRB.Remove.Failed", { localize: true });
  else if ( kept ) ui.notifications.warn("NRB.Remove.Busy", { localize: true });
  return ok && !kept;
}

/**
 * Restore and tell the user in one notification how it went.
 * @param {Restorer} restorer
 * @param {{entryId: string, indexes?: number[]}[]} requests
 * @returns {Promise<RestoreResult>}
 */
export async function restoreAndReport(restorer, requests) {
  const result = await restorer.restore(requests);
  const { restored, failed, cancelled, uncleared } = result;
  if ( uncleared ) ui.notifications.warn("NRB.Report.NotCleared", { localize: true });
  if ( cancelled || (!restored.length && !failed.length) ) return result;
  if ( !failed.length ) {
    if ( restored.length === 1 && restored[0].name ) {
      ui.notifications.info("NRB.Report.One", { format: { name: restored[0].name } });
    }
    else ui.notifications.info("NRB.Report.All", { format: { count: restored.length } });
    return result;
  }
  console.warn("Nik's Recycling Bin | Not restored:", failed);
  const reasons = Array.from(new Set(failed.map(f => f.reason)));
  const reason = reasons.slice(0, 2).join(" ") + (reasons.length > 2 ? " …" : "");
  const key = restored.length ? "NRB.Report.Partly" : "NRB.Report.None";
  ui.notifications.warn(key, { format: { restored: restored.length, failed: failed.length, reason } });
  return result;
}
