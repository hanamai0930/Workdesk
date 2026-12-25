# Workdesk 2.1.4 安装与升级

## 第一次安装

1. 适用目标为 Windows 10 1809 及以上 x64、Windows 11 x64。完整解压分发包，保留 partners 文件夹。比对 SHA256SUMS.txt 后运行 Workdesk-Setup-2.1.4-x64.exe。
2. 安装到当前用户的空目录，默认位置为 %LOCALAPPDATA%\Programs\Workdesk。安装器检查 Visual C++ v14 x64，缺少 WebView2 时调用随附离线安装程序。
3. 在「选择工作伙伴」中按需勾选，或点「导入本地补充包…」选择 .wdpa。可跳过选装，以后从开始菜单打开「伙伴管理」。请使用自己的模型账号或 API Key。
4. 打开 Workdesk，在「设置 → 伙伴连接」核对可用连接。用 Chat 与伙伴讨论，切到 Work 发出委托。没有模型连接时可先使用资料空间和本地文档功能。Office 转 PDF 和工作簿重算可自行安装「文档组件」中的 LibreOffice。
5. 开始菜单中的「Workdesk 使用指南」可离线阅读。若只需文档，解压 Workdesk使用指南.zip 后打开 Workdesk使用指南.html。

## 升级与卸载

**从 2.1.3 或更早版本重装会永久清空旧任务。** 旧任务格式不兼容。先把需要的资料和成果另存到 Workdesk 资料库以外，处理运行中的工作，再从系统托盘退出。双击安装包，核对版本和目录，读完红色提示并勾选确认后点击「重装」。向导先卸载旧版 Workdesk 本体，再安装新版。不会静默清空资料。

本次只保留账号、密钥引用及账号连接。旧任务、聊天、项目登记、草稿、程序内成果记录和其他设置会清空。原有工作端及其登录资料、外部项目文件和另存的备份不受影响。已手动卸载但原位置留有旧资料时，同样需要确认。其他安装的资料不会合并。

**首次安装与后续更新**　新用户选择「安装」。从 2.1.4 开始，使用更高版本的兼容安装包时选择「更新」，同版本选择「修复」。这两种方式都保留资料和工作端。安装到较低版本会提示「回退」。需要换目录时，选择另一个空目录。更新前仍建议先备份。日常从 Windows 卸载只移除 Workdesk 本体和所属快捷方式，兼容资料可在原目录重装时沿用。

在「工作与记录 → 任务」或「项目与工作区 → 进入项目任务与对话」点「删除任务」，核对任务名称后确认。删除任务会移除任务登记及其合作对话。单独保存的聊天、执行记录、成果和磁盘文件会保留。只删除对话也会保留原任务。仍在运行、状态未明或有待处理计划的任务要先处理完毕。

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
