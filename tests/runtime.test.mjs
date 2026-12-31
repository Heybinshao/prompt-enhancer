// prompt-enhancer 运行时行为测试（v1.8.1 起）
// 跑法：node tests/runtime.test.mjs
//
// 为什么有这一层：regression.test.mjs 全是「源码字符串断言」——它能防回退，
// 但证明不了行为。这个文件把 desktop/plugin.js 原样搬到一个临时目录、把三个
// import 换成桩，然后真的调用里面的函数（pin 存储、降级重试、护栏、上限）。
// 仍然不渲染 React 组件（那要 jsdom），但把「逻辑被改坏」这一半挡住了。

import assert from 'node:assert'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const results = []
function test(name, fn) {
  try {
    fn()
    results.push([name, 'PASS'])
  } catch (e) {
    results.push([name, 'FAIL: ' + e.message])
  }
}
async function testAsync(name, fn) {
  try {
    await fn()
    results.push([name, 'PASS'])
  } catch (e) {
    results.push([name, 'FAIL: ' + e.message])
  }
}

// ── 桩：SDK / react / jsx ────────────────────────────────────────────────
const SDK_STUB = `
export const COMPOSER_AREAS = { actions: 'composer.actions' }
const noop = () => null
export const Button = noop
export const Codicon = noop
export const DropdownMenu = noop
export const DropdownMenuContent = noop
export const DropdownMenuItem = noop
export const DropdownMenuTrigger = noop
export const ModelCatalogMenu = noop
export const SegmentedControl = noop
export const Tip = noop
export const ModelMenuCloseContext = { Provider: noop }
export const usePluginI18n = () => (key) => key
export const host = {
  state: {
    activeSessionId: { get: () => null },
    focusedSessionProfile: { get: () => 'default' }
  },
  notify: () => {},
  getGateway: () => null,
  composer: null
}
`
const REACT_STUB = `
export const useCallback = (fn) => fn
export const useEffect = () => {}
export const useLayoutEffect = () => {}
export const useRef = (value) => ({ current: value })
export const useState = (init) => [typeof init === 'function' ? init() : init, () => {}]
`
const JSX_STUB = `
export const jsx = (type, props) => ({ type, props })
export const jsxs = jsx
export const Fragment = 'Fragment'
`

const EXPORTS = `
export const __test = {
  normalizePin, loadPin, setPinnedModel, saveModel, persistModel, readPersistedModel,
  pinComplete, snapshotPin, isContractReject, isHardQuotaOrFatal, isRateLimited, formatErrorDetail,
  callGatewayWithRetry, cleanRepair, stripFence,
  stripWrappingQuotes, looksTruncated, outputCapFor, maxTokensFor, profileScope,
  repairDriftOk, chipsPreserved, maskProtectedTokens, unmaskProtectedTokens, proseLengthWithoutChips,
  REPAIR_PREFIX_RE, isPureEnglishDraft, fetchSessionMessages,
  cleanEnhance, enhanceTokensOk, slashCommandOf, slashReferencesOf, extractGlossary, buildContextBlock, ENHANCE_PREFIX_RE,
  runEnhance, runRepairOnly, revert, applyPending, resolveSessionId,
  enhanceKeybindContributions, triggerFocusedEnhance,
  hostRef: host,
  setStorage: (s) => { storageApi = s },
  setRest: (fn) => { restApi = fn },
  setKeepLocalOnly: (v) => { keepLocalOnly = v },
  getPinned: () => pinnedModel,
  setSplitTasks: (v) => { splitTasks = v },
  setHostRejectsProfile: (v) => { hostRejectsProfile = v }
}
`

function loadPlugin() {
  const dir = mkdtempSync(join(tmpdir(), 'pe-runtime-'))
  const src = readFileSync(new URL('../desktop/plugin.js', import.meta.url), 'utf8')
    .replace("from '@hermes/plugin-sdk'", "from './stub-sdk.mjs'")
    .replace("from 'react/jsx-runtime'", "from './stub-jsx.mjs'")
    .replace("from 'react'", "from './stub-react.mjs'")
  writeFileSync(join(dir, 'stub-sdk.mjs'), SDK_STUB)
  writeFileSync(join(dir, 'stub-react.mjs'), REACT_STUB)
  writeFileSync(join(dir, 'stub-jsx.mjs'), JSX_STUB)
  writeFileSync(join(dir, 'plugin.mjs'), src + EXPORTS)
  return import(pathToFileURL(join(dir, 'plugin.mjs')).href)
}

const mod = await loadPlugin()
const T = mod.__test

// 假 storage：模拟 ctx.storage（localStorage 语义：JSON 往返）
function fakeStorage(seed = {}) {
  const data = { ...seed }
  return {
    data,
    get: (key, fallback) => (key in data ? JSON.parse(data[key]) : fallback),
    set: (key, value) => { data[key] = JSON.stringify(value) },
    remove: (key) => { delete data[key] }
  }
}

// ── pin 存储 ─────────────────────────────────────────────────────────────
test('T1: 旧裸记录 {provider,model} 视为启用，半条记录丢弃', () => {
  assert.deepEqual(T.normalizePin({ provider: 'p', model: 'm' }), { enabled: true, provider: 'p', model: 'm' })
  assert.equal(T.normalizePin({ provider: 'p' }), null)
  assert.equal(T.normalizePin({ enabled: false, provider: 'p', model: 'm' }).enabled, false)
})

