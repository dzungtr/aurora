# Scenes point to assets, and aurora builds Sculta models once

An **Asset** is an artifact holding a 3D model or lighting file. A scene names the assets it uses and loads them when it is shown, so replacing an asset changes every scene that uses it. This is the only case where one artifact depends on another: ADR-0002 still holds for sources, which are always copied into the store. We accept the dependency because one model serves many scenes, and because exporting a model again should update the scenes already open.

- A scene uses assets from its own session only. Image artifacts count, as textures.
- A scene whose asset was deleted shows an error naming it. The delete prompt says how many scenes use an artifact, and channel pruning keeps any artifact that a remaining scene uses.
- A file that aurora cannot reach arrives through a one-time upload link from `push_asset`. The link is random, expires after 10 minutes and is used up by a successful push. Nothing is stored before the file has passed its checks.
- Sculta source is built by aurora when it is pushed, in a process of its own that is killed after 10 seconds. The source and the built `.glb` are both stored, and `read_artifact` returns the source unchanged.

## Considered Options

- **Building Sculta in a worker** — rejected: stopping a worker does not interrupt running WebAssembly. A worker with a 1.5 s limit ran on for 15 s (Bun 1.3.13 on macOS and Linux, 1.5.0 on Linux, 2026-12-26).

- **Copying each asset into the scene** — rejected: a shared model would be stored once per scene, and exporting it again would not update them.
- **A hidden store with reference counts** — rejected: it adds counting and cleanup for files nobody can see.
- **Keeping old asset versions for older scenes** — rejected: no artifact type has versions.
- **Assets from any session** — rejected: deleting one session would break scenes in another.
- **Mounting project folders into the container** — rejected: aurora's API has no authentication, so anyone who can reach it could read those files.
- **Base64 in the tool call** — rejected: the model would have to write out megabytes.
- **Agents uploading Sculta source with a `.glb` they built** — rejected: agents push the source only, and the two files cannot disagree.
- **Building Sculta each time a model is viewed** — rejected: a new Sculta version would change how stored models look.

## Consequences

- A replaced asset can break an older scene, for example when a part the code looks up by name is gone.
- `sculta-3d` is pinned exactly, and each model records the version that built it. The package is GPL-3.0-or-later, so its licence text ships with aurora.
- Sculta source cannot load other files.
- Never compare aurora's Sculta output with the native tool's by hash. Version 0.5.1 gave 4,021,564 bytes against 4,021,336 for the same source (2026-12-26).
- Evidence (2026-12-26, Bun 1.3.13): a 22 KB source with 83 parts built in 0.9 s. A script with 4,000 chained cuts ran past 5 s.
