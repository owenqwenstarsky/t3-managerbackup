import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { migrate, pgliteDb, useDb, type Db } from "../../server/db.js";
import { loadSettings, settings } from "../../server/settings.js";
import { Keyring } from "../../server/secrets/keyring.js";

export const testKeyring = () => new Keyring(1,new Map([[1,Buffer.alloc(32,17)]]));
/** Use with an already migrated test database, without touching a real DATA_DIR. */
export async function initializeSettings(db:Db, dataDir?:string):Promise<void> {
  await loadSettings(db,{dataDir:dataDir ?? path.join(tmpdir(),`t3m-settings-absent-${randomBytes(12).toString("hex")}`),keyring:testKeyring()});
  if (settings.readiness() !== true) throw new Error(String(settings.readiness()));
}
export async function settingsDatabase() {
  const database=await pgliteDb(); await migrate(database); useDb(database);
  const dataDir=mkdtempSync(path.join(tmpdir(),"t3m-settings-test-"));
  await initializeSettings(database,dataDir);
  return {db:database,dataDir,close:async()=>{await database.close();rmSync(dataDir,{recursive:true,force:true});}};
}
