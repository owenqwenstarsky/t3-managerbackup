# Troubleshooting game servers

## Diagnose flow

1. `ptero_diagnose server=<S>`: state, memory and disk pressure, recent console, crash reports, JVM `hs_err` logs, the errors and warnings at the end of `logs/latest.log`, and suggestions for what to read next.
2. Read around the errors: `ptero_read_file path=/logs/latest.log grep="ERROR|Exception|Caused by" context=5`, or page with `offset`/`limit` around a line number. `tail=200` shows the end. Rotated logs (`/logs/2026-11-10-1.log.gz`) work too.
3. Look at the configs of the plugins named in the errors (`/plugins/<Plugin>/config.yml`), and at `server.properties`, `bukkit.yml`, `spigot.yml`, `config/paper-global.yml` and `config/paper-world-defaults.yml`.
4. `ptero_activity` shows recent power actions, edits and commands, with who did them. Use it when a state is surprising ("did my start actually happen?").
5. Explain the cause and the fix to the user before changing anything on their behalf.

## Common startup failures

| Symptom in the log | Cause | Fix |
|---|---|---|
| `UnsupportedClassVersionError … class file version 69.0` (69 = Java 25, 65 = 21, 61 = 17) | The plugin targets a newer Java than the server runs. | Build for the server's Java (`options.release` / toolchain), or ask the user to change the server's Docker image (`ptero_get_startup` shows the choices). |
| `Could not load 'plugins/X.jar' … Unknown dependency Y` / `missing dependency` | A plugin in `depend:` isn't installed or failed to load. | Install the dependency, or fix why it failed (look further up the log). |
| `Ambiguous plugin name 'X' for files 'plugins/X.jar' and 'plugins/X copy.jar'` | Two jars provide the same plugin. | Stop, move the extra jar out of `/plugins`, start. |
| `Invalid plugin.yml` / `main class … not found` / `ClassNotFoundException` for the main class | The wrong artifact (sources, plain or unshaded jar), or a bad `plugin.yml`. | Check `unzip -l` and `unzip -p … plugin.yml` locally; upload the shaded jar. |
| `NoClassDefFoundError` for a library | The library wasn't shaded, or `libraries:` couldn't download it. | Shade it, or check internet access on the node and the `libraries:` entry. |
| `zip file closed` / `NoClassDefFoundError` right after a jar change at runtime | The jar was replaced while the server was running. | Always stop before uploading (runbook step 3). Restart now. |
| `Communications link failure` / `Access denied for user` / `Unknown database` | Wrong DB host, port, credentials or name in the plugin config, or the database is missing. | `ptero_list_databases show_credentials=true`; correct the config with `ptero_edit_file`. |
| `**** FAILED TO BIND TO PORT!` / `Address already in use` | The port is taken, often by an old process that's still running, or a wrong `server-port`. | Check `server.properties` against the allocation in `ptero_server_status`. If it's an old process, the user may need to act in the panel. |
| `OutOfMemoryError` / the container is killed with memory at its limit | Not enough RAM for the heap, or a leak. | Report the memory numbers from `ptero_diagnose`; ask the user before changing the memory flags in startup variables. |
| `Failed to load level` / a corrupted region | World corruption. | Don't touch world files; tell the user (worlds can't be moved or deleted through the tools). |
| `This server is running an outdated version` / API mismatch errors | The plugin isn't built for this Minecraft version. | Check `api-version` and the server version (`ptero_get_startup`); rebuild against the right API. |
| The server reaches `Done` but the plugin is red in `plugins` | It threw during `onEnable` and was disabled. | `grep="<Plugin>" context=10` on `latest.log` for the stack trace. |

## When a stop doesn't finish

1. The result timed out, or still says `stopping`. Read the last console lines; a long save of big worlds is normal.
2. `ptero_wait_for server=<S> state=offline timeout_sec=180` once.
3. Still stuck: `ptero_diagnose` (look for a plugin blocking shutdown, e.g. waiting on a DB). **Ask the user** before `ptero_power signal=kill confirm=true`, and warn that a kill skips saving.

## When a start doesn't finish

1. The result timed out but the state is `starting`: big servers can take minutes. `ptero_wait_for server=<S> state=running console_regex="Done \\(" timeout_sec=300` once.
2. The state is `offline` after a start: it crashed during boot. The live console is gone, so read `/logs/latest.log` (`tail=200`, then `grep="ERROR|Exception|Caused by" context=5`) and `ptero_diagnose` for crash reports.
3. `… is already running …, so no start was sent`, but you expected it to be stopped: check `ptero_server_status` and `ptero_activity`. Someone else may have started it, or the stop never completed. Never report it as your start.
4. If the cause is the new jar, roll back (see SKILL.md) and report.
