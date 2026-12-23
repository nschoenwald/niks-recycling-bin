/** Several GMs' clients in one fake world, with a fake server. */
import { server, start } from "./stubs.mjs";
import { createEntry } from "../scripts/capture/grouping.mjs";
import { MemoryStore } from "../scripts/store/memory.mjs";
import { BIN_PACK, WorldStore } from "../scripts/store/world-store.mjs";

export const browser = () => Object.assign(new MemoryStore(), { open: async () => {} });
export const sent = action => server.requests.filter(r => r.action === action);
export const stored = () => server.packs.get(BIN_PACK);

/** One GM's client with the bin in the world. `tell` passes messages on to the other clients in `network`. */
export async function client(network, { recorder = true, userId = "gm", store = browser(), usesWorld = () => true, keep = network.length > 0, limits,
  backupDelay } = {}) {
  const self = { recorder };
  const shared = { worldStore: new WorldStore(), usesWorld, isRecorder: () => self.recorder, userId,
    tell: message => { for ( const c of network ) if ( c !== self ) c.bin.receive(structuredClone(message)); } };
  if ( limits ) shared.limits = limits;
  Object.assign(self, await start({ store, shared, keep, backupDelay }));
  network.push(self);
  await self.bin.settled();
  return self;
}
export const settle = async network => {
  for ( let i = 0; i < 2; i++ ) for ( const c of network ) await c.settle();
};
export const old = (id, at, uuid = `Macro.${id}`) => createEntry([{ uuid, at, userId: "gm", userName: "GM", json: JSON.stringify({ _id: id, name: id }),
  meta: { id, type: "Macro", name: id } }], { worldId: "w", userId: "gm" });
