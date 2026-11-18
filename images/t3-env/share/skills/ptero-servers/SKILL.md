---
name: ptero-servers
description: How to work on BloxBlast's Minecraft servers through the ptero MCP tools (Pterodactyl panel). Use it whenever a task touches a game server - building and deploying or updating a plugin, installing a release jar, changing plugin or server configs, starting/stopping/restarting, reading console output or logs, diagnosing crashes or startup errors, MySQL databases or startup variables.
---

# Pterodactyl game servers (ptero MCP)

The `ptero_*` tools manage BloxBlast's Minecraft servers on the Pterodactyl panel. This skill is the procedure for using them safely. **The deploy runbook below is mandatory** when you put a plugin you built (or any new jar) onto a server. Follow every step in order and check each one's success condition before going on.

Supporting files (read them when the task needs them):
- `reference/tools.md`: every tool, with its parameters, defaults and required access.
- `reference/troubleshooting.md`: the diagnose flow, common startup failures and their fixes, and what to do when a stop or start times out.

## 1. Ground rules

- **Only touch servers the user's request is about.** Building a plugin in a repo is not permission to deploy it. Deploy only when the user asked for a deploy, an update or a test on that server. Never use the servers as general compute, storage or a test bed.
- **Access levels.** `ptero_list_servers` shows each server as `read-only` (inspect only) or `full` (you may change it). Every write tool (power, upload, edit, rename, delete, databases, startup variables, console commands) needs `full`. If the server is read-only, stop and tell the user. Don't look for workarounds.
- **Ask first** (skip only if the user asked for exactly that action):
  - deleting files or folders (`ptero_delete`) or a database (`ptero_delete_database`),
  - killing a server (`ptero_power signal=kill`; always try `stop` first),
  - stopping or restarting a server **other players** may be on. If the user asked for a deploy, a stop is part of it. If players other than the user are online, say who and ask before you stop.
- **`confirm: true`** tells the tool the user agreed. Never set it on your own judgment.
- **The panel's rate limit is shared by every environment.** Don't poll in loops. `ptero_power` and `ptero_wait_for` wait for you. Don't call `ptero_server_status` repeatedly to "watch" something.
- **Console commands run with operator rights.** Don't op players, change the whitelist, ban or kick, or run destructive commands unless asked. Never stop or restart through the console (`stop`, `restart`). Use `ptero_power`.
- **Secrets.** Keep database passwords, JDBC URLs and tokens out of repositories, commits, issues, PRs and chat, beyond what the user needs.
- **Report the truth.** Say a server is up only when a tool result taken after your last action shows `running` and the ready line. If something needed a retry or looked odd, say so.

## 2. Deploying or updating a plugin you build (the runbook)

The required order is **build → (find the live jar) → stop → back up and upload → start → verify → report**. Never upload a jar into `/plugins` while the server is running, and never skip the checks.

Keep a short log as you go (commit, jar name, size, sha256, backup path, timings). You need it for the report.

### Step 0: Preflight

1. Pin down **which server** (`ptero_list_servers`; use its exact name or short id afterwards) and **which code**: the repo, the branch or commit, and any PR the user named. If either is ambiguous, ask.
2. The server must show **`full`** access. If it doesn't, stop and tell the user.
3. `ptero_server_status server=<S>`: note the state, uptime, memory and disk. If the disk is nearly full, say so before uploading.
4. If the server is running, check who's on: `ptero_send_command server=<S> command="list"`. If anyone other than the user is online and the user didn't say that's fine, ask before stopping.

### Step 1: Build

1. **Start from a clean tree at the right commit.** Run `git status` (no stray changes) and `git fetch`. Check out the branch or commit the user wants. Record `git rev-parse --short HEAD`. If you have local changes that should ship, commit them first so the build matches a commit.
2. **Find the build system and the Java version it needs:**
   - Gradle (`gradlew`, `build.gradle(.kts)`): look for `java { toolchain { languageVersion = JavaLanguageVersion.of(NN) } }`, `options.release`, or `sourceCompatibility`.
   - Maven (`pom.xml`): look for `maven.compiler.release`, `maven.compiler.source` or the compiler plugin's `<release>`.
   - Also check `.java-version`, `.tool-versions` and `mise.toml`, and the CI workflow for the exact build command.
   - The server's Java must be at least the plugin's target. `ptero_get_startup` / `ptero_server_status` show the Docker image (e.g. `java_21`). A plugin built for 25 won't load on a Java 21 image (`UnsupportedClassVersionError`).
