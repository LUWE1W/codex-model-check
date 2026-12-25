# Codex 当前会话模型指纹检测

在要检查的 Codex 对话里发送 `$codex-model-check 检测一次当前会话的模型指纹`。Skill 会调用 [ModelTrace Guard](https://github.com/xqy2006/ModelTrace/tree/main/codex-plugin/modeltrace-guard) 创建临时分支，比较本次输出与参考库，报告首位候选、权重、用量和清理状态。

| 在目标会话中发送 | 实际操作 |
| --- | --- |
| `$codex-model-check 只检查 Hooks 授权和启用状态` | 核对模型、插件文件、钩子与已有监测，不发起模型采样 |
| `$codex-model-check 检测一次当前会话的模型指纹` | 先自检，再用当前模型、服务商和推理档位采样一次，结束后停止这次检测 |

**用量与隐私**　临时分支会沿用本会话已保存的上下文，向当前配置的模型服务发出请求。长会话可能消耗较多输入额度，缓存命中量以实际回执为准。评分使用插件随附的本地指纹库。脚本不要求提供 API Key，不修改钩子授权或模型配置。

## 1. 安装

需要 Node.js 18 以上、Git、已登录的 Codex 和支持原生临时分支及异步钩子的 Codex 运行时。此版本使用 **ModelTrace Guard 0.1.8** 的内部接口。上游实现见 [对应源码](https://github.com/xqy2006/ModelTrace/tree/9dfc8ae9e6a162b5a7f27e088bf7db7e2ecca6ab/codex-plugin/modeltrace-guard)。本仓库不打包上游代码和指纹库。

### 安装 Guard

已经装好 0.1.8 时跳过。Windows 的 PowerShell 可以用以下 npm 入口。如果终端中能直接调用 `codex`，可跳过变量赋值，并将下面两条安装命令中的 `& $cli` 换成 `codex`。

```powershell
$cli = "$env:APPDATA\npm\codex.cmd"
& $cli plugin marketplace add xqy2006/ModelTrace
& $cli plugin add modeltrace-guard@modeltrace --json
```

核对安装输出中的版本。脚本只加载指定版本，避免自动选错接口。若上游默认版本已变化，可在独立目录检出上述源码版本，使用 `codex plugin marketplace add .` 注册本地源。不要覆盖已有插件来源。

### 安装本 Skill

有此私有仓库访问权限的用户可在 Codex 中发送下面这句。

> 请用 $skill-installer 从 LUWE1W/codex-model-check 安装 skills/codex-model-check，使用 Git 方式访问私有仓库。

或在一个空闲目录中手动安装。以下命令不覆盖已安装的同名技能。

```powershell
git clone https://github.com/LUWE1W/codex-model-check.git
if ($LASTEXITCODE -ne 0) { throw 'Git 克隆失败，请检查仓库访问权限。' }
$root = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { "$HOME\.codex" }
$dest = Join-Path $root 'skills\codex-model-check'
if (Test-Path -LiteralPath $dest) { throw '目标技能已存在，请先核对版本。' }
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest) | Out-Null
Copy-Item -LiteralPath '.\codex-model-check\skills\codex-model-check' -Destination $dest -Recurse
```

## 2. 本人确认钩子权限

在 PowerShell 进入常用项目目录，运行 `& "$env:APPDATA\npm\codex.cmd"`。若启动时出现钩子审阅提示，选择第一项进入列表。已经在 Codex CLI 内时直接输入 `/hooks`。

| 必需事件 | 对应模式 |
| --- | --- |
| PreToolUse | 同步，禁止检测分支执行工作工具 |
| SessionStart | 异步 |
| UserPromptSubmit | 异步 |
| PostToolUse | 异步 |

1. 选中事件后按 **Enter**。条目可能显示为 `Unnamed hook`，先确认来源是 `modeltrace-guard`，命令包含 `guard.mjs`。
2. 在具体条目上核对命令，认可后按 **t** 信任。事件总览上的 **t** 可能会信任所有待处理项。受信任的钩子能在沙箱外运行。
3. 确认条目同时显示 `Trusted` 和 `[x]`。若已信任但显示 `[ ]`，按一次空格启用。已显示 `[x]` 时不要再切换。
4. 按 **Esc** 返回，逐项完成。安装后在新任务中确认技能已加载，再回到目标会话执行自检。详见 [Codex 钩子说明](https://learn.chatgpt.com/docs/hooks)。

## 3. 读懂结果

以 Guard 的 `outcome` 为准。`accepted` 只说明样本被接收。首位候选的权重表示相对匹配程度，不能证明模型身份、历史请求路由或推理能力。不同上下文、采样语言、样本数的分值不宜直接比较。

| 字段 | 含义和处理 |
| --- | --- |
| `compatible` | 本次分支指纹与所选型号相符 |
| `inconclusive` | 证据不足，即使候选不同也不能认定换模 |
| `difference_signal`、`repeated_difference` | 存在差异线索，核对配置与采样条件 |
| `busy: true` | 原任务在监测、已锁定或有未读提醒，先查看 Guard 状态 |
| `canRun: false` | 检查型号是否收录，以及四项钩子的信任、启用和模式 |
| `cleanup: deleted` | 基准副本已删除。若为 pending、blocked 或 unconfirmed，请检查本机清理记录 |

单次检测单独使用 Guard 数据目录下的 `manual/<随机标识>`。默认根目录为 `~/.codex/modeltrace-guard`，也可由 `MODELTRACE_GUARD_DATA` 指定。目录内可能保存原始样本和任务元数据，请勿提交或公开。退出码 0 表示自检通过或采样完成，1 表示运行错误，2 表示前置条件不满足，3 表示未取得有效样本或未确认清理。出现差异时脚本保留本地提醒，不自动追加推理请求。

## 本地验证

在仓库根目录运行下列离线测试，无需安装 npm 依赖。实际自检须由目标 Codex 会话调用，普通终端缺少任务标识时脚本会退出。

```sh
node --test tests/check.test.mjs
node --check skills/codex-model-check/scripts/check.mjs
```

要停用本 Skill，可将已安装的 `codex-model-check` 文件夹移出技能目录。Guard 是独立插件，若仍有任务使用它，保留其配置。
