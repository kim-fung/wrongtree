# Review Compose source mappings

```sh
wrongtree discover
wrongtree containers
wrongtree containers --project apps/api --json
```

The default covers all projects in the discovery inventory. Use an exact path from `discover`, including `.` for the inventory root. A folder containing only Compose metadata may be absent from discovery. Exit 0 means the report was produced, even when a file was unavailable or a mapping needs review. Invalid arguments, an unknown project or failed discovery return 2. **Every report is unverified.**

The command uses local inventory and Git worktree metadata. It does not invoke Docker, run project commands, contact services, interpolate variables, load `.env`, follow Compose includes, inspect build inputs or open mount sources. Each `compose.yaml`, `compose.yml`, `docker-compose.yaml` and `docker-compose.yml` is considered independently. There is no file precedence, merging, override, profile or `COMPOSE_FILE` resolution.

## Reading the report

JSON has `schemaVersion: 1`, `mode: "containers"`, `verified: false`, `files` and `limitations`. Files disclose the inventory-relative project path and conventional filename. Services are numbered from 1 in file order. Raw service names, image references, paths from declarations, port numbers, commands and environment values are omitted.

`image` and `ports` indicate field presence only. `buildContext` is null without a build declaration. `mounts` follows volume list order; `volume` describes a named or anonymous volume with no inferred host source. Build contexts and bind sources use these labels:

| Label | Interpretation |
| --- | --- |
| `project` | Lexically inside the project containing the file |
| `outside-project` | Elsewhere under the inventory root |
| `sibling-worktree` | Under another locally registered Git worktree, when registration data is available |
| `outside-root` | Outside the root without a recognized sibling mapping |
| `unknown` | Missing or unsupported source information |

For example, in `apps/api/compose.yaml`, `./src:/app` points into that project. `../shared:/lib` points outside the project. `../../../other/apps/api:/app` could select another checkout, even when both checkouts have the same commit. Review any `sourceMismatch: true` against the intended checkout and the purpose of the mount. Shared assets may be intentional. `false` means no recognized mismatch; it says nothing about missing sources, symlinks, actual mount resolution or which files a process loaded.

The reader accepts a small indentation-based YAML subset: simple mapping keys, block lists, single-line plain or simply quoted scalars, short bind syntax and simple long `type: bind` entries. It recognizes simple build paths and `build.context`. Unsupported or uncertain fields can yield `unknown`. Structural ambiguity, duplicate keys, anchors, block scalars, flow collections, includes or `extends` can make the whole file `unavailable`. Linked, nonregular, unreadable or invalid UTF-8 files are unavailable. Limits per file: 128 KiB, 4,096 lines, 2,048 characters per line, 12 levels, 64 services and 64 mounts per service. This is a declaration scan, not Compose validation.

## Synthetic evidence model

The tests compare two **simulated**, ordered observations of the same service slot. The command accepts no runtime observations. A fixture supplies a container ID, a unique start token per launch and optionally an immutable image digest. A separate expected digest represents the intended build for the same platform and digest type.

| Evidence | Synthetic interpretation |
| --- | --- |
| Same container ID, changed start token | Restarted; discard evidence tied to the earlier launch |
| Changed container ID | Replaced; do not infer a restart of the old container |
| Same ID and start token | Same observed start; no proof of process or request identity |
| Missing identity or start evidence for a restart | Restart unknown; a `restart` policy is insufficient |
| Observed image digest differs from expected | Digest mismatch; call it stale only with evidence that the observed digest belongs to an older build |
| Missing digest, tag alone or build declaration | Freshness unknown |

For example, observing `api-1` at starts `A` and `B` with the same older digest supports two separate fixture findings only if the intended build digest and build history are also known for the stale-image claim. A matching digest cannot rule out a bind mount masking image files. Published ports cannot establish which container handled a request. Even a complete synthetic match retains `verified: false`. Live attribution would require independent evidence linking the request to the running process, container launch, effective mounts and intended source revision during the check.