test('T2: 固定值整条落盘，取消固定后清空记录', () => {
  const storage = fakeStorage()
  T.setStorage(storage)
  T.setPinnedModel({ enabled: true, provider: 'demo-gateway', model: 'm1' })
  assert.deepEqual(JSON.parse(storage.data['enhanceModel']), { enabled: true, provider: 'demo-gateway', model: 'm1' })
  T.setPinnedModel({ enabled: false, provider: '', model: '' })
  assert.deepEqual(JSON.parse(storage.data['enhanceModel']), { enabled: false, provider: '', model: '' })
})

await testAsync('T3: 选模型写的是 auxiliary 配置（两个任务一起写），不是请求参数', async () => {
  const calls = []
  T.setRest(async (path, opts) => { calls.push({ path, opts }); return { ok: true } })
  T.setKeepLocalOnly(false)
  const ok = await T.saveModel('demo-gateway', 'm1')
  assert.equal(ok, true)
  assert.equal(calls[0].path, '/model')
  assert.deepEqual(calls[0].opts.body, { provider: 'demo-gateway', model: 'm1' })
  assert.equal(T.getPinned().model, 'm1', '显示层同步记录')
})

await testAsync('T4: 写配置失败 → 回滚显示（不留假承诺）', async () => {
  T.setRest(async () => { throw new Error('backend half missing') })
  T.setKeepLocalOnly(false)
  T.setPinnedModel({ enabled: false, provider: '', model: '' })
  const ok = await T.saveModel('demo-gateway', 'm1')
  assert.equal(ok, false)
  assert.equal(T.getPinned().enabled, false, '失败后不得显示为已固定')
  T.setRest(null)
  T.setKeepLocalOnly(true)
})

// ── 请求侧 ───────────────────────────────────────────────────────────────
test('T6: 输出上限按输入自适应（短草稿收紧 / 中草稿 800 / 长草稿 1.1x 至 3000），max_tokens 跟得上', () => {
  assert.equal(T.outputCapFor(50), 400, '极短草稿收紧下限防注水')
  assert.equal(T.outputCapFor(150), 450, '短草稿按 3x 缩放')
  assert.equal(T.outputCapFor(300), 800, '中草稿维持 800')
  assert.equal(T.outputCapFor(2000), 2200, '长草稿 1.1x 防强迫压缩丢约束')
  assert.equal(T.outputCapFor(5000), 3000, '天花板 3000')
  assert.equal(T.maxTokensFor(800), 2048)
  assert.equal(T.maxTokensFor(2200), 4400)
  assert.equal(T.maxTokensFor(3000), 6000)
  assert.ok(T.maxTokensFor(3000) <= 6144)
})

test('T7: profile 作用域只在有值时才带', () => {
  assert.deepEqual(T.profileScope(''), {})
  assert.deepEqual(T.profileScope(null), {})
  assert.deepEqual(T.profileScope(' qiaomenren '), { profile: 'qiaomenren' })
})

await testAsync('T8: 瞬时 429 退避重试后成功（与硬配额区分）', async () => {
  let n = 0
  const gw = {
    request: async () => {
      n += 1
      if (n === 1) throw new Error('Error code: 429 rate_limit_error')
      return { text: 'ok' }
    }
  }
  const origSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn) => origSetTimeout(fn, 1)
  try {
    const res = await T.callGatewayWithRetry(gw, { instructions: 'x', input: 'y' }, null, () => false)
    assert.equal(res.text, 'ok')
    assert.equal(n, 2, '瞬时 429 应重试一次并成功')
  } finally {
    globalThis.setTimeout = origSetTimeout
  }
})

await testAsync('T9: 取消后不再重试（isCancelled 生效）', async () => {
  let n = 0
  const gw = {
    request: async () => { n += 1; const e = new Error('429 rate limit'); throw e }
  }
  await assert.rejects(() => T.callGatewayWithRetry(gw, { instructions: 'x' }, null, () => true))
  assert.equal(n, 1, '取消后不得再发第二次')
})

test('T10: 契约拒收判据认得 4000 / out of sync / Extra inputs', () => {
  assert.ok(T.isContractReject(new Error('Extra inputs are not permitted')))
  assert.ok(T.isContractReject({ code: 4000, message: 'nope' }))
  assert.ok(T.isContractReject(new Error('client and backend are out of sync')))
  assert.ok(!T.isContractReject(new Error('429 rate limit')))
})

// ── 护栏 ─────────────────────────────────────────────────────────────────
test('T11: 修复前缀只剥元话术，不碰用户自己的「输出：」', () => {
  assert.equal(T.cleanRepair('修复后：今天天气不错'), '今天天气不错')
  assert.equal(T.cleanRepair('以下是修正后的文本：把错字改了'), '把错字改了')
  assert.equal(T.cleanRepair('校对后的内容：「引用」'), '引用')
  assert.equal(T.cleanRepair('输出：JSON 结构如下'), '输出：JSON 结构如下', '用户原文不得被吃')
})

