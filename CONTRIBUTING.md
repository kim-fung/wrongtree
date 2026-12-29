# Contributing to WrongTree

Use a trusted Git checkout, Git 2.28+, Node.js 22.14+ and npm. Allow temporary Git worktrees and local loopback HTTP. From the repository root:

```sh
npm ci
npm run check
npm test
npm run demo
```

`check` runs strict type checking. The test suite builds the CLI and exercises real processes as well as isolated evidence rules. For focused work after `npm run build`, run `node --test test/evaluate.test.mjs` for verdict logic or `node --test test/project.test.mjs` for project runs, including changed and missing evidence.

Compare the demo with these controls:

| Scenario | Price test | Runtime | Individual exit |
| --- | --- | --- | --- |
| correct | PASS | MATCH | 0 |
| misrouted | PASS | DIFFERENT | 20 |
| missing | PASS | UNKNOWN | 22 |

The combined demo should exit 0. Follow the [agent walkthrough](docs/agents.md) to check individual JSON reports and the trusted `checkout` example. A passing test with matching services and changed inputs must still exit 21.

Keep changes focused. Add a regression test for behavior changes and update affected CLI examples and [skill instructions](integrations/wrongtree/SKILL.md). Include reproduction steps, expected and actual results, OS, Node and Git versions, checks run and any gaps. Redact secrets, local paths and request data.

## Offline walkthrough

The README illustrations are generated for light and dark pages. Edit the templates or colors in `scripts/brand`, then run `node scripts/brand/render.mjs`. Use `node scripts/brand/render.mjs --check` to confirm the committed images match. Keep the final frame complete with reduced motion, and keep terminal text faithful to real output. Changes to `site` or `assets` on `main` update the [walkthrough on GitHub Pages](https://kim-fung.github.io/wrongtree/); preview the published files with `node scripts/build-pages.mjs`.

Open `site/index.html` directly. With a local Playwright installation and Chromium available, `node scripts/check-site.mjs` compares each route against fresh CLI controls at five widths. Set `PLAYWRIGHT_MODULE` to an absolute path to an existing Playwright module and `PLAYWRIGHT_CHANNEL` to `chrome` to use a local Chrome install. The optional check adds no package dependency. After building, `npm run integrations:check` verifies the five client layouts in temporary projects.

## Local performance checks

Run `npm run benchmark` for the local accuracy and performance suite. Use `npm run --silent benchmark -- --rounds 4 --json` for comparable raw results. See [benchmark methodology](docs/benchmarks.md) for browser setup, failure counts and how to interpret overhead.

The separate `node scripts/benchmark.mjs` microbenchmark still measures services, files and requests after building. Its `--stress` adds a single 10,000-file measurement and runs up to 10,000 sequential fetches. `--skip-files` omits source measurements. `--cycles` adds 100 checks in ten batches of ten, verifying request counts and run-directory cleanup. Use the heavier options only on a machine with enough process, file and time budgets. All fixtures use temporary directories and local loopback; the script does not run your project's checks.

## Private release boundary

Run `npm run release:check` from a clean Git revision with loopback ports 18471 and 18472 free. It type-checks, builds, runs tests with three workers, exercises integrations and a synthetic workflow, checks the offline installed CLI and audits the private candidate against the committed inputs. Review CI results for Windows, Linux and macOS. Keep `private: true`. Package publication and releases require separate approval.

Run `npm run preview:check` separately from the same clean checkout to rehearse the 0.1.0 distribution. This builds in a temporary directory, checks the approved file list, compares two packs, installs the local archive offline and verifies the CLI, MCP version and removal. It prints an inventory and discards the archive. On Windows, the CI jobs set `WT_TEST_SETTLE=1` for generated fixtures. The shipped CLI never uses this test setting. Neither check uploads a package or creates a release.
