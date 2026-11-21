# Cloud sandboxes

Agents in an environment can borrow a disposable cloud Linux machine from
[boat.dev](https://boat.dev) for work the environment can't or shouldn't do:
Docker, heavy builds, full test suites. The tools come from a stdio MCP server
baked into the environment image (`images/t3-env/sandbox-mcp`). The agents
only see a neutral `sandbox` server and `sandbox_*` tools: nothing they read
names the provider. How it fits together is in
[architecture.md](architecture.md#cloud-sandboxes-appsdashboardserversandboxts-imagest3-envsandbox-mcp).

## Set up

1. In the boat.dev dashboard, create an API key
   with the **`ci` preset**. It can create sandboxes and run commands and file
   transfers in them, and delete only the sandboxes it created. It has no
   account or billing access. Anyone with an environment can read the key, so
   use a separate boat.dev account or organization with a spending limit.
2. In T3 Manager, go to **Settings → Cloud sandboxes**. Paste the key
   (`boat_…`), turn on **Enable for all environments** and **Save**.
   **Test connection** checks that the key works.
3. Running environments get the tools right away. Agent sessions started
   before the save need a restart to see them. Stopped environments pick it up
   on their next start.

The save reports environments on an image without the server. Rebuild the
image (`docker compose build t3-env-image`) and **Update** them.

| Setting | Default | Meaning |
| --- | --- | --- |
| Sandboxes per environment | 3 | At most this many at once, across all agent sessions in the environment |
| Idle timeout | 15 min | A sandbox nobody has used for this long stops, which erases it. A command that is running counts as use |
| Longest command | 30 min | Upper limit for one `sandbox_exec` call (agents pick a shorter `timeoutSec`; default 10 min) |
| Default size | `default` | Size when the agent doesn't pick one: `small` 2 vCPU/4 GB, `default` 4 vCPU/8 GB, `large` 8 vCPU/16 GB, `xlarge` 16 vCPU/32 GB ($100 plan) |
| Largest allowed size | `large` | Agents can't create anything bigger |
| Default saved snapshot | none | A boat.dev saved snapshot new sandboxes start from, e.g. one with your toolchains installed. Agents can name another |
| boat.dev environment | none | Empty: sandboxes get none of the account's secrets, repos or logins (`noEnv`). A name attaches that boat.dev environment and everything in it |
| API URL | boat.dev | Only for a different API endpoint |

Sizes bill per second while the sandbox runs, at boat.dev's rates.

## Tools

| Tool | What it does |
| --- | --- |
| `sandbox_create` | New sandbox: Ubuntu, `sudo`, Docker. Optional `size` (up to the admin's limit) and `fromSnapshot`. Agents are told to install the repo's toolchain directly on the sandbox and build natively, and to keep Docker for work that needs it (Dockerfiles, compose, tests that start containers). Refused at the cap |
| `sandbox_list` | This environment's sandboxes: state, size, age, whether this session made them |
| `sandbox_upload_repo` | `git bundle` of a committed ref (default `HEAD`, with history), or `git archive` with `history: false`. Unpacked to `~/repo`; uploading again moves it to the new commit and keeps build caches. Warns about uncommitted changes, which aren't included |
| `sandbox_exec` | Runs a bash command (default cwd: the uploaded repo) and waits. Returns the exit code and the start and end of stdout and stderr (16 KB each); full logs stay in `/tmp/t3m-logs/` in the sandbox. At the timeout the whole process tree is killed |
| `sandbox_download` | Copies one file (up to 1 GB) into the environment, e.g. a test report |
| `sandbox_delete` | Deletes a sandbox |

The agents also get a usage guide in `~/.claude/CLAUDE.md`,
`~/.codex/AGENTS.md` and `~/.gemini/GEMINI.md` (from `images/t3-env/share/SANDBOX.md`): treat the
sandbox as a build machine and install toolchains natively rather than
wrapping builds in `docker run`, the setup → build → download → delete
workflow, and pitfalls (each `sandbox_exec` is a fresh non-interactive shell,
non-interactive installs, timeouts, idle erasure, no credentials). If most of
your repos need the same heavy toolchain, a **Default saved snapshot** with it
preinstalled saves every agent the setup step.

## Where the key lives

The key is kept by the dashboard and the internal MCP hub, never in an
environment (people have `sudo` there). The agents' `sandbox` server calls the
hub with the environment's own hub token, and the hub enforces the limits
above, the labels that keep environments apart, and the auto-stop time. So
cloud sandboxes need the MCP hub (`MCP_HUB_MANAGEMENT_PASSWORD` in
`deploy/.env`). See [`mcp-hub.md`](mcp-hub.md#sandbox-module).

**Environments** picks who gets them: every environment, or only the ones
switched on in the list (they apply right away). **Live sandboxes** lists every
sandbox agents have right now, in every environment, with a **Stop** button.
What agents did with them (creates, commands, deletes) is under
**Settings → Agent activity**.

## Cleanup

Nothing should outlive the work:

1. Agents are told to call `sandbox_delete`.
2. When an agent session ends, its server deletes every sandbox it created.
3. If that doesn't happen (the process was killed), the sandbox stops at the
   idle timeout. It's created without snapshots, so stopping erases its disk
   and billing ends. The stopped record doesn't count against the cap.
4. Every five minutes the MCP hub deletes stopped records and the live
   sandboxes of environments that may no longer use sandboxes.

Turning cloud sandboxes off or removing the key removes the tools; the hub's
sweep deletes the sandboxes that are left. An admin can stop any of them under
**Live sandboxes**.

## Moving the key into the MCP hub

Earlier versions wrote the key into every environment
(`/etc/t3m-sandbox/config.json`). After upgrading, the dashboard overwrites
that file without the key in every environment and removes it from running
ones. Environments on an older image have no sandboxes until you rebuild the
image and **Update** them; saving the settings lists them as outdated. If the
old key was ever exposed, revoke it at boat.dev and paste a new one.

## Moving from Daytona

This replaced a Daytona integration. On upgrade the dashboard drops the stored
Daytona settings (the key doesn't work with boat.dev) and logs that it did.
The next sync, which also runs when the dashboard starts, deletes
`/etc/t3m-daytona` and removes the old `daytona` MCP registration and agent
notes from every environment. Set up **Settings → Cloud sandboxes** with a
boat.dev key, and rebuild the image so environments get the new server.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| No `sandbox_*` tools | Cloud sandboxes must be on with a key. Restart the agent session. In a T3 terminal, `claude mcp list` should show `sandbox … Connected` and `codex mcp list` should show it enabled. If `/opt/t3m/sandbox-mcp/server.mjs` is missing, the image is older: rebuild and **Update** |
| "Cloud sandboxes aren't set up for this environment" | Turned off, no key, the environment isn't picked (access "Only the environments picked below"), or it hasn't received the settings yet: **Settings → Cloud sandboxes → Apply to environments** |
| "This environment isn't allowed to use the Cloud sandboxes tools" | The hub doesn't list it for sandboxes: pick it, or **Apply to environments** |
| "Couldn't reach the T3 Manager MCP hub" | The `mcp-hub` container is down or not yet attached to the environment's network (the dashboard reattaches it within 30 s): `docker compose ps mcp-hub` |
| "Can't read /etc/t3m-mcp/hub.json (permission denied)" | **Apply to environments** fixes the ownership in running environments |
| Saving reports "image whose sandbox tools predate the MCP hub" | Rebuild the image (`docker compose build t3-env-image`) and **Update** those environments |
| "The sandbox provider rejected the API key" | The key was revoked or mistyped. **Test connection** after pasting a new one |
| "refused the request … (machine_class_plan_required)" | `xlarge` needs the $100 plan. Lower **Largest allowed size** |
| "run out of included time or credit" | Top up the boat.dev wallet or raise the plan |
| "rate or start limit" | The plan's starts per minute/hour/day were used up. Wait, or raise the plan |
| "limit is N" | The environment has N sandboxes. `sandbox_list`, then delete the ones no longer needed (or raise the limit) |
| "Sandbox … is archived, not running" | It hit the idle timeout and was erased. Create a new one |

## Development

```bash
cd images/t3-env/sandbox-mcp
npm ci
npm test         # unit tests: a fake client runs the "remote" scripts in a local shell
npm run build    # dist/server.mjs, the file the image ships

cd ../../../services/mcp-hub
npm ci
npm test               # the sandbox module's rules over HTTP, and the real SDK client against a local mock of the API
npm run test:cross     # the server's Manager against a real hub, end to end
SANDBOX_API_KEY=boat_… npm run test:sandbox-live   # the same against the real API (creates and deletes one small sandbox)
```

The image build runs `npm ci`, the typecheck, the tests and the build in its
own stage. `vite` and `rolldown` are pinned through `overrides` in
`package.json`: newer rolldown builds crash with "Illegal instruction" on CPUs
without AVX2, which would break the image build on such hosts.