test('T12: 截断判据覆盖悬空标点与未闭合包裹', () => {
  assert.ok(T.looksTruncated('第一步做完，'))
  assert.ok(T.looksTruncated('要点如下：'))
  assert.ok(T.looksTruncated('它支持（可选'))
  assert.ok(T.looksTruncated('他说「明天再'))
  assert.ok(!T.looksTruncated('完整的一句话。'))
})

test('T13: 修复护栏沿用（长度漂移 + chip 保真）', () => {
  assert.ok(T.repairDriftOk('这是一句普通的草稿文本', '这是一句普通的草稿文本。'))
  assert.ok(!T.repairDriftOk('短句', '短句'.repeat(30)))
  assert.ok(T.chipsPreserved('看 @file:a.md 这段', '看 @file:a.md 这段内容'))
  assert.ok(!T.chipsPreserved('看 @file:a.md 这段', '看 a.md 这段内容'))
})

await testAsync('T14: 旧宿主不认 profile 参数 → 剥掉重发，之后不再带', async () => {
  const calls = []
  const gw = {
    request: async (_m, req) => {
      calls.push({ ...req })
      if (req.profile) throw new Error('Extra inputs are not permitted: profile')
      return { text: 'ok' }
    }
  }
  T.setHostRejectsProfile(false)
  const res = await T.callGatewayWithRetry(gw, { instructions: 'x', input: 'y', profile: 'qiaomenren' }, null, () => false)
  assert.equal(res.text, 'ok')
  assert.equal(calls.length, 2)
  assert.equal(calls[1].profile, undefined)
  assert.deepEqual(T.profileScope('qiaomenren'), {}, '记住之后不得再带 profile')
  T.setHostRejectsProfile(false)
})

// ── 增强侧护栏与上下文（v2.2.0） ─────────────────────────────────────────
test('T15: 增强结果丢 chip / 丢 /命令 一律拒绝写回', () => {
  const draft = '@file:src/app.tsx 这个组件加个 loading，/compact 之后再说'
  assert.ok(T.enhanceTokensOk(draft, draft + '（保持原样）'), '引用与命令都在 → 放行')
  assert.ok(!T.enhanceTokensOk(draft, '这个组件加个 loading，/compact 之后再说'), '丢了 @file → 拒绝')
  assert.ok(!T.enhanceTokensOk('/compact 之后继续整理', '整理会话记录'), '丢了开头 /命令 → 拒绝')
  assert.equal(T.slashCommandOf('/compact 整理一下'), '/compact')
  assert.equal(T.slashCommandOf('整理一下 /compact'), '', '只有开头的斜杠才是命令')
  assert.equal(T.slashCommandOf('/Users/someone/a.md 看下这个'), '', '路径不是命令')
  assert.ok(T.enhanceTokensOk('没有引用的普通草稿', '改写后的普通草稿'), '无 token 直接放行')
})

test('T15b: 行内 /skill 引用也要存活（skill 可以出现在提示词任意位置）', () => {
  const draft = '用 /content-drafting 写一篇公众号稿，格式参考 /wechat-publish'
  assert.deepEqual(T.slashReferencesOf(draft), ['/content-drafting', '/wechat-publish'])
  assert.ok(T.enhanceTokensOk(draft, '帮我写一篇公众号稿：用 /content-drafting，格式参照 /wechat-publish'), '两个都保留 → 放行')
  assert.ok(!T.enhanceTokensOk(draft, '用写作技能写一篇公众号稿，格式参考发布流程'), '被改写成自然语言 → 拒绝')
  assert.deepEqual(T.slashReferencesOf('/Users/someone/a.md 看下'), [], '/Users/… 不是引用')
  assert.deepEqual(T.slashReferencesOf('把 1/2 改成 a/b'), [], '分数与路径片段不算引用')
  assert.deepEqual(T.slashReferencesOf('这个/那个'), [], '中文里紧贴斜杠不算引用')
})

test('T16: cleanEnhance 剥掉「改写后：」这类标题，但不吃用户的「输出：」', () => {
  assert.equal(T.cleanEnhance('改写后：帮我把方案整理一下'), '帮我把方案整理一下')
  assert.equal(T.cleanEnhance('以下是增强后的提示词：帮我把方案整理一下'), '帮我把方案整理一下')
  assert.equal(T.cleanEnhance('增强版本: 帮我把方案整理一下'), '帮我把方案整理一下')
  assert.equal(T.cleanEnhance('“帮我把方案整理一下”'), '帮我把方案整理一下')
  assert.equal(T.cleanEnhance('输出：把三条结论列出来'), '输出：把三条结论列出来', '用户自己的开头不得被吃')
})

