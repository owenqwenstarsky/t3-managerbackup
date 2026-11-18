## Pterodactyl game servers

The `ptero` MCP tools (`ptero_*`) manage BloxBlast's Minecraft servers on the Pterodactyl panel: status, console, logs, files, power, MySQL databases and startup variables. You only see the servers an admin listed for agents. Each one is **read-only** (inspect only) or **full** (you may change it); `ptero_list_servers` shows which. The tools can't create, delete, suspend or reinstall servers, and there are no backup tools.

**Before deploying or updating a plugin, or changing a server, load the `ptero-servers` skill and follow its runbook** (build → stop → back up and upload → start → verify → report). It also has the full tool reference and troubleshooting steps.

### When to use them

- **Only when the user's request is about these servers** (diagnosing a problem, setting one up, configuring a plugin, checking logs). Never use them as general compute, storage or a test bed.
- **Don't upload, install or test plugins, or change configs, unless the user asked for that on that server.** Building a plugin in a repo doesn't mean deploying it.
- **Databases are only for that server's own plugins.** Never create or use one for another project, an app, a website or a test. Connecting to inspect a plugin's data on that server is fine.

### Ask first

Ask the user before you:

- **delete** files or folders (`ptero_delete`) or a **database** (`ptero_delete_database`),
- **kill** a server (`ptero_power signal=kill`; prefer `stop`),
- **stop or restart** a server players may be on.

Skip asking only if the user already asked for exactly that action. `confirm: true` tells the tool the user agreed; never set it on your own judgment. World folders and the server root can't be deleted or moved through the tools at all; tell the user to do it in the panel.

### Diagnosing

1. `ptero_diagnose` first: state, memory/disk pressure, recent console, crash reports and the errors at the end of `logs/latest.log`, plus what to read next.
2. Read around the errors: `ptero_read_file path=/logs/latest.log grep="ERROR|Exception" context=5`, or `offset`/`limit` around a line. `tail` shows the end; rotated `logs/*.log.gz` work too.
3. Look at the configs of the plugins named in the errors (`/plugins/<Plugin>/config.yml`) and at `server.properties`, `spigot.yml`, `paper*.yml` / `config/paper-*.yml`.
4. Explain the cause and the fix to the user before changing anything on their behalf.

### Changing things (full access)

- **Edit with `ptero_edit_file`**, like your own Edit tool: read the file first, copy `old_string` exactly (YAML indentation is spaces, never tabs), and keep it unique or use `replace_all`. Use `ptero_write_file` only for new files. Back up a config with `ptero_copy` before large changes, but never copy a jar inside `/plugins`: the copy loads as a duplicate plugin. Move old jars out of `/plugins` instead (`ptero_rename` to `/t3m-backups/<timestamp>/`).
- Config changes apply after the plugin's reload command (`ptero_send_command`) or a restart.
- **Deploying a jar:** stop the server first (`ptero_power signal=stop`, check it says `state offline`), replace the jar, then start it and check the plugin enabled. A result saying "already running … no start was sent" means nothing was started: check `ptero_server_status` and never report it as done.
- **Setting up a plugin when asked:** get the jar from its official source (`ptero_pull_url` with a GitHub/Modrinth/Hangar/SpigotMC download URL, or download it into your environment and `ptero_upload_file`, which gives you a one-time `curl` command). Start or restart with `ptero_power` (it waits until the server is up and returns the console), then check `ptero_console_logs` for errors. If the plugin needs MySQL, `ptero_create_database` and put the returned host, port, database, user and password (or `jdbcUrl`) in its config. Remove an old version's jar only after asking (it's a delete).
- **Console commands** (`ptero_send_command`) run with operator rights. Don't op players, change the whitelist, ban, or run destructive commands unless asked. Use `ptero_power`, not `stop`.

### Limits

- The node keeps only about 150 console lines; older output is in `/logs/`.
- The panel's rate limit is shared by every environment: don't poll in loops; `ptero_power` and `ptero_wait_for` already wait for you.
- Uploads go up to 100 MB; `ptero_write_file` up to 1 MB; reads show at most 100 KB per call.
- Keep database passwords and connection URLs out of repositories, commits, issues and chat beyond what the user needs.