3. **Supply that JDK.** The JDKs are installed through mise, so don't install new ones.
   - Run the build with the right JDK: `mise exec java@25 -- ./gradlew build` or `mise exec java@21 -- mvn -B package`.
   - If a Gradle toolchain can't find the JDK ("No matching toolchains found"), point Gradle at mise's copy: `./gradlew build -Porg.gradle.java.installations.paths="$(mise where java@25)"`. If that version isn't installed, mise installs it on first use.
4. **Build with the tests**, the way the project does: usually `./gradlew build` (or the `shadowJar` / `reobfJar` task the README or CI uses) or `mvn -B package`. If the tests fail, stop and report. Never deploy a build whose tests fail unless the user explicitly says to.
5. **Pick the right artifact.** It's in `build/libs/` (Gradle) or `target/` (Maven). If there are several:
   - prefer the shaded/fat jar (`*-all.jar`, shadow output, or the one the CI publishes),
   - never `*-sources.jar`, `*-javadoc.jar`, `*-plain.jar` or `original-*.jar`,
   - for Paperweight projects, use the reobfuscated or `-dev`-free jar the README names.
6. **Check what's inside the jar:**
   ```bash
   unzip -p build/libs/MyPlugin.jar plugin.yml || unzip -p build/libs/MyPlugin.jar paper-plugin.yml
   ```
   Check `name` (this is how you find the live jar), `version`, `main`, `api-version` and any `depend`. Then record the size and hash:
   ```bash
   stat -c %s build/libs/MyPlugin.jar; sha256sum build/libs/MyPlugin.jar
   ```

### Step 2: Find the jar that's live now

1. `ptero_list_files server=<S> path=/plugins pattern="*.jar"`.
2. Find the jar for this plugin. File names can differ from the plugin name (`KnockbackFFA-1.0.0-SNAPSHOT-all.jar` vs `KnockbackFFA.jar`). If you aren't sure which jar it is, `ptero_download_file` it and check its `plugin.yml` `name`.
3. **Exactly one jar may provide a plugin name.** If you find two (old versions, a `* copy.jar`), note them; the server would log "Ambiguous plugin name". Deal with them in step 4, and tell the user.
4. Note the live jar's **exact file name** and size. You'll upload the new jar under the same name unless the user wants otherwise.
5. If no jar exists yet, this is a first install. Check that its `depend` plugins are present, and skip the backup.

### Step 3: Stop the server

Why stop first: replacing a jar under a running JVM breaks class loading (`NoClassDefFoundError`, `zip file closed`), and plugins save their data when they're disabled at shutdown. Don't use `/reload`, PlugMan or hot swapping.

1. `ptero_power server=<S> signal=stop` (wait is on by default; raise `timeout_sec` up to 300 for big worlds).
2. **Success check:** the result reads `<S>: stop done in Ns; state offline.` and is not an error. If it also says "The panel still reports …", run `ptero_server_status` and continue only once it shows `offline`.
3. If the result timed out or the state isn't offline:
   - read the console lines in the result, then run `ptero_diagnose`,
   - it may just be a slow save. `ptero_wait_for server=<S> state=offline timeout_sec=120` once,
   - if it's still stuck, **ask the user** before `signal=kill`. Never kill by default.
4. Don't touch `/plugins` until the server is confirmed offline.

### Step 4: Back up the old jar, then upload the new one

1. **Move the old jar out of `/plugins`.** Never leave a backup copy inside `/plugins`. Paper loads every `.jar` there, and a `ptero_copy` creates "Name copy.jar", which loads as a duplicate plugin.
   ```
   ptero_mkdir  server=<S> path=/t3m-backups/<UTC timestamp, e.g. 20261111-2014>
   ptero_rename server=<S> moves=[{ from: "/plugins/MyPlugin.jar", to: "/t3m-backups/20261111-2014/MyPlugin.jar" }]
   ```
   Check with `ptero_list_files path=/t3m-backups/20261111-2014` that the jar arrived. A move isn't a delete, so it needs no confirmation. Move any duplicate jars you found the same way and mention them in the report.
