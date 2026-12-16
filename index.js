/**
 * @local/dsh-tool-gate — 工具分组、体检与按需折叠。
 *
 * 目的：模型每轮都要看全部工具定义（本机 60 个工具约 13K token，开 Office 时 64K）。
 * 这个插件把工具按用途分组，报出「每组占多少 token、最近 90 天被调用多少次」，
 * 并允许模型/用户把用得少的组从**当前会话**的工具列表里折掉，立刻少占上下文。
 *
 * 路线（2026-11-24 实测确定，见 README「为什么不用 defer_loading」）：
 *   用 `agent.ctx.tools.restrict({ deny })` 折叠。切换时工具的数组变化一次，
 *   前缀重建一次；之后稳态不变，缓存正常命中。
 *   DeepSeek 的 Anthropic 兼容层拒绝 `tool_addition` 系统块（422），
 *   所以 defer_loading「按需加载」那条路在 DeepSeek 上不可用，这里不用。
 *
 * 只依赖 node: 内置模块与 ctx 服务，不 import 任何 Harness 包。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const TOOL_NAME = 'tool_gate';
const DEFAULT_DAYS = 90;

/**
 * 持续优化：最近 WINDOW 天里「调用够多、而且散在够多天」的组，
 * 说明是长期习惯而不是一次性任务，自动加入白名单——以后不再建议折叠，
 * `off` 也会挡下来（要折得显式给 force）。白名单落盘，跨会话有效。
 */
const PROMOTE_WINDOW_DAYS = 14;
const PROMOTE_MIN_CALLS = 10;
const PROMOTE_MIN_DAYS = 3;

/** 永远不折叠的工具：折叠了自己就回不来了。 */
const PROTECTED = new Set([TOOL_NAME, 'run_code']);

/**
 * 默认分组。按工具名前缀/精确匹配归类，顺序即表格顺序。
 * 没归到任何组的工具落到「其他」，只展示、不建议折叠。
 */
const DEFAULT_GROUPS = [
  { id: 'subagent', label: '子代理', match: ['subagent', 'subagent_fork'] },
  { id: 'workflow', label: 'workflow 编排', match: ['workflow'] },
  { id: 'schedule', label: '定时任务', prefix: ['schedule_'] },
  { id: 'session', label: '会话检索', prefix: ['session_'] },
  {
    id: 'context',
    label: '上下文管理',
    match: ['compress', 'decompress', 'search_context', 'acp_status', 'acp_cache', 'acp_read_original_image'],
  },
  { id: 'wincu', label: '桌面控制 (MCP)', prefix: ['mcp__wincu__'] },
  { id: 'cua', label: '官方电脑操作', match: ['cua_run_code'] },
  { id: 'tencent-docs', label: '腾讯文档（按需）', prefix: ['mcp__tencent-docs__'] },
  { id: 'kimi', label: '浏览器桥', match: ['kimi_webbridge'] },
  { id: 'tts', label: '语音合成', match: ['mimo_tts'] },
  { id: 'output', label: '交付展示', match: ['present'] },
  { id: 'meta', label: '插件与目标', match: ['plugin_manager', 'plugin_usage', 'create_goal', 'get_goal', 'update_goal'] },
  { id: 'timebox', label: '时间盒', match: ['timebox'] },
  { id: 'jobs', label: '后台任务', prefix: ['job_'] },
  { id: 'office', label: 'Office 套件', prefix: ['office_', 'word_', 'excel_', 'ppt_', 'powerpoint_', 'docx_', 'xlsx_'] },
  { id: 'core', label: '核心（不折）', match: ['pwsh', 'read', 'edit', 'write', 'glob', 'grep', 'read_image', 'web_fetch', 'web_search'] },
];

/** 折叠建议阈值：token 够大、调用够少才建议。 */
const SUGGEST_MIN_TOKENS = 800;
const SUGGEST_MAX_CALLS = 30;

// ---------------------------------------------------------------- 路径

function dshHome() {
  const env = process.env.DSH_HOME;
  return env && env.trim() ? env.trim() : join(homedir(), '.dsh');
}

