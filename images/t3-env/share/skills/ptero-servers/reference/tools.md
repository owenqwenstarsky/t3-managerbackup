# ptero tool reference

`server` is always the name, short id or uuid from `ptero_list_servers`. Paths start at the server's root (`/plugins/X/config.yml`). Access: **R** works on read-only and full servers; **F** needs full access.

## Inspect

| Tool | Access | What it does | Key parameters (defaults) |
|---|---|---|---|
| `ptero_list_servers` | R | Servers you may use, your access, their state. Start here. | `with_status` (true) |
| `ptero_server_status` | R | State, uptime, CPU/memory/disk vs limits, address, Docker image, startup command, access. | `server` |
| `ptero_diagnose` | R | One-call triage: status and pressure, recent console, crash reports, JVM crash logs, errors at the end of `logs/latest.log`, what to read next. | `console_lines` (50, max 150) |
| `ptero_console_logs` | R | Recent live console lines (the node keeps about 150). Not available while offline. | `lines` (100, max 150), `filter` (regex, case-insensitive) |
| `ptero_wait_for` | R | Waits for a state and/or a new console line. Only needed after someone else's power action, or after a `ptero_power` that timed out. | `state` (running/offline/starting/stopping), `console_regex`, `timeout_sec` (60, max 300) |
| `ptero_list_files` | R | Folder listing, folders first, with size and age (up to 500). | `path` ("/"), `pattern` (glob, e.g. `*.jar`) |
| `ptero_read_file` | R | Text with line numbers; `.gz` works; binary files are refused; 100 KB cap. | `path`, `offset`, `limit` (2000; 200 with grep), `tail`, `grep`, `context` (0-10) |
| `ptero_download_file` | R | One-time `curl` command that saves a server file locally. Run it right away. | `path`, `local_path` (./name) |
| `ptero_list_databases` | R | The server's MySQL databases; `show_credentials` (F only) adds the password and mysql:// / jdbc: URLs. | `show_credentials` (false) |
| `ptero_get_startup` | R | Startup command, Docker image choices, startup variables and which are editable. | `server` |
| `ptero_activity` | R | Panel activity log: who did what recently (power, edits, commands). Useful to check whether an action really happened. | `limit` (25, max 100) |

## Change (full access)

| Tool | What it does | Key parameters (defaults) | Notes |
|---|---|---|---|
| `ptero_power` | start / stop / restart / kill, and by default waits for the result. | `signal`, `wait` (true), `until_regex` (the server's ready line), `timeout_sec` (120, 5-300), `confirm` | A start while stopping waits for offline first. "already … no X was sent" = nothing happened. kill needs `confirm: true` (ask the user). Ask before stopping with players on. |
| `ptero_send_command` | Runs one console command as an operator; returns the output that follows. | `command` (no slash), `wait_seconds` (3, max 60), `until_regex` | Refuses `stop`/`restart` (use `ptero_power`). The server must be running. |
| `ptero_edit_file` | Exact string replacement in a text file. | `path`, `old_string`, `new_string`, `replace_all` (false) | Read first. YAML uses spaces. Refuses if the file changed meanwhile. |
| `ptero_write_file` | Creates a text file (up to 1 MB), with its folders. | `path`, `content`, `overwrite` (false) | For new files; use edit for changes. Not for jars. |
| `ptero_upload_file` | One-time `curl` command that uploads a local file (up to 100 MB). | `local_path`, `directory` ("/"), `name`, `overwrite` (false) | Run the curl right away and check its output. |
| `ptero_pull_url` | The node downloads an http(s) URL into a folder. | `url`, `directory` ("/plugins"), `filename` | Official sources only; do it while the server is offline if it's a plugin. |
| `ptero_mkdir` | Creates a folder (and its parents). | `path` | |
| `ptero_rename` | Moves or renames, full paths, up to 50 at a time. | `moves: [{from, to}]` | Use it to move old jars out of `/plugins` into `/t3m-backups/<ts>/`. Worlds and the root can't be moved. |
| `ptero_copy` | Duplicates a file next to itself ("name copy.ext"). | `path` | Fine for configs. **Never for jars in /plugins** (the copy loads as a duplicate). |
| `ptero_compress` | Creates a .tar.gz of files/folders sharing a folder. | `paths` | The archive lands in that folder. |
| `ptero_decompress` | Extracts an archive into its folder, overwriting files with the same names. | `path` | |
| `ptero_delete` | Permanently deletes up to 50 paths. | `paths`, `confirm` | Ask the user first, naming the paths. Worlds and the root are refused. |
| `ptero_create_database` | Creates a MySQL database for one of this server's plugins. | `name` (the panel adds `s<id>_`), `remote` ("%") | Only for this server's plugins. Keep the credentials private. |
| `ptero_delete_database` | Permanently deletes a database and its data. | `database`, `confirm` | Ask first. |
| `ptero_set_startup_variable` | Changes an editable startup variable. | `key` (e.g. `SERVER_JARFILE`), `value` | Applies on the next restart. |

## Result phrases to recognise

| You see | It means | Do |
|---|---|---|
| `stop done in Ns; state offline.` | Stopped cleanly, and the panel agrees. | Continue. |
| `… The panel still reports running …` | The node is offline, but the panel's state lags. | `ptero_server_status` until it agrees before the next power action. |
| `start done in Ns; state running and the console matched /…/` | Started, and the ready line was printed. | Verify the plugin (runbook step 6). |
| `is already running …, so no start was sent` | Nothing was started. | Check the status; don't report a start you didn't do. |
| `was still stopping after Ns, so no start was sent` (error) | The stop never finished. | `ptero_diagnose`; ask before a kill. |
| `… sent, but after Ns the state is …` (error) | Timed out. | Read the console lines, then `ptero_diagnose`, then `ptero_wait_for` once if it's still booting. |
