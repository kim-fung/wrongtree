# WrongTree security policy

## Report a suspected vulnerability

Use [GitHub’s private reporting form](https://github.com/kim-fung/wrongtree/security/advisories/new). If you cannot access it, open an issue titled **Private reporting channel requested** and leave the body empty. Wait for a private channel before sharing any details. Keep vulnerability details out of public issues and pull requests.

In private, include the WrongTree version or commit, OS, affected command, impact and minimal reproduction steps using disposable data. Remove credentials, private paths and real request data.

## Use WrongTree safely

- Use trusted local projects. Review `wrongtree.json` before running a check. `run` executes services and tests with your permissions, and `watch --rerun` can repeat them.
- Point `check` at side-effect-free local endpoints. Services supply their own identity markers. A match cannot authenticate a service.
- Use disposable data for `browser`. Clicking a control can change application state.
- Review output before sharing. Child logs can contain secrets, and even [exported receipts](docs/receipts.md) include check and service names.