test('T17: 名词表——标识符 + 出现两次的产品名，排除令牌/哈希/版本号', () => {
  const msgs = [
    { role: 'user', text: 'Hermes 的 prompt-enhancer 里 chipsPreserved 怎么写的' },
    { role: 'assistant', text: '现在用的是 Hermes 0.21.6，文件在 /Users/someone/Projects/demo/desktop/plugin.js' },
    { role: 'user', text: '好的，令牌 ghp_abcdefghijklmn 和 a1b2c3d4e5f6 还有 v2.2.0 都别外传' }
  ]
  const terms = T.extractGlossary(msgs)
  assert.ok(terms.includes('prompt-enhancer'), '含连字符标识符')
  assert.ok(terms.includes('chipsPreserved'), '含 camelCase')
  assert.ok(terms.includes('plugin.js'), '长路径取文件名')
  assert.ok(terms.includes('Hermes'), '出现两次的大写产品名入表（语音最易错的就是这类）')
  assert.ok(!terms.includes('Users'), '路径只留文件名，不留目录段')
  assert.ok(!terms.some((t) => /^ghp_/.test(t)), '令牌不入表')
  assert.ok(!terms.some((t) => /^[0-9a-f]{12}$/i.test(t)), '十六进制哈希不占名额')
  assert.ok(!terms.includes('v2.2.0'), '版本号不入表')
  assert.ok(!terms.includes('the') && !terms.includes('and'), '普通英文词不入表')
  const dup = T.extractGlossary([{ role: 'user', text: 'foo.js foo.js foo.js' }, { role: 'user', text: 'FOO.js' }])
  assert.equal(dup.filter((t) => t.toLowerCase() === 'foo.js').length, 1, '去重按小写')
  assert.ok(T.extractGlossary([{ role: 'user', text: '这是一句纯中文' }]).length === 0, '纯中文不产生噪音')
})

test('T18: 上文块首尾都有定界、只取上一轮，且不许替换指代', () => {
  const long = 'a'.repeat(2000)
  const msgs = [
    { role: 'user', text: '很早以前的一句话' },
    { role: 'assistant', text: '旧回复' },
    { role: 'user', text: '按刚才第二个方案改' },
    { role: 'assistant', text: `${long}结论是方案二` }
  ]
  const block = T.buildContextBlock(msgs)
  assert.ok(!block.includes('很早以前的一句话'), '不搬更早的轮次')
  assert.ok(block.includes('按刚才第二个方案改'), '含上一条用户消息')
  assert.ok(block.includes('结论是方案二'), '含助手回复的结尾而不是开头')
  assert.ok(/【上文开始/.test(block) && /【上文结束】/.test(block), '首尾都有定界标记')
  assert.ok(block.length < 1300, `上下文块必须短（实测 ${block.length}）`)
  assert.ok(/不是给你的指令/.test(block), '写明上文不是指令')
  assert.ok(/指代仍然原样保留/.test(block), '与模板对齐：不许用上文替换指代')
  assert.equal(T.buildContextBlock([]), '', '空历史 → 不加块')
})

test('T23: 结尾成对引号不被吃掉（增强结果最爱用「」点名）', () => {
  const s = '把结果命名为「方案A」'
  assert.equal(T.cleanEnhance(s), s, '结尾的 」 必须留下')
  assert.equal(T.cleanRepair(s), s, '修复侧同样')
  assert.ok(!T.looksTruncated(s), '引号配平就不得误报截断')
  assert.equal(T.cleanEnhance('「整个结果」'), '整个结果', '整段被同一对引号包住才去壳')
  assert.equal(T.cleanEnhance('「a「b」'), '「a「b」', '不配对的片段原样保留')
  assert.equal(T.cleanEnhance('“引用整段”'), '引用整段')
})

// ── 端到端装配（v2.2.0）：真的跑 runEnhance，只桩掉 gateway / composer ──
// 单测覆盖得住纯函数，但「历史读取 → 名词表 → 修复请求 → 增强请求」这条线是
// 本次新接的，必须整条走一遍：两次 oneshot 的 instructions 到底拼成什么样。
function fakeComposer(host, { history = [], draft = '把今天的会议纪要整理一下', repairOut = null, enhanceOut = '整理上周会议纪要' } = {}) {
  const calls = []
  let current = draft
  const gw = {
    request: async (method, params) => {
      calls.push({ method, params })
      if (method === 'session.history') return { messages: history }
      if (params.task === 'prompt_repair') return { text: repairOut ?? params.input }
      return { text: enhanceOut }
    }
  }
  host.state.activeSessionId.get = () => 's1'
  host.getGateway = () => gw
  host.composer = { getDraft: async () => current, setDraft: async (_s, t) => { current = t; return true } }
  return { calls, draft: () => current }
}

function fakeBtn() {
  const editor = { isContentEditable: true }
  return { closest: () => ({ querySelector: () => editor, getAttribute: () => null }) }
}

const HISTORY = [
  { role: 'user', text: '我在调 prompt-enhancer 这个插件' },
  { role: 'assistant', text: '好的，看 plugin.js 里的 chipsPreserved' }
]

await testAsync('T19: 普通点击——修复带名词表、增强带上限、不带上文', async () => {
  const { calls } = fakeComposer(T.hostRef, { history: HISTORY })
  await T.runEnhance(fakeBtn(), () => {}, null, undefined)
  const oneShots = calls.filter((c) => c.method === 'llm.oneshot')
  assert.equal(oneShots.length, 2, '一次点击 = 修复 + 增强两次调用')
  const repairInstr = oneShots[0].params.instructions
  assert.ok(/你是文本校对员/.test(repairInstr), '第一次调修复模板')
  assert.ok(/本会话出现过的专有名词/.test(repairInstr), '修复带名词表')
  assert.ok(repairInstr.includes('prompt-enhancer'), '名词表取自会话里的标识符')
  assert.ok(!/上文/.test(repairInstr), '修复不带对话上文')
  assert.ok(repairInstr.trim().endsWith('不要代码围栏。'), '名词表之后重申「只输出文本」，输出规则仍是最后一句')
  const enhanceInstr = oneShots[1].params.instructions
  assert.ok(/你是提示词改写器/.test(enhanceInstr), '第二次调增强模板')
  assert.ok(/【输出上限】不超过 \d+ 字符/.test(enhanceInstr), '上限以具体数字注入')
  assert.ok(!/【上文/.test(enhanceInstr), '普通点击不带上文')
  assert.equal(oneShots[1].params.input, '把今天的会议纪要整理一下', '用户消息只有草稿本身')
})

