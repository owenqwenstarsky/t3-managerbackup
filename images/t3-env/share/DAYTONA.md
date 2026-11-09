## Daytona cloud sandboxes

The `daytona` MCP tools (`sandbox_create`, `sandbox_upload_repo`, `sandbox_exec`, `sandbox_download`, `sandbox_list`, `sandbox_delete`) give you a disposable cloud Linux machine. Use one for what this environment can't do or shouldn't: Docker, heavy builds, full or long test suites, services that need more CPU or RAM.

- Commit first. `sandbox_upload_repo` copies only committed work (it warns about uncommitted changes). After new commits, upload again to the same sandbox; it moves to the new commit.
- Use one sandbox per task and reuse it across steps. The number per environment is limited.
- Each `sandbox_exec` is a fresh shell in the uploaded repo. Chain steps with `&&` and set `timeoutSec` for long builds.
- Always `sandbox_delete` the sandbox when you're done. Sandboxes also stop after a few idle minutes and are then deleted, and they're deleted when your session ends, so don't keep anything there you need.
- The sandbox's outbound network may be limited to public package registries and code hosts (npm, PyPI, GitHub, …). Private git servers usually aren't reachable, which is why the repo is uploaded from here.
