# Daytona sandboxes

Agents in an environment can borrow a disposable cloud Linux machine from
[Daytona](https://www.daytona.io) for work the environment can't or shouldn't
do: Docker, heavy builds, full test suites. The tools come from a stdio MCP
server baked into the environment image (`images/t3-env/daytona-mcp`). How it
fits together is in [architecture.md](architecture.md#daytona-sandboxes-appsdashboardserverdaytonats-imagest3-envdaytona-mcp).

## Set up

1. In the Daytona dashboard, create an API key with **sandbox write and
   delete** permissions. Use a separate organisation with a spending limit:
   anyone with an environment can read the key.
2. In T3 Manager, go to **Settings → Daytona sandboxes**. Paste the key, turn
   on **Enable for all environments** and **Save**. **Test connection** checks
   the key and its permissions.
3. Running environments get the tools right away. Agent sessions started
   before the save need a restart to see them. Stopped environments pick it up
   on their next start.

The save reports environments on an image without the server. Rebuild the
image (`docker compose build t3-env-image`) and **Update** them.

| Setting | Default | Meaning |
| --- | --- | --- |
| Sandboxes per environment | 3 | At most this many at once, across all agent sessions in the environment |
| Idle timeout | 15 min | Daytona stops an idle sandbox, then deletes it at once. A command that is running counts as activity |
| Longest command | 30 min | Upper limit for one `sandbox_exec` call (agents pick a shorter `timeoutSec`; default 10 min) |
| Default snapshot | Daytona's | Snapshot new sandboxes start from. Agents can still ask for another, or a Docker image |
| Region / API URL | Organisation default / Daytona cloud | For EU/US placement or a self-hosted Daytona |

## Tools

| Tool | What it does |
| --- | --- |
| `sandbox_create` | New sandbox, from a snapshot or a public Docker image (`image: "node:22"`, optional cpu/memory/disk). Refused at the cap |
| `sandbox_list` | This environment's sandboxes: state, age, whether this session made them |
| `sandbox_upload_repo` | `git bundle` of a committed ref (default `HEAD`, with history), or `git archive` with `history: false`. Unpacked to `~/repo`; uploading again moves it to the new commit and keeps build caches. Warns about uncommitted changes, which aren't included |
| `sandbox_exec` | Runs a bash command (default cwd: the uploaded repo) and waits. Returns the exit code and the start and end of stdout and stderr (16 KB each); full logs stay in `/tmp/t3m-logs/` in the sandbox. At the timeout the whole process tree is killed |
| `sandbox_download` | Copies one file (up to 1 GB) into the environment, e.g. a test report |
| `sandbox_delete` | Deletes a sandbox |

The agents also get a short usage note in `~/.claude/CLAUDE.md` and
`~/.codex/AGENTS.md`: commit first, reuse one sandbox per task, delete it when
done.

## Cleanup

Nothing should outlive the work:

1. Agents are told to call `sandbox_delete`.
2. When an agent session ends, its server deletes every sandbox it created.
3. If that doesn't happen (the process was killed), the sandbox stops after
   the idle timeout and Daytona deletes it as soon as it stops.

A sandbox that is still running when a session ends is therefore gone within
about one idle timeout at most. Turning Daytona off or removing the key
removes the tools, and the sandboxes that are left delete themselves the same
way.

## Network

On Daytona's lower tiers, sandboxes can only reach an allow-list of services:
package registries (npm, PyPI, Maven, crates, Go proxy), GitHub, GitLab,
Bitbucket, Docker registries and AI providers. A private Gitea usually isn't
reachable, which is why the code is uploaded from the environment rather than
cloned. If a build needs another host, a higher Daytona tier lifts the
restriction.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| No `sandbox_*` tools | Daytona must be on with a key. Restart the agent session. In a T3 terminal, `claude mcp list` should show `daytona … Connected` and `codex mcp list` should show it enabled. If `/opt/t3m/daytona-mcp/server.mjs` is missing, the image is older: rebuild and **Update** |
| "Daytona isn't set up for this environment" | Turned off, no key, or the environment hasn't received the settings yet: **Settings → Daytona → Apply to environments** |
| "Can't read /etc/t3m-daytona/config.json (permission denied)" | **Settings → Daytona → Apply to environments** fixes the ownership in running environments |
| "Daytona rejected the API key" | The key was revoked or mistyped. **Test connection** after pasting a new one |
| "The key … lacks delete:sandboxes" | Create a key with sandbox write **and** delete permissions |
| "limit is N" | The environment has N sandboxes. `sandbox_list`, then delete the ones no longer needed (or raise the limit) |
| "Sandbox … is stopped" | It hit the idle timeout and is being deleted. Create a new one |
| `git is not installed in this sandbox` | Upload with `history: false`, or use an image that has git |

## Development

```bash
cd images/t3-env/daytona-mcp
npm ci
npm test         # unit tests; the fake client runs the "remote" scripts in a local shell
npm run build    # dist/server.mjs, the file the image ships
DAYTONA_API_KEY=… npm run test:live   # contract test against the real API (creates and deletes one sandbox)
```

The image build runs `npm ci`, the typecheck, the tests and the build in its
own stage. `vite` and `rolldown` are pinned through `overrides` in
`package.json`: newer rolldown builds crash with "Illegal instruction" on CPUs
without AVX2, which would break the image build on such hosts.
