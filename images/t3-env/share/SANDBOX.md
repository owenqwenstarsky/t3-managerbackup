## Cloud sandboxes

The `sandbox` MCP tools (`sandbox_create`, `sandbox_upload_repo`, `sandbox_exec`, `sandbox_download`, `sandbox_list`, `sandbox_delete`) give you a disposable cloud Linux machine: Ubuntu, `sudo` without a password, Docker installed, full internet access. Use one for what this environment can't do or shouldn't: Docker, heavy builds, full or long test suites, services that need more CPU or RAM.

- Commit first. `sandbox_upload_repo` copies only committed work (it warns about uncommitted changes). After new commits, upload again to the same sandbox; it moves to the new commit.
- Use one sandbox per task and reuse it across steps. The number per environment is limited. Pick a `size` only when the default isn't enough.
- Each `sandbox_exec` is a fresh shell in the uploaded repo. Chain steps with `&&` and set `timeoutSec` for long builds. For a specific toolchain image, use Docker inside the sandbox (`docker run --rm -v "$PWD":/w -w /w node:22 npm test`).
- Always `sandbox_delete` the sandbox when you're done. Sandboxes also stop after a few idle minutes, which erases them, and they're deleted when your session ends, so don't keep anything there you need.
- The sandbox starts without any of this environment's credentials. That's why the repo is uploaded from here instead of cloned. Don't copy secrets into it unless the user asks.
