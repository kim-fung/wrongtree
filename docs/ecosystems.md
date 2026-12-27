# Check services in other languages

WrongTree can compare identity reported by an HTTP service you already run in any language. It does not launch, instrument or build .NET, Go, Java, PHP, Ruby or Rust services. For these languages, only the static hints and `wrongtree check` contract below apply.

## Static hints

Discovery reads recognized manifests in one folder. It never runs project code, package managers or build tools. A hint means a dependency or build plugin is declared. It does not mean the project serves HTTP, the declaration is used or the version is supported.

| Language | Manifest | Framework evidence |
| --- | --- | --- |
| C#, F#, Visual Basic | `*.csproj`, `*.fsproj`, `*.vbproj` | ASP.NET Core: the `Microsoft.NET.Sdk.Web` SDK or `Microsoft.AspNetCore.App` framework reference |
| Go | `go.mod` | Gin, Fiber or Echo: a direct `require` |
| Java | `pom.xml`, `build.gradle`, `build.gradle.kts` | Spring Boot: its Maven parent, a non-test dependency or an applied build plugin |
| PHP | `composer.json` | Laravel: `laravel/framework`. Symfony: `symfony/framework-bundle`. Both under `require` |
| Ruby | `Gemfile` | Rails: an unconditional top-level `gem "rails"` |
| Rust | `Cargo.toml` | Axum or Actix Web: a required entry under `dependencies` |

### What is not inferred

- **Go `net/http`.** It is part of the standard library, so `go.mod` cannot show its use. WrongTree reports a note instead of a framework.
- **Test, development, optional, conditional or indirect declarations.** The same applies to Maven profiles and dependency management, Cargo workspace or target tables, and grouped gems.
- **Related packages.** Individual ASP.NET packages, Symfony components, Spring libraries and `railties` do not identify the full framework.
- **Values defined elsewhere.** Gradle version catalogs, convention plugins, `Directory.Build.props`, parent POM contents, Go and Cargo workspaces, and included files are not resolved.
- **A Gradle project's language** unless it directly applies the `java` or `java-library` plugin. Kotlin, Groovy and Scala are not labelled.

A `Gemfile` or `composer.json` can exist only for tooling. Treat its language label as a manifest hint, not the service language.

### Limits

Each manifest must be a regular UTF-8 file of at most 256 KiB, without symbolic or hard links. Up to four .NET project files are read per folder, and folders over 10,000 entries skip .NET discovery. Results contain fixed labels and never copy project text, .NET filenames or absolute paths. The scanners read common declarations, not full Gradle, Ruby or TOML syntax, so an absent hint proves nothing.

## Identity contract

Add a development-only endpoint to the service. Any language works if the response follows this contract:

- Answer `GET` at the configured path on `127.0.0.1` with status 200. Redirects are not followed.
- Send `Content-Type: application/json` with an uncompressed body of at most 16 KiB. Send `Cache-Control: no-store`.
- Have no side effects and require no credentials.
- Return these fields:

| Field | Value |
| --- | --- |
| `service` | The service name in `wrongtree.json` |
| `revision` | The full lowercase Git commit ID, 40 or 64 hexadecimal characters |
| `build` | A non-secret build ID |
| `instance` | A random ID created once per process start |
| `requests` | Optional. Up to 128 recently handled request IDs |

```json
{
  "service": "api",
  "revision": "0123456789abcdef0123456789abcdef01234567",
  "build": "checkout-1",
  "instance": "a81f02c4"
}
```

All IDs use 1-128 ASCII letters, digits, dots, underscores or hyphens and start with a letter or digit.

**Capture `revision` and `build` when the running artifact is built.** Embed them in the binary or package. For interpreted code, capture them when the process starts. Never read Git HEAD per request, because it can name a commit the process never loaded.

Bind the endpoint to loopback, refuse other `Host` values and leave it out of production. Do not expose it through a proxy or tunnel.

### Several workers

`check` samples the endpoint twice and expects the same `instance`. Multiple workers, or a runtime that starts fresh for each request, can report `CHANGED`. Use one worker for the check. Do not hide the difference by sharing one `instance` across processes that might have loaded different code.

## Configure and check

```json
{
  "services": {
    "api": {
      "port": 8080,
      "identity": { "path": "/__build.json", "build": "checkout-1" }
    }
  },
  "checks": {
    "default": { "services": ["api"] }
  }
}
```

Replace the port and build with your own values. Start the service yourself, then run:

```sh
node /path/to/wrongtree/dist/cli.js check default --json
```

Omitting `identity.inputs` checks the whole worktree for uncommitted changes. List files there only if a narrower scope is intended.

To include a request, have the handler add its non-secret request ID to `requests` after doing the work. Send one request with a fresh ID, then run `check default --request ID`. The same process must report that ID exactly once in both samples.

## What a match means

Exit 0 means the service's claims matched the configured name, expected build and current Git revision, and the selected source was clean. `test` stays `NOT_RUN`.

It does not prove which code or dependencies were loaded, that the build used those sources, or that a test reached this service. A service can report a wrong value. Hot reload can also replace code without updating its identity. Restart after changes and rebuild compiled services before checking.

Do not configure these services with `entry` for `wrongtree run`. Managed runs support Node and Python only.
