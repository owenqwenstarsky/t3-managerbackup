/** Every module the hub serves. Add new ones (e.g. the cloud sandboxes) here. */
import { createPteroModule } from "./ptero/index.js";
import type { HubModule } from "./types.js";

// biome-ignore lint: modules have different config types
export function builtinModules(): HubModule<any>[] {
  return [createPteroModule()];
}