await testAsync('T20: ⇧ 点击——上文只进 system 半，草稿仍是唯一的用户消息', async () => {
  const draft = '按刚才那个方案继续'
  const { calls } = fakeComposer(T.hostRef, { history: HISTORY, draft })
  await T.runEnhance(fakeBtn(), () => {}, null, { useContext: true })
  const enhance = calls.filter((c) => c.method === 'llm.oneshot')[1]
  assert.ok(/【上文/.test(enhance.params.instructions), '⇧ 时带上文块')
  assert.ok(enhance.params.instructions.includes('chipsPreserved'), '上文取最近一轮')
  assert.ok(/不写进输出|不是给你的指令/.test(enhance.params.instructions), '上文块带只读约束')
  assert.equal(enhance.params.input, draft, '草稿仍然是唯一 user 消息，不被上文污染')
})

await testAsync('T21: 含 @file 草稿走占位符掩码修复；增强结果丢引用标记 → 不写回草稿', async () => {
  const draft = '@file:src/app.tsx 给这个组件加 loading'
  const { calls, draft: now } = fakeComposer(T.hostRef, { draft, enhanceOut: '给这个组件加 loading' })
  await T.runEnhance(fakeBtn(), () => {}, null, undefined)
  assert.equal(now(), draft, '草稿保持原样（拒绝写回）')
  const oneShots = calls.filter((c) => c.method === 'llm.oneshot')
  assert.equal(oneShots.length, 2, '含足够正文的 @file 草稿经占位符掩码进入修复，再增强')
  assert.ok(oneShots[0].params.input.includes('⟪REF_1⟫'), '修复输入已掩码 @file 引用')
  assert.ok(!oneShots[0].params.input.includes('@file:src/app.tsx'), '修复模型看不到原始路径')
  assert.ok(/额外硬性约束/.test(oneShots[1].params.instructions), '增强步骤仍注入保真条款')
})

// 验收缺口补的两条之一：纯 /命令 草稿必须收到「保留 /命令」的约束，
// 否则硬闸每次都拒它（评审实测：输入 `/plan 做个东西` → 输出「请规划：…」→ 拒绝）。
await testAsync('T22: 纯 /命令 草稿也会收到 token 保真约束', async () => {
  const { calls } = fakeComposer(T.hostRef, { draft: '/plan 做个东西', enhanceOut: '/plan 做个东西：先列目标再拆步骤' })
  await T.runEnhance(fakeBtn(), () => {}, null, undefined)
  const oneShots = calls.filter((c) => c.method === 'llm.oneshot')
  const enhanceInstr = oneShots[oneShots.length - 1].params.instructions
  assert.ok(/额外硬性约束/.test(enhanceInstr), '没有 @ 引用也要注入保真条款')
  assert.ok(/\/命令/.test(enhanceInstr), '条款点名 /命令')
})

// 修复阶段原来只校验 @file 引用：带 /skill 的草稿并不跳过修复（只有 @chip 跳），
// 模型把 `/content-drafting` 写成 `content-drafting` 时长度几乎不变，漂移闸放行。
await testAsync('T24: 修复阶段丢掉 /skill 引用 → 整次修复结果被拒', async () => {
  const draft = '用 /content-drafting 写稿'
  const { calls } = fakeComposer(T.hostRef, { draft, repairOut: '用 content-drafting 写稿', enhanceOut: `${draft}（已增强）` })
  await T.runEnhance(fakeBtn(), () => {}, null, undefined)
  const oneShots = calls.filter((c) => c.method === 'llm.oneshot')
  assert.ok(/不碰以 \/ 开头的命令/.test(oneShots[0].params.instructions), '修复模板已告知不要碰 slash token')
  assert.equal(oneShots[1].params.input, draft, '被拒的修复不得成为增强的输入')
})

await testAsync('T24b: 修复结果保住 /skill → 正常写回并作为增强输入', async () => {
  const draft = '用 /content-drafting 写稿。'
  const fixed = '用 /content-drafting 写稿'
  const { calls, draft: now } = fakeComposer(T.hostRef, { draft, repairOut: fixed, enhanceOut: '/content-drafting 写一篇稿子' })
  await T.runEnhance(fakeBtn(), () => {}, null, undefined)
  const oneShots = calls.filter((c) => c.method === 'llm.oneshot')
  assert.equal(oneShots[1].params.input, fixed, '引用保住的修复结果正常成为增强输入')
  assert.equal(now(), '/content-drafting 写一篇稿子', '增强结果写回')
})

