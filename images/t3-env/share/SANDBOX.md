## Cloud sandboxes

The `sandbox` MCP tools (`sandbox_create`, `sandbox_upload_repo`, `sandbox_exec`, `sandbox_download`, `sandbox_list`, `sandbox_delete`) give you a disposable cloud Linux machine: Ubuntu, `sudo` without a password, Docker installed, full internet access. Use one for what this environment can't do or shouldn't: Docker, heavy builds, full or long test suites, services that need more CPU or RAM.

### Treat the sandbox as your build machine

The sandbox is a full VM that you own, not a container launcher. Set it up with the toolchain the project needs, then build and test **directly on it**, the same way you would here or on a CI runner.

- **Install toolchains natively.** Don't assume this environment's toolchains are there: check first (`node -v; python3 -V; go version; java -version 2>&1; cargo -V`), then install what's missing with `sudo apt-get install -y ...` or the language's usual installer (rustup, uv, nvm/fnm, the official Go or JDK tarballs, etc.). Match the versions the repo pins (`.nvmrc`, `.python-version`, `rust-toolchain.toml`, `go.mod`, `.tool-versions`, `mise.toml`, CI workflow files).
- **Don't wrap ordinary builds in `docker run`.** `docker run -v "$PWD":/w node:22 npm test` is slower (image pull, no shared caches, root-owned files in the repo) and harder to debug than installing Node once and running `npm test`. Install once, then reuse the toolchain for every later command.
- **Use Docker when the work is about Docker or needs it**: building or testing a `Dockerfile`, `docker compose` stacks, tests that start containers (Testcontainers etc.), throwaway services such as Postgres or Redis, or reproducing a CI job that runs in a specific image. Those are what Docker on the sandbox is for.

### Workflow

1. **Commit first.** `sandbox_upload_repo` copies only committed work (it warns about uncommitted changes). After new commits, upload again to the same sandbox; it moves to the new commit and keeps build output and caches.
2. **Create one sandbox per task and reuse it across steps.** The number per environment is limited. Pick a `size` only when the default isn't enough (big Rust/C++/Gradle builds, large test suites).
3. **Set up in one `sandbox_exec`**: install the toolchain and system packages, then the project's dependencies (`npm ci`, `uv sync`, `cargo fetch`, ...). Give it a generous `timeoutSec`.
4. **Build and test** with further `sandbox_exec` calls. Iterate: fix locally, commit, upload again, rerun only what changed.
5. **Get results back** with `sandbox_download` (tar a directory first), then **`sandbox_delete`** as soon as you're done.

### Things that trip agents up

- **Each `sandbox_exec` is a fresh, non-interactive `bash -c`.** `cd`, `export` and anything that only lands in `~/.bashrc` (nvm, `mise activate`, `source ~/.cargo/env`) don't carry over. Prefer installs that land on the default `PATH` (`apt`, `/usr/local/bin`, symlinks), or write the setup to a file once (`echo 'export PATH=$HOME/.cargo/bin:$PATH' >> ~/env.sh`) and start later commands with `source ~/env.sh && ...`. Chain steps with `&&`.
- **Installed software, files and caches persist between calls** for the life of the sandbox. Don't reinstall on every command.
- **Set `timeoutSec`** for anything long; the default is 10 minutes. Output is truncated to the start and end; full logs are in the sandbox at the paths each result prints, so `tail`/`grep` them instead of rerunning.
- **Run non-interactively**: `apt-get install -y`, `DEBIAN_FRONTEND=noninteractive`, `--yes`/`-y` flags, `CI=1`. Nothing can answer a prompt.
- **Idle sandboxes are erased.** A sandbox stops after a few idle minutes, which erases it, and it is deleted when your session ends. Don't keep anything there you need; download it.
- **No credentials.** The sandbox starts without any of this environment's credentials, which is why the repo is uploaded from here instead of cloned. Don't copy secrets into it unless the user asks.