2. **Upload:**
   ```
   ptero_upload_file server=<S> local_path=build/libs/MyPlugin-all.jar directory=/plugins name=MyPlugin.jar
   ```
   It returns a one-time `curl` command. **Run it right away** in your shell. The link expires, and nothing is uploaded until the curl succeeds. Read the curl output: it must report success. Use `overwrite: true` only if you deliberately kept the old file in place.
3. **Success check:** `ptero_list_files server=<S> path=/plugins pattern="*.jar"` shows the jar with exactly the size you recorded (the listing rounds, so if in doubt download it and compare the sha256), and **exactly one** jar for this plugin.
4. Upload config files only if the user asked to. Plugins usually create their own on first start. Never overwrite a plugin's existing `config.yml` or data folder unless asked.

### Step 5: Start the server

1. `ptero_power server=<S> signal=start` (raise `timeout_sec` for servers that take longer than about 2 minutes to boot, up to 300).
2. **Success check:** the result reads `<S>: start done in Ns; state running and the console matched /…/` and is not an error.
3. **Read the result; don't assume.**
   - `… is already running …, so no start was sent`: **nothing was started.** This can happen if someone else started it, or if the state was stale. Run `ptero_server_status`. If it's `running` with a fresh uptime, verify (step 6) and say in the report that you didn't start it yourself. If it's `stopping` or `offline`, run `ptero_wait_for state=offline` once, then start again.
   - Timed out, or `isError`: the server may still be booting, or it may have crashed. Read the console lines in the result, then `ptero_diagnose`. If it's still `starting`, run `ptero_wait_for server=<S> state=running console_regex="Done \\(" timeout_sec=180` once.
   - It went `offline` again: it crashed during startup. Go to troubleshooting, and consider the rollback.

### Step 6: Verify it's properly online

All of these, after the start:
1. **State and ready line:** `running`, and `Done (Xs)! For help, type "help"` (or the configured ready line) in the start result or in `ptero_console_logs server=<S> filter="Done \\("`.
2. **The plugin enabled at the version you built:** `ptero_console_logs server=<S> filter="<PluginName>"` should show `[<PluginName>] Enabling <PluginName> v<version>`, and no `Disabling` right after it. If the console has scrolled past it (it only keeps about 150 lines), use `ptero_read_file server=<S> path=/logs/latest.log grep="<PluginName>"`.
3. **No errors from this boot:** `ptero_read_file server=<S> path=/logs/latest.log grep="ERROR|Exception|Caused by|<PluginName>" context=3`. `latest.log` starts at this boot. Pay attention to anything that mentions your plugin, its dependencies, the database or `Could not load`.
4. **It's loaded:** `ptero_send_command server=<S> command="version <PluginName>"` (or `plugins`, where it should be green, not red).
5. **Its integrations:** if the plugin uses MySQL, Redis or another plugin's API, look for its "connected" lines and the absence of connection errors.
6. If anything fails, decide with the user: fix forward, or roll back (below).

### Step 7: Report

Tell the user, briefly and accurately:
- **Server** and the final state (`running`, Done in Xs).
- **Build:** repo and commit (short SHA plus subject), the build command (including any Java or toolchain workaround), and whether the tests passed.
- **Jar:** file name on the server, size, sha256 (short), and the version shown in the enable line.
- **Backup:** the path of the old jar (e.g. `/t3m-backups/20261111-2014/MyPlugin.jar`), and any duplicates you moved.
- **What happened:** the stop (clean save? who was disconnected?), the start time, and **any retries or anomalies, with the cause if known**.
- **Warnings or errors** you saw, even if they're unrelated to your plugin.

Don't paste credentials. Don't call the deploy successful if step 6 didn't pass.

### Rollback

1. `ptero_power signal=stop`, and check it's offline.
2. Move the new jar out (`ptero_mkdir` `/t3m-backups/<timestamp>-failed`, then `ptero_rename` into it), then move the backup back to its original name in `/plugins`, and check that `/plugins` has exactly one jar for the plugin.
3. `ptero_power signal=start`, then verify as in step 6, then report.
Don't delete the failed jar or the backups unless the user asks. Deleting needs their confirmation.

