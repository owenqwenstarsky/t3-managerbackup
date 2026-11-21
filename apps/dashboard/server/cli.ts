/**
 * Admin recovery, run inside the dashboard container:
 *
 *   docker compose exec dashboard node dist/server/cli.js reset-admin <username>
 *
 * Sets a new temporary password for that user and makes them an active admin
 * (creating the account if it doesn't exist), then prints the password. Their
 * sessions end; they choose a new password at the next sign-in.
 */
import { loadSettings, settings } from "./settings.js";
import { keyring } from "./secrets/store.js";
import { rotateSecrets } from "./secrets/envelope.js";
import { config } from "./config.js";
import { migrate, openDb, useDb } from "./db.js";
import { directory, normalizeUsername, temporaryPassword, users, validateUsername } from "./users.js";

async function resetAdmin(rawName: string | undefined): Promise<number> {
  const username = normalizeUsername(rawName ?? "");
  const invalid = validateUsername(username);
  if (invalid) {
    console.error(`Usage: node dist/server/cli.js reset-admin <username>\n${invalid}`);
    return 2;
  }
  if (!config.databaseUrl) {
    console.error("DATABASE_URL is not set.");
    return 1;
  }
  const db = await openDb(config.databaseUrl);
  try {
    await migrate(db);
    useDb(db);
    const password = temporaryPassword();
    const [existing] = await db.query<{ id: string }>("SELECT id FROM users WHERE username = $1", [username]);
    if (existing) {
      await users.setPassword(existing.id, password, { temporary: true, actor: null, restoreAdmin: true });
      console.log(`${username} is an admin again, with a new temporary password:`);
    } else {
      await users.create({ username, displayName: username, password, role: "admin", mustChangePassword: true }, null);
      console.log(`Created the admin ${username} with the temporary password:`);
    }
    await directory.refresh(db);
    console.log(`\n    ${password}\n\nSign in with it and choose a new password.`);
    return 0;
  } finally {
    await db.close();
  }
}

async function rotate(): Promise<number> {
  if (!config.databaseUrl) throw new Error("DATABASE_URL is not set");
  const d=await openDb(config.databaseUrl);
  try {
    await migrate(d); useDb(d); await loadSettings(d);
    if (settings.readiness() !== true) throw new Error(String(settings.readiness()));
    const count=await d.tx(async(q)=>{
      await q.query("SELECT pg_advisory_xact_lock(731401)");
      return rotateSecrets(q,keyring());
    });
    console.log(`Re-wrapped ${count} secrets with master key ${keyring().currentId}. Keep old keys until all database backups have expired; restart dashboards to load the new keyring.`);
    return 0;
  } finally { await d.close(); }
}
const [command, ...args] = process.argv.slice(2);
const run = command === "rotate-secrets" ? rotate() : command === "reset-admin" ? resetAdmin(args[0]) : Promise.resolve((console.error("Commands: reset-admin <username>, rotate-secrets"), 2));
run.then(
  (code) => process.exit(code),
  (e) => {
    console.error((e as Error).message);
    process.exit(1);
  },
);