function usageDir() {
  const env = process.env.DSH_PLUGIN_USAGE_DIR;
  return env && env.trim() ? env.trim() : join(dshHome(), 'plugin-usage');
}

// ---------------------------------------------------------------- 体积估算

/**
 * 粗略 token 估算：CJK 1.6 字符/token、ASCII 4 字符/token、其它 2.5 字符/token。
 * 只用于排序与建议，绝对值 ±10% 不影响判断。
 */
export function estimateTokens(text) {
  let cjk = 0;
  let ascii = 0;
  let other = 0;
  for (const ch of String(text)) {
    const c = ch.codePointAt(0);
    if (c < 0x80) ascii += 1;
    else if ((c >= 0x2e80 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0x3000 && c <= 0x303f)) cjk += 1;
    else other += 1;
  }
  return cjk / 1.6 + ascii / 4 + other / 2.5;
}

/** 一个工具定义进上下文的大致体积。 */
export function toolTokens(tool) {
  const payload = {
    name: tool?.name ?? '',
    description: tool?.description ?? '',
    parameters: tool?.parameters ?? {},
  };
  return estimateTokens(JSON.stringify(payload));
}

// ---------------------------------------------------------------- 调用统计

function localDayKey(at) {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 从 plugin-usage 的 calls-YYYY-MM.jsonl 里统计调用次数，以及「哪几天用过」。
 * 返回：
 *   counts          Map<工具名, 调用次数>
 *   daysByTool      Map<工具名, Map<YYYY-MM-DD, 当天次数>>
 * 天数分布用来区分「一次性用了 50 次」和「连续一周每天都在用」。
 */
export function readCallStats(days = DEFAULT_DAYS, dir = usageDir(), now = Date.now()) {
  const counts = new Map();
  const daysByTool = new Map();
  const cutoff = now - days * 86400000;
  if (!existsSync(dir)) return { counts, daysByTool };
  let files = [];
  try {
    files = readdirSync(dir).filter((name) => /^calls-\d{4}-\d{2}\.jsonl$/.test(name));
  } catch {
    return { counts, daysByTool };
  }
  for (const file of files) {
    let text = '';
    try {
      text = readFileSync(join(dir, file), 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line) continue;
      let row = null;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      // 记录字段：t=时间戳(ms) n=工具名 c=callId s=session e=是否出错 ms=耗时
      const name = row?.n;
      if (typeof name !== 'string') continue;
      const at = Number(row?.t);
      if (Number.isFinite(at) && at < cutoff) continue;
      counts.set(name, (counts.get(name) ?? 0) + 1);
      if (Number.isFinite(at)) {
        let perTool = daysByTool.get(name);
        if (!perTool) {
          perTool = new Map();
          daysByTool.set(name, perTool);
        }
        const key = localDayKey(at);
        perTool.set(key, (perTool.get(key) ?? 0) + 1);
      }
    }
  }
  return { counts, daysByTool };
}

/** 只要次数时的简化版（保持旧导出可用）。 */
export function readCallCounts(days = DEFAULT_DAYS, dir = usageDir(), now = Date.now()) {
  return readCallStats(days, dir, now).counts;
}

// ---------------------------------------------------------------- 自动白名单

function allowlistFile() {
  return join(dshHome(), 'tool-gate', 'allowlist.json');
}

/** 读白名单：`{ [groupId]: { since, calls, days } }`。坏文件当空处理，不阻断工具。 */
export function loadAllowlist(file = allowlistFile()) {
  try {
    if (!existsSync(file)) return {};
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveAllowlist(allow, file = allowlistFile()) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(allow, null, 2)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** 一个组在窗口内的「次数 + 分布在几天」。 */
function windowStats(names, daysByTool, windowDays, now = Date.now()) {
  const cutoffDay = localDayKey(now - windowDays * 86400000);
  let calls = 0;
  const days = new Set();
  for (const name of names) {
    const perTool = daysByTool.get(name);
    if (!perTool) continue;
    for (const [day, n] of perTool) {
      if (day < cutoffDay) continue;
      calls += n;
      days.add(day);
    }
  }
  return { calls, days: days.size };
}

/**
 * 持续优化：把窗口内够高频、够分散的组写进白名单。
 * 只处理「本来可折」的组——核心组和受保护工具本来就不建议折，不用记。
 * 返回 { allow, promoted: [{ id, calls, days }] }。
 */
export function learnAllowlist(rows, daysByTool, { file = allowlistFile(), now = Date.now() } = {}) {
  const allow = loadAllowlist(file);
  const promoted = [];
  for (const row of rows) {
    if (!row.foldable || allow[row.id]) continue;
    const stats = windowStats(row.names, daysByTool, PROMOTE_WINDOW_DAYS, now);
    if (stats.calls >= PROMOTE_MIN_CALLS && stats.days >= PROMOTE_MIN_DAYS) {
      allow[row.id] = { since: new Date(now).toISOString(), calls: stats.calls, days: stats.days };
      promoted.push({ id: row.id, label: row.label, calls: stats.calls, days: stats.days });
    }
  }
  if (promoted.length > 0) saveAllowlist(allow, file);
  return { allow, promoted };
}

// ---------------------------------------------------------------- 分组

/** 按默认分组（或配置覆盖）把工具列表归类。 */
export function groupTools(tools, groups = DEFAULT_GROUPS) {
  const buckets = new Map();
  for (const group of groups) buckets.set(group.id, { ...group, tools: [] });
  const other = { id: 'other', label: '未分组', match: [], tools: [] };
  for (const tool of tools) {
    const name = tool.name;
    let placed = false;
    for (const group of groups) {
      const byExact = (group.match ?? []).includes(name);
      const byPrefix = (group.prefix ?? []).some((p) => name.startsWith(p));
      if (byExact || byPrefix) {
        buckets.get(group.id).tools.push(tool);
        placed = true;
        break;
      }
    }
    if (!placed) other.tools.push(tool);
  }
  const list = [...buckets.values()].filter((g) => g.tools.length > 0);
  if (other.tools.length > 0) list.push(other);
  return list;
}

/** 为一组工具算体积、调用数与建议。`allow` 里的组不再建议折叠。 */
export function describeGroups(toolList, counts, days = DEFAULT_DAYS, allow = {}) {
  return toolList.map((group) => {
    const tokens = group.tools.reduce((sum, tool) => sum + toolTokens(tool), 0);
    const calls = group.tools.reduce((sum, tool) => sum + (counts.get(tool.name) ?? 0), 0);
    const names = group.tools.map((tool) => tool.name);
    const foldable = !group.tools.some((tool) => PROTECTED.has(tool.name)) && group.id !== 'core';
    const allowlisted = Boolean(allow[group.id]);
    const suggest = foldable && !allowlisted && tokens >= SUGGEST_MIN_TOKENS && calls <= SUGGEST_MAX_CALLS;
    return {
      id: group.id,
      label: group.label,
      count: names.length,
      tokens: Math.round(tokens),
      calls,
      names,
      foldable,
      allowlisted,
      suggest,
    };
  });
}

function humanTokens(n) {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n);
}

/**
 * 本步真正被准入的工具数——`restrict` 的结果只体现在这一步的 toolSet 里，
 * `definitions()` 仍会列出被限制掉的名字。没有 toolSet 时返回 undefined。
 */
function admittedCount(exec) {
  try {
    const view = exec?.toolSet?.view?.(exec?.agent);
    return view ? view.size : undefined;
  } catch {
    return undefined;
  }
}

/** `other` 组里都是谁——不列出来用户只能猜哪条规则没覆盖到。 */function otherHint(rows) {
  const other = rows.find((row) => row.id === 'other');
  if (!other || other.count === 0) return '';
  const head = other.names.slice(0, 24).join('、');
  return `\n\n未分组（没法折，改 DEFAULT_GROUPS 可归类）：${head}${other.count > 24 ? ` 等 ${other.count} 个` : ''}`;
}

function formatTable(rows, folded = new Set(), days = DEFAULT_DAYS) {
  const lines = [
    `| 组 | 工具数 | 约 token | 近 ${days} 天调用 | 可折 | 状态 |`,
    '|---|---:|---:|---:|:--:|---|',
  ];
  for (const row of rows) {
    const state = folded.has(row.id) ? '已折叠' : row.allowlisted ? '白名单' : row.suggest ? '建议折叠' : '';
    lines.push(
      `| ${row.label} (${row.id}) | ${row.count} | ${humanTokens(row.tokens)} | ${row.calls} | ${row.foldable ? '✓' : '—'} | ${state} |`,
    );
  }
  return lines.join('\n');
}

/** 白名单段落：谁在里面、为什么。 */
function allowlistNote(allow, rows) {
  const ids = Object.keys(allow);
  if (ids.length === 0) return '';
  const detail = ids.map((id) => {
    const row = rows.find((item) => item.id === id);
    const meta = allow[id] ?? {};
    const label = row?.label ?? id;
    return `${label} (${id})：${meta.calls ?? '?'} 次 / ${meta.days ?? '?'} 天`;
  });
  return `自动白名单（近 ${PROMOTE_WINDOW_DAYS} 天 ≥${PROMOTE_MIN_CALLS} 次且分布在 ≥${PROMOTE_MIN_DAYS} 天，不再建议折叠）：${detail.join('、')}。`;
}

/**
 * 按可信度收集「这个会话现在能看见哪些工具定义」。
 *
 * `definitions()` 的行为取决于参数：不给 scope 只看全局注册，给了 scope 看该
 * agent 的可见集合，再给当步的 toolSet 才会带上条件注册（`when`）。本机实测：
 * 只调无参版本会漏掉 pwsh / read / 子代理 / 定时任务这一批——它们不在全局层。
 * 所以三种调法都试一遍取并集，宁可多算体积也不要漏报。
 */
function collectDefinitions(hostTools, agentTools, exec) {
  const scope = exec?.agent;
  const toolSet = exec?.toolSet;
  const byName = new Map();
  const attempts = [
    [agentTools, [scope, toolSet]],
    [agentTools, [scope]],
    [agentTools, []],
    [hostTools, [scope, toolSet]],
    [hostTools, []],
  ];
  for (const [registry, args] of attempts) {
    if (!registry) continue;
    // DSH 0.3 起工具注册表用 getAll(scope?)；旧版是 definitions(scope?, toolSet?)。
    // getAll 只接受一个 scope，多传的 toolSet 会被忽略；两个方法都试，取并集。
    const calls = [];
    if (typeof registry.getAll === 'function') calls.push(() => registry.getAll(...args.slice(0, 1)));
    if (typeof registry.definitions === 'function') calls.push(() => registry.definitions(...args));
    for (const read of calls) {
      try {
        for (const tool of read()) {
          if (tool?.name && !byName.has(tool.name)) byName.set(tool.name, tool);
        }
      } catch {
        /* 这个调法不被支持，继续试下一种 */
      }
    }
  }
  return byName;
}

/** 旧版只接受全局注册的工具名；新版 getAll()/restrict 直接按 agent 作用域工作。 */
function globalNames(hostTools) {
  try {
    if (typeof hostTools.getAll === 'function') {
      return new Set(hostTools.getAll().map((tool) => tool.name));
    }
    return new Set(hostTools.definitions().map((tool) => tool.name));
  } catch {
    return new Set();
  }
}

// ---------------------------------------------------------------- 生命周期

/** agentId → Map(groupId → dispose) */
const folded = new Map();

function agentKey(exec) {
  const agent = exec?.agent;
  return agent?.id ?? agent?.sessionId ?? 'default';
}

function foldedFor(exec) {
  const key = agentKey(exec);
  let map = folded.get(key);
  if (!map) {
    map = new Map();
    folded.set(key, map);
  }
  return map;
}

export function buildTool(ctx) {
  return {
    name: TOOL_NAME,
    description:
      '列出工具分组各自占多少 token、近 N 天调用几次，并把用得少的组从本会话折掉。' +
      '会持续学习：最近 14 天调用 ≥10 次且分布在 ≥3 天的组自动进白名单，不再建议折叠（白名单存 ~/.dsh/tool-gate/allowlist.json）。' +
      'Inspect what tool groups cost in context and fold the idle ones. ' +
      'action: scan 看表 / suggest 只看建议 / off 折(group|groups) / on 展开 / status 看状态。' +
      '折叠会改工具列表，下一次请求重建一次前缀，之后稳定命中缓存。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['scan', 'suggest', 'status', 'off', 'on'], description: '要做什么' },
        group: { type: 'string', description: '单个组 id（off / on 时用）' },
        groups: { type: 'array', items: { type: 'string' }, description: '多个组 id' },
        days: { type: 'number', description: '调用统计回看天数，默认 90' },
        force: { type: 'boolean', description: '白名单里的组也要折时才给 true（off 用）' },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', description: '可直接阅读的表格或说明' },
          folded: { type: 'array', items: { type: 'string' }, description: '当前已折叠的组' },
          saved: { type: 'number', description: '折叠后估算省下的 token' },
        },
        required: ['text'],
      },
      render(_args, value) {
        return [{ type: 'text', text: value.text }];
      },
    },
    async execute(args, exec) {
      const action = String(args?.action ?? 'scan');
      const days = Number.isFinite(args?.days) ? Number(args.days) : DEFAULT_DAYS;
      // 多种 definitions() 调法的并集：宿主层只看得到全局注册的那部分，
      // 模型实际能看见的集合（含各 bundle 在 agent 作用域注册的工具）要带 scope / toolSet。
      const hostTools = ctx.tools;
      const agentTools = exec?.agent?.ctx?.tools ?? hostTools;
      const byName = collectDefinitions(hostTools, agentTools, exec);
      const tools = [...byName.values()];
      const names = tools.map((tool) => tool.name);
      const stats = readCallStats(days);
      const counts = stats.counts;
      const grouped = groupTools(tools, DEFAULT_GROUPS);
      // 先按原始口径算一遍，据此学习白名单；再带着白名单重算建议。
      const learned = learnAllowlist(describeGroups(grouped, counts, days), stats.daysByTool);
      const allow = learned.allow;
      const rows = describeGroups(grouped, counts, days, allow);
      const map = foldedFor(exec);
      const current = new Set(map.keys());

      if (action === 'scan' || action === 'suggest') {
        const visible = action === 'suggest' ? rows.filter((row) => row.suggest || current.has(row.id)) : rows;
        const total = rows.reduce((sum, row) => sum + row.tokens, 0);
        const foldedTokens = rows.filter((row) => current.has(row.id)).reduce((sum, row) => sum + row.tokens, 0);
        const admitted = admittedCount(exec);
        const head = `当前 ${names.length} 个工具定义，合计约 ${humanTokens(total)} token${current.size > 0 ? `，其中已折叠 ${humanTokens(foldedTokens)}` : ''}。${admitted === undefined ? '' : `本步实际准入 ${admitted} 个（折掉的已不在模型看到的工具里）。`}调用数取自本机 plugin-usage 记录（近 ${days} 天）。`;
        const learnedNote =
          learned.promoted.length > 0
            ? `\n\n刚加入白名单（用得多，不再建议折）：${learned.promoted.map((item) => `${item.label} ${item.calls} 次 / ${item.days} 天`).join('、')}。`
            : '';
        const tail =
          action === 'suggest' && visible.length === 0
            ? '\n\n没有值得折叠的组：都在用，或体积太小。'
            : `${otherHint(rows)}\n\n折叠：\`tool_gate action=off group=<id>\`；展开：\`tool_gate action=on group=<id>\`。`;
        const allowNote = allowlistNote(allow, rows);
        return {
          text: `${head}${learnedNote}${allowNote ? `\n\n${allowNote}` : ''}\n\n${formatTable(visible, current, days)}${tail}`,
          folded: [...current],
        };
      }

      if (action === 'status') {
        const parts = [];
        if (map.size === 0) parts.push('当前没有折叠任何组：全部工具定义都在上下文里。');
        else {
          const detail = rows
            .filter((row) => current.has(row.id))
            .map((row) => `- ${row.label} (${row.id})：${row.count} 个工具，约 ${humanTokens(row.tokens)} token`);
          parts.push(`已折叠 ${map.size} 个组：\n${detail.join('\n')}`);
        }
        const allowNote = allowlistNote(allow, rows);
        if (allowNote) parts.push(allowNote);
        return { text: parts.join('\n\n'), folded: [...current] };
      }

      if (action === 'off' || action === 'on') {
        const wanted = [...new Set([args?.group, ...(Array.isArray(args?.groups) ? args.groups : [])].filter(Boolean).map(String))];
        if (wanted.length === 0) return { text: '需要 group 或 groups 参数，例如 `tool_gate action=off group=office`。', folded: [...current] };
        const agentCtx = exec?.agent?.ctx;
        if (!agentCtx?.tools || typeof agentCtx.tools.restrict !== 'function') {
          return { text: '这个调用没有 agent 作用域，无法改工具列表（只能在会话里用）。', folded: [...current] };
        }
        const knownGlobal = globalNames(hostTools);
        const done = [];
        const skipped = [];
        for (const id of wanted) {
          const row = rows.find((item) => item.id === id);
          if (!row) {
            skipped.push(`${id}：没有这个组或组内没有工具`);
            continue;
          }
          if (action === 'on') {
            const dispose = map.get(id);
            if (!dispose) {
              skipped.push(`${id}：本来就没折叠`);
              continue;
            }
            try {
              dispose();
            } catch (error) {
              skipped.push(`${id}：展开失败 ${error?.message ?? error}`);
              continue;
            }
            map.delete(id);
            done.push(`${id}：已展开 ${row.count} 个工具（约 +${humanTokens(row.tokens)} token）`);
            continue;
          }
          if (!row.foldable) {
            skipped.push(`${id}：不可折叠（核心工具或含受保护工具）`);
            continue;
          }
          if (row.allowlisted && args?.force !== true) {
            const meta = allow[id] ?? {};
            skipped.push(
              `${id}：在自动白名单里（近 ${PROMOTE_WINDOW_DAYS} 天 ${meta.calls ?? '?'} 次 / ${meta.days ?? '?'} 天），确实要折请加 force=true`,
            );
            continue;
          }
          if (map.has(id)) {
            skipped.push(`${id}：已经折叠`);
            continue;
          }
          const protectableNames = row.names.filter((name) => !PROTECTED.has(name));
          // 新版 restrict({ deny }) 接受任意名字（含作用域内注册的工具），无需全局名过滤。
          const modernApi = typeof agentCtx.tools.getAll === 'function';
          const deny = modernApi ? protectableNames : protectableNames.filter((name) => knownGlobal.has(name));
          if (deny.length === 0) {
            skipped.push(`${id}：这些工具不是全局注册的（restrict 只认全局名），这个组折不了`);
            continue;
          }
          try {
            const dispose = agentCtx.tools.restrict({ deny });
            map.set(id, dispose);
            const partial = protectableNames.length - deny.length;
            done.push(
              `${id}：已折叠 ${deny.length} 个工具（约 -${humanTokens(row.tokens)} token）${partial > 0 ? `；另有 ${partial} 个非全局工具折不了` : ''}`,
            );
          } catch (error) {
            skipped.push(`${id}：折叠失败 ${error?.message ?? error}`);
          }
        }
        const saved = rows.filter((row) => map.has(row.id)).reduce((sum, row) => sum + row.tokens, 0);
        const parts = [done.length > 0 ? done.map((line) => `- ${line}`).join('\n') : '没有改动。'];
        if (skipped.length > 0) parts.push(`跳过：\n${skipped.map((line) => `- ${line}`).join('\n')}`);
        parts.push(`已折叠 ${map.size} 个组，估算省下约 ${humanTokens(saved)} token（下次请求生效）。`);
        return { text: parts.join('\n\n'), folded: [...map.keys()], saved };
      }

      return { text: `未知 action：${action}`, folded: [...current] };
    },
  };
}

export function apply(ctx) {
  try {
    ctx.tools.register(buildTool(ctx));
  } catch (error) {
    ctx.logger?.warn?.(`dsh-tool-gate: 工具注册失败：${error?.message ?? error}`);
  }
  ctx.on('dispose', () => {
    for (const map of folded.values()) {
      for (const dispose of map.values()) {
        try {
          dispose();
        } catch {
          /* 进程退出路径，忽略 */
        }
      }
    }
    folded.clear();
  });
}

export const name = 'tool-gate';
export const inject = ['tools'];
