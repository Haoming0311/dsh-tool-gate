# dsh-tool-gate

[![npm version](https://img.shields.io/npm/v/@hao0311/dsh-tool-gate)](https://www.npmjs.com/package/@hao0311/dsh-tool-gate)
[![npm downloads](https://img.shields.io/npm/dm/@hao0311/dsh-tool-gate)](https://www.npmjs.com/package/@hao0311/dsh-tool-gate)
[![license](https://img.shields.io/npm/l/@hao0311/dsh-tool-gate)](https://github.com/Haoming0311/dsh-tool-gate/blob/main/LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/Haoming0311/dsh-tool-gate)](https://github.com/Haoming0311/dsh-tool-gate)
[![dsh plugin](https://img.shields.io/badge/dsh-plugin-4B32C3)](https://awesome-dsh-plugin.com/p/Haoming0311/dsh-tool-gate/)


> 中文完整说明见 [README.zh-CN.md](README.zh-CN.md)：看清工具定义占了多少上下文，把从不用的整组折掉。

**See what your tools actually cost, and fold away the ones you never call.**

A [DeepSeek Harness](https://github.com/deepseek-ai/dsh) plugin. One tool, `tool_gate`,
that reports every tool group's token bill and its real call count — and lets you fold
the dead weight out of the current session's context.

```
| 组 | 工具数 | 约 token | 近 90 天调用 | 可折 | 状态 |
|---|---:|---:|---:|:--:|---|
| 定时任务 (schedule) | 4 | 1.2K | 36 | ✓ | 建议折叠 |
| 子代理 (subagent)   | 6 | 1.5K | 866 | ✓ |      |
| 核心（不折） (core) | 15 | 3.2K | 45760 | — |  |
```

## The bill nobody shows you

You install a plugin because it does one thing you need. What you quietly also install is
every tool definition it ships — JSON schemas, descriptions, parameter trees — and every
single request to the model carries all of it. Not once. Every turn, every step, forever.

The plugins that hurt most are the ones you use least. A document suite you open twice a
month can outweigh every tool you use a hundred times a day. On my machine, before I
started measuring:

| | tools | tokens |
|---|---:|---:|
| Office suite (5 plugins) | 52 | **~50K** |
| everything else | 65 | ~13K |
| **context window** | | **128K** |

Fifty thousand tokens of the window, permanently rented by a suite that answered **6 tool
calls in three months**. That is 40% of the model's memory spent on tools that mostly sit
still.

**Expected savings (measured on my machine; yours will differ):** the Office suite alone
was ~50K tokens out of a 128K window — folding groups you never call can free roughly
**30–60%** of the tool-definition budget in a typical setup (here up to **~40%** from a
single group). Instead of guessing what eats the context, one `tool_gate action=scan`
prints the bill, and `off` drops the dead weight from the next step — expect to skip most
of the manual plugin toggling and trial-and-error, saving an estimated **80%+** of the
cleanup time.

You cannot see this from inside the chat, and no plugin will tell you, because a plugin
author is not incentivised to say "my schemas cost you 3,500 tokens a turn". So this
plugin says it for them.

## What it does

One tool, five actions:

| action | what you get |
|---|---|
| `scan` | every group: tool count, estimated tokens, calls in the last N days, whether it can be folded |
| `suggest` | only the groups worth folding (big and idle) |
| `off` | fold a group out of this session — its definitions stop being sent |
| `on` | unfold it |
| `status` | what is folded right now, and roughly how much that saves |

Groups are heuristics, defined in one array (`DEFAULT_GROUPS` in `index.js`): `subagent`,
`workflow`, `schedule`, `session`, `context`, `wincu`, `kimi`, `tts`, `output`, `meta`,
`timebox`, `jobs`, `office`, `core`. Anything unmatched lands in `other`. `core` and the
gate tool itself are never foldable — fold the gate and you cannot ask it to unfold itself.

## It learns which groups are habits

The 90-day call count answers "how much do you use this overall". It does not answer the
question that decides whether folding is safe: **is this a one-off job, or a habit?** Fifty
calls in one afternoon and fifty calls spread over ten days look identical in a total, and
they are not the same thing.

So every `scan`/`suggest`/`status` also looks at the recent window: a group with **≥10 calls
across ≥3 distinct days in the last 14 days** is promoted into a learned allowlist
(`~/.dsh/tool-gate/allowlist.json`). From then on it is marked white-listed instead of
"suggested", and `off` refuses it unless you pass `force: true`. The allowlist survives
restarts, so the suggestions get quieter the longer you use it, instead of nagging about the
same group every session.

That is the whole feedback loop: use it, it stops suggesting you throw it away. Nothing is
ever folded on its own.

## The honest part: caching

Folding a group changes the tool array, which invalidates the prompt prefix **once**. After
that the prefix is stable again and hits cache normally. Unfolding is the same one-time cost.

So the arithmetic that matters is not "does folding cost a rebuild" but "how often do you
toggle". A tool group you enable twice a month costs one rebuild twice a month and is
otherwise pure savings. A group you toggle every turn is a bad citizen — that is what
`suggest` filters for, and why the default is *report, don't act*.

## Why not `defer_loading`?

DSH has a `deferLoading` flag that looks like the perfect answer: the definition stays out
of context until the model asks for it, so no prefix change, no cache loss. I measured it
against the real API instead of trusting the shape of it:

| attempt | result |
|---|---|
| tool sent normally | 200, model calls it, **1191 input tokens** |
| same tool, `defer_loading: true` | 200, model does **not** see it, **264 input tokens** |
| deferred + activation block (`tool_addition` / `tool_reference`) | **422** `unknown variant 'tool_addition', expected 'text'` |
| …with 4 plausible `anthropic-beta` headers | **422**, all of them |

The saving is real. The problem is that the tool then becomes unreachable: DeepSeek's
Anthropic-compatible endpoint does not implement the tool-reference activation block that
would ever make the model able to call it. A deferred tool is a cheaper tool you can never
use. So this plugin uses `tools.restrict()`, which works everywhere, and pays one prefix
rebuild when you actually toggle.

(On a genuine Anthropic route the deferred path probably does work end to end. This plugin
does not ship it yet; if you want it, the probe script is the places to start.)

## Install

```bash
# from npm, into the profile you name
dsh plugin add @hao0311/dsh-tool-gate --profile web

# or from source
git clone https://github.com/Haoming0311/dsh-tool-gate
dsh plugin add ./dsh-tool-gate --profile web
```

Restart `dsh web` once (a newly added bundle is read at startup), then ask:

> 看下工具定义占了多少，哪些能折？

or call it directly: `tool_gate action=scan`.

## Catalog permission scan explained

Catalog scan flags "write files / read files / environment variables": `index.js` reads `DSH_HOME` / `DSH_PLUGIN_USAGE_DIR` to locate local usage logs, reads statistics, and writes the confirmed fold allow-list to a local JSON file. No network calls, no API keys.

## 目录权限扫描说明

目录静态扫描标出「写文件 / 读文件 / 环境变量」：`index.js` 读取 `DSH_HOME` / `DSH_PLUGIN_USAGE_DIR` 定位本机用量日志，读取统计并把用户确认的折叠白名单写回本机 JSON；无网络请求、不读 API 密钥。


## Your numbers will differ from mine

They should. The whole point is that the table is computed from **your** registry and
**your** call log, not from a hardcoded ranking. What the plugin assumes:

- **Call counts come from [`dsh-plugin-usage`](https://www.npmjs.com/package/dsh-plugin-usage)'s
  log** (`~/.dsh/plugin-usage/calls-YYYY-MM.jsonl`, fields `t` timestamp / `n` tool name).
  No log, no counts — the table then shows tokens only, and `suggest` stays quiet rather
  than guessing. Any other source of truth can replace `readCallCounts()`.
- **Token counts are estimated**, not tokenized: CJK 1.6 chars/token, ASCII 4 chars/token.
  Good enough for ranking, ±10% on absolutes. Tokenizers differ per provider anyway.
- **Groups are a guess about your workflow.** Mine: Chinese UI, a Windows desktop-control
  MCP, browser bridge, Office occasionally. Yours may have no Office and three that I have
  never heard of — edit `DEFAULT_GROUPS`, or leave them in `other` and fold nothing there.

## Limits

- Fold state lives in memory, per agent, for the process lifetime. A restart forgets it.
- Folding affects the session that called it, not the profile. Another chat is untouched.
- It cannot fold a tool it cannot name: plugins that register tools late (after the first
  step) show up on the next `scan`.
- It never folds itself, `run_code`, or the `core` group.

## Feedback & Star

If a tool group is misclassified or folding misbehaves, open an [issue](https://github.com/Haoming0311/dsh-tool-gate/issues). If it saved you context or time, a [⭐ Star](https://github.com/Haoming0311/dsh-tool-gate) helps others find it.

## License

MIT
