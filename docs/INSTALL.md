# Workdesk 2.1.3 安装与升级

## 第一次安装

1. 适用目标为 Windows 10 1809 及以上 x64、Windows 11 x64。完整解压分发包，保留 partners 文件夹。比对 SHA256SUMS.txt 后运行 Workdesk-Setup-2.1.3-x64.exe。
2. 安装到当前用户的空目录，默认位置为 %LOCALAPPDATA%\Programs\Workdesk。安装器检查 Visual C++ v14 x64，缺少 WebView2 时调用随附离线安装程序。
3. 在「选择工作伙伴」中按需勾选，或点「导入本地补充包…」选择 .wdpa。可跳过选装，以后从开始菜单打开「伙伴管理」。请使用自己的模型账号或 API Key。
4. 打开 Workdesk，在「设置 → 伙伴连接」核对可用连接。用 Chat 与伙伴讨论，切到 Work 发出委托。没有模型连接时可先使用资料空间和本地文档功能。Office 转 PDF 和工作簿重算可自行安装「文档组件」中的 LibreOffice。
5. 开始菜单中的「Workdesk 使用指南」可离线阅读。若只需文档，解压 Workdesk使用指南.zip 后打开 Workdesk使用指南.html。

## 升级与卸载

双击安装包时，向导会自动检查当前用户的安装记录。首次使用显示「安装 Workdesk」。已有安装显示「更新 Workdesk」，请核对当前版本、目标版本和程序目录，最后点击「更新」。同版本会提示覆盖，较旧的包会标明「回退」。原有伙伴继续保留，更新后需要增减伙伴时可勾选「管理工作伙伴」。

应用内更新优先使用「设置 → 帮助与诊断 → 选择更新包」，选择本地 EXE，填写发行说明中的 SHA-256。更新工具先检查旧包、创建备份并安全停机，失败时尝试恢复旧程序。应用内更新沿用当前安装位置。直接运行安装包前先备份资料与外部项目，处理进行中的工作和待核回执，从托盘退出。点窗口右上角 × 只会收进托盘。

**更改安装位置**　无需先卸载。打开安装程序，选择所需的空目录，例如 D:\Workdesk。旧目录名为 Workdesk-1.2 或 Workdesk-1.3 时，向导默认建议同级的 Workdesk。确认新旧路径后，安装器先复制新程序，再用原卸载程序移除旧程序。原连接、资料库、已装工作端和更新偏好继续保留在当前实例。新路径以前保留的其他资料不会被合并或覆盖。后续更新默认沿用您选定的位置。

1.0.1 可在旧版关闭、新资料库尚未使用时选择导入，原库保留，账号和密钥单独连接。卸载保留实例资料和外部项目。原址重装时按提示确认是否沿用保留的资料。

## 离线工作端

| 伙伴 | 官方工作端 | 工作端版本 | 文件名中的标识 |
| --- | --- | --- | --- |
| ChatGPT (Codex) | Codex | **0.174.0** | `codex-0.174.0` |
| DeepSeek | DeepSeek Harness | **0.2.2-rc.5** | `deepseek-0.2.2-rc.5` |
| Qwen | Qwen Code | **0.28.4** | `qwen-0.28.4` |
| Claude | Claude Code | **2.1.332** | `claude-2.1.332` |
| Grok | Grok Build 2 | **2.0.9** | `grok-2.0.9` |
| Gemini | Antigravity CLI | **1.5.25** | `gemini-1.5.25` |
| Kimi | Kimi Code CLI | **2.8.0** | `kimi-2.8.0` |
| GLM | ZCode Agent | **4.0.0** | `glm-4.0.0` |

主程序版本和工作端各自编号。请按伙伴和版本下载对应的完整文件。文件名末尾还有平台和发布标识，完整校验值见 SHA256SUMS.txt。

换目录升级需保留旧安装和恢复包，原版必须能够安全退出和卸载。程序和资料分开保存，可以在「设置 → 本地存储与恢复」核对当前资料库。如安装器提示缺少运行库，可从[微软下载 Visual C++ v14 x64](https://aka.ms/vc14/vc_redist.x64.exe)。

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
