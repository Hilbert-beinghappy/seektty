# DeepSeek Harness 0.3.0-rc.5

## Development checkout

This branch pairs SeekTTY with the [official 0.3.0-rc.5 CLI](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.5).
Both the minimum and tested Host are pinned to that version. The published
`seektty@1.3.0` still targets `0.2.0-rc.2`. Build from this checkout to try the
new Host. Use Node.js `^24.22.3` or `>=26.13.1` and pnpm `11.7.0`.

### What changed

- The in-process connection supplies one Host-created Peer to terminal
  commands, uploads and Gateway requests. Closing the terminal cancels
  pending commands. Each caller can still cancel its own command.
- Model selection reads the Host model catalog. Session history, streamed
  output, approvals and exports use the updated controller and store APIs.
- Subagent launch and result delivery happen on separate parent requests.
  A child without a local Session is shown as unsupported. Other children
  remain available in the tree.
- Image reads carry the complete attachment reference. The workspace file
  view checks the active workspace root before using cached results.
- Folded turns keep intermediate replies visible. Reply-only turns need no
  fold control, and interrupted work stays expanded. Verbose mode opens
  program calls unless the user has hidden tool cards.
- The optional speech, schedules, team and Creator adapters follow the
  services mounted by the active Profile. No optional service is enabled by
  this upgrade.

### Repeat the checks

Run from the repository root in a disposable checkout. The following example
uses PowerShell on Windows. Use `node_modules/.bin/dsh` on POSIX.

```powershell
pnpm install --frozen-lockfile
npm install --prefix .artifacts/tools --ignore-scripts pnpm@11.7.0
$env:SEEKTTY_PNPM_ENTRY = (Resolve-Path .artifacts/tools/node_modules/pnpm/bin/pnpm.mjs).Path
node scripts/install-stock-dsh.mjs .artifacts/official
$env:DSH_BIN = (Resolve-Path .artifacts/official/node_modules/.bin/dsh.cmd).Path
$env:DSH_ENTRY = (Resolve-Path .artifacts/official/node_modules/@deepseek-ai/dsh/lib/bin.js).Path
$env:SEEKTTY_OFFICIAL_NODE_MODULES = (Resolve-Path .artifacts/official/node_modules).Path
pnpm run check
pnpm pack --pack-destination .artifacts
$env:SEEKTTY_SPEC = (Resolve-Path .artifacts/seektty-1.3.0.tgz).Path
node scripts/stock-dsh-cycle.mjs
node scripts/native-dsh-acceptance.mjs
pnpm run perf:tui
```

The stock check verifies the CLI and its platform-specific package closure,
then installs, boots, removes and reinstalls the local archive under temporary
Profiles. The native test runs a real terminal and a loopback model fixture.
It covers cancellation, file writes, approvals, child results, PNG attachments,
Markdown and ZIP export, and reopening a saved Session. It makes no paid model
request. Optional integrations require their own fixtures.

### pnpm 11

For an existing pnpm 11.7.0 global virtual store (GVS) installation, run
the candidate launcher. From the built checkout, use the following commands
in a new PowerShell window with the official dsh CLI on PATH.

```powershell
$env:DSH_HOME = Join-Path $env:TEMP ("seektty-" + [guid]::NewGuid())
$env:SEEKTTY_SPEC = (Resolve-Path .artifacts/seektty-1.3.0.tgz).Path
$env:SEEKTTY_UPDATE = "off"
node ./lib/bin.js --help
node ./lib/bin.js
```

The installed `deepseek` command runs the same entry. For a clean Profile,
set `SEEKTTY_SPEC` to the local archive to avoid fetching the older npm
release. Launching the official `dsh --profile tui` directly skips SeekTTY's
launcher. The official CLI loads its native binding before reading the Profile.

The scoped Node resolver handles two missing imports on the pinned Host.
The platform binary belongs to `node-addon-require-builtin@0.1.10`. The
generated files in `dsh-web` and `dsh-file-reference` can use the Zod
dependency of `dsh-typert-protocol`. Normal resolution takes priority.
The launcher leaves global settings and `NODE_PATH` alone. It removes its
preload option before the Host starts external tools.

Both `pnpm test:pnpm11-layout false .artifacts` and
`pnpm test:pnpm11-layout true .artifacts` require actual launcher startup
and a complete plugin lifecycle. A matching error message cannot pass the test.

## 中文

源码版适配官方 `0.3.0-rc.5`。npm 上的 `seektty@1.3.0` 仍配套
`0.2.0-rc.2`。试用时请使用这个分支构建的压缩包，另建临时 Profile。

折叠长对话时，中间回复仍然可见。只有回复的轮次不再显示折叠按钮，
中断的轮次保持展开。详细过程沿用本地工具卡的隐藏偏好。

新版把子 Agent 的启动和结果回传分成两步。终端会保留其他可用的子
Agent，并标明哪些外部子 Agent 没有可打开的本地会话。命令、文件上传
和会话服务共用当前终端的连接。关闭终端会取消仍在执行的命令。

上面的 PowerShell 命令可以复现主要检查。终端验收使用官方程序和本机
模拟模型，覆盖中断、审批、图片、子会话、导出与恢复。它不验证真实
模型的回答质量、付费账户、真实 SSH 或图形终端的鼠标和剪贴板。
pnpm 11.7.0 开启全局虚拟存储时，请使用当前包的 `deepseek` 启动。
上方 pnpm 11 一节的命令会建立独立的临时 Profile。直接运行官方
`dsh --profile tui` 会跳过启动器，无法自动使用本次修复。