## 3. Other common tasks

### Installing or updating a plugin from an official release

Use the same runbook, but replace step 1 with getting the jar from the project's **official** source (GitHub releases, Modrinth, Hangar, SpigotMC):
- Prefer downloading it into your environment first (`curl -fL -o MyPlugin.jar <url>`), so you can check `plugin.yml` and the size, then upload in step 4.
- Or `ptero_pull_url server=<S> url=<direct download url> directory=/plugins filename=<name>.jar`, but **only while the server is offline** (after step 3), and then check the size in the listing.
- Check the release supports the server's Minecraft version (`ptero_get_startup` shows the version and jar variables) and Java version.

### Changing a plugin's or the server's config

1. Read the file first (`ptero_read_file`). For a big change, make a backup outside the plugin's folder by moving or copying it. `ptero_copy` is fine for **config files**, because `config copy.yml` isn't loaded. It isn't fine for jars.
2. Edit with `ptero_edit_file` (an exact `old_string`; YAML uses spaces, never tabs). Use `ptero_write_file` only for new files, or `overwrite: true` for a full rewrite the user wants.
3. Apply it: use the plugin's own reload command if it has one (`ptero_send_command`, e.g. `lp reload`, `essentials reload`). Otherwise restart (`ptero_power signal=restart`), following the same ask-first rule for players. **Never** the global `/reload`.
4. Check the console or log for config errors after the reload or restart.
5. `server.properties`, `bukkit.yml`, `spigot.yml` and `config/paper-*.yml` take effect only after a restart.

### A plugin that needs MySQL

1. Check `ptero_list_databases server=<S>` first. Reuse that plugin's database if one exists.
2. Otherwise `ptero_create_database server=<S> name=<plugin>`. Only for **this server's** plugins, never for other projects, apps or tests.
3. Put the returned host, port, database, user and password (or `jdbcUrl`) into the plugin's config with `ptero_edit_file`. Never into a repository or a chat message beyond what the user needs.
4. Restart, and check the plugin's connection lines.

### Startup settings (jar, Minecraft version, flags)

`ptero_get_startup` shows the variables and which are editable. `ptero_set_startup_variable` changes one, and it applies on the next restart. Tell the user what you changed, and verify the boot.

### Diagnosing a problem

Start with `ptero_diagnose`, then follow `reference/troubleshooting.md`. Explain the cause and the proposed fix to the user **before** changing anything on their behalf.

## 4. Reading tool results, and the traps that catch agents

- **"already running / already offline … no X was sent" is not success.** Nothing happened. Check `ptero_server_status` and act on the real state.
- **A result marked as an error, or one that says "timed out", is a failure** until you've proven otherwise with a later tool result.
- **`ptero_power` already waits.** It waits for its own start, stop or restart (up to `timeout_sec`) and returns the last console lines. Don't follow it with `ptero_wait_for` unless it timed out or someone else changed the state.
- **A start while the server is still stopping** waits for it to go offline, then starts. A start you send while it's `running` does nothing. So **finish the stop (step 3's check) before you upload or start.**
- **An offline server has no live console.** `ptero_console_logs` and `ptero_send_command` don't work. Read `/logs/latest.log` (and rotated `/logs/*.log.gz`) with `ptero_read_file`.
- **The console keeps only about 150 lines.** Anything older is in `/logs/latest.log`.
- **Reads are capped at 100 KB per call.** Use `grep`, `tail`, `offset` and `limit`, or `ptero_download_file` for big or binary files.
- **Uploads go up to 100 MB. `ptero_write_file` goes up to 1 MB of text**, so jars go through `ptero_upload_file`, never `ptero_write_file`.
- **World folders and the server root can't be moved or deleted** through the tools. Tell the user to do it in the panel.
- **Paper's `plugins/update/` folder** (jars placed there replace the matching jar on the next start) exists. Don't use it as the default; the runbook above is explicit and verifiable.
- **Several servers in a network** (proxy plus backends): deploy to the server the user named. A proxy (Velocity/BungeeCord) plugin goes on the proxy, not on the backends.
