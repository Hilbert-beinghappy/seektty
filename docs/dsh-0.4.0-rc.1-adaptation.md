# DeepSeek Harness 0.4.0-rc.1

This checkout targets [the official 0.4.0-rc.1 release](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-rc.1) exactly. Build a local tarball from this checkout. The published SeekTTY 1.3.0 package has a different Host target.

## Migration

- Regenerate the internal dependency pins and align Cordis and Schemastery with the CLI. The stock verification walks 381 packages including the CLI.
- Remove retired Workflow tools from the default and Creator compositions. The local projection still renders historical events that the Host delivers. It does not register an execution engine. Ralph is no longer shipped.
- Read older history with sessionController.events. Aggregate searchStream batches into the terminal search response, preserving pagination, cancellation and the snippet bound.
- Handle environment changes separately from workspace ordering. The terminal file view requires one confirmed local root. A remote execution host or ambiguous scope disables local file access.
- The host owns model selection, session persistence, permissions and agent execution. The Auto review test uses an inert prepared model call.

## pnpm 11

Use Node.js ^24.22.3 or >=26.13.1 and pnpm 11.7.0. Run the following commands from the checkout in a clean test environment.

```sh
pnpm install --frozen-lockfile
pnpm run check
pnpm pack --pack-destination .artifacts
pnpm test:pnpm11-layout false .artifacts
pnpm test:pnpm11-layout true .artifacts
```

The layout tests use temporary global directories, stores and profiles. Use the deepseek launcher for the GVS preload. For direct dsh launches install with --config.enable-global-virtual-store=false.

The optional integration suites use SEEKTTY_OFFICIAL_NODE_MODULES, SEEKTTY_OPTIONAL_NODE_MODULES and CLARIFY_SPEC. See scripts/install-stock-dsh.mjs and scripts/prepare-optional-provider-fixture.mjs. Use the stock cycle to verify install, startup, removal and reinstallation in a disposable DSH_HOME.
