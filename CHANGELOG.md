# Changelog

## Unreleased — v0.1.0 preview

- Try the [local demo](README.md#try-the-local-demo) to see a passing price test with a matching API, an API from a different worktree, or missing evidence.
- Use `discover` to inventory a project, `init --dry-run` to preview `wrongtree.json`, and `doctor` to check setup.
- Use `run` to follow supported local HTTP requests through managed Node.js and Python services. Reports separate the test result, participating worktrees, observed modules and changes to declared files.
- Use `check` to compare identity markers from running services without running tests, or `browser` to check a visible result alongside build labels and reported API participation.
- Save optional [local receipts](docs/receipts.md), compare outcomes and review past results with [read-only MCP tools](docs/agents.md#read-only-mcp-tools).

### Preview limits

- Windows can report a metadata-only change (`ctime`), especially on new files. Check for background writers and rerun once after reviewing the files. Exit 21 never counts as a verified pass.

A runtime `MATCH` covers observed participation only. It cannot tell which response determined the result or whether a background job completed. File watching can miss transient edits. See [evidence boundaries](README.md#evidence-boundaries).
