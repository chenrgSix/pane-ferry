# 窗渡 PaneFerry

在 Mac、Windows 和 Ubuntu 之间使用远端图形应用。设备可同时发布和接收，应用和文件仍留在原设备；各平台支持范围见使用教程。

Ubuntu 现提供可双击安装的 `.deb` 包（`paneferry_0.1.4-1_amd64.deb`），也保留原脚本安装包。

**开始使用：[下载 v0.1.4 预览版](https://github.com/chenrgSix/pane-ferry/releases/tag/v0.1.4) · [使用教程](docs/usage.md) · [版本记录](CHANGELOG.md)**

许可证：[PolyForm Noncommercial 1.0.0](LICENSE)。商业用途须符合许可证的明确授权范围或另行取得授权，详见下方[许可证与商业授权](#许可证与商业授权)。

产品显示名称统一为 **窗渡 PaneFerry**，命令与软件包使用 `paneferry` 前缀。升级继续使用原有设备身份、配对和配置；保留的内部标识与新旧名称对应见[命名与升级兼容](docs/naming.md)。

**双向组件（2026-10-22）：** 已加入 Mac 发布、Ubuntu 接收和统一管理入口，每个平台交付一个 窗渡 PaneFerry。设备连接、目录和窗口保留来源设备，预留多设备扩展；实际多设备并发尚未验收。Mac → Ubuntu 已通过真实 H.264 画面、点击、中文与 emoji 提交、双向文本剪贴板、缩放、同会话重连和断开保留应用验证。使用步骤与当前边界见 [Mac 发布指南](docs/mac-publishing.md)。

**原生传输（2026-10-22）：** 两端已接入统一传输、QUIC 可靠流及设备配对，产品仅使用 QUIC。使用方法见[统一传输指南](docs/native-transport.md)；删除 SSH 前后的实机双向回归、多设备隔离和新包范围见[QUIC 独立链路验收](docs/quic-only-validation.md)。

**整桌面模式（实验功能）：** Mac 工作台可按显示器连接 Ubuntu 当前登录的 GNOME 桌面，使用同一配对、QUIC、H.264 和输入链路；关闭本机窗口只断开连接。应用模式仍单独存在，桌面模式不会调整 Ubuntu 显示器或关闭应用。首版范围、实测与部署状态见[整桌面模式](docs/desktop-mode.md)。

**状态：原生链路开发者预览。** 已在 Apple Silicon Mac 与 Ubuntu 26.04 上验证 xterm 的真实画面、键鼠输入、窗口缩放、隐藏恢复和断开重连。控制端输入法与主动双向文本、截图及文件剪贴板已实现，并在原桌面 Firefox 上实测点击、中文输入、多行粘贴和复制回传。以 `docs/validation.md` 的实际记录为准。

Mac 接收端默认按内容区的逻辑尺寸调整远端窗口，沿用远端应用缩放；自动和固定尺寸都等比显示，并按实际图像区域映射鼠标。“显示 → 自动适应窗口”可恢复跟随，也可在“设置分辨率…”中指定固定像素宽高。

Mac 接收画面使用 H.264。可在显示设置选择 30 或 60 帧/秒上限，默认 60；已打开的窗口可从“显示 → 帧率”即时切换。发布端能力与画面反馈仍会限制实际帧率，窗口副标题显示当前接收帧率。

## 运行链路

启动器真实读取 Ubuntu 已安装的图形应用名称和图标；“运行中的桌面窗口”和“远程会话”分别显示。应用安装或卸载后重新读取即可更新。原来的 apps.json 作为可选自定义入口保留，详见 [应用与窗口发现](docs/application-discovery.md)。

Linux Agent 可接管原桌面窗口或在独立 Xvfb + Openbox 会话中运行应用。画面经已配对 QUIC 传给 Swift/AppKit `NSWindow`，H.264 视频使用 VideoToolbox 解码。整桌面模式通过 GNOME/Mutter 按显示器采集，不创建应用副本。键鼠、大小和会话控制仍由自有控制协议处理，窗口副标题显示实际收到的像素尺寸和编码模式。

新版 Ubuntu GNOME 优先接入已有原窗口，或在原桌面启动应用后连接。需要单独操作时，可从支持的应用入口选择“独立运行”。也可通过服务端白名单显式接入当前桌面中指定进程的 X11/XWayland 窗口，保留原进程与登录状态。原生连接默认监听 UDP 42424，面向局域网，不自动配置公网映射。

**Windows 两端（v0.1.4 开发者预览）：** 提供 Windows 安装包，支持应用窗口、源端弹窗与菜单合成、按显示器整桌面接管，以及默认关闭的设备系统声音。Mac → Windows 的窗口、整桌面及音频已获实机反馈；其他跨平台组合仍需验证。见 [Windows 发布指南](docs/windows-publishing.md)、[Windows 控制端](docs/windows-receiving.md)和[系统声音](docs/system-audio.md)。

## 仓库

- `apps/linux-agent`：用户级发布器、私有本机接口、持久图形会话。
- `apps/launcher`：Mac、Windows、Linux 共用的 Tauri 2 + Vue/TypeScript 管理界面和平台适配。
- `apps/mac-windowhost`：Swift/AppKit 原生窗口宿主。
- `apps/mac-node`：Mac 本机窗口发布、H.264 编码和输入执行辅助组件。
- `apps/windows-node`：Windows 当前桌面单窗口发布入口（开发预览）。
- `crates/backend-windows`：Windows 窗口身份、WGC 采集、Media Foundation 编码与输入。
- `crates/platform`：Unix / Windows 本机 IPC 与私有文件存储。
- `apps/linux-client`：Linux GTK/GStreamer 原生接收、输入法与剪贴板组件；当前源码安装包使用公共管理界面。
- `crates/network`：两端共用的 QUIC、配对、设备路由和二进制流组件。
- `crates/`：协议、传输和 Linux 后端等 Rust 组件。
- `deploy/`：人工审核并安装的 Linux 用户服务、白名单示例。
- `docs/design-v1.md`：产品设计与阶段规划。
- `docs/wire-contract.md`：当前 RWP/1 本机业务契约。
- `docs/architecture.md`：实现与设计差异。
- `docs/threat-model.md`：安全边界。
- `docs/acceptance.md`：实机验收覆盖范围与剩余步骤。

## 从源码运行

使用发布安装包请先阅读[使用教程](docs/usage.md)，包含安装、配对、双向接管、窗口显示与帧率、升级与恢复。以下步骤面向开发者。

1. 阅读 Linux Agent、Mac WindowHost 和 Launcher 目录内 README，按对应平台安装依赖并编译。不要在没有图形运行依赖的 Linux 上将编译成功当作可运行。
2. 默认读取该 Linux 用户已安装的桌面应用；可额外配置 apps.json，保留固定参数或已有进程的自定义入口。客户端只能提交服务端列出的 ID，不能提交任意程序或 shell 命令。
3. 在 Linux 安装用户级 Agent，并启动用户服务。发布器使用用户私有 Unix socket；打开管理界面后启动 QUIC 设备连接组件。
4. 按[统一传输指南](docs/native-transport.md)在任一端生成邀请，另一端填写对方地址并配对。一次配对支持双向使用，无需 SSH 账号、密码或返回通道。
5. 在管理界面选择已配对设备、读取应用并打开原生窗口。可为多台设备分别配对；切换列表不会改变已打开窗口的归属。
6. 点击 Mac 窗口红色关闭按钮或退出宿主会断开连接并保留远端应用；需要关闭远端程序时，使用其画面内的关闭按钮或退出菜单。原生模式请保留会话 ID，以便再次连接。

## 当前边界

本机兼容接口使用版本化 JSON Lines，网络使用 QUIC 可靠流；Mac 接收端使用 H.264 关键帧/P 帧视频，Ubuntu 接收端维持原有策略。视频采用有损 4:2:0 编码，已实现基于 UDP 的 QUIC 可靠流与 XDamage；未实现 WebRTC、QUIC DATAGRAM、Protobuf 或 Metal。文字在控制端组合后提交，文本、图片与文件复制/粘贴仅由主动操作触发，不做后台同步；格式、大小和缓存限制见[剪贴板说明](docs/clipboard.md)。精确输入法候选框位置、Retina 双屏、复杂菜单、GPU 应用、断网恢复矩阵与长期性能仍待完整验收。

不要传输密码、私钥、令牌到聊天或仓库。无需管理员权限运行 Agent；软件拥有运行它的 Linux 用户权限，应用白名单不是 OS 沙箱。建议为远程应用使用专用低权限账户。

## 构建与验证

见 `docs/validation.md`。`scripts/check.sh` 用于已装好工具链的开发机器；它不安装依赖、不连接远端、不修改系统服务。Mac 的 Swift/AppKit 构建只能在具备 macOS SDK 的 Mac 完成。

## 许可证与商业授权

除另有说明外，本项目采用 **PolyForm Noncommercial License 1.0.0**，SPDX 标识为 `PolyForm-Noncommercial-1.0.0`。完整且未经修改的官方条款见 [LICENSE](LICENSE)（[官方来源](https://polyformproject.org/licenses/noncommercial/1.0.0)）。

该许可证允许在其规定的用途范围内使用、修改和分发。除一般非商业用途外，`Personal Uses` 和 `Noncommercial Organizations` 条款还明确列出允许的个人用途及特定机构用途；这些条款仍完整适用，不能将本说明理解为无例外的全面禁商用。

不在许可证明确许可范围内的商业用途，须事先取得相关著作权人的单独书面授权。可通过[项目仓库](https://github.com/chenrgSix/pane-ferry)联系维护者申请；申请本身不构成授权。分发副本时须遵守原文的 `Notices` 条款，提供许可证副本或其官方链接，并保留适用的 `Required Notice:` 通知。

这是限制商业用途的**源码可用许可证**，不符合 [OSI 开源定义](https://opensource.org/osd)中不得限制商业领域使用的要求。第三方依赖及单独标注的文件继续遵循各自的许可证，本项目许可证不替代其条款。以上中文内容仅作说明，具体权利和义务以 [LICENSE](LICENSE) 原文为准。
