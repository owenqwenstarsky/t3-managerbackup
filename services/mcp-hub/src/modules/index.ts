/** Every module the hub serves. Add new ones (e.g. the cloud sandboxes) here. */
import { createCodemapModule } from "./codemap/index.js";
import { createPteroModule } from "./ptero/index.js";
import type { HubModule } from "./types.js";

// biome-ignore lint: modules have different config types
export function builtinModules(opts: { dataDir: string }): HubModule<any>[] {
  return [createPteroModule(), createCodemapModule({ dataDir: opts.dataDir })];
}
