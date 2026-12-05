# 安装 Workdesk 2.0

## 下载与校验

打开 [Workdesk 2.0.0 发行页](https://github.com/hanamai0930/Workdesk/releases/tag/v2.0.0)，按页内的百度网盘链接进入 `v2.0.0` 目录。下载完整 Windows x64 分发包，全部解压到同一目录。

| 文件或目录 | 用途 |
| --- | --- |
| `Workdesk-Setup-2.0.0-x64.exe` | 安装 Workdesk。文件版本为 `2.0.0.4`。 |
| `partners/` | 八份伙伴离线补充包。从伙伴管理选「导入本地补充包」。 |
| `文档组件/` | 可选。安装其中的 LibreOffice x64 后，可使用 Office 转 PDF 和工作簿重算。 |
| `Workdesk使用指南.zip` | 解压后打开 `Workdesk使用指南.html`，可离线阅读三卷图文。 |
| `Workdesk-src.zip`、`Workdesk-src.bundle` | 对应版本的公开源码归档和可离线克隆的 Git 仓库。 |
| `SHA256SUMS.txt` | 分发文件校验清单。 |

在解压目录用 PowerShell 计算安装程序的摘要，与 `SHA256SUMS.txt` 中同名文件一行比较。

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath '.\Workdesk-Setup-2.0.0-x64.exe'
```

## 兼容范围

| 系统 | v2.0.0 安装目标 |
| --- | --- |
| Windows 11 | x64 |
| Windows 10 | 1809（build 17763）或更新版本，x64 |

候选包已在 Windows 11 隔离环境检查安装、首次启动、原位升级和卸载。Windows 10 实机待验证。其他系统及 ARM64 设备当前没有对应的正式安装包。

安装器检查 Visual C++ v14 x64 运行库。若提示缺少组件，先安装[微软的 Visual C++ x64 运行库](https://aka.ms/vc14/vc_redist.x64.exe)，再运行安装程序。若系统缺少 WebView2 Runtime，安装器会尝试调用随包离线组件。

## 首次安装

1. 运行 `Workdesk-Setup-2.0.0-x64.exe`，首次安装请选择空目录。Windows 询问是否运行时，先确认来源与文件摘要。
2. 从开始菜单打开 **Workdesk**。勾选创建桌面快捷方式时，安装器会保留已存在的同名桌面入口。
3. 在 **设置 → 账号与模型** 连接自己的账号，再选择 Chat 或 Work。伙伴管理可以添加工作端，也可以从 `partners/` 导入 `.wdpa`。只想先用本地文档工具时，打开 **资料空间 → 项目与工作区**，从项目卡进入文档工具。
4. 从开始菜单打开 **Workdesk 使用指南**，或在解压后的离线指南中打开 [使用卷](handbook/use.md) 对照操作。

## 升级和迁移

- **从 1.2、1.3 或 2.0 候选安装版升级。** 在设置备份资料，核对待处理的任务与回执，再退出 Workdesk。使用系统托盘的「退出 Workdesk」，或旧版本开始菜单中的停止入口。运行新安装程序并沿用原位置。启动后查看资料库位置、原项目与最近成果。
- **从 1.0.1 迁移。** 保留并停止旧版，按新版提供的「导入 1.0.1 资料」入口导入旧库；账号和 API Key 在新版重新连接。
- **在应用内更新。** 在 **设置 → 帮助与诊断 → 选择更新包** 选择本地安装程序并填写 SHA-256。留存上一版安装程序和资料备份，更新失败时可按提示恢复。

应用程序和用户资料保存在独立目录。当前资料库的实际位置见 **设置 → 本地存储与恢复**。外部项目文件保存在你登记的目录。

## 常见问题

### 点击关闭后，任务为什么还在运行？

关闭窗口会把 Workdesk 收进系统托盘。双击托盘图标可回到原窗口。要关闭程序，从托盘菜单选 **退出 Workdesk**。有任务运行时，可继续等待或选择暂停后退出，再从原任务查看后续状态。

### 怎样卸载并保留资料？

退出 Workdesk 后，从 Windows 的 **已安装的应用** 或控制面板卸载。程序和自己创建的快捷方式会移除，个人资料与外部项目保留。需要迁移到另一台电脑时，先按[备份与恢复](handbook/use.md#backup)处理个人资料和外部项目原件。

### 应用打不开，或者更新后需要恢复？

先记下提示。若提示缺少 WebView2，可从 [Microsoft 官方页面](https://developer.microsoft.com/en-us/microsoft-edge/webview2/#download-section)取得 x64 离线安装组件。应用出现运行或恢复问题时，可按[故障速查](handbook/use.md#recovery)寻找原记录和回执。

### 模型账号、Key 和用量怎样处理？

用自己的账号或 API Key 连接。联网请求由选中的服务处理，费用按提供方规则结算。详见[连接方式](handbook/use.md#connections)和[用量与预算](handbook/use.md#usage)。

历史版本见 [GitHub Releases](https://github.com/hanamai0930/Workdesk/releases)。报告问题请附 Workdesk 版本、Windows 版本、复现步骤与实际结果，并移除密钥和私有资料。[提交问题](https://github.com/hanamai0930/Workdesk/issues/new/choose)
