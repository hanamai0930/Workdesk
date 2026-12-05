# Workdesk 2.0

![Workdesk 的白色 W 标志与项目空间示意。可以讨论目标、执行项目、整理资料并核对成果。](docs/assets/handbook/cover.png)

Workdesk 是面向 Windows 的本地 AI 工作台。你可以带着材料向模型提问，和不同伙伴讨论目标，把明确的工作交给官方工作端，再回到同一项目核对文件和验收结果。

**[下载 Workdesk 2.0.0](https://github.com/hanamai0930/Workdesk/releases/tag/v2.0.0)** · [安装与升级](docs/INSTALL.md) · [使用指南](docs/USER_GUIDE.md) · [参与贡献](CONTRIBUTING.md)

## 你可以用它做什么

| 如果你想…… | 在 Workdesk 里这样做 |
| --- | --- |
| 阅读材料或一起定方案 | 在 Chat 里用自己的 API 或打开厂商官网。需要多个伙伴参与时，在讨论室指定发言人、引用材料，把形成的决定交给后续任务。 |
| 将一项工作交给一个伙伴 | 在独立 Work 里选项目、工作端和权限，查看回合记录、处理审批，验收实际交付的文件版本。 |
| 让多个伙伴分工合作 | 选择固定流程、负责人带队或主持人—专家模式。核对成员、阶段和授权，跟踪进度，再决定继续、退回或接收。 |
| 让项目资料和成果下次还能找到 | 在项目里登记文件夹，整理资料、记录和交付版本。用本地文档工具制作或预览成果，在用量页核对消耗与预算。 |

想试一遍完整流程，可以先在资料空间登记一个练习项目，做一张预算表。连接工作端后，让伙伴只修改表里的数量，再按版本比较文件、核对公式与合计。这一练习也可以从本地文档工具开始。[预算表练习](docs/handbook/use.md#workbook)

Workdesk 组织项目和协作。模型服务负责推理，各模型的官方工作端按实际能力处理项目文件、工具和原生会话。你选择工作端和权限，处理审批并确认成果。联网请求由所选提供方处理，模型能力和计费取决于实际连接。[人、工作台和模型伙伴如何分工](docs/handbook/about.md#roles)

## 在 Windows 上开始

1. 打开[正式发行页](https://github.com/hanamai0930/Workdesk/releases/tag/v2.0.0)，从百度网盘统一入口进入 `v2.0.0`。解压完整包并运行 `Workdesk-Setup-2.0.0-x64.exe`。
2. 从开始菜单打开 **Workdesk**。先做本机文档可以直接进入 **资料空间**。要使用模型，打开 **设置 → 账号与模型** 配置自己的连接。
3. 需要暂时离开时，关窗口会把程序收进系统托盘，手头的任务继续运行。要关闭程序，从托盘菜单选择 **退出 Workdesk**。

安装目标为 **Windows 10 1809 或更新版本 x64、Windows 11 x64**。本次 Windows 11 的实测范围见[正式发行页](https://github.com/hanamai0930/Workdesk/releases/tag/v2.0.0)。升级、卸载、校验文件和运行库说明见[安装指南](docs/INSTALL.md)。

## 读指南，选你需要的一卷

| 指南 | 从这里开始 |
| --- | --- |
| [第一卷 · 认识 Workdesk](docs/handbook/about.md) | 了解什么适合在这个工作台完成，资料和成果会留在哪里 |
| [第二卷 · 使用 Workdesk](docs/handbook/use.md) | 按示例连接账号，从第一条消息走到一次可核查的交付 |
| [第三卷 · 架构与原理](docs/handbook/inside.md) | 顺着一次操作查界面、接口、审批、运行状态和存储 |

安装后可从开始菜单打开离线图文指南。也可以解压分发目录里的 `Workdesk使用指南.zip`，打开 `Workdesk使用指南.html`。[按任务找章节](docs/USER_GUIDE.md)

## 从源码了解工作台

- **Go 核心**负责本机控制服务、持久记录和任务生命周期，入口在 [`core/`](core/)。
- **Python 桥接与业务组件**连接伙伴和原生工具，入口在 [`src/researchos/workdesk/`](src/researchos/workdesk/)。
- **React 与 TypeScript**构建工作台界面，**C# 和 WebView2**提供 Windows 桌面宿主。代码位于 [`workdesk-ui/`](workdesk-ui/)。

克隆仓库可按[开发说明](docs/DEVELOPMENT.md)启动浏览器开发环境、构建 Go 核心和准备桌面组件。安装版的构建入口和输入见 [Windows 安装器工具](tools/windows-installer/README.md)。

有问题可提交 [GitHub Issue](https://github.com/hanamai0930/Workdesk/issues/new/choose)。写清版本、操作步骤和结果，提交前移除密钥与私有项目内容。文档和代码改进请见[贡献说明](CONTRIBUTING.md)。

[版本记录](CHANGELOG.md) · [MIT 许可证](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
