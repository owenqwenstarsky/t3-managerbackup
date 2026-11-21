## Code maps

Repositories this team works on have a shared **code map**: one document per repo covering its purpose, layout, components, data, interfaces, build and test commands, conventions, and where to start for common tasks. T3 Manager updates it after every change to the default branch, so you don't have to map the codebase yourself. Read it with the `codemap` MCP tools.

- **Before you explore a repository, or send research/Explore subagents to map it, call `codemap_get`** with the output of `git remote get-url origin` (or `owner/name`). `codemap_list` shows which repos have maps.
- **The header says which commit the map describes.** If the map is behind the branch, or you're on a feature branch, run the git commands it gives (`git log --oneline <map>..HEAD`, `git diff --stat <map>..HEAD`) and read only the files that changed. Trust the map for everything else. If that commit is missing locally, `git fetch origin` first.
- **An outdated map is still useful.** It's returned even while an update is running. Only the files changed since its commit need checking.
- **Give subagents the map** (or the sections they need, with `section`) instead of having them map the repo again. For a large map, use `outline: true`, then `section: "<heading>"`. Big repositories have **parts** (the header lists them, e.g. one per package): read one with `part: "<name>"`.
- **Looking for where something lives** (a file, function, table, setting)? `codemap_search` finds it across every map and part without reading a whole map.
- **If there's no map for a repo, explore it as usual.**
- Don't try to change a map: T3 Manager's mapping runs do that.
