/** Every module the hub serves. Add new ones here. */
import { createGitModule } from "./git/index.js";
import { createCodemapModule } from "./codemap/index.js";
import { createPteroModule } from "./ptero/index.js";
import { createSandboxModule } from "./sandbox/index.js";
import type { HubModule } from "./types.js";

// biome-ignore lint: modules have different config types
export function builtinModules(opts: { dataDir: string }): HubModule<any>[] {
  return [createGitModule(), createPteroModule(), createCodemapModule({ dataDir: opts.dataDir }), createSandboxModule()];
}
