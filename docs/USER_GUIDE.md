# Workdesk 使用指南

Workdesk 是面向 Windows 的本地 AI 工作台。你可以带着材料找伙伴讨论，把明确的工作交给一个或多个官方工作端，再回到项目里打开交付的那一版文件。

本指南对应 2026 年 12 月的开发版。第一次使用，可以从一次聊天开始；想让伙伴改文件，则从练习项目和工作连接开始。

![三册展开的手册，分别呈现对话、工作材料和底层连接图。](assets/handbook/cover.png)

<!-- md-navigation -->

[打开离线 HTML 封面](Workdesk使用指南.html) · [第一层　认识 Workdesk](handbook/about.md) · [第二层　使用 Workdesk](handbook/use.md) · [第三层　架构与原理](handbook/inside.md)

<!-- end-md-navigation -->

## 按眼前要做的事找章节

| 我想…… | 从这里开始 |
| --- | --- |
| <a id="chapter-1"></a>第一次打开，先试一件小事 | [启动桌面，找到今天的工作](handbook/use.md#start) |
| <a id="chapter-2"></a>让自己已有的账号派上用场 | [四种连接方式](handbook/use.md#connections) |
| <a id="chapter-3"></a>搞清聊天、讨论和 Work 怎样分工 | [一张预算表，四种工作方式](handbook/about.md#four-ways) |
| <a id="chapter-4"></a>读附件、追问，或者回到官网里的谈话 | [普通 API 聊天](handbook/use.md#api-chat) · [官网聊天](handbook/use.md#web-chat) |
| <a id="chapter-5"></a>请一位伙伴修改文件并交回可编辑版本 | [独立 Work](handbook/use.md#independent) · [预算表练习](handbook/use.md#workbook) |
| <a id="chapter-6"></a>用不同伙伴分工、检查、接着做 | [合作 Work](handbook/use.md#cooperation) · [项目统筹](handbook/use.md#coordination) |
| <a id="chapter-7"></a>找回上周交付的那一版 | [项目与材料版本](handbook/use.md#projects) · [成果怎样验收](handbook/about.md#acceptance) |
| <a id="chapter-8"></a>一边看资料一边写，或核对模型的引用 | [右栏与资料空间](handbook/use.md#resources) · [文献与引用](handbook/use.md#references) |
| <a id="chapter-9"></a>给新任务准备场景、Skills 或 MCP 工具 | [配置扩展与核对本轮启用项](handbook/use.md#extensions) |
| <a id="chapter-10"></a>查用量，弄清哪些是实收、哪些是估算 | [用量与预算](handbook/use.md#usage) · [用量归属原理](handbook/inside.md#accounting) |
| <a id="chapter-11"></a>约定下次运行时间，给持续工作设上限 | [计划、预约与持续目标](handbook/use.md#usage) |
| <a id="chapter-12"></a>迁移资料，或为重要项目留备份 | [备份与恢复](handbook/use.md#backup) |
| <a id="chapter-13"></a>处理断线、未返回的操作和报修 | [退出、重开与故障速查](handbook/use.md#recovery) · [维护中心](handbook/use.md#maintenance) |
| <a id="chapter-14"></a>找快捷键、了解适用版本或修改程序 | [启动与键盘操作](handbook/use.md#start) · [源码地图](handbook/inside.md#source-map) · [开发交接与指南构建](handbook/inside.md#contribute) |

## 版本与阅读方式

这份指南按开发分支 `codex/v2-dev` 撰写，行为基线对应 2026 年 12 月 3 日完成使用质量审计的实现 `30c0e018f718`，公开源码基线为 `7e85acc2943b`。型号、账号额度、官网页面和工作端附带的工具随实际连接变化，操作卷说明如何在自己的实例核对。界面图片取自隔离样例；原理图为源码关系示意。

HTML 的封面和三层正文各有独立文件；从顶栏切换，或复制某一章的网址直接打开。每层提供可检索的本卷目录、上一章和下一章，图片支持放大。Markdown 同样分三卷，各卷开头列出章名。整套图文可离线阅读，复制或转交时请保留 `handbook` 和 `assets/handbook` 的相对位置。