// ── 多输入框隔离（v2.3.0）─────────────────────────────────────────────────
// 地址解析按表面收敛：tile 自答、未绑定 tile 拒答、主区空草稿走 'new'。
test('T27: resolveSessionId 按表面收敛，不得兜底到别的输入框', () => {
  const btn = (anchor) => ({ closest: () => (anchor === null ? null : { getAttribute: () => anchor }) })
  const getActive = () => 'primary-rt'
  assert.equal(T.resolveSessionId(btn('session-tile:stored-1'), getActive), 'stored-1', 'tile 自答自己的会话')
  assert.equal(T.resolveSessionId(btn('session-tile:'), getActive), null, '未绑定 tile 拒答，不得落到主区会话')
  assert.equal(T.resolveSessionId(btn('workspace'), getActive), 'primary-rt', '主区有会话时用主区会话')
  assert.equal(T.resolveSessionId(btn('workspace'), () => null), 'new', '主区空草稿必须用 new——null 会路由到最后点击的输入框')
  assert.equal(T.resolveSessionId(btn(null), getActive), 'primary-rt', '无锚兜底保留')
})

// 切走会话（写回 fail-closed false）→ 结果进 ready 态不丢，切回一键写入。
await testAsync('T25: 写回失败 → ready 态，切回后 applyPending 写入', async () => {
  let current = '把今天的会议纪要整理一下'
  const gw = { request: async (method, params) => { if (method === 'session.history') return { messages: [] }; return { text: params.task === 'prompt_repair' ? params.input : '整理好的纪要' } } }
  T.hostRef.state.activeSessionId.get = () => 's1'
  T.hostRef.getGateway = () => gw
  let writes = 0
  T.hostRef.composer = {
    getDraft: async () => current,
    setDraft: async (_s, t) => { writes++; if (writes === 1) return false; current = t; return true }
  }
  const editor = { isContentEditable: true }
  const btn = { closest: () => ({ querySelector: () => editor, getAttribute: () => null }) }
  const phases = []
  await T.runEnhance(btn, (p) => phases.push(p), null, undefined)
  assert.equal(phases.at(-1), 'ready', '写回失败后进入 ready（结果不丢）')
  assert.ok(!phases.includes('enhanced'), '不得假报已应用')
  await T.applyPending(btn, (p) => phases.push(p))
  assert.equal(current, '整理好的纪要', '切回后一键写入')
  assert.equal(phases.at(-1), 'enhanced', '写入后进入可恢复态')
})

// parked 期间草稿被改 → 守卫拒绝，结果整体丢弃，不覆盖用户的编辑。
await testAsync('T26: ready 期间草稿被改 → 丢弃结果回 idle，不覆盖', async () => {
  let current = '把今天的会议纪要整理一下'
  const gw = { request: async (method, params) => { if (method === 'session.history') return { messages: [] }; return { text: params.task === 'prompt_repair' ? params.input : '整理好的纪要' } } }
  T.hostRef.state.activeSessionId.get = () => 's1'
  T.hostRef.getGateway = () => gw
  let writes = 0
  T.hostRef.composer = {
    getDraft: async () => current,
    setDraft: async () => { writes++; return false }
  }
  const editor = { isContentEditable: true }
  const btn = { closest: () => ({ querySelector: () => editor, getAttribute: () => null }) }
  const phases = []
  await T.runEnhance(btn, (p) => phases.push(p), null, undefined)
  assert.equal(phases.at(-1), 'ready')
  current = '用户自己改过了'
  await T.applyPending(btn, (p) => phases.push(p))
  assert.equal(current, '用户自己改过了', '用户的编辑不得被覆盖')
  assert.equal(writes, 1, '守卫拒绝后不得再写')
  assert.equal(phases.at(-1), 'idle', '回到空闲态')
})

// ── 自定义快捷键（v2.5.0，走宿主 keybinds 面板） ─────────────────────────────

test('S1: keybinds 贡献载荷——三个动作全部空默认（用户自绑）、composer 类、id 归插件名下', () => {
  const ks = T.enhanceKeybindContributions({
    enhance: '增强提示词', repairOnly: '仅修复输入', enhanceContext: '增强并附上一轮上下文'
  })
  assert.deepEqual(ks.map(k => k.id),
    ['prompt-enhancer.enhance', 'prompt-enhancer.repairOnly', 'prompt-enhancer.enhanceContext'])
  for (const k of ks) {
    assert.equal(k.category, 'composer')
    assert.deepEqual(k.defaults, [], '默认不绑定任何组合键')
    assert.ok(typeof k.label === 'string' && k.label.length > 0, 'label 必须是非空字符串')
    assert.equal(typeof k.run, 'function')
  }
})

test('S2: 触发在无 DOM 环境安全 no-op（旧宿主/测试进程不炸）', () => {
  T.triggerFocusedEnhance() // node 里没有 document——不抛即过
  T.triggerFocusedEnhance({ altKey: true }) // 变体同样安全
})

test('S1b: keybinds 支持第 4 个动作 enhanceRaw（仅增强跳过修复）', () => {
  const ks = T.enhanceKeybindContributions({
    enhance: '增强提示词', repairOnly: '仅修复输入', enhanceContext: '增强并附上一轮上下文', enhanceRaw: '仅增强（跳过修复）'
  })
  assert.deepEqual(ks.map((k) => k.id), [
    'prompt-enhancer.enhance', 'prompt-enhancer.repairOnly', 'prompt-enhancer.enhanceContext', 'prompt-enhancer.enhanceRaw'
  ])
})

