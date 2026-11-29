# 项目协作约定

按用户目标与范围完成工作。审阅、阅读和分析请求默认只读；实现或修复包括必要的本地验证、修复本次引入的问题，并在完成一项独立改动后提交。只提交本次修改，保留用户已有改动，不使用 `git commit --no-verify`。不向聊天或仓库提交密码、私钥或配对令牌。

## 产品与架构约束

- 产品显示名统一为 **窗渡 PaneFerry**（命令与包名前缀 `paneferry`）；网络传输仅使用原生 QUIC（默认 UDP 42424），不回退到 SSH 通道。
- 客户端只能提交服务端列出的应用 ID，不得透传任意程序或 shell 命令；Agent 以普通用户权限运行，不要求 root。
- Ubuntu GNOME 优先接入已有原桌面窗口或在原桌面启动应用，独立 Xvfb + Openbox 仅作为显式「独立运行」选项；并发操作需保持本机前台语义。
- 剪贴板仅由主动复制/粘贴触发，不做后台同步；关闭 Mac 窗口只断开连接并保留远端应用。
- `apps/launcher/src-tauri` 独立于根 `Cargo.toml` workspace，修改启动器 Rust 命令、存储或进程逻辑时，不可仅依赖前端或根 workspace 检查。
- 涉及线协议、平台边界或安全模型改动时，按需核对 [docs/wire-contract.md](docs/wire-contract.md)、[docs/architecture.md](docs/architecture.md) 与 [docs/threat-model.md](docs/threat-model.md)。

## 验证门禁

- **综合校验**：`bash scripts/check.sh`（仅使用已装工具链，不安装依赖、不连远端、不修改系统服务）。
- **定向验证**（按改动范围选择）：
  - Rust workspace：`cargo fmt --all -- --check && cargo test --workspace`
  - Tauri 启动器：`cargo fmt --manifest-path apps/launcher/src-tauri/Cargo.toml -- --check`、`TAURI_CONFIG='{"bundle":{"resources":[]}}' cargo test --locked --manifest-path apps/launcher/src-tauri/Cargo.toml`，以及 `(cd apps/launcher && npm test && npm run build)`
  - macOS 原生端（仅 macOS）：`apps/mac-node`、`apps/mac-windowhost` 的 `swift build` 与对应 `tests/e2e/*_smoke.py`
  - Python / Node 边界测试：按模块运行 `tests/e2e/*_unit.py` 与 `tests/unit/*.mjs`
- 报告实际验证平台与结果，不将无图形依赖的 Linux 编译通过等同于跨平台实机可运行。
