# T3 Code patches

This directory builds T3 Manager's patched T3 Code. Read `PATCHING.md` before changing anything here.

- To change T3 Code: `npm run sync`, edit `.build/t3code/`, `npm run save`, `npm run check`. Never hand-edit `.patch` files.
- To merge upstream: `npm run upgrade -- <ref>`, resolve the reported files in `.build/t3code/`, `npm run save`, `npm run check`.
- Commit only `patches/` and `upstream.json`.
- Desktop app: `npm run build:desktop` (see PATCHING.md → Desktop builds). Keep the identity patches listed there when merging upstream.
- The desktop app updates itself by rebuilding from this repo's `master` (PATCHING.md → Desktop updates); `npm run digest` is what it compares.