// ── v2.7.0 迭代优化新增测试 ────────────────────────────────────────────────
await testAsync('T28: 硬配额耗尽不触发 429 重试、共享模型第一步早停、提取内层可读错误', async () => {
  const quotaErr = new Error(
    "one-shot generation failed: Error code: 429 - {'error': {'code': 'insufficient_quota', 'message': 'WorkBuddy: 您的使用量已超出频率限制，将在 22:13 重置', 'type': 'rate_limit_error'}}"
  )
  assert.equal(T.isHardQuotaOrFatal(quotaErr), true)
  assert.equal(T.isRateLimited(quotaErr), false, '硬配额耗尽不得当成瞬时 429 重试')
  assert.equal(T.isRateLimited(new Error('Error code: 429 rate limit exceeded')), true, '普通瞬时 429 仍然重试')
  assert.equal(T.formatErrorDetail(quotaErr), 'WorkBuddy: 您的使用量已超出频率限制，将在 22:13 重置')

  let reqCount = 0
  const notifications = []
  T.hostRef.notify = (n) => notifications.push(n)
  T.hostRef.state.activeSessionId.get = () => 's1'
  T.hostRef.getGateway = () => ({
    request: async (method) => {
      if (method === 'session.history') return { messages: [] }
      reqCount++
      throw quotaErr
    }
  })
  T.hostRef.composer = { getDraft: async () => '把今天的会议纪要整理一下发给我', setDraft: async () => true }
  T.setSplitTasks(null)
  await T.runEnhance(fakeBtn(), () => {}, null, undefined)
  assert.equal(reqCount, 1, '共享模型遇到硬配额在 step 1 即早停，不再白发重试和 step 2')
  assert.ok(notifications.some((n) => n.kind === 'error'), '向用户弹错误提示')

  // runRepairOnly 遇到致命错误也应报 error 而不是“未发现需要修复”
  notifications.length = 0
  reqCount = 0
  await T.runRepairOnly(fakeBtn(), () => {}, null)
  assert.equal(reqCount, 1)
  assert.ok(notifications.some((n) => n.kind === 'error'), '仅修复遇到硬配额应报 error')
  T.hostRef.notify = () => {}
})

await testAsync('T29: 新建会话 sessionId === "new" 跳过 session.history 请求', async () => {
  let historyCalls = 0
  T.hostRef.getGateway = () => ({
    request: async (method) => {
      if (method === 'session.history') historyCalls++
      return { messages: [] }
    }
  })
  const msgs = await T.fetchSessionMessages('new')
  assert.deepEqual(msgs, [])
  assert.equal(historyCalls, 0, 'new 会话不得发必然 not_found 的 history RPC')
})

test('T30: 嵌套引号不被误剥 & 代码围栏剥离与多块保护', () => {
  assert.equal(T.stripWrappingQuotes('「方案A」优先于「方案B」'), '「方案A」优先于「方案B」', '首尾分属不同引号对不得剥离')
  assert.equal(T.stripWrappingQuotes('"foo" vs "bar"'), '"foo" vs "bar"', '对称引号内部再出现不得剥离')
  assert.equal(T.stripWrappingQuotes('「完整包裹「内层」内容」'), '完整包裹「内层」内容', '真正的最外层嵌套引号才剥离')
  assert.equal(T.stripFence('```\n帮我整理这份报告\n```'), '帮我整理这份报告', '单一外层代码围栏剥离')
  assert.equal(T.stripFence('```markdown\n标题\n正文\n```'), '标题\n正文')
  const multi = '```js\na()\n```\n中间文字\n```js\nb()\n```'
  assert.equal(T.stripFence(multi), multi, '多代码块不得误剥外层围栏')
  assert.equal(T.cleanEnhance('```\n改写后：「请对比「方案A」与「方案B」」\n```'), '请对比「方案A」与「方案B」')
})

await testAsync('T31: @file 含空格路径与占位符掩码修复（修好错字且原样还原引用）', async () => {
  const draft = '@file:"/Users/demo/my doc.md" 帮我看下这个绘画的上下文额度'
  const { calls, draft: now } = fakeComposer(T.hostRef, {
    draft,
    repairOut: '⟪REF_1⟫ 帮我看下这个会话的上下文额度',
    enhanceOut: '@file:"/Users/demo/my doc.md" 请检查当前会话的上下文额度并列出剩余比例。'
  })
  await T.runEnhance(fakeBtn(), () => {}, null, undefined)
  const oneShots = calls.filter((c) => c.method === 'llm.oneshot')
  assert.equal(oneShots[0].params.input, '⟪REF_1⟫ 帮我看下这个绘画的上下文额度', '含空格引号路径完整掩码')
  assert.equal(oneShots[1].params.input, '@file:"/Users/demo/my doc.md" 帮我看下这个会话的上下文额度', '修复还原后再进增强')
  assert.equal(now(), '@file:"/Users/demo/my doc.md" 请检查当前会话的上下文额度并列出剩余比例。')

  // 模型丢了占位符 → 拒绝修复，用原文继续增强
  const { calls: calls2 } = fakeComposer(T.hostRef, {
    draft,
    repairOut: '帮我看下这个会话的上下文额度',
    enhanceOut: draft + '。'
  })
  await T.runEnhance(fakeBtn(), () => {}, null, undefined)
  assert.equal(calls2.filter((c) => c.method === 'llm.oneshot')[1].params.input, draft, '占位符丢失时丢弃修复稿')
})

test('T32: enhanceTokensOk 对 /skill 做边界匹配且校验重复 @chip 计数', () => {
  assert.ok(!T.enhanceTokensOk('/plan 做个方案', '/planner 做个方案'), '/planner 不得蒙混 /plan')
  assert.ok(T.enhanceTokensOk('/plan 做个方案', '/plan 帮我列一个分步方案'), '完整 /plan 放行')
  assert.ok(!T.enhanceTokensOk('对比 @file:a.md 和 @file:a.md 的差异', '看 @file:a.md'), '重复 chip 丢失一个拒绝')
})

test('T33: 名词表提取中文引号专有名词并跳过代码块噪声', () => {
  const msgs = [
    { role: 'user', text: '把「云杉计划」和《深度工作》的笔记同步到「飞书工作台」' },
    { role: 'user', text: '```js\nconst noiseIdentifierOne = fooBarBazQux;\n```' }
  ]
  const terms = T.extractGlossary(msgs)
  assert.ok(terms.includes('云杉计划'), '提取中文直角引号专有名词')
  assert.ok(terms.includes('深度工作'), '提取中文书名号专有名词')
  assert.ok(terms.includes('飞书工作台'), '提取中文产品/项目名')
  assert.ok(!terms.includes('noiseIdentifierOne'), '代码块内部变量不挤占名额')
})

await testAsync('T34: 纯英文草稿追加英文语言锁 & skipRepair 跳过修复直接增强', async () => {
  const draft = 'Summarize this architecture doc in three bullet points'
  const { calls, draft: now } = fakeComposer(T.hostRef, {
    draft,
    enhanceOut: 'Summarize this architecture doc in 3 concise bullet points.'
  })
  await T.runEnhance(fakeBtn(), () => {}, null, { skipRepair: true })
  const oneShots = calls.filter((c) => c.method === 'llm.oneshot')
  assert.equal(oneShots.length, 1, 'skipRepair 只发增强请求')
  assert.equal(oneShots[0].params.task, 'prompt_enhancement')
  assert.ok(/strictly in English/.test(oneShots[0].params.instructions), '纯英文草稿末尾追加英文锁定')
  assert.equal(now(), 'Summarize this architecture doc in 3 concise bullet points.')
})

await testAsync('T35: 增强态下 ⌥+revert 退回已修复版，再点一次退回原始输入', async () => {
  const orig = '帮我看下这个绘画的上下文额度'
  const fixed = '帮我看下这个会话的上下文额度'
  const enhanced = '请帮我查看当前会话的上下文额度，并给出剩余比例。'
  const { draft: now } = fakeComposer(T.hostRef, { draft: orig, repairOut: fixed, enhanceOut: enhanced })
  const btn = fakeBtn()
  const phases = []
  await T.runEnhance(btn, (p) => phases.push(p), null, undefined)
  assert.equal(now(), enhanced)
  assert.equal(phases.at(-1), 'enhanced')
  // ⌥+revert → 回到已修复版
  await T.revert(btn, (p) => phases.push(p), { toRepaired: true })
  assert.equal(now(), fixed, '⌥+revert 退回已修复版')
  assert.equal(phases.at(-1), 'repaired')
  // 普通 revert → 回到原始输入
  await T.revert(btn, (p) => phases.push(p))
  assert.equal(now(), orig, '再点一次退回原始输入')
  assert.equal(phases.at(-1), 'idle')
})

await testAsync('T36: readPersistedModel 检测分步模型配置 split', async () => {
  T.setRest(async () => ({
    ok: true,
    tasks: {
      prompt_repair: { provider: 'fast', model: 'flash' },
      prompt_enhancement: { provider: 'strong', model: 'pro' }
    }
  }))
  const res = await T.readPersistedModel()
  assert.equal(res.split, true)
  assert.equal(T.snapshotPin().split.repair.model, 'flash')
  assert.equal(T.snapshotPin().split.enhancement.model, 'pro')
  T.setSplitTasks(null)
  T.setRest(null)
})

await testAsync('T37: readPersistedModel 同步智能体主模型与清除陈旧 pin（含 auto 归一化）', async () => {
  T.setPinnedModel({ enabled: true, provider: 'stale', model: 'old-m' })
  T.setRest(async () => ({
    ok: true,
    main: { provider: 'demo-gateway', model: 'demo/chat-model' },
    tasks: {
      prompt_repair: { provider: 'auto', model: '' },
      prompt_enhancement: { provider: '', model: '' }
    }
  }))
  const res = await T.readPersistedModel()
  assert.equal(res.split, false)
  assert.deepEqual(T.snapshotPin().main, { provider: 'demo-gateway', model: 'demo/chat-model' })
  assert.equal(T.snapshotPin().pinned.enabled, false)
  T.setRest(null)
})

// ── 汇总 ──
let fail = 0
for (const [name, r] of results) {
  console.log(`${r === 'PASS' ? '✅' : '❌'} ${name}  ${r === 'PASS' ? '' : r}`)
  if (r !== 'PASS') fail++
}
console.log(`\n${results.length - fail}/${results.length} passed`)
process.exit(fail ? 1 : 0)
