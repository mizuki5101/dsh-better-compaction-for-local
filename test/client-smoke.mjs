/**
 * dsh-better-compaction-for-local client 侧冒烟测试：在 vm 沙箱里加载 lib/client.js
 * （stub window.__ModuleLoader__ / React / ctx），验证设置区块与对话内提示条的
 * 注册、渲染与按钮动作路径。
 *
 * 运行：node --test test/client-smoke.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import vm from 'node:vm'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = readFileSync(path.join(here, '..', 'lib', 'client.js'), 'utf8')

/** 极简 React 替身：createElement 记录调用；useState 按 initialStates 序号取值。
 *  captureSetters=true 时记录 setState 的入参（函数式更新可离线求值）。
 *  openDrawers=[n,...]：按出现顺序把第 n 个 useState(false)（= DrawerGroup 折叠态）初始化为展开。 */
function fakeReact({ initialStates = [], captureSetters = false, openDrawers = [] } = {}) {
  const calls = []
  const setters = []
  let stateIndex = 0
  let falseInitIndex = 0
  const React = {
    createElement(tag, props, ...children) {
      const node = { tag, props: props ?? {}, children }
      calls.push(node)
      return node
    },
    useState(init) {
      const i = stateIndex++
      const provided = initialStates[i]
      let value
      if (provided !== undefined) value = provided
      else if (init === false) value = openDrawers.includes(falseInitIndex++)
      else value = typeof init === 'function' ? init() : init
      const cell = { calls: [] }
      setters[i] = cell
      return [value, (update) => { if (captureSetters) cell.calls.push(update) }]
    },
    useRef(init) {
      return { current: init }
    },
    useEffect(fn, deps) {
      // 渲染期不执行副作用；返回 undefined 等价无清理
      return undefined
    },
  }
  return { React, calls, setters }
}
/** 加载 client.js，返回 { exports, loadOpts, sandbox }。 */
function loadClient(reactOptions) {
  let loadOpts
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(opts) {
          loadOpts = opts
        },
      },
    },
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.ok(loadOpts, 'client.js 必须调用 window.__ModuleLoader__.load')
  assert.equal(loadOpts.id, 'dsh-better-compaction-for-local', 'ModuleLoader id 必须等于包名（否则重复工厂注册 → web boot 崩）')
  const { React, calls, setters } = fakeReact(reactOptions)
  const exports = loadOpts.factory((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected require: ${name}`)
  })
  return { exports, calls, sandbox, setters }
}

/** 组装 fake ctx，捕获 settings.section 与 conversation.chat.turnTail 注册。 */
function fakeCtx({ ns = 'refuse-compaction' } = {}) {
  const registeredLocales = []
  const slotRegistrations = []
  const slotInjects = []
  const setCalls = []
  const unsetCalls = []
  const form = {
    getSnapshot: () => READY,
    subscribe: () => () => {},
    set: (id, value) => setCalls.push([id, value]),
    unset: (id) => unsetCalls.push(id),
  }
  const slots = {
    inject(name, fn) {
      slotInjects.push(name)
      fn()
    },
    register(def, component) {
      slotRegistrations.push({ def, component })
      return () => {}
    },
  }
  // 0.4.14：插件模块 inject 声明包含 uiSession 后，动态客户端 ctx 直接暴露 ctx.uiSession。
  // 旧版本动态 fac ctx 不提供 ctx.inject（会被忽略）；fixture 走与真实一致的声明路径。
  const pendingInteractions = new Map()
  const uiSession = {
    registerPendingInteraction(precedence) {
      assert.equal(typeof precedence, 'function')
      return (interaction, delegate) => {
        if (pendingInteractions.has(interaction.key)) throw new Error('duplicate pending interaction')
        pendingInteractions.set(interaction.key, interaction)
        return () => { pendingInteractions.delete(interaction.key) }
      }
    },
  }
  const ctx = {
    uiSession,
    locale: {
      bind: (nsBound) => (key) => `${nsBound}.${key}`,
      register: (ns, id, dict) => {
        registeredLocales.push({ ns, id, dict })
        return () => {}
      },
    },
    configForms: {
      get: (nsGot) => {
        assert.equal(nsGot, ns)
        return form
      },
      whileServed: (ids, cb) => {
        assert.deepEqual([...ids], [ns])
        cb()
        return () => {}
      },
    },
    slots,
    effect(fn) {
      fn()
    },
  }
  return {
    ctx,
    registeredLocales,
    slotInjects,
    setCalls,
    unsetCalls,
    get slotRegistrations() { return slotRegistrations },
    get settingsSlot() { return slotRegistrations.find(r => r.def.name === 'settings.section') },
    get turnTailSlot() { return slotRegistrations.find(r => r.def.name === 'conversation.chat.turnTail') },
    get composerSlot() { return slotRegistrations.find(r => r.def.name === 'conversation.composer') },
    pendingInteractions,
    form,
  }
}

const READY = {
  status: 'ready',
  value: { tier: 'off', spareOverflow: false, promptBar: true, revealAhead: 0.3 },
  user: { tier: 'manual' },
  writable: true,
  revision: 1,
}

/** 渲染节点树：收集 aria-label、按钮（含扁平文本）、select、input、字符串。 */
function collect(node) {
  const ids = new Set()
  const buttons = []
  const selects = []
  const inputs = []
  const texts = []
  const walk = (n) => {
    if (n === null || n === undefined) return
    if (typeof n === 'string') {
      texts.push(n)
      return
    }
    if (Array.isArray(n)) return n.forEach(walk)
    if (typeof n !== 'object') return
    if (typeof n.tag === 'function') return walk(n.tag(n.props))
    if (n.props?.['aria-label']) ids.add(n.props['aria-label'])
    if (n.tag === 'button') {
      const inner = []
      const grab = (c) => {
        if (typeof c === 'string') inner.push(c)
        else if (Array.isArray(c)) c.forEach(grab)
        else if (c && typeof c === 'object' && typeof c.tag === 'function') grab(c.tag(c.props))
        else if (c && typeof c === 'object' && c.children !== undefined) grab(c.children)
      }
      grab(n.children)
      buttons.push({ label: inner.join(''), node: n })
    }
    if (n.tag === 'select') selects.push(n)
    if (n.tag === 'input') {
      inputs.push({ label: n.props['aria-label'], node: n })
    }
    if (n.children !== undefined) walk(n.children)
  }
  walk(node)
  return { ids, buttons, selects, inputs, texts: texts.join('') }
}

/**
 * 用指定 value 覆盖 READY 渲染设置区块。
 * pageOptions: { tab: 'quick' | 'custom', target: 命名配置名或 '', openDrawers: [组序号...] }
 * 状态位约定：Section 的 useState 顺序 = bump(0) / snapshot(1) / tab(2) / target(3)。
 */
function sectionWith(valuePatch = {}, pageOptions = {}) {
  const { tab = 'quick', target = '', openDrawers = [] } = pageOptions
  const loaded = loadClient({ initialStates: [undefined, undefined, tab, target], openDrawers })
  const harness = fakeCtx()
  harness.form.getSnapshot = () => ({ ...READY, value: { ...READY.value, ...valuePatch } })
  loaded.exports.apply(harness.ctx)
  const node = harness.settingsSlot.component(harness.settingsSlot.def.inject())
  const found = collect(node)
  const switchFor = (key) => found.buttons.find(b => b.node.props['aria-label'] === 'refuse-compaction.' + key)
  const inputFor = (key) => found.inputs.find(i => i.label === 'refuse-compaction.' + key)
  const selectFor = (key) => found.selects.find(s => s.props['aria-label'] === 'refuse-compaction.' + key)
  const drawerFor = (id) => found.buttons.find(b => b.node.props['aria-controls'] === 'refuse-compaction-group-' + id)
  return { loaded, harness, found, switchFor, inputFor, selectFor, drawerFor, node }
}
test('client 加载：id=包名，导出 apply/inject/MESSAGES/barText', () => {
  const { exports } = loadClient()
  assert.equal(typeof exports.apply, 'function')
  assert.deepEqual([...exports.inject], ['slots', 'configForms', 'locale', 'uiSession'])
  assert.ok(exports.MESSAGES.zh && exports.MESSAGES.en)
  assert.equal(typeof exports.barText, 'function')
  assert.equal(typeof exports.RefusePromptBar, 'function')
})

test('apply 注册双语词典 + settings.section（order 57 紧跟 exa-distill）+ turnTail', () => {
  const { exports } = loadClient()
  const harness = fakeCtx()
  exports.apply(harness.ctx)
  assert.deepEqual(harness.registeredLocales.map(l => l.id).sort(), ['en', 'zh'])
  assert.equal(harness.registeredLocales[0].ns, 'refuse-compaction')
  assert.equal(harness.settingsSlot.def.id, 'refuse-compaction')
  assert.equal(harness.settingsSlot.def.name, 'settings.section')
  assert.equal(harness.settingsSlot.def.order, 57)
  assert.ok(harness.slotInjects.includes('conversation.chat.turnTail'), '应注入 conversation.chat.turnTail 槽')
  assert.equal(harness.turnTailSlot.def.id, 'refuse-compaction-prompt')
  assert.equal(harness.turnTailSlot.def.inject('session-x').sessionId, 'session-x', 'session 作用域注入 sessionId')
})

/* -------------------------------------------------------------------------- */
/* 设置页 0.6.4：分页 / 快速配置 / 自定义配置折叠组 / 生效值显示                    */
/* -------------------------------------------------------------------------- */

test('设置页分页：顶部两个按钮，默认「快速配置」，点击切换写 state', () => {
  const quick = sectionWith()
  const quickBtn = quick.found.buttons.find(b => b.label === 'refuse-compaction.tabQuick')
  const customBtn = quick.found.buttons.find(b => b.label === 'refuse-compaction.tabCustom')
  assert.ok(quickBtn, '分页按钮：快速配置')
  assert.ok(customBtn, '分页按钮：自定义配置')
  assert.equal(quickBtn.node.props['aria-pressed'], true, '默认页签 = 快速配置')
  assert.equal(customBtn.node.props['aria-pressed'], false)
  // 点击写 state（Section 的 tab useState 序号 = 2）
  const captured = loadClient({ captureSetters: true, initialStates: [undefined, undefined, 'quick', ''] })
  const harness = fakeCtx()
  captured.exports.apply(harness.ctx)
  const found = collect(harness.settingsSlot.component(harness.settingsSlot.def.inject()))
  found.buttons.find(b => b.label === 'refuse-compaction.tabCustom').node.props.onClick()
  assert.equal(captured.setters[2].calls.at(-1), 'custom', '点击自定义 → setTab(custom)')
  found.buttons.find(b => b.label === 'refuse-compaction.tabQuick').node.props.onClick()
  assert.equal(captured.setters[2].calls.at(-1), 'quick', '点击快速 → setTab(quick)')
  // 自定义页 tab 下：按钮高亮翻转，快速页内容消失
  const custom = sectionWith({}, { tab: 'custom' })
  assert.equal(custom.found.buttons.find(b => b.label === 'refuse-compaction.tabCustom').node.props['aria-pressed'], true)
  assert.equal(custom.found.ids.has('refuse-compaction.subagentExemptLabel'), false, '自定义页不显示 subagentExempt')
  assert.equal(custom.found.ids.has('refuse-compaction.profilesLabel'), false, '自定义页不显示配置编辑器')
})

test('快速配置页：subagentExempt 在最上方独立显示（默认开、切换写回）；提醒句与多配置编辑器；其余设置项不在此页', () => {
  const s = sectionWith()
  const exempt = s.switchFor('subagentExemptLabel')
  assert.ok(exempt, '子代理豁免开关存在')
  assert.equal(exempt.node.props['aria-checked'], true, '缺省默认开启（仅字面 false 关闭）')
  exempt.node.props.onClick()
  assert.deepEqual(s.harness.setCalls.at(-1), ['subagentExempt', false], '点击开启态写回 false')
  const off = sectionWith({ subagentExempt: false })
  const swOff = off.switchFor('subagentExemptLabel')
  assert.ok(swOff, '显式 false 时开关仍显示')
  assert.equal(swOff.node.props['aria-checked'], false, '显式 false → 关闭态')
  swOff.node.props.onClick()
  assert.deepEqual(off.harness.setCalls.at(-1), ['subagentExempt', true], '点击关闭态写回 true')
  const on = sectionWith({ subagentExempt: true })
  assert.equal(on.switchFor('subagentExemptLabel').node.props['aria-checked'], true, '显式 true → 开启态')
  assert.ok(s.found.texts.includes('refuse-compaction.quickReminder'), '提醒句存在')
  assert.equal(s.loaded.exports.MESSAGES.zh.quickReminder, '模型名没有命中任何配置时将跟随全局配置', '提醒句文案')
  assert.ok(s.found.ids.has('refuse-compaction.profilesLabel'), '多配置编辑器在本页')
  assert.equal(s.found.ids.has('refuse-compaction.tierLabel'), false, '档位等设置项不在快速页')
  assert.equal(s.found.ids.has('refuse-compaction.revealAheadLabel'), false)
  assert.equal(s.found.buttons.some(b => typeof b.node.props['aria-controls'] === 'string'), false, '快速页没有折叠组')
  // 词典：中英齐全、键集一致，按 Q3 语义
  const dicts = s.loaded.exports.MESSAGES
  for (const locale of ['zh', 'en']) {
    for (const key of ['subagentExemptLabel', 'subagentExemptDesc']) {
      assert.ok(typeof dicts[locale][key] === 'string' && dicts[locale][key].length > 0, locale + ' 词典缺 ' + key)
    }
  }
  assert.ok(dicts.zh.subagentExemptLabel.includes('仅引擎自动压缩'))
  assert.ok(dicts.zh.subagentExemptDesc.includes('compact_subagent'))
  assert.ok(dicts.zh.subagentExemptDesc.includes('上下文感知'))
  assert.ok(dicts.zh.subagentExemptDesc.includes('最终防线'))
  assert.ok(dicts.en.subagentExemptDesc.includes('compact_subagent'))
  assert.ok(dicts.en.subagentExemptDesc.includes('context awareness'))
  assert.ok(dicts.en.subagentExemptDesc.includes('final defense line'))
  assert.deepEqual(Object.keys(dicts.zh).sort(), Object.keys(dicts.en).sort())
})

test('自定义配置页默认态：顶部「当前修改的配置」选择器默认全局；九组折叠头全在且默认收起，头带实时摘要；收起的组不渲染字段', () => {
  const s = sectionWith({ tier: 'manual', promptBar: false, spareOverflow: true, guidedCompaction: true, guidedKeepRounds: 3, autoResume: 'continue', warmup: true, contextAware: false, finalDefense: false, outputGuard: 'off', revealAhead: 0.4 }, { tab: 'custom' })
  const selector = s.selectFor('currentConfigLabel')
  assert.ok(selector, '选择器存在')
  assert.equal(selector.props.value, '', '默认全局配置')
  const options = selector.children.flat(Infinity).filter(c => c && c.tag === 'option')
  assert.deepEqual(options.map(o => o.props.value), [''], '无命名配置时只有全局配置选项')
  assert.equal(options[0].children[0], 'refuse-compaction.globalConfigLabel')
  const headers = s.found.buttons.filter(b => typeof b.node.props['aria-controls'] === 'string' && b.node.props['aria-controls'].startsWith('refuse-compaction-group-'))
  assert.equal(headers.length, 9, '九组折叠')
  assert.deepEqual(headers.map(h => h.node.props['aria-controls']), [
    'refuse-compaction-group-tier', 'refuse-compaction-group-overflow', 'refuse-compaction-group-injection',
    'refuse-compaction-group-autoResume', 'refuse-compaction-group-warmup', 'refuse-compaction-group-contextAware',
    'refuse-compaction-group-finalDefense', 'refuse-compaction-group-outputGuard', 'refuse-compaction-group-misc',
  ])
  for (const header of headers) {
    assert.equal(header.node.props['aria-expanded'], false, '默认收起')
    const svg = header.node.children.find(c => c && c.tag === 'svg')
    assert.ok(svg, 'chevron 存在')
    assert.equal(svg.props.style.transform, 'none', '收起时 chevron 不旋转')
  }
  // 头不展开也能读懂状态（summary 实时值）
  assert.ok(headers[0].label.includes('refuse-compaction.groupTierTitle'))
  assert.ok(headers[0].label.includes('refuse-compaction.tierShortManual'), '档位摘要 = 手动拒绝')
  assert.ok(headers[0].label.includes('refuse-compaction.outputGuardOff'), '提示条摘要 = 关闭')
  assert.ok(headers[1].label.includes('refuse-compaction.outputGuardAuto'), '溢出接管摘要 = 开启')
  assert.ok(headers[2].label.includes('refuse-compaction.guidedKeepRoundsLabel'), '注入开启时摘要有轮数')
  assert.ok(headers[3].label.includes('refuse-compaction.autoResumeContinue'), '自动恢复摘要 = 只继续')
  assert.ok(headers[4].label.includes('refuse-compaction.outputGuardAuto'), '预热摘要 = 开启')
  assert.ok(headers[8].label.includes('refuse-compaction.revealAheadLabel'))
  // 折叠体未展开：任何设置字段都不渲染
  for (const key of ['tierLabel', 'promptBarLabel', 'spareOverflowLabel', 'guidedCompactionLabel', 'autoResumeLabel', 'warmupLabel', 'warmupIdleMsLabel', 'contextAwareLabel', 'finalDefenseLabel', 'outputGuardLabel', 'revealAheadLabel']) {
    assert.equal(s.found.ids.has('refuse-compaction.' + key), false, '收起的组不应渲染 ' + key)
  }
  assert.equal(s.found.ids.has('refuse-compaction.subagentExemptLabel'), false, '自定义页不显示 subagentExempt（Q-D）')
  assert.equal(s.found.inputs.length, 0, '收起态没有任何输入框')
})

test('快速配置编辑器字段集：name/models + 12 个覆盖字段；移除最近 N 轮参考；三个生效模型字段不出现', () => {
  const s = sectionWith({ profiles: [{ name: 'A', models: 'basalt/qwen4' }] })
  const labels = s.found.selects.map(x => x.props['aria-label']).filter(l => typeof l === 'string' && l.startsWith('refuse-compaction.profileOverride'))
  assert.deepEqual(labels, [
    'refuse-compaction.profileOverrideTier',
    'refuse-compaction.profileOverrideSpareOverflow',
    'refuse-compaction.profileOverrideOverflowTakeover',
    'refuse-compaction.profileOverridePromptBar',
    'refuse-compaction.profileOverrideGuidedCompaction',
    'refuse-compaction.profileOverrideSubagentCompactTool',
    'refuse-compaction.profileOverrideSelfCompactNeverAutoApprove',
    'refuse-compaction.profileOverrideSelfCompactTool',
    'refuse-compaction.profileOverrideAutoResume',
    'refuse-compaction.profileOverrideWarmup',
    'refuse-compaction.profileOverrideContextAware',
    'refuse-compaction.profileOverrideFinalDefense',
  ], '每行 12 个覆盖下拉（顺序即字段顺序）')
  assert.ok(s.inputFor('profileNameLabel'), 'name 字段')
  assert.ok(s.inputFor('profileModelsLabel'), 'models 字段')
  assert.equal(labels.includes('refuse-compaction.profileOverrideGuidedKeepRounds'), false, '移除 guidedKeepRounds')
  for (const key of ['warmupModelsLabel', 'contextAwareModelsLabel', 'finalDefenseModelsLabel']) {
    assert.equal(s.found.ids.has('refuse-compaction.' + key), false, '三个生效模型字段 UI 隐藏（Q-B）')
  }
  // 新字段的 select 选项与写回
  const s2 = sectionWith({ profiles: [{ name: 'A', models: 'basalt/qwen4' }] })
  const resumeSelect = s2.selectFor('profileOverrideAutoResume')
  assert.deepEqual(Array.from(resumeSelect.children.flat(Infinity).filter(c => c && c.tag === 'option'), o => o.props.value), ['', 'off', 'continue', 'recover'])
  resumeSelect.props.onChange({ currentTarget: { value: 'recover' } })
  let written = JSON.parse(JSON.stringify(s2.harness.setCalls.at(-1)))
  assert.deepEqual(written, ['profiles', [{ name: 'A', models: 'basalt/qwen4', autoResume: 'recover' }]], 'autoResume 模式按配置覆盖写回')
  s2.selectFor('profileOverrideWarmup').props.onChange({ currentTarget: { value: 'true' } })
  written = JSON.parse(JSON.stringify(s2.harness.setCalls.at(-1)))
  assert.equal(written[1][0].warmup, true, 'warmup 按配置覆盖写回 true')
  s2.selectFor('profileOverrideContextAware').props.onChange({ currentTarget: { value: 'true' } })
  written = JSON.parse(JSON.stringify(s2.harness.setCalls.at(-1)))
  assert.equal(written[1][0].contextAware, true, 'contextAware 按配置覆盖写回 true')
  s2.selectFor('profileOverrideFinalDefense').props.onChange({ currentTarget: { value: 'false' } })
  written = JSON.parse(JSON.stringify(s2.harness.setCalls.at(-1)))
  assert.equal(written[1][0].finalDefense, false, 'false 与未覆盖（undefined）不同')
})

test('命名配置上限 4 个（含全局共 5 组）：满 4 个禁用新增并提示；3 个时仍可新增第 4 个', () => {
  const three = sectionWith({ profiles: [1, 2, 3].map(i => ({ name: 'P' + i, models: 'p/m' + i })) })
  const add3 = three.found.buttons.find(b => b.node.props['aria-label'] === 'refuse-compaction.profileAdd')
  assert.equal(add3.node.props.disabled, false, '3 个时新增可用')
  assert.equal(three.found.ids.has('refuse-compaction.profileLimitReached'), false, '未达上限不显示提示')
  add3.node.props.onClick()
  assert.equal(three.harness.setCalls.at(-1)[1].length, 4, '3 → 4 写回 4 个配置')
  const four = sectionWith({ profiles: [1, 2, 3, 4].map(i => ({ name: 'P' + i, models: 'p/m' + i })) })
  const add4 = four.found.buttons.find(b => b.node.props['aria-label'] === 'refuse-compaction.profileAdd')
  assert.equal(add4.node.props.disabled, true, '4 个后禁用新增')
  assert.ok(four.found.texts.includes('refuse-compaction.profileLimitReached'), '显示上限提示')
  const before = four.harness.setCalls.length
  add4.node.props.onClick()
  assert.equal(four.harness.setCalls.length, before, '达上限后点击不写回（5 个被拦住）')
  assert.equal(four.loaded.exports.PROFILE_LIMIT, 4, '上限 4 个命名配置')
  assert.equal(four.loaded.exports.MESSAGES.zh.profileLimitReached, '命名配置最多 {n} 个（含全局配置共 5 组）。要新增请先删除一个。')
})

test('快速配置：profiles 编辑器——空列表/新增/删除/改名/模型路由/12 项覆盖写回（未覆盖存 undefined）', () => {
  // 空列表：提示 + 新增按钮
  const empty = sectionWith()
  assert.ok(empty.found.texts.includes('refuse-compaction.profilesEmpty'))
  const addBtn = empty.found.buttons.find(b => b.node.props['aria-label'] === 'refuse-compaction.profileAdd')
  assert.ok(addBtn, '新增配置按钮存在')
  addBtn.node.props.onClick()
  let written = JSON.parse(JSON.stringify(empty.harness.setCalls.at(-1)))
  assert.equal(written[0], 'profiles', '新增写回 form.set(profiles, next)')
  assert.equal(written[1].length, 1)
  assert.equal(written[1][0].models, '')
  assert.equal(typeof written[1][0].name, 'string')
  assert.ok(written[1][0].name.length > 0, '新增行有默认名称')
  assert.deepEqual(Object.keys(written[1][0]).sort(), ['models', 'name'], '未覆盖字段不写入（存 undefined）')
  // 两行：每行一个删除按钮；删除第二行写回只含第一行的数组
  const two = sectionWith({ profiles: [
    { name: 'A', models: 'basalt/qwen4, other/model', tier: 'manual' },
    { name: 'B', models: '' },
  ] })
  const removeBtns = two.found.buttons.filter(b => b.node.props['aria-label'] === 'refuse-compaction.profileRemove')
  assert.equal(removeBtns.length, 2, '每行一个删除按钮')
  removeBtns[1].node.props.onClick()
  written = JSON.parse(JSON.stringify(two.harness.setCalls.at(-1)))
  assert.deepEqual(written, ['profiles', [{ name: 'A', models: 'basalt/qwen4, other/model', tier: 'manual' }]])
  // 单行：名称/模型受控草稿失焦写回；空名回滚不写
  const one = sectionWith({ profiles: [{ name: 'A', models: 'basalt/qwen4', tier: 'manual' }] })
  const nameInput = one.inputFor('profileNameLabel')
  assert.ok(nameInput, '配置名称输入存在')
  assert.equal(nameInput.node.props.value, 'A')
  nameInput.node.props.onBlur({ currentTarget: { value: ' 新名字 ' } })
  written = JSON.parse(JSON.stringify(one.harness.setCalls.at(-1)))
  assert.deepEqual(written, ['profiles', [{ name: '新名字', models: 'basalt/qwen4', tier: 'manual' }]], '改名去首尾空白，其余字段保留')
  const beforeEmptyName = one.harness.setCalls.length
  nameInput.node.props.onBlur({ currentTarget: { value: '   ' } })
  assert.equal(one.harness.setCalls.length, beforeEmptyName, '名称必填非空：空名不写回')
  const modelsInput = one.inputFor('profileModelsLabel')
  assert.ok(modelsInput, '模型路由输入存在')
  modelsInput.node.props.onBlur({ currentTarget: { value: 'basalt/qwen4, other/model' } })
  written = JSON.parse(JSON.stringify(one.harness.setCalls.at(-1)))
  assert.deepEqual(written, ['profiles', [{ name: 'A', models: 'basalt/qwen4, other/model', tier: 'manual' }]])
  assert.ok(one.loaded.exports.MESSAGES.zh.profileModelsDesc.includes('优先级 精确 > provider > 通配'))
  assert.ok(one.loaded.exports.MESSAGES.en.profileModelsDesc.includes('Priority: exact > provider > wildcard'))
  // 覆盖项：12 个下拉（0.6.4 编辑器字段集）；未覆盖显示「跟随全局」；切换按类型写回，切回删键存 undefined
  const fields = one.loaded.exports.PROFILE_OVERRIDE_FIELDS
  assert.equal(fields.length, 12, '精简编辑器 12 个覆盖字段')
  assert.deepEqual(Array.from(fields, f => f.key), [
    'tier', 'spareOverflow', 'overflowTakeover', 'promptBar', 'guidedCompaction',
    'subagentCompactTool', 'selfCompactNeverAutoApprove', 'selfCompactTool',
    'autoResume', 'warmup', 'contextAware', 'finalDefense',
  ])
  const rowSelects = one.found.selects.filter(s => typeof s.props['aria-label'] === 'string' && s.props['aria-label'].startsWith('refuse-compaction.profileOverride'))
  assert.equal(rowSelects.length, 12, '每行 12 个覆盖下拉')
  const selectFor = (key) => rowSelects.find(s => s.props['aria-label'] === 'refuse-compaction.' + key)
  const spareSelect = selectFor('profileOverrideSpareOverflow')
  const spareOptions = spareSelect.children.flat(Infinity).filter(c => c && c.tag === 'option')
  assert.deepEqual(Array.from(spareOptions, o => o.props.value), ['', 'true', 'false'])
  assert.equal(spareOptions[0].children[0], 'refuse-compaction.profileFollowGlobal', '首项 = 跟随全局')
  assert.equal(spareSelect.props.value, '', '未覆盖字段显示跟随全局')
  spareSelect.props.onChange({ currentTarget: { value: 'true' } })
  written = JSON.parse(JSON.stringify(one.harness.setCalls.at(-1)))
  assert.deepEqual(written[1][0], { name: 'A', models: 'basalt/qwen4', tier: 'manual', spareOverflow: true }, '布尔覆盖写回 true')
  spareSelect.props.onChange({ currentTarget: { value: 'false' } })
  written = JSON.parse(JSON.stringify(one.harness.setCalls.at(-1)))
  assert.equal(written[1][0].spareOverflow, false, 'false 与未覆盖（undefined）不同')
  spareSelect.props.onChange({ currentTarget: { value: '' } })
  written = JSON.parse(JSON.stringify(one.harness.setCalls.at(-1)))
  assert.equal(written[1][0].spareOverflow, undefined, '切回跟随全局 → 字段存 undefined')
  assert.equal(Object.prototype.hasOwnProperty.call(written[1][0], 'spareOverflow'), false, '实际不保留该键')
  const resumeSelect = selectFor('profileOverrideAutoResume')
  const resumeOptions = resumeSelect.children.flat(Infinity).filter(c => c && c.tag === 'option')
  assert.deepEqual(Array.from(resumeOptions, o => o.props.value), ['', 'off', 'continue', 'recover'])
  resumeSelect.props.onChange({ currentTarget: { value: 'recover' } })
  written = JSON.parse(JSON.stringify(one.harness.setCalls.at(-1)))
  assert.equal(written[1][0].autoResume, 'recover', 'autoResume 覆盖写回字符串')
  const tierSelect = selectFor('profileOverrideTier')
  const tierOptions = tierSelect.children.flat(Infinity).filter(c => c && c.tag === 'option')
  assert.deepEqual(Array.from(tierOptions, o => o.props.value), ['', 'off', 'temporary', 'manual', 'forbid'])
  assert.equal(tierSelect.props.value, 'manual', '已覆盖字段显示对应值')
  tierSelect.props.onChange({ currentTarget: { value: 'forbid' } })
  written = JSON.parse(JSON.stringify(one.harness.setCalls.at(-1)))
  assert.equal(written[1][0].tier, 'forbid')
  // 纯函数：applyProfileOverride 支持全部 12 个字段、未覆盖删键
  const { applyProfileOverride } = one.loaded.exports
  let entry = { name: 'X', models: 'p/m' }
  for (const field of fields) {
    const raw = field.kind === 'boolean' ? 'true' : (field.key === 'autoResume' ? 'recover' : 'forbid')
    entry = applyProfileOverride(entry, field, raw)
  }
  assert.equal(entry.tier, 'forbid')
  assert.equal(entry.spareOverflow, true)
  assert.equal(entry.overflowTakeover, true)
  assert.equal(entry.promptBar, true)
  assert.equal(entry.guidedCompaction, true)
  assert.equal(entry.subagentCompactTool, true)
  assert.equal(entry.selfCompactNeverAutoApprove, true)
  assert.equal(entry.selfCompactTool, true)
  assert.equal(entry.autoResume, 'recover')
  assert.equal(entry.warmup, true)
  assert.equal(entry.contextAware, true)
  assert.equal(entry.finalDefense, true)
  for (const field of fields) entry = applyProfileOverride(entry, field, '')
  assert.deepEqual(JSON.parse(JSON.stringify(entry)), { name: 'X', models: 'p/m' }, '全部切回跟随全局后只剩 name/models')
})

test('Section：profiles 重复模型令牌警示横幅——大小写不敏感三档令牌匹配、不阻断保存、同配置内重复不警示', () => {
  const loaded = loadClient()
  const { duplicateProfileTokens, profileModelTokens, normalizeProfileEntries, formatProfileConflicts, nextProfileName } = loaded.exports
  // 令牌拆分：逗号/空格，trim + 小写，空忽略
  assert.deepEqual(JSON.parse(JSON.stringify(profileModelTokens(' Basalt/Qwen4 ,other/Model  '))), ['basalt/qwen4', 'other/model'])
  assert.deepEqual(JSON.parse(JSON.stringify(profileModelTokens(''))), [])
  assert.deepEqual(JSON.parse(JSON.stringify(profileModelTokens(undefined))), [])
  // 规范化：非数组 → []；非对象元素 → 空条目
  assert.deepEqual(JSON.parse(JSON.stringify(normalizeProfileEntries(null))), [])
  assert.deepEqual(JSON.parse(JSON.stringify(normalizeProfileEntries([{ name: 'A', models: 'a/b' }, null, 5]))), [{ name: 'A', models: 'a/b' }, {}, {}])
  // 重复检测：同一令牌出现在多个配置（大小写不敏感；* / provider 前缀 / provider/model 都算）；同一配置内重复不算；空名条目不算
  const conflicts = duplicateProfileTokens([
    { name: 'A', models: 'basalt/qwen4' },
    { name: 'B', models: 'BASALT/QWEN4, other/model' },
    { name: 'C', models: 'other/model, no-slash, no-slash' },
    { name: '', models: 'basalt/qwen4' },
  ])
  assert.deepEqual(JSON.parse(JSON.stringify(conflicts)), [
    { token: 'basalt/qwen4', names: ['A', 'B'] },
    { token: 'other/model', names: ['B', 'C'] },
  ], '重复令牌按首次出现顺序，名称留空的条目不计入')
  assert.deepEqual(JSON.parse(JSON.stringify(duplicateProfileTokens([{ name: 'A', models: 'a/x, a/x' }]))), [], '同一配置内重复不算冲突')
  assert.deepEqual(JSON.parse(JSON.stringify(duplicateProfileTokens([{ name: 'A', models: '' }, { name: 'B', models: '' }]))), [])
  assert.deepEqual(JSON.parse(JSON.stringify(duplicateProfileTokens([{ name: 'A', models: 'trail/' }, { name: 'B', models: 'trail/' }]))), [], '残缺路由（trail/）不产生假警示')
  // 0.6.5 三档令牌：* 与 provider 前缀也可跨配置同档并列
  assert.deepEqual(JSON.parse(JSON.stringify(duplicateProfileTokens([
    { name: 'A', models: '*' }, { name: 'B', models: '*' },
  ]))), [{ token: '*', names: ['A', 'B'] }], '* 通配跨配置重复警示')
  assert.deepEqual(JSON.parse(JSON.stringify(duplicateProfileTokens([
    { name: 'A', models: 'basalt' }, { name: 'B', models: 'BASALT, other' },
  ]))), [{ token: 'basalt', names: ['A', 'B'] }], 'provider 前缀跨配置重复警示')
  assert.deepEqual(JSON.parse(JSON.stringify(duplicateProfileTokens([
    { name: 'A', models: 'basalt' }, { name: 'B', models: 'basalt/qwen4' },
  ]))), [], '不同档令牌不算重复（运行时按优先级取最高）')
  assert.equal(formatProfileConflicts(conflicts), 'basalt/qwen4 (A / B), other/model (B / C)')
  // nextProfileName 跳过已占用名称（含 {n} 模板）；退化模板（没有 {n}）不死循环
  const zhT = (key) => ({ profileDefaultName: '新配置 {n}' }[key] ?? key)
  assert.equal(nextProfileName([], zhT), '新配置 1')
  assert.equal(nextProfileName([{ name: '新配置 1' }], zhT), '新配置 2')
  assert.equal(nextProfileName([], (key) => key), 'profileDefaultName')
  // 设置页横幅：重复令牌 → 横幅出现（真实词典渲染），且不阻断保存
  const dup = loadClient()
  const dupCtx = fakeCtx()
  dup.exports.apply(dupCtx.ctx)
  dupCtx.form.getSnapshot = () => ({ ...READY, value: { ...READY.value, profiles: [
    { name: 'A', models: 'basalt/qwen4' },
    { name: 'B', models: 'basalt/qwen4' },
  ] } })
  const dupProps = dupCtx.settingsSlot.def.inject()
  dupProps.t = (key) => dup.exports.MESSAGES.zh[key] ?? key
  const dupFound = collect(dupCtx.settingsSlot.component(dupProps))
  assert.ok(dupFound.ids.has(dup.exports.MESSAGES.zh.profileConflictBanner), '重复令牌 → 警示横幅出现（aria-label 为横幅词典文本）')
  assert.ok(dupFound.texts.includes('配置冲突警示'))
  assert.ok(dupFound.texts.includes('basalt/qwen4 (A / B)'), '横幅列出冲突令牌与配置名')
  const conflictSelect = dupFound.selects.find(s => s.props['aria-label'] === dup.exports.MESSAGES.zh.profileOverrideSpareOverflow)
  assert.ok(conflictSelect, '冲突存在时覆盖下拉仍可编辑')
  conflictSelect.props.onChange({ currentTarget: { value: 'true' } })
  assert.equal(dupCtx.setCalls.at(-1)[0], 'profiles', '冲突警示不阻断保存')
  assert.equal(dupCtx.setCalls.at(-1)[1][0].spareOverflow, true)
  // 无重复 → 无横幅
  const plain = sectionWith({ profiles: [{ name: 'A', models: 'a/x' }, { name: 'B', models: 'b/y' }] })
  assert.equal(plain.found.ids.has('refuse-compaction.profileConflictBanner'), false, '无重复令牌 → 不显示横幅')
  // 同一配置内重复 / 空 models → 不显示横幅
  const sameRow = sectionWith({ profiles: [{ name: 'A', models: 'a/x, A/X' }, { name: 'B', models: '' }] })
  assert.equal(sameRow.found.ids.has('refuse-compaction.profileConflictBanner'), false)
  // 0.6.5：通配 / provider 前缀跨配置重复同样显示横幅（真实词典渲染）
  const rendered = (profiles) => {
    const l = loadClient()
    const c = fakeCtx()
    l.exports.apply(c.ctx)
    c.form.getSnapshot = () => ({ ...READY, value: { ...READY.value, profiles } })
    const p = c.settingsSlot.def.inject()
    p.t = (key) => l.exports.MESSAGES.zh[key] ?? key
    return collect(c.settingsSlot.component(p))
  }
  assert.ok(rendered([{ name: 'A', models: '*' }, { name: 'B', models: '*' }]).texts.includes('* (A / B)'), '通配重复 → 横幅列出 * 与配置名')
  assert.ok(rendered([{ name: 'A', models: 'basalt' }, { name: 'B', models: 'basalt' }]).texts.includes('basalt (A / B)'), '前缀重复 → 横幅列出 provider 与配置名')
})

test('词典：0.6.4 新键中英齐全且键集一致（分页/提醒/当前配置/重置/九组标题/新字段/上限）', () => {
  const { MESSAGES } = loadClient().exports
  assert.deepEqual(Object.keys(MESSAGES.zh).sort(), Object.keys(MESSAGES.en).sort(), 'zh/en 键集必须完全一致')
  const keys = [
    'subagentExemptLabel', 'subagentExemptDesc',
    'profilesLabel', 'profilesDesc', 'profilesEmpty', 'profileAdd', 'profileRemove', 'profileDefaultName',
    'profileNameLabel', 'profileModelsLabel', 'profileModelsDesc', 'profileOverridesLabel', 'profileFollowGlobal',
    'profileOverrideTier', 'profileOverrideSpareOverflow', 'profileOverrideOverflowTakeover', 'profileOverridePromptBar',
    'profileOverrideGuidedCompaction', 'profileOverrideSubagentCompactTool',
    'profileOverrideSelfCompactNeverAutoApprove', 'profileOverrideSelfCompactTool',
    'profileOverrideAutoResume', 'profileOverrideWarmup', 'profileOverrideContextAware', 'profileOverrideFinalDefense',
    'profileConflictBanner', 'profileLimitReached',
    'tabQuick', 'tabCustom', 'quickReminder', 'currentConfigLabel', 'globalConfigLabel', 'currentConfigDesc',
    'resetToGlobal', 'resetToGlobalTitle',
    'groupTierTitle', 'groupOverflowTitle', 'groupInjectionTitle', 'groupAutoResumeTitle',
    'groupWarmupTitle', 'groupContextTitle', 'groupFinalDefenseTitle', 'groupOutputGuardTitle', 'groupMiscTitle',
    'warmupIdleMsLabel', 'warmupIdleMsDesc', 'warmupAwaitMaxMsLabel', 'warmupAwaitMaxMsDesc',
  ]
  for (const locale of ['zh', 'en']) {
    for (const key of keys) {
      assert.ok(typeof MESSAGES[locale][key] === 'string' && MESSAGES[locale][key].length > 0, locale + ' 词典缺 ' + key)
    }
    assert.equal(Object.prototype.hasOwnProperty.call(MESSAGES[locale], 'profileOverrideGuidedKeepRounds'), false, '已移除精简编辑器的 guidedKeepRounds 标签')
  }
  assert.equal(MESSAGES.zh.quickReminder, '模型名没有命中任何配置时将跟随全局配置')
  assert.equal(MESSAGES.zh.tabQuick, '快速配置（精简）')
  assert.equal(MESSAGES.zh.tabCustom, '自定义配置（详细）')
  assert.equal(MESSAGES.zh.currentConfigLabel, '当前修改的配置')
  assert.equal(MESSAGES.zh.globalConfigLabel, '全局配置')
  assert.equal(MESSAGES.zh.resetToGlobal, '重置回跟随全局')
  assert.deepEqual({
    tier: MESSAGES.zh.groupTierTitle, overflow: MESSAGES.zh.groupOverflowTitle, injection: MESSAGES.zh.groupInjectionTitle,
    autoResume: MESSAGES.zh.groupAutoResumeTitle, warmup: MESSAGES.zh.groupWarmupTitle, context: MESSAGES.zh.groupContextTitle,
    finalDefense: MESSAGES.zh.groupFinalDefenseTitle, outputGuard: MESSAGES.zh.groupOutputGuardTitle, misc: MESSAGES.zh.groupMiscTitle,
  }, {
    tier: '档位治理', overflow: '溢出与接管', injection: '压缩意图注入',
    autoResume: '截断自动恢复', warmup: '无感预热', context: '上下文感知',
    finalDefense: '最终防线', outputGuard: '输出预算守门', misc: '其它',
  })
  assert.ok(MESSAGES.zh.subagentExemptLabel.includes('仅引擎自动压缩'))
  assert.ok(MESSAGES.zh.profilesDesc.includes('优先级 精确 > provider > 通配'))
  assert.ok(MESSAGES.zh.profilesDesc.includes('* 匹配任意路由'))
  assert.ok(MESSAGES.en.profilesDesc.includes('Priority: exact > provider > wildcard'))
  assert.equal(MESSAGES.zh.profileFollowGlobal, '跟随全局')
  assert.ok(MESSAGES.zh.profileConflictBanner.includes('{tokens}'))
  assert.ok(MESSAGES.en.profileConflictBanner.includes('{tokens}'))
  assert.ok(MESSAGES.zh.profileLimitReached.includes('{n}'))
  assert.ok(MESSAGES.zh.warmupDesc.includes('全局配置开启后对所有模型生效'))
  assert.ok(!MESSAGES.zh.contextAwareDesc.includes('上下文感知生效模型'), '上下文感知描述不再提已隐藏的生效模型字段')
  assert.ok(!MESSAGES.zh.finalDefenseDesc.includes('最终防线生效模型'), '最终防线描述不再提已隐藏的生效模型字段')
  assert.ok(MESSAGES.zh.selfCompactToolDesc.includes('生效配置也开启了最终防线'))
})

test('Section 加载态 / 不可用态给出提示', () => {
  const { exports } = loadClient()
  const loading = fakeCtx()
  loading.form.getSnapshot = () => ({ status: 'loading' })
  exports.apply(loading.ctx)
  const node = loading.settingsSlot.component(loading.settingsSlot.def.inject())
  assert.match(collect(node).texts, /loading/)

  const unavail = fakeCtx()
  unavail.form.getSnapshot = () => ({ status: 'unavailable' })
  exports.apply(unavail.ctx)
  const node2 = unavail.settingsSlot.component(unavail.settingsSlot.def.inject())
  assert.match(collect(node2).texts, /unavailable/)
})

test('自定义页交互：下拉改档写 form.set(tier)；开关切换写 form.set', () => {
  const s = sectionWith({}, { tab: 'custom', openDrawers: [0, 1] })
  const tierSelect = s.selectFor('tierLabel')
  assert.ok(tierSelect, '档位下拉存在')
  tierSelect.props.onChange({ currentTarget: { value: 'forbid' } })
  assert.deepEqual(s.harness.setCalls.at(-1), ['tier', 'forbid'])
  const sw = s.switchFor('spareOverflowLabel')
  assert.ok(sw, 'spareOverflow 开关存在')
  assert.equal(sw.node.props['aria-checked'], false, '默认关闭')
  sw.node.props.onClick()
  assert.deepEqual(s.harness.setCalls.at(-1), ['spareOverflow', true])
  const pb = s.switchFor('promptBarLabel')
  assert.ok(pb, 'promptBar 开关存在')
  assert.equal(pb.node.props['aria-checked'], true, '提示条默认开启')
  pb.node.props.onClick()
  assert.deepEqual(s.harness.setCalls.at(-1), ['promptBar', false], '点击开启态写回 false')
})

test('自定义页开关：overflowTakeover 默认关闭，切换写 form.set(overflowTakeover)', () => {
  const s = sectionWith({}, { tab: 'custom', openDrawers: [1] })
  const sw = s.switchFor('overflowTakeoverLabel')
  assert.ok(sw, 'overflowTakeover 开关存在')
  assert.equal(sw.node.props['aria-checked'], false, '默认关闭')
  sw.node.props.onClick()
  assert.deepEqual(s.harness.setCalls.at(-1), ['overflowTakeover', true])
})

test('自定义页条件显示：预热延迟两项常显、Models 字段隐藏；上下文感知关闭时隐藏子项、开启后工具与模板可用', () => {
  const off = sectionWith({}, { tab: 'custom', openDrawers: [4, 5] })
  const warmupOff = off.switchFor('warmupLabel')
  assert.ok(warmupOff, 'warmup 开关存在')
  assert.equal(warmupOff.node.props['aria-checked'], false, '预热默认关闭')
  assert.ok(off.inputFor('warmupIdleMsLabel'), 'warmup 关闭时 warmupIdleMs 仍常显')
  assert.ok(off.inputFor('warmupAwaitMaxMsLabel'), 'warmup 关闭时 warmupAwaitMaxMs 仍常显')
  assert.equal(off.found.ids.has('refuse-compaction.warmupModelsLabel'), false, 'warmupModels UI 隐藏')
  const awareOff = off.switchFor('contextAwareLabel')
  assert.ok(awareOff, 'contextAware 开关存在')
  assert.equal(awareOff.node.props['aria-checked'], false, '默认关闭')
  assert.equal(off.found.ids.has('refuse-compaction.contextAwareModelsLabel'), false, 'contextAwareModels UI 隐藏')
  assert.equal(off.inputFor('contextAwareToolLabel'), undefined, '关闭 → 不显示工具开关')
  assert.equal(off.inputFor('contextAwareNoteLabel'), undefined, '关闭 → 不显示模板')
  warmupOff.node.props.onClick()
  assert.deepEqual(off.harness.setCalls.at(-1), ['warmup', true])
  awareOff.node.props.onClick()
  assert.deepEqual(off.harness.setCalls.at(-1), ['contextAware', true])

  const on = sectionWith({ warmup: true, warmupIdleMs: 5000, warmupAwaitMaxMs: 45000, contextAware: true }, { tab: 'custom', openDrawers: [4, 5] })
  assert.equal(on.switchFor('warmupLabel').node.props['aria-checked'], true)
  assert.equal(String(on.inputFor('warmupIdleMsLabel').node.props.value), '5000')
  assert.equal(String(on.inputFor('warmupAwaitMaxMsLabel').node.props.value), '45000')
  assert.equal(on.switchFor('contextAwareLabel').node.props['aria-checked'], true)
  assert.equal(on.found.ids.has('refuse-compaction.contextAwareModelsLabel'), false, '即使开启也不显示 Models 字段')
  assert.ok(on.switchFor('contextAwareToolLabel'), 'contextAwareTool 开关存在')
  assert.equal(on.switchFor('contextAwareToolLabel').node.props['aria-checked'], true, '工具默认开')
  assert.ok(on.inputFor('contextAwareNoteLabel'), 'contextAwareNote 模板输入存在')
  on.switchFor('contextAwareLabel').node.props.onClick()
  assert.deepEqual(on.harness.setCalls.at(-1), ['contextAware', false], '关闭写回 false')
})

test('自定义页条件显示：最终防线关闭时隐藏子项；开启后百分比/token 数/模板可用，Models 字段隐藏；词典齐全', () => {
  const off = sectionWith({}, { tab: 'custom', openDrawers: [6] })
  const guard = off.switchFor('finalDefenseLabel')
  assert.ok(guard, 'finalDefense 开关存在')
  assert.equal(guard.node.props['aria-checked'], false, '默认关闭')
  assert.equal(off.found.ids.has('refuse-compaction.finalDefenseModelsLabel'), false, 'finalDefenseModels UI 隐藏')
  assert.equal(off.inputFor('finalDefensePercentLabel'), undefined, '关闭 → 不显示百分比')
  assert.equal(off.inputFor('finalDefenseTokensLabel'), undefined, '关闭 → 不显示 token 数')
  assert.equal(off.inputFor('finalDefenseNoteLabel'), undefined, '关闭 → 不显示模板')
  guard.node.props.onClick()
  assert.deepEqual(off.harness.setCalls.at(-1), ['finalDefense', true])

  const s = sectionWith({ finalDefense: true }, { tab: 'custom', openDrawers: [6] })
  assert.equal(s.switchFor('finalDefenseLabel').node.props['aria-checked'], true)
  assert.equal(s.found.ids.has('refuse-compaction.finalDefenseModelsLabel'), false, '开启后 Models 字段仍隐藏')
  const percent = s.inputFor('finalDefensePercentLabel')
  assert.ok(percent, 'finalDefensePercent 输入存在')
  assert.equal(percent.node.props.type, 'number')
  assert.equal(percent.node.props.min, 0)
  assert.equal(percent.node.props.max, 100)
  percent.node.props.onChange({ currentTarget: { value: '12.5' } })
  // Field 的草稿态由 fakeReact 的 useState 保持；直接调用 onBlur 提交草稿初值 0
  percent.node.props.onBlur()
  assert.deepEqual(s.harness.setCalls.at(-1), ['finalDefensePercent', 0])
  const tokens = s.inputFor('finalDefenseTokensLabel')
  assert.ok(tokens, 'finalDefenseTokens 输入存在')
  assert.equal(tokens.node.props.type, 'number')
  assert.equal(tokens.node.props.min, 0)
  const note = s.inputFor('finalDefenseNoteLabel')
  assert.ok(note, 'finalDefenseNote 模板输入存在')
  // 词典中英文都补齐了最终防线文案（缺键会让界面显示 key）
  for (const locale of ['zh', 'en']) {
    const dict = s.loaded.exports.MESSAGES[locale]
    for (const key of ['finalDefenseLabel', 'finalDefenseDesc', 'finalDefenseModelsLabel', 'finalDefenseModelsDesc',
      'finalDefensePercentLabel', 'finalDefensePercentDesc', 'finalDefenseTokensLabel', 'finalDefenseTokensDesc',
      'finalDefenseNoteLabel', 'finalDefenseNoteDesc']) {
      assert.ok(typeof dict[key] === 'string' && dict[key].length > 0, locale + ' 词典缺 ' + key)
    }
  }
  assert.deepEqual(Object.keys(s.loaded.exports.MESSAGES.zh).sort(), Object.keys(s.loaded.exports.MESSAGES.en).sort())
})

test('自定义页条件显示：截断后自动恢复 off 隐藏子项，continue 只显示次数上限，recover 才显示压缩门槛', () => {
  const off = sectionWith({ autoResume: 'off' }, { tab: 'custom', openDrawers: [3] })
  assert.ok(off.selectFor('autoResumeLabel'), 'autoResume 下拉存在')
  assert.equal(off.found.ids.has('refuse-compaction.autoResumeMaxLabel'), false, 'off → 不显示次数上限')
  assert.equal(off.found.ids.has('refuse-compaction.autoResumeMinTailLabel'), false, 'off → 不显示压缩门槛')
  const cont = sectionWith({ autoResume: 'continue' }, { tab: 'custom', openDrawers: [3] })
  assert.ok(cont.inputFor('autoResumeMaxLabel'), 'continue → 显示次数上限')
  assert.equal(cont.found.ids.has('refuse-compaction.autoResumeMinTailLabel'), false, 'continue → 不显示只对 recover 有意义的压缩门槛')
  const rec = sectionWith({ autoResume: 'recover' }, { tab: 'custom', openDrawers: [3] })
  assert.ok(rec.inputFor('autoResumeMaxLabel'), 'recover → 显示次数上限')
  assert.ok(rec.inputFor('autoResumeMinTailLabel'), 'recover → 显示压缩门槛')
})

test('自定义页条件显示：四个功能彼此独立，只显示已开启功能的子项', () => {
  const s = sectionWith({ warmup: true, contextAware: false, finalDefense: false, autoResume: 'off', guidedCompaction: false }, { tab: 'custom', openDrawers: [2, 3, 4, 5, 6] })
  assert.ok(s.found.ids.has('refuse-compaction.warmupIdleMsLabel'), '预热延迟两项常显')
  assert.equal(s.found.ids.has('refuse-compaction.contextAwareToolLabel'), false)
  assert.equal(s.found.ids.has('refuse-compaction.contextAwareNoteLabel'), false)
  assert.equal(s.found.ids.has('refuse-compaction.finalDefensePercentLabel'), false)
  assert.equal(s.found.ids.has('refuse-compaction.autoResumeMaxLabel'), false)
  assert.equal(s.found.ids.has('refuse-compaction.guidedKeepRoundsLabel'), false)
  assert.equal(s.found.ids.has('refuse-compaction.subagentCompactToolLabel'), false)
  for (const key of ['warmup', 'contextAware', 'finalDefense', 'guidedCompaction']) {
    const sw = s.switchFor(key + 'Label')
    assert.ok(sw, '开关仍显示：' + key)
  }
  assert.equal(s.found.ids.has('refuse-compaction.selfCompactToolLabel'), false, '显式关闭压缩意图注入 → 新子开关也隐藏')
})

test('自定义页：压缩意图注入缺省默认关闭、子项隐藏；显式关闭 fixture 保持隐藏；开启后子项可见并可重新关闭', () => {
  // 缺省（配置里没有 guidedCompaction）→ 默认关闭，四个子项全部隐藏
  const def = sectionWith({}, { tab: 'custom', openDrawers: [2] })
  let injection = def.switchFor('guidedCompactionLabel')
  assert.ok(injection, '「压缩意图注入」开关存在')
  assert.equal(injection.node.props['aria-checked'], false, '缺省默认关闭（仅字面 true 开启）')
  for (const key of ['guidedKeepRoundsLabel', 'subagentCompactToolLabel', 'selfCompactNeverAutoApproveLabel', 'selfCompactToolLabel']) {
    assert.equal(def.found.ids.has('refuse-compaction.' + key), false, '缺省关闭 → 隐藏 ' + key)
  }
  injection.node.props.onClick()
  assert.deepEqual(def.harness.setCalls.at(-1), ['guidedCompaction', true], '点击关闭态写回 guidedCompaction=true')
  // 显式关闭 fixture：与缺省同形，子项保持隐藏
  const off = sectionWith({ guidedCompaction: false }, { tab: 'custom', openDrawers: [2] })
  assert.equal(off.switchFor('guidedCompactionLabel').node.props['aria-checked'], false, '显式 false → 关闭态')
  for (const key of ['guidedKeepRoundsLabel', 'subagentCompactToolLabel', 'selfCompactNeverAutoApproveLabel', 'selfCompactToolLabel']) {
    assert.equal(off.found.ids.has('refuse-compaction.' + key), false, '显式关闭 → 隐藏 ' + key)
  }
  // 显式开启后的设置快照 → 子选项出现（各自默认值不变）
  const on = sectionWith({ guidedCompaction: true }, { tab: 'custom', openDrawers: [2] })
  injection = on.switchFor('guidedCompactionLabel')
  assert.equal(injection.node.props['aria-checked'], true, '显式 true → 开启态')
  const rounds = on.inputFor('guidedKeepRoundsLabel')
  assert.ok(rounds, '开启后显示「自动最近 N 轮参考」（自定义页保留）')
  assert.equal(rounds.node.props.type, 'number')
  assert.equal(String(rounds.node.props.value), '1', '默认 1 轮')
  assert.equal(rounds.node.props.min, 0)
  assert.equal(rounds.node.props.max, 20)
  assert.equal(rounds.node.props.step, 1)
  for (const key of ['subagentCompactToolLabel', 'selfCompactNeverAutoApproveLabel', 'selfCompactToolLabel']) {
    assert.ok(on.switchFor(key), '开启后显示子开关 ' + key)
  }
  assert.equal(on.switchFor('subagentCompactToolLabel').node.props['aria-checked'], true, '子代理压缩工具缺省开')
  assert.equal(on.switchFor('selfCompactNeverAutoApproveLabel').node.props['aria-checked'], false, 'never 自动放行缺省关')
  assert.equal(on.switchFor('selfCompactToolLabel').node.props['aria-checked'], true, '自主特殊压缩工具缺省开')
  injection.node.props.onClick()
  assert.deepEqual(on.harness.setCalls.at(-1), ['guidedCompaction', false], '点击开启态写回 guidedCompaction=false')
  // 词典：中英齐全；描述含「开启会改变压缩语义」声明，去掉默认开启措辞
  const ex = on.loaded.exports
  for (const locale of ['zh', 'en']) {
    for (const key of ['guidedCompactionLabel', 'guidedCompactionDesc', 'guidedKeepRoundsLabel', 'guidedKeepRoundsDesc']) {
      assert.ok(typeof ex.MESSAGES[locale][key] === 'string' && ex.MESSAGES[locale][key].length > 0, locale + ' 词典缺 ' + key)
    }
  }
  assert.ok(ex.MESSAGES.zh.guidedCompactionDesc.includes('开启会改变压缩语义'))
  assert.ok(ex.MESSAGES.zh.guidedCompactionDesc.includes('摘要请求会附加保留意图与最近 N 轮参考块'))
  assert.ok(ex.MESSAGES.zh.guidedCompactionDesc.includes('摘要与压缩行为不再等于 DSH 原生'))
  assert.ok(!ex.MESSAGES.zh.guidedCompactionDesc.includes('默认开启'), '中文描述去掉「默认开启」')
  assert.ok(ex.MESSAGES.en.guidedCompactionDesc.includes('Turning it on changes compaction semantics'))
  assert.ok(ex.MESSAGES.en.guidedCompactionDesc.includes('no longer behave like native DSH'))
  assert.ok(!ex.MESSAGES.en.guidedCompactionDesc.includes('On by default'), '英文描述去掉 On by default')
  assert.ok(ex.MESSAGES.zh.guidedCompactionLabel.includes('压缩意图注入'))
  assert.ok(!ex.MESSAGES.zh.guidedCompactionLabel.includes('实验'), '中文标签不再带实验措辞')
  assert.ok(!ex.MESSAGES.en.guidedCompactionLabel.toLowerCase().includes('experimental'), '英文标签不再带 experimental')
})

test('自定义页：压缩意图注入子项「子代理压缩工具」——仅总开关开启时可见、默认开、切换写回、词典齐全', () => {
  const gatedOff = sectionWith({ guidedCompaction: false, subagentCompactTool: true }, { tab: 'custom', openDrawers: [2] })
  assert.equal(gatedOff.switchFor('subagentCompactToolLabel'), undefined, '总开关关闭 → 子开关不可见')
  const on = sectionWith({ guidedCompaction: true }, { tab: 'custom', openDrawers: [2] })
  const sw = on.switchFor('subagentCompactToolLabel')
  assert.ok(sw, '总开关开启后显示「子代理压缩工具」开关')
  assert.equal(sw.node.props['aria-checked'], true, '默认开启（配置缺省视为 true）')
  sw.node.props.onClick()
  assert.deepEqual(on.harness.setCalls.at(-1), ['subagentCompactTool', false], '点击开启态写回 false')
  const off = sectionWith({ guidedCompaction: true, subagentCompactTool: false }, { tab: 'custom', openDrawers: [2] })
  const swOff = off.switchFor('subagentCompactToolLabel')
  assert.ok(swOff)
  assert.equal(swOff.node.props['aria-checked'], false, '显式 false → 关闭态')
  swOff.node.props.onClick()
  assert.deepEqual(off.harness.setCalls.at(-1), ['subagentCompactTool', true], '点击关闭态写回 true')
  assert.ok(on.inputFor('guidedKeepRoundsLabel'), '最近 N 轮参考在自定义页仍显示（总开关开）')
  assert.ok(on.switchFor('selfCompactNeverAutoApproveLabel'), 'never 自动放行开关同时存在')
  const dicts = on.loaded.exports.MESSAGES
  for (const locale of ['zh', 'en']) {
    for (const key of ['subagentCompactToolLabel', 'subagentCompactToolDesc']) {
      assert.ok(typeof dicts[locale][key] === 'string' && dicts[locale][key].length > 0, locale + ' 词典缺 ' + key)
    }
  }
  assert.ok(dicts.zh.subagentCompactToolLabel.includes('子代理压缩工具'))
  assert.ok(dicts.zh.subagentCompactToolDesc.includes('compact_subagent'))
  assert.deepEqual(Object.keys(dicts.zh).sort(), Object.keys(dicts.en).sort())
})

test('自定义页：压缩意图注入子项「never 策略自动放行特殊压缩申请」——仅总开关开启时可见、默认关、切换写回、词典齐全', () => {
  const gatedOff = sectionWith({ guidedCompaction: false, selfCompactNeverAutoApprove: true }, { tab: 'custom', openDrawers: [2] })
  assert.equal(gatedOff.switchFor('selfCompactNeverAutoApproveLabel'), undefined, '总开关关闭 → 子开关不可见')
  const on = sectionWith({ guidedCompaction: true }, { tab: 'custom', openDrawers: [2] })
  const sw = on.switchFor('selfCompactNeverAutoApproveLabel')
  assert.ok(sw, '总开关开启后显示「never 策略自动放行」开关')
  assert.equal(sw.node.props['aria-checked'], false, '默认关闭（配置缺省视为 false）')
  sw.node.props.onClick()
  assert.deepEqual(on.harness.setCalls.at(-1), ['selfCompactNeverAutoApprove', true], '点击关闭态写回 true')
  const onSaved = sectionWith({ guidedCompaction: true, selfCompactNeverAutoApprove: true }, { tab: 'custom', openDrawers: [2] })
  const swOn = onSaved.switchFor('selfCompactNeverAutoApproveLabel')
  assert.ok(swOn)
  assert.equal(swOn.node.props['aria-checked'], true, '显式 true → 开启态')
  swOn.node.props.onClick()
  assert.deepEqual(onSaved.harness.setCalls.at(-1), ['selfCompactNeverAutoApprove', false], '点击开启态写回 false')
  assert.ok(on.switchFor('subagentCompactToolLabel'), '子代理压缩工具开关同时存在')
  const dicts = on.loaded.exports.MESSAGES
  for (const locale of ['zh', 'en']) {
    for (const key of ['selfCompactNeverAutoApproveLabel', 'selfCompactNeverAutoApproveDesc']) {
      assert.ok(typeof dicts[locale][key] === 'string' && dicts[locale][key].length > 0, locale + ' 词典缺 ' + key)
    }
  }
  assert.ok(dicts.zh.selfCompactNeverAutoApproveLabel.includes('never'))
  assert.ok(dicts.zh.selfCompactNeverAutoApproveDesc.includes('request_special_compaction'))
  assert.ok(dicts.en.selfCompactNeverAutoApproveDesc.includes('request_special_compaction'))
  assert.deepEqual(Object.keys(dicts.zh).sort(), Object.keys(dicts.en).sort())
})

test('自定义页：压缩意图注入子项「模型自主申请特殊压缩工具」——仅总开关开启时可见、默认开、切换写回、词典齐全', () => {
  const gatedOff = sectionWith({ guidedCompaction: false }, { tab: 'custom', openDrawers: [2] })
  assert.equal(gatedOff.switchFor('selfCompactToolLabel'), undefined, '总开关关闭 → 子开关不可见')
  const on = sectionWith({ guidedCompaction: true }, { tab: 'custom', openDrawers: [2] })
  const sw = on.switchFor('selfCompactToolLabel')
  assert.ok(sw, '总开关开启后显示「模型自主申请特殊压缩工具」开关')
  assert.equal(sw.node.props['aria-checked'], true, '默认开启（配置缺省视为 true）')
  sw.node.props.onClick()
  assert.deepEqual(on.harness.setCalls.at(-1), ['selfCompactTool', false], '点击开启态写回 false')
  const off = sectionWith({ guidedCompaction: true, selfCompactTool: false }, { tab: 'custom', openDrawers: [2] })
  const swOff = off.switchFor('selfCompactToolLabel')
  assert.ok(swOff)
  assert.equal(swOff.node.props['aria-checked'], false, '显式 false → 关闭态')
  swOff.node.props.onClick()
  assert.deepEqual(off.harness.setCalls.at(-1), ['selfCompactTool', true], '点击关闭态写回 true')
  assert.ok(on.switchFor('subagentCompactToolLabel'), '子代理压缩工具开关同时存在')
  assert.ok(on.switchFor('selfCompactNeverAutoApproveLabel'), 'never 自动放行开关同时存在')
  const dicts = on.loaded.exports.MESSAGES
  for (const locale of ['zh', 'en']) {
    for (const key of ['selfCompactToolLabel', 'selfCompactToolDesc']) {
      assert.ok(typeof dicts[locale][key] === 'string' && dicts[locale][key].length > 0, locale + ' 词典缺 ' + key)
    }
  }
  assert.ok(dicts.zh.selfCompactToolLabel.includes('模型自主申请特殊压缩工具'))
  assert.ok(dicts.zh.selfCompactToolDesc.includes('request_special_compaction'))
  assert.ok(dicts.zh.selfCompactToolDesc.includes('最终防线'))
  assert.ok(dicts.zh.selfCompactToolDesc.includes('上下文余量不足时应优先完成交接，随后尝试调用该工具来主导压缩方向'))
  assert.ok(dicts.en.selfCompactToolDesc.includes('request_special_compaction'))
  assert.ok(dicts.en.selfCompactToolDesc.includes('When context headroom is low, prioritize completing the handoff first, then try calling this tool to steer the compaction direction.'))
  assert.ok(!dicts.zh.selfCompactToolDesc.includes('最终防线生效模型'), '工具描述不再引用已隐藏的生效模型字段')
  assert.deepEqual(Object.keys(dicts.zh).sort(), Object.keys(dicts.en).sort())
})

test('自定义配置页「当前修改的配置」：命名配置出现在选项；未覆盖项显示全局生效值；修改写为覆盖；重置回跟随全局清除覆盖', () => {
  const s = sectionWith({
    tier: 'temporary', promptBar: false, autoResume: 'continue', warmup: true, guidedCompaction: false, finalDefense: false,
    profiles: [{ name: 'A', models: 'p/m', tier: 'forbid' }],
  }, { tab: 'custom', target: 'A', openDrawers: [0, 3, 4, 6] })
  const selector = s.selectFor('currentConfigLabel')
  assert.equal(selector.props.value, 'A', '选择器回显选中的命名配置')
  const options = selector.children.flat(Infinity).filter(c => c && c.tag === 'option')
  assert.deepEqual(options.map(o => o.props.value), ['', 'A'])
  assert.equal(options[0].children[0], 'refuse-compaction.globalConfigLabel')
  // 已覆盖项显示覆盖值；未覆盖项显示全局生效值（下拉不含“跟随全局”空项）
  assert.equal(s.selectFor('tierLabel').props.value, 'forbid', '覆盖值优先')
  assert.deepEqual(Array.from(s.selectFor('tierLabel').children.flat(Infinity).filter(c => c && c.tag === 'option'), o => o.props.value), ['off', 'temporary', 'manual', 'forbid'])
  assert.equal(s.selectFor('autoResumeLabel').props.value, 'continue', '未覆盖 → 全局生效值')
  assert.ok(s.inputFor('autoResumeMaxLabel'), '子项按生效值显示（全局 autoResume=continue → 显示次数上限）')
  assert.equal(String(s.inputFor('autoResumeMaxLabel').node.props.value), '2', '缺省生效值 2')
  assert.equal(s.switchFor('warmupLabel').node.props['aria-checked'], true, '未覆盖 warmup → 显示全局 true')
  assert.equal(s.switchFor('promptBarLabel').node.props['aria-checked'], false, '未覆盖 promptBar → 显示全局 false')
  // 重置按钮：每个可见设置项都带「重置回跟随全局」；已覆盖可用、未覆盖禁用
  const resets = s.found.buttons.filter(b => b.label === 'refuse-compaction.resetToGlobal')
  assert.equal(resets.length, 8, '8 个可见字段各带重置回跟随全局')
  assert.equal(resets.filter(b => b.node.props.disabled === false).length, 1, '只有已覆盖的 tier 可重置')
  const tierReset = resets.find(b => b.node.props.disabled === false)
  tierReset.node.props.onClick()
  let written = JSON.parse(JSON.stringify(s.harness.setCalls.at(-1)))
  assert.equal(written[0], 'profiles', '重置写回 profiles（不是全局 unset）')
  assert.deepEqual(written[1][0], { name: 'A', models: 'p/m' }, '清除该配置里的 tier 覆盖，仅剩 name/models')
  // 修改未覆盖字段 → 写为该配置的覆盖（不是 form.set 全局键）
  const before = s.harness.setCalls.length
  s.switchFor('finalDefenseLabel').node.props.onClick()
  written = JSON.parse(JSON.stringify(s.harness.setCalls.at(-1)))
  assert.equal(s.harness.setCalls.length, before + 1, '只写一次')
  assert.deepEqual(written, ['profiles', [{ name: 'A', models: 'p/m', tier: 'forbid', finalDefense: true }]], '修改未覆盖项 = 写为覆盖')
  // 覆盖项改值 → 写为该配置的新覆盖
  s.selectFor('tierLabel').props.onChange({ currentTarget: { value: 'manual' } })
  written = JSON.parse(JSON.stringify(s.harness.setCalls.at(-1)))
  assert.equal(written[1][0].tier, 'manual')
  // 选中全局时：重置按钮 = 恢复默认（form.unset），没有「重置回跟随全局」按钮
  const g = sectionWith({}, { tab: 'custom', openDrawers: [0] })
  assert.equal(g.selectFor('currentConfigLabel').props.value, '', '默认全局配置')
  const globalReset = g.found.buttons.find(b => b.label === 'refuse-compaction.reset' && b.node.props.disabled === false)
  assert.ok(globalReset, '全局选中时显示「恢复默认」且 READY.user.tier 覆盖可用')
  globalReset.node.props.onClick()
  assert.equal(g.harness.unsetCalls.at(-1), 'tier', '全局选中时重置 = form.unset(tier)')
  assert.equal(g.found.buttons.some(b => b.label === 'refuse-compaction.resetToGlobal'), false, '全局选中时没有「重置回跟随全局」按钮')
})

test('两页同步：快速页改名/覆盖 → 自定义页选择器与生效值更新；自定义页覆盖 → 快速页行回显（同一 form 快照）', () => {
  let snap = { ...READY, value: { ...READY.value, profiles: [{ name: 'A', models: 'p/m' }] } }
  function wired(initialStates, openDrawers) {
    const loaded = loadClient({ initialStates, openDrawers })
    const harness = fakeCtx()
    harness.form.getSnapshot = () => snap
    harness.form.set = (id, value) => {
      harness.setCalls.push([id, value])
      if (id === 'profiles') snap = { ...snap, value: { ...snap.value, profiles: value } }
    }
    loaded.exports.apply(harness.ctx)
    const found = collect(harness.settingsSlot.component(harness.settingsSlot.def.inject()))
    return { loaded, harness, found }
  }
  // 1) 快速页改名 A → B 写回快照
  const quick = wired([undefined, undefined, 'quick', ''], [])
  quick.found.inputs.find(i => i.label === 'refuse-compaction.profileNameLabel').node.props.onBlur({ currentTarget: { value: 'B' } })
  assert.equal(snap.value.profiles[0].name, 'B', '快速页改名写入 form 快照')
  // 2) 自定义页从同一快照渲染：选择器出现 B，选中后看到未覆盖项显示全局生效值
  const custom = wired([undefined, undefined, 'custom', 'B'], [0, 3])
  const selector = custom.found.selects.find(x => x.props['aria-label'] === 'refuse-compaction.currentConfigLabel')
  const opts = selector.children.flat(Infinity).filter(c => c && c.tag === 'option')
  assert.deepEqual(opts.map(o => o.props.value), ['', 'B'], '快速页保存的配置名出现在自定义页选择器')
  assert.equal(selector.props.value, 'B')
  const tierSelect = custom.found.selects.find(x => x.props['aria-label'] === 'refuse-compaction.tierLabel')
  assert.equal(tierSelect.props.value, 'off', '未覆盖项显示全局生效值')
  // 3) 自定义页修改 → 写为该配置覆盖并进入同一快照
  tierSelect.props.onChange({ currentTarget: { value: 'forbid' } })
  assert.equal(JSON.stringify(snap.value.profiles[0]), JSON.stringify({ name: 'B', models: 'p/m', tier: 'forbid' }), '自定义页修改写入同名快照')
  // 4) 回到快速页渲染：行的 tier 覆盖下拉回显 forbid
  const quick2 = wired([undefined, undefined, 'quick', ''], [])
  const tierOverride = quick2.found.selects.find(x => x.props['aria-label'] === 'refuse-compaction.profileOverrideTier')
  assert.equal(tierOverride.props.value, 'forbid', '快速页覆盖下拉与自定义页同步')
  // 5) 快速页清空覆盖（切回跟随全局）→ 自定义页选择器仍在，生效值回全局 off
  tierOverride.props.onChange({ currentTarget: { value: '' } })
  assert.equal(JSON.stringify(snap.value.profiles[0]), JSON.stringify({ name: 'B', models: 'p/m' }), '快速页清空覆盖写入快照')
  const custom2 = wired([undefined, undefined, 'custom', 'B'], [0])
  assert.equal(custom2.found.selects.find(x => x.props['aria-label'] === 'refuse-compaction.tierLabel').props.value, 'off', '自定义页生效值回落到全局')
})

test('折叠组（DrawerGroup）：收起不渲染 body；展开渲染子项并旋转 chevron；点击头触发 setOpen；Section 仅展开对应组字段', () => {
  const child = { tag: 'div', props: { 'aria-label': 'inner' }, children: ['x'] }
  const closedLoad = loadClient({ captureSetters: true, initialStates: [false] })
  const closedNode = closedLoad.exports.DrawerGroup({ id: 'g1', title: 'T', summary: 'S', children: [child] })
  const closedFound = collect(closedNode)
  assert.equal(closedFound.buttons.length, 1)
  const header = closedFound.buttons[0]
  assert.equal(header.node.props['aria-expanded'], false, '默认收起')
  assert.equal(header.node.props['aria-controls'], 'g1', 'aria-controls 指向 body id')
  assert.ok(header.label.includes('T'), '头显示标题')
  assert.ok(header.label.includes('S'), '头带实时状态 summary')
  assert.equal(closedNode.children[1], null, '收起时 body 不渲染')
  assert.equal(closedFound.ids.has('inner'), false)
  assert.equal(header.node.children.find(c => c && c.tag === 'svg').props.style.transform, 'none')
  header.node.props.onClick()
  assert.equal(closedLoad.setters[0].calls.at(-1), true, '点击头 toggle → setOpen(true)')
  const openNode = loadClient({ initialStates: [true] }).exports.DrawerGroup({ id: 'g1', title: 'T', summary: 'S', children: [child] })
  const openFound = collect(openNode)
  const openHeader = openFound.buttons[0]
  assert.equal(openHeader.node.props['aria-expanded'], true)
  assert.equal(openNode.children[1].props.id, 'g1', 'body 带 id')
  assert.equal(openFound.ids.has('inner'), true, '展开时渲染子项')
  assert.equal(openHeader.node.children.find(c => c && c.tag === 'svg').props.style.transform, 'rotate(180deg)', '展开时 chevron 旋转 180°')
  // Section：只展开第一个组 → 只有该组字段出现
  const s = sectionWith({}, { tab: 'custom', openDrawers: [0] })
  assert.ok(s.found.ids.has('refuse-compaction.tierLabel'), '展开的组渲染字段')
  assert.ok(s.found.ids.has('refuse-compaction.promptBarLabel'))
  assert.equal(s.found.ids.has('refuse-compaction.spareOverflowLabel'), false, '未展开的组不渲染字段')
  const tierHeader = s.drawerFor('tier')
  assert.equal(tierHeader.node.props['aria-expanded'], true)
  assert.equal(s.drawerFor('overflow').node.props['aria-expanded'], false)
})

test('自定义页九组展开后覆盖全部 24 个设置项；不出现 subagentExempt 与三个生效模型字段；warmup 延迟两项常显', () => {
  const allKeys = ['tier', 'promptBar', 'spareOverflow', 'overflowTakeover', 'guidedCompaction', 'guidedKeepRounds', 'subagentCompactTool', 'selfCompactNeverAutoApprove', 'selfCompactTool', 'autoResume', 'autoResumeMax', 'autoResumeMinTail', 'warmup', 'warmupIdleMs', 'warmupAwaitMaxMs', 'contextAware', 'contextAwareTool', 'contextAwareNote', 'finalDefense', 'finalDefensePercent', 'finalDefenseTokens', 'finalDefenseNote', 'outputGuard', 'revealAhead']
  const s = sectionWith({
    guidedCompaction: true, autoResume: 'recover', contextAware: true, finalDefense: true,
  }, { tab: 'custom', openDrawers: [0, 1, 2, 3, 4, 5, 6, 7, 8] })
  assert.deepEqual(Array.from(s.loaded.exports.SETTING_KEYS).sort(), [...allKeys].sort(), '客户端设置项 = 24 个可覆盖 volatile 键')
  for (const def of s.loaded.exports.SETTING_FIELDS) {
    assert.ok(s.found.ids.has('refuse-compaction.' + def.labelKey), '展开后缺少设置项 ' + def.key)
  }
  assert.equal(s.found.selects.length, 4, '选择器 + tier + autoResume + outputGuard 三个下拉')
  assert.equal(s.found.ids.has('refuse-compaction.subagentExemptLabel'), false, 'subagentExempt 不在自定义页（Q-D）')
  for (const key of ['warmupModelsLabel', 'contextAwareModelsLabel', 'finalDefenseModelsLabel']) {
    assert.equal(s.found.ids.has('refuse-compaction.' + key), false, 'Models 字段 UI 隐藏（Q-B）: ' + key)
  }
  // warmup 关闭时 warmupIdleMs / warmupAwaitMaxMs 仍常显；warmupModels 不出现
  const off = sectionWith({ warmup: false }, { tab: 'custom', openDrawers: [4] })
  assert.ok(off.inputFor('warmupIdleMsLabel'), 'warmupIdleMs 常显')
  assert.ok(off.inputFor('warmupAwaitMaxMsLabel'), 'warmupAwaitMaxMs 常显')
  assert.equal(String(off.inputFor('warmupIdleMsLabel').node.props.value), '3000')
  assert.equal(String(off.inputFor('warmupAwaitMaxMsLabel').node.props.value), '60000')
  assert.equal(off.found.ids.has('refuse-compaction.warmupModelsLabel'), false)
  // 修改 warmupIdleMs 写全局 form.set
  off.inputFor('warmupIdleMsLabel').node.props.onBlur()
  assert.deepEqual(off.harness.setCalls.at(-1), ['warmupIdleMs', 3000], 'number 输入失焦提交数字')
})

/* -------------------------------------------------------------------------- */
/* 提示条：文本 / 渲染 / 按钮                                                    */
/* -------------------------------------------------------------------------- */

const zh = loadClient().exports.MESSAGES.zh
const t = (key) => zh[key] ?? key

test('barText：ask/blocked/refused/allowed/compacted 形态 + 占用率格式', () => {
  const { barText } = loadClient().exports
  const ask = barText({ phase: 'ask', event: { why: 'manual-ask' }, occupancy: 0.6234 }, t)
  assert.match(ask, /已拦截自动压缩/)
  assert.match(ask, /手动拒绝/)
  assert.match(ask, /62%/)
  const link = barText({ phase: 'blocked', event: { why: 'link-hold' }, occupancy: null }, t)
  assert.match(link, /等待精简结果落盘/)
  assert.match(link, /占用率未知/)
  const allowed = barText({ phase: 'allowed', event: { kind: 'allow-once' }, occupancy: 0.5 }, t)
  assert.match(allowed, /本回合已放行/)
  const refused = barText({ phase: 'refused', event: { kind: 'refused' }, occupancy: 0.5 }, t)
  assert.match(refused, /已拒绝本回合自动压缩/)
  assert.match(refused, /下一回合再次询问/)
  const compacted = barText({ phase: 'compacted', event: { kind: 'compacted' }, occupancy: 0.4 }, t)
  assert.match(compacted, /已手动压缩上下文/)
  const queued = barText({ phase: 'queued', event: { kind: 'queued' }, occupancy: 0.55 }, t)
  assert.match(queued, /已批准：下一个压缩检查点自动执行压缩/)
  assert.match(queued, /55%/)
  const temp = barText({ phase: 'blocked', event: { why: 'temporary', expiresAtTurn: 3, turn: 1 }, currentTurn: 2, occupancy: 0.51 }, t)
  assert.match(temp, /临时拒绝（还剩2回合）/, '事件回合 1、过期 3 → 该回合后剩 2（3−1）')
  assert.match(temp, /51%/)
  // 0.2.10 中断回合回归：倒数以事件自身回合冻结——currentTurn 已推进到 7 也不影响
  // （活口径会算 8−7+1=2，事件口径 8−6=2 一致；事件回合 6、过期 8 → 还剩2）
  const frozen = barText({ phase: 'blocked', event: { why: 'temporary', expiresAtTurn: 8, turn: 6 }, currentTurn: 7, occupancy: 0.5 }, t)
  assert.match(frozen, /临时拒绝（还剩2回合）/)
  // 旧条冻结：currentTurn 推进到 9 后，turn 5 的老条仍是它当时的真实剩余
  const stale = barText({ phase: 'blocked', event: { why: 'temporary', expiresAtTurn: 8, turn: 5 }, currentTurn: 9, occupancy: 0.5 }, t)
  assert.match(stale, /临时拒绝（还剩3回合）/, '事件口径冻结（8−5=3），老条不漂移')
  // 事件缺 turn（旧宿主数据）→ 不显示倒数，退化为"临时拒绝"
  const noTurn = barText({ phase: 'blocked', event: { why: 'temporary', expiresAtTurn: 3 }, currentTurn: 2, occupancy: 0.51 }, t)
  assert.match(noTurn, /临时拒绝 · /)
  assert.doesNotMatch(noTurn, /还剩/)
})

test('barText：占用率优先实时快照（不再显示事件冻结的上一轮 100%）；快照缺失才回退事件值', () => {
  const { barText } = loadClient().exports
  // 拦截时事件冻结了 99.996%，但压缩后 state.json 现算 occupancy=0.31
  const live = barText({
    phase: 'blocked',
    event: { why: 'manual-ask', occupancy: 0.99996 },
    occupancy: 0.31,
  }, t)
  assert.match(live, /占用 31%/)
  assert.doesNotMatch(live, /100%|99%/)
  // 快照为 0 也要当有效值（不能被 || 吞成事件旧值）
  const zero = barText({ phase: 'ask', event: { why: 'manual-ask', occupancy: 0.95 }, occupancy: 0 }, t)
  assert.match(zero, /占用 0%/)
  // 快照缺失（老宿主 / 未知占用）→ 回退事件里记录的值
  const fallback = barText({ phase: 'ask', event: { why: 'manual-ask', occupancy: 0.6234 } }, t)
  assert.match(fallback, /占用 62%/)
  // 快照为 null → 回退事件值（事件也没有 → 未知）
  const nullSnap = barText({ phase: 'ask', event: { why: 'manual-ask', occupancy: 0.5 }, occupancy: null }, t)
  assert.match(nullSnap, /占用 50%/)
  const unknown = barText({ phase: 'ask', event: { why: 'manual-ask' }, occupancy: null }, t)
  assert.match(unknown, /占用率未知/)
})

test('提示条：溢出恢复退役旧事件后 state.json phase=none/event=null → 不渲染旧询问条', () => {
  const { RefusePromptBar } = loadClient().exports
  const props = { t, sessionId: 's1', turn: { turn: 4, status: 'closed', steps: [] } }
  const retired = loadClient({ initialStates: [{ phase: 'none', event: null, eventTurn: undefined, occupancy: 0.31, currentTurn: 5 }, ''] }).exports.RefusePromptBar(props)
  assert.equal(retired, null, '旧询问条已退役：组件返回 null，不渲染')
  // 对照：仍被拦下的溢出（forbid 档）事件还在 → 正常渲染拦截条
  const blocked = loadClient({ initialStates: [{ phase: 'blocked', eventTurn: 4, event: { why: 'forbid-overflow', occupancy: 0.9 }, occupancy: 0.9, currentTurn: 5 }, ''] }).exports.RefusePromptBar(props)
  assert.notEqual(blocked, null)
  assert.match(collect(blocked).texts, /已拦截自动压缩/)
  assert.match(collect(blocked).texts, /禁止（含溢出兜底）/)
})

test('whyLabel：未知原因回空串（文本退化为两段）', () => {
  const { whyLabel, barText } = loadClient().exports
  assert.equal(whyLabel('forbid-overflow', t), '禁止（含溢出兜底）')
  assert.equal(whyLabel('temporary', t, 3), '临时拒绝（还剩3回合）')
  assert.equal(whyLabel('temporary', t, undefined), '临时拒绝')
  assert.equal(whyLabel('mystery', t), '')
  const text = barText({ phase: 'blocked', event: { why: 'mystery' }, occupancy: 0.3 }, t)
  assert.match(text, /已拦截自动压缩 · 占用 30%/)
})

test('提示条渲染：ask 四按钮；blocked 只带「立即压缩」；calm 态无按钮', () => {
  const { RefusePromptBar } = loadClient().exports
  // 真实形状：turnTail 条目的 props.turn 是 TurnLocation（.turn 为回合号）
  const props = () => ({
    t,
    sessionId: 's1',
    turn: { turn: 3, status: 'closed', steps: [] },
  })
  const askNode = loadClient({ initialStates: [{ phase: 'ask', eventTurn: 3, event: { why: 'manual-ask' }, occupancy: 0.6 }, ''] }).exports.RefusePromptBar(props())
  const ask = collect(askNode)
  assert.equal(askNode.props.className, 'refuse-compaction-prompt-bar ask', 'ask 形态带动画类名')
  assert.deepEqual(ask.buttons.map(b => b.label), ['立即压缩', '拒绝压缩', '三回合内不再询问', '不再询问'])

  const blockedNode = loadClient({ initialStates: [{ phase: 'blocked', eventTurn: 3, event: { why: 'forbid' }, occupancy: 0.7 }, ''] }).exports.RefusePromptBar(props())
  assert.deepEqual(collect(blockedNode).buttons.map(b => b.label), ['立即压缩'])

  const allowedNode = loadClient({ initialStates: [{ phase: 'allowed', eventTurn: 3, event: { kind: 'allow-once' }, occupancy: 0.7 }, ''] }).exports.RefusePromptBar(props())
  assert.deepEqual(collect(allowedNode).buttons.map(b => b.label), [])

  const refusedNode = loadClient({ initialStates: [{ phase: 'refused', eventTurn: 3, event: { kind: 'refused' }, occupancy: 0.7 }, ''] }).exports.RefusePromptBar(props())
  assert.deepEqual(collect(refusedNode).buttons.map(b => b.label), [])

  const queuedNode = loadClient({ initialStates: [{ phase: 'queued', eventTurn: 3, event: { kind: 'queued' }, occupancy: 0.7 }, ''] }).exports.RefusePromptBar(props())
  const queuedCollected = collect(queuedNode)
  assert.deepEqual(queuedCollected.buttons.map(b => b.label), [], 'queued 形态无按钮（批准已落地）')
  assert.match(queuedCollected.texts, /已批准：下一个压缩检查点自动执行压缩/)
  assert.equal(queuedNode.props.className, 'refuse-compaction-prompt-bar', 'queued 是 calm 态（无 ask 动画类名）')
})

test('拦截计数：repeatCount ≥2 显示"本回合已拦 N 次"，1/缺省不显示', () => {
  const { RefusePromptBar } = loadClient().exports
  const props = () => ({ t, sessionId: 's1', turn: { turn: 3, status: 'closed', steps: [] } })
  const withCount = loadClient({ initialStates: [{ phase: 'ask', eventTurn: 3, event: { why: 'manual-ask' }, occupancy: 0.6, repeatCount: 3 }, ''] }).exports.RefusePromptBar(props())
  assert.match(collect(withCount).texts, /本回合已拦 3 次自动压缩/)
  const once = loadClient({ initialStates: [{ phase: 'ask', eventTurn: 3, event: { why: 'manual-ask' }, occupancy: 0.6, repeatCount: 1 }, ''] }).exports.RefusePromptBar(props())
  assert.doesNotMatch(collect(once).texts, /本回合已拦/, '计数 1 = 这条询问本身，不复述')
  const absent = loadClient({ initialStates: [{ phase: 'ask', eventTurn: 3, event: { why: 'manual-ask' }, occupancy: 0.6 }, ''] }).exports.RefusePromptBar(props())
  assert.doesNotMatch(collect(absent).texts, /本回合已拦/)
})

test('忙碌回落：compact-now 返回 queued:true → 乐观翻 queued 形态且不提示 busy', async () => {
  const barLoad = loadClient({ initialStates: [{ phase: 'ask', eventTurn: 3, event: { why: 'manual-ask' }, occupancy: 0.6 }, ''], captureSetters: true })
  const node = barLoad.exports.RefusePromptBar({
    t,
    sessionId: 's1',
    turn: { turn: 3, status: 'closed', steps: [] },
  })
  barLoad.sandbox.fetch = async () => ({ ok: true, json: async () => ({ ok: false, busy: true, queued: true, error: 'idle required' }) })
  const { buttons } = collect(node)
  buttons.find(b => b.label === '立即压缩').node.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  // note（useState 序号 1）：queued 路径不提示 barBusy
  const noteUpdates = barLoad.setters[1].calls
  assert.equal(noteUpdates.at(-1), '', '批准已落地，不再提示"回合结束后可再试"')
  // 主状态（useState 序号 0）：函数式更新把 phase 翻成 queued
  const updater = barLoad.setters[0].calls.at(-1)
  assert.equal(typeof updater, 'function', '乐观更新是函数式 setState')
  const next = updater({ phase: 'ask', event: { why: 'manual-ask' }, occupancy: 0.6 })
  assert.equal(next.phase, 'queued')
  // 对照：宿主对非手动档不回落（无 queued 字段）→ 形态不变且提示 barBusy
  const barLoad2 = loadClient({ initialStates: [{ phase: 'blocked', eventTurn: 3, event: { why: 'forbid' }, occupancy: 0.7 }, ''], captureSetters: true })
  const node2 = barLoad2.exports.RefusePromptBar({
    t,
    sessionId: 's1',
    turn: { turn: 3, status: 'closed', steps: [] },
  })
  barLoad2.sandbox.fetch = async () => ({ ok: true, json: async () => ({ ok: false, busy: true, error: 'idle required' }) })
  const buttons2 = collect(node2).buttons
  buttons2.find(b => b.label === '立即压缩').node.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  const updater2 = barLoad2.setters[0].calls.at(-1)
  const unchanged = updater2({ phase: 'blocked', event: { why: 'forbid' }, occupancy: 0.7 })
  assert.equal(unchanged.phase, 'blocked', '无 queued 字段 → 形态原样保留')
  assert.equal(barLoad2.setters[1].calls.at(-1), t('barBusy'), '非手动档忙碌维持 barBusy 提示')
})

test('提示条：无状态 / 其它回合的事件 / promptBar=false → null（不渲染）', () => {
  const { RefusePromptBar } = loadClient().exports
  const props = { t, sessionId: 's1', turn: { turn: 3, status: 'closed', steps: [] } }
  assert.equal(loadClient().exports.RefusePromptBar(props), null, '无状态 → null')
  const otherTurn = loadClient({ initialStates: [{ phase: 'ask', eventTurn: 2, event: { why: 'manual-ask' }, occupancy: 0.6 }, ''] }).exports.RefusePromptBar(props)
  assert.equal(otherTurn, null, '事件属于其它回合 → null')
  const off = loadClient({ initialStates: [{ phase: 'ask', eventTurn: 3, event: { why: 'manual-ask' }, promptBar: false, occupancy: 0.6 }, ''] }).exports.RefusePromptBar(props)
  assert.equal(off, null, 'promptBar=false → null')
})

test('按钮动作：POST 正确路由（compact-now / refuse / quiet×2）', async () => {
  const posts = []
  // fake React 不执行 useEffect（pollRef.current 为 null），点击只发 POST。
  // 组件闭包里的 fetch 解析自其所在 vm 沙箱全局——必须 stub 同一个沙箱。
  const barLoad = loadClient({ initialStates: [{ phase: 'ask', eventTurn: 3, event: { why: 'manual-ask' }, occupancy: 0.6 }, ''] })
  const node = barLoad.exports.RefusePromptBar({
    t,
    sessionId: 'sess 九',
    turn: { turn: 3, status: 'closed', steps: [] },
  })
  barLoad.sandbox.fetch = async (url, opts) => {
    posts.push([url, opts])
    return { ok: true, json: async () => ({ ok: true, turn: 3, expiresAtTurn: 5 }) }
  }
  const { buttons } = collect(node)
  for (const label of ['立即压缩', '拒绝压缩', '三回合内不再询问', '不再询问']) {
    buttons.find(b => b.label === label).node.props.onClick()
  }
  await new Promise(resolve => setTimeout(resolve, 20))
  // vm 沙箱对象的原型来自沙箱 realm，deepStrictEqual 会比对原型身份——用 JSON 比对
  assert.equal(JSON.stringify(posts), JSON.stringify([
    ['/refuse-compaction/compact-now?sessionId=' + encodeURIComponent('sess 九') + '&turn=3', { method: 'POST' }],
    ['/refuse-compaction/refuse?sessionId=' + encodeURIComponent('sess 九'), { method: 'POST' }],
    ['/refuse-compaction/quiet?sessionId=' + encodeURIComponent('sess 九') + '&mode=temporary&turn=3', { method: 'POST' }],
    ['/refuse-compaction/quiet?sessionId=' + encodeURIComponent('sess 九') + '&mode=forbid', { method: 'POST' }],
  ]))
})

test('zh 词典的关键 key 完整且 en/zh 键集一致（fallback 链安全）', () => {
  const { exports } = loadClient()
  const dict = exports.MESSAGES.zh
  for (const key of ['sectionLabel', 'intro1', 'intro2', 'tierLabel', 'tierOff', 'tierTemporary', 'tierManual', 'tierForbid', 'spareOverflowLabel', 'promptBarLabel', 'revealAheadLabel', 'warmupLabel', 'warmupDesc', 'reset', 'loading', 'unavailable', 'barAsk', 'barBlocked', 'barAllowed', 'barRefused', 'barCompacted', 'barQueued', 'barRepeat', 'barCompactBtn', 'barRefuseBtn', 'barQuiet3Btn', 'barQuietForeverBtn', 'barBusy', 'whyTemporary', 'whyTemporaryLeft', 'whyForbid', 'whyLinkHold', 'whyManual']) {
    assert.ok(typeof dict[key] === 'string' && dict[key].length > 0, `zh 词典缺 ${key}`)
  }
  assert.deepEqual(Object.keys(dict).sort(), Object.keys(exports.MESSAGES.en).sort())
})

/* -------------------------------------------------------------------------- */
/* revealAhead 输入修复：受控 input 草稿态 + onBlur 校验提交                     */
/* -------------------------------------------------------------------------- */

test('normalizeNumberInput：解析 + 范围校验（越界/非法 → undefined）', () => {
  const { normalizeNumberInput } = loadClient().exports
  assert.equal(normalizeNumberInput('0.45', 0.02, 0.95), 0.45)
  assert.equal(normalizeNumberInput(' 0.2 ', 0.02, 0.95), 0.2)
  assert.equal(normalizeNumberInput('0.8', 0.02, 0.95), 0.8, '0.95 上限内放行（特效调试用）')
  assert.equal(normalizeNumberInput('0.99', 0.02, 0.95), undefined, '越上限 → 回滚')
  assert.equal(normalizeNumberInput('0', 0.02, 0.95), undefined, '低于下限 → 回滚')
  assert.equal(normalizeNumberInput('', 0.02, 0.95), undefined, '空串 → Number("")=0 越下限 → 回滚')
  assert.equal(normalizeNumberInput('abc', 0.02, 0.95), undefined)
  assert.equal(normalizeNumberInput('5', undefined, undefined), 5, '无界字段放行')
})

test('Field onBlur：number 型解析提交（form.set 收到数字）', () => {
  const s = sectionWith({ revealAhead: 0.3 }, { tab: 'custom', openDrawers: [8] })
  const revealInput = s.inputFor('revealAheadLabel')
  assert.ok(revealInput, 'revealAhead 输入框存在')
  assert.equal(revealInput.node.props.type, 'number', '渲染为 number 输入')
  assert.equal(revealInput.node.props.min, 0.02)
  assert.equal(revealInput.node.props.max, 0.95)
  revealInput.node.props.onBlur()
  assert.deepEqual(s.harness.setCalls.at(-1), ['revealAhead', 0.3])
})

/* -------------------------------------------------------------------------- */
/* F1 占用仪表 + F3 动画/* -------------------------------------------------------------------------- */
/* F1 占用仪表 + F3 动画                                                        */
/* -------------------------------------------------------------------------- */

test('F1：注册第二条 turnTail 扩展项（gauge），注入 sessionId + form', () => {
  const { exports } = loadClient()
  const harness = fakeCtx()
  exports.apply(harness.ctx)
  const gaugeSlots = harness.slotRegistrations.filter(r => r.def.name === 'conversation.chat.turnTail')
  assert.equal(gaugeSlots.length, 2, '提示条 + 仪表两条')
  const gauge = gaugeSlots.find(r => r.def.id === 'refuse-compaction-gauge')
  assert.ok(gauge, 'gauge 槽已注册')
  assert.equal(typeof gauge.component, 'function')
  const injected = gauge.def.inject('sess-1')
  assert.equal(injected.sessionId, 'sess-1')
  assert.ok(injected.form, '注入设置表单（revealAhead 读取 + 档位写入）')
})

test('F1：gaugeVisible 纯函数（阈值 = effectiveRatio × (1 - revealAhead)）', () => {
  const { gaugeVisible } = loadClient().exports
  const base = { occupancy: 0.62, effectiveRatio: 0.75, occupancyTokens: 162000, compactionPoint: 196608 }
  assert.equal(gaugeVisible(base, 0.2), true, '0.62 ≥ 0.75×0.8=0.6 → 显示')
  assert.equal(gaugeVisible({ ...base, occupancy: 0.55 }, 0.2), false, '0.55 < 0.6 → 隐藏')
  assert.equal(gaugeVisible({ ...base, occupancy: 0.55 }, 0.4), true, '提前量调大 → 显示')
  assert.equal(gaugeVisible({ ...base, effectiveRatio: undefined }, 0.2), false, '压缩点未知 → 隐藏')
  assert.equal(gaugeVisible(null, 0.2), false)
  assert.equal(gaugeVisible({ ...base }, undefined), true, 'revealAhead 缺省 0.2')
  assert.equal(gaugeVisible({ ...base, compactionPoint: 0 }, 0.2), false, '非法压缩点 → 隐藏')
})

test('F1：formatTokens 缩写', () => {
  const { formatTokens } = loadClient().exports
  assert.equal(formatTokens(0), '0')
  assert.equal(formatTokens(999), '999')
  assert.equal(formatTokens(1234), '1.2k')
  assert.equal(formatTokens(262144), '262k')
  assert.equal(formatTokens(undefined), '—')
})

test('gaugeText：压缩点口径（越过钳 100%），与环形进度同源', () => {
  const { gaugeText } = loadClient().exports
  // 用户例口径：45k 已用 / 39321 压缩点 → 114% → 钳 100%（39321 缩写 39k）
  assert.equal(gaugeText({ occupancyTokens: 45000, compactionPoint: 39321 }, t), '100%（45k / 39k 压缩点）')
  // 蓝色常态：161218 / 196608 = 82%（196608 缩写 197k）
  assert.equal(gaugeText({ occupancyTokens: 161218, compactionPoint: 196608 }, t), '82%（161k / 197k 压缩点）')
  // 点缺失/非正 → 0%（仪表此时本就不渲染，纯函数只兜底；1000 缩写 1.0k）
  assert.equal(gaugeText({ occupancyTokens: 1000, compactionPoint: 0 }, t), '0%（1.0k / 0 压缩点）')
  assert.equal(gaugeText(undefined, t), '0%（0 / 0 压缩点）')
})

test('F1 仪表渲染：环形 + 压缩点口径文本 + 四档快切（高亮会话生效档）', () => {
  const { exports, sandbox } = loadClient()
  const harness = fakeCtx()
  exports.apply(harness.ctx)
  const gauge = harness.slotRegistrations.filter(r => r.def.id === 'refuse-compaction-gauge')[0]
  // 真实配对：tail 回合 3 渲染时宿主 currentTurn 已推进到 4（活尾判定 turn+1）
  const data = {
    currentTurn: 4,
    occupancy: 0.62,
    effectiveRatio: 0.75,
    occupancyTokens: 162000,
    contextWindow: 262144,
    compactionPoint: 196608,
    tier: 'off',
    globalTier: 'off',
  }
  // fake React：stateRef ← data，noteRef 无（组件只有 1 个 useState）
  const node = loadClient({ initialStates: [data] }).exports.RefuseGauge({
    t,
    sessionId: 's1',
    form: harness.form,
    turn: { turn: 3, status: 'closed', steps: [] },
  })
  const found = collect(node)
  assert.equal(node.props.className, 'refuse-compaction-gauge')
  assert.match(found.texts, /82%（162k \/ 197k 压缩点）/, '文本 = 已用/压缩点口径（0.2.9，196608 缩写 197k）')
  assert.match(found.texts, /距压缩点 35k tokens/, '第二行距压缩点保留原样（196608−162000=34608→35k，用户要求直观）')
  assert.doesNotMatch(found.texts, /131k/, '不再重复强调总窗口（dsh 自带显示负责）')
  assert.deepEqual(found.buttons.map(b => b.label), ['关闭', '临时', '手动', '禁止'])
  assert.match(found.texts, /档位/)
  // 未达阈值 → null
  const hidden = loadClient({ initialStates: [{ ...data, occupancy: 0.3, occupancyTokens: 80000 }] }).exports.RefuseGauge({
    t,
    sessionId: 's1',
    form: harness.form,
    turn: { turn: 3, status: 'closed', steps: [] },
  })
  assert.equal(hidden, null)
  // 0.6.4：state.json 带会话生效 revealAhead（命名配置覆盖）时优先于表单全局值
  const profileAhead = loadClient({ initialStates: [{ ...data, occupancy: 0.3, occupancyTokens: 80000, revealAhead: 0.9 }] }).exports.RefuseGauge({
    t,
    sessionId: 's1',
    form: harness.form,
    turn: { turn: 3, status: 'closed', steps: [] },
  })
  assert.notEqual(profileAhead, null, '会话生效 revealAhead=0.9 → 占用 30% 也显示仪表')
  // 无状态（轮询未命中/探查未通过）→ null
  assert.equal(loadClient().exports.RefuseGauge({ t, sessionId: 's1', form: harness.form, turn: { turn: 3, status: 'closed', steps: [] } }), null)

  // 会话覆盖生效（quiet 临时窗）：高亮跟随生效档"临时"而非全局"手动"，虚线 + 悬停说明
  const overrideData = { ...data, tier: 'temporary', globalTier: 'manual' }
  const overrideNode = loadClient({ initialStates: [overrideData] }).exports.RefuseGauge({
    t,
    sessionId: 's1',
    form: harness.form,
    turn: { turn: 3, status: 'closed', steps: [] },
  })
  const overrideFound = collect(overrideNode)
  const tempBtn = overrideFound.buttons.find(b => b.label === '临时')
  assert.equal(tempBtn.node.props.style.borderStyle, 'dashed', '覆盖生效 → 生效档按钮虚线标记')
  assert.match(String(tempBtn.node.props.title), /会话覆盖生效中/)
  const manualBtn = overrideFound.buttons.find(b => b.label === '手动')
  assert.notEqual(manualBtn.node.props.style.borderStyle, 'dashed', '非生效档不带标记')
})

test('F1 仪表交互：档位按钮写 form.set(tier)；覆盖生效时附带清覆盖 POST + 乐观双翻', async () => {
  const { exports } = loadClient()
  const harness = fakeCtx()
  exports.apply(harness.ctx)
  const { setCalls } = harness
  const gauge = harness.slotRegistrations.filter(r => r.def.id === 'refuse-compaction-gauge')[0]
  const data = {
    currentTurn: 4,
    occupancy: 0.7,
    effectiveRatio: 0.75,
    occupancyTokens: 183000,
    contextWindow: 262144,
    compactionPoint: 196608,
    tier: 'off',
    globalTier: 'off',
  }
  const barLoad = loadClient({ initialStates: [data], captureSetters: true })
  const posts = []
  barLoad.sandbox.fetch = async (url, opts) => {
    posts.push([url, opts])
    return { ok: true, json: async () => ({ ok: true, cleared: true }) }
  }
  const node = barLoad.exports.RefuseGauge({
    t,
    sessionId: 's1',
    form: harness.form,
    turn: { turn: 3, status: 'closed', steps: [] },
  })
  const { buttons } = collect(node)
  buttons.find(b => b.label === '手动').node.props.onClick()
  assert.deepEqual(setCalls.at(-1), ['tier', 'manual'])
  assert.equal(posts.length, 0, '无覆盖时只写全局档')
  buttons.find(b => b.label === '禁止').node.props.onClick()
  assert.deepEqual(setCalls.at(-1), ['tier', 'forbid'])
  // 当前档（tier='off'）重复点击不写
  const before = setCalls.length
  buttons.find(b => b.label === '关闭').node.props.onClick()
  assert.equal(setCalls.length, before)

  // 覆盖生效（temporary 压着 manual）：点"手动" = form.set + clear-override POST
  const overrideLoad = loadClient({
    initialStates: [{ ...data, tier: 'temporary', globalTier: 'manual' }],
    captureSetters: true,
  })
  const overridePosts = []
  overrideLoad.sandbox.fetch = async (url, opts) => {
    overridePosts.push([url, opts])
    return { ok: true, json: async () => ({ ok: true, cleared: true }) }
  }
  const overrideNode = overrideLoad.exports.RefuseGauge({
    t,
    sessionId: 's1',
    form: harness.form,
    turn: { turn: 3, status: 'closed', steps: [] },
  })
  const overrideButtons = collect(overrideNode).buttons
  overrideButtons.find(b => b.label === '手动').node.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(setCalls.at(-1), ['tier', 'manual'])
  assert.equal(overridePosts.length, 1, '覆盖生效 → 附带清覆盖')
  assert.equal(overridePosts[0][0], '/refuse-compaction/clear-override?sessionId=' + encodeURIComponent('s1'))
  // vm 沙箱对象的 realm 原型不同——JSON 比对（deepEqual 会比原型身份）
  assert.equal(JSON.stringify(overridePosts[0][1]), JSON.stringify({ method: 'POST' }))
  // 乐观更新：生效档与全局档一起翻到点击值
  const updater = overrideLoad.setters[0].calls.at(-1)
  const next = updater({ tier: 'temporary', globalTier: 'manual' })
  assert.equal(next.tier, 'manual')
  assert.equal(next.globalTier, 'manual')
})

test('barText：自动恢复三形态（resumed/recovered/exhausted）不复述占用率', () => {
  const { barText } = loadClient().exports
  const resumed = barText({ phase: 'resumed', event: { kind: 'resume', attempt: 1, max: 2 }, occupancy: 0.11 }, t)
  assert.match(resumed, /已自动继续（1\/2）/)
  assert.doesNotMatch(resumed, /11%/, '恢复形态不拼占用率')
  const recovered = barText({ phase: 'recovered', event: { kind: 'resumed', attempt: 2, max: 2 }, occupancy: 0.7 }, t)
  assert.match(recovered, /已压缩历史并自动继续（2\/2）/)
  const exhausted = barText({ phase: 'exhausted', event: { kind: 'resume', attempt: 2, max: 2 }, occupancy: 0.7 }, t)
  assert.match(exhausted, /已达上限（2\/2）/)
})


/* -------------------------------------------------------------------------- */
/* 可引导压缩（guided compaction）：接管输入框 + 取消恢复                          */
/* -------------------------------------------------------------------------- */

/** 递归找一个创建元素节点（fake React 树）。 */
function findNode(node, predicate) {
  if (node === null || node === undefined || typeof node !== 'object') return undefined
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findNode(child, predicate)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  if (predicate(node)) return node
  if (node.children !== undefined) return findNode(node.children, predicate)
  return undefined
}

test('可引导压缩：apply 注册 conversation.composer chain，selector 只认本插件的 pendingInteraction', () => {
  const loaded = loadClient()
  const harness = fakeCtx()
  loaded.exports.apply(harness.ctx)
  assert.ok(harness.composerSlot, '应注册 conversation.composer chain')
  assert.equal(harness.composerSlot.def.name, 'conversation.composer')
  assert.equal(typeof harness.composerSlot.def.select, 'function')
  assert.ok(harness.composerSlot.def.priority <= -100, '接管优先级应压过内置/只读 composer')
  assert.equal(harness.composerSlot.component, loaded.exports.GuidedComposer)
  assert.equal(harness.composerSlot.def.select({ sessionId: 's1', pendingInteraction: undefined }), null)
  assert.equal(harness.composerSlot.def.select({ sessionId: 's1', pendingInteraction: { kind: 'other' } }), null)
  const req = { key: 'k', kind: 'refuse-compaction:guide', sessionId: 's1' }
  assert.equal(harness.composerSlot.def.select({ sessionId: 's1', pendingInteraction: req }), req)
  assert.ok(harness.slotInjects.includes('conversation.composer'))
})

test('可引导压缩：guide 相位提示条显示指定文案且只保留「取消」按钮', () => {
  const dict = loadClient().exports.MESSAGES.zh
  assert.equal(dict.barGuide, '在对话框里输入你的保留意图以影响压缩的重点，也支持引用文本；按下发送键即开始压缩')
  const { barText } = loadClient().exports
  assert.equal(barText({ phase: 'guide', guide: { active: true }, event: { why: 'manual-ask' }, occupancy: 0.9 }, t), dict.barGuide, '引导文案不拼占用率')
  assert.equal(barText({ phase: 'guide', guide: { active: true, committing: true } }, t), dict.barGuideBusy)
  const guideState = { phase: 'guide', eventTurn: 3, event: { why: 'manual-ask', turn: 3 }, guide: { enabled: true, active: true, turn: 3, committing: false }, occupancy: 0.6 }
  const node = loadClient({ initialStates: [guideState, ''] }).exports.RefusePromptBar({ t, sessionId: 's1', turn: { turn: 3, status: 'closed', steps: [] } })
  const c = collect(node)
  assert.deepEqual(c.buttons.map(b => b.label), ['取消'], '引导态只提供一个取消按钮')
  assert.match(c.texts, /在对话框里输入你的保留意图以影响压缩的重点，也支持引用文本；按下发送键即开始压缩/)
  assert.doesNotMatch(c.texts, /已拦截自动压缩|占用|立即压缩/)
  const committing = loadClient({ initialStates: [{ ...guideState, guide: { enabled: true, active: true, turn: 3, committing: true } }, ''] }).exports.RefusePromptBar({ t, sessionId: 's1', turn: { turn: 3, status: 'closed', steps: [] } })
  assert.deepEqual(collect(committing).buttons.map(b => b.label), [], '提交压缩中不再给按钮')
  assert.match(collect(committing).texts, /正在按你的保留意图压缩/)
})

test('可引导压缩：点「立即压缩」→ POST guide/begin + 发布 pending interaction，乐观切 guide', async () => {
  const loaded = loadClient({ initialStates: [{ phase: 'ask', eventTurn: 3, event: { why: 'manual-ask', turn: 3 }, occupancy: 0.6, guide: { enabled: true, active: false, turn: null, committing: false, intentPending: false } }, ''], captureSetters: true })
  const harness = fakeCtx()
  loaded.exports.apply(harness.ctx)
  const posts = []
  loaded.sandbox.fetch = async (url, opts) => {
    posts.push([url, opts])
    return { ok: true, json: async () => ({ ok: true, guide: { active: true, turn: 3 } }) }
  }
  const node = loaded.exports.RefusePromptBar({ t, sessionId: 's 九', turn: { turn: 3, status: 'closed', steps: [] } })
  const { buttons } = collect(node)
  assert.deepEqual(buttons.map(b => b.label), ['立即压缩', '拒绝压缩', '三回合内不再询问', '不再询问'])
  buttons.find(b => b.label === '立即压缩').node.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(posts.length, 1)
  assert.equal(posts[0][0], '/refuse-compaction/guide/begin?sessionId=' + encodeURIComponent('s 九') + '&turn=3')
  assert.equal(JSON.stringify(posts[0][1]), JSON.stringify({ method: 'POST' }))
  assert.equal(harness.pendingInteractions.size, 1)
  const interaction = [...harness.pendingInteractions.values()][0]
  assert.equal(interaction.kind, 'refuse-compaction:guide')
  assert.equal(interaction.sessionId, 's 九')
  const updater = loaded.setters[0].calls.at(-1)
  const next = updater({ phase: 'ask', event: { why: 'manual-ask' }, occupancy: 0.6 })
  assert.equal(next.phase, 'guide')
  assert.equal(next.guide.active, true)
})

test('压缩意图注入关闭：点「立即压缩」直接 POST compact-now（不接管输入框、不进入 guide），乐观翻 compacted', async () => {
  const loaded = loadClient({ initialStates: [{ phase: 'ask', eventTurn: 3, event: { why: 'manual-ask', turn: 3 }, occupancy: 0.6, guide: { enabled: false, active: false, turn: null, committing: false, intentPending: false } }, ''], captureSetters: true })
  const harness = fakeCtx()
  loaded.exports.apply(harness.ctx)
  const posts = []
  loaded.sandbox.fetch = async (url, opts) => {
    posts.push([url, opts])
    return { ok: true, json: async () => ({ ok: true, turn: 3 }) }
  }
  const node = loaded.exports.RefusePromptBar({ t, sessionId: 's 九', turn: { turn: 3, status: 'closed', steps: [] } })
  const { buttons } = collect(node)
  buttons.find(b => b.label === '立即压缩').node.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(posts.length, 1)
  assert.equal(posts[0][0], '/refuse-compaction/compact-now?sessionId=' + encodeURIComponent('s 九') + '&turn=3', '关闭实验 → 「立即压缩」= 直接手动压缩（与 /compact 同语义）')
  assert.equal(JSON.stringify(posts[0][1]), JSON.stringify({ method: 'POST' }))
  assert.equal(harness.pendingInteractions.size, 0, '不发布输入框接管')
  const updater = loaded.setters[0].calls.at(-1)
  const next = updater({ phase: 'ask', event: { why: 'manual-ask' }, occupancy: 0.6, guide: { enabled: false, active: false } })
  assert.equal(next.phase, 'compacted', '直接压缩 → 乐观翻成 compacted（没有 guide 相位）')
  assert.notEqual(next.guide && next.guide.active, true, '不会进入引导态')
})

test('可引导压缩：guide 态点「取消」→ POST guide/cancel + 撤回 pending interaction', async () => {
  const loaded = loadClient({ initialStates: [{ phase: 'guide', eventTurn: 3, event: { why: 'manual-ask', turn: 3 }, guide: { enabled: true, active: true, turn: 3 }, occupancy: 0.6 }, ''], captureSetters: true })
  const harness = fakeCtx()
  loaded.exports.apply(harness.ctx)
  assert.equal(loaded.exports.ensureGuideInteraction('s1'), true)
  assert.equal(harness.pendingInteractions.size, 1)
  const posts = []
  loaded.sandbox.fetch = async (url, opts) => {
    posts.push([url, opts])
    return { ok: true, json: async () => ({ ok: true, cancelled: true }) }
  }
  const node = loaded.exports.RefusePromptBar({ t, sessionId: 's1', turn: { turn: 3, status: 'closed', steps: [] } })
  const { buttons } = collect(node)
  assert.deepEqual(buttons.map(b => b.label), ['取消'])
  buttons[0].node.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(posts.length, 1)
  assert.equal(posts[0][0], '/refuse-compaction/guide/cancel?sessionId=s1')
  assert.equal(harness.pendingInteractions.size, 0, '取消后撤下接管（默认输入框回来）')
})

test('可引导压缩：GuidedComposer 绑定原生草稿（含引用文本），Enter 提交 intent，成功后清草稿并撤下接管', async () => {
  const loaded = loadClient({ captureSetters: true })
  const harness = fakeCtx()
  loaded.exports.apply(harness.ctx)
  assert.equal(loaded.exports.ensureGuideInteraction('s1'), true)
  const interaction = [...harness.pendingInteractions.values()][0]
  let draft = '> 引用的一段原文\n\n重点保留接口签名与 TODO'
  const actions = { setDraft(next) { draft = next } }
  const props = { t, matched: interaction, inputActions: actions, useInput: (sel) => sel({ draft }) }
  const comp = loaded.exports.GuidedComposer(props)
  const ta = findNode(comp, n => n.tag === 'textarea')
  assert.ok(ta, '应渲染 textarea')
  assert.equal(ta.props.value, draft, '引用文本以 Markdown 引用块进入同一份草稿')
  assert.equal(ta.props['aria-label'], t('guidePlaceholder'))
  assert.ok(findNode(comp, n => n.tag === 'button' && n.children.includes(t('guideSend'))), '应有发送按钮')
  const post = []
  loaded.sandbox.fetch = async (url, opts) => {
    post.push({ url, opts })
    return { ok: true, json: async () => ({ ok: true, turn: 3 }) }
  }
  let prevented = 0
  ta.props.onKeyDown({ key: 'Enter', shiftKey: true, preventDefault() { prevented += 1 } })
  assert.equal(post.length, 0, 'Shift+Enter 只换行')
  ta.props.onCompositionStart()
  ta.props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() { prevented += 1 } })
  assert.equal(post.length, 0, '输入法合成期间 Enter 不提交')
  ta.props.onCompositionEnd()
  ta.props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() { prevented += 1 } })
  assert.equal(prevented, 1, 'Enter 提交并阻止换行')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(post.length, 1)
  assert.equal(post[0].url, '/refuse-compaction/guide/commit?sessionId=s1')
  const payload = JSON.parse(post[0].opts.body)
  assert.equal(payload.intent, '> 引用的一段原文\n\n重点保留接口签名与 TODO', '引用文本随意图一起提交')
  assert.equal(post[0].opts.headers['Content-Type'], 'application/json')
  assert.equal(draft, '', '成功后清空草稿')
  assert.equal(harness.pendingInteractions.size, 0, '撤下 pending interaction（默认输入框回来）')
})

test('可引导压缩：GuidedComposer 编辑写回原生 draft；按发送键立刻交还控制权（不等压缩完成）；非 2xx 尝试取消引导态；空意图也能提交', async () => {
  const loaded = loadClient()
  const harness = fakeCtx()
  loaded.exports.apply(harness.ctx)
  loaded.exports.ensureGuideInteraction('s1')
  const interaction = [...harness.pendingInteractions.values()][0]
  let draft = '保留这个'
  const writes = []
  const actions = { setDraft(next) { writes.push(next); draft = next } }
  const calls = []
  let resolveCommit
  loaded.sandbox.fetch = (url, opts) => {
    calls.push([url, opts])
    if (url.includes('guide/commit')) {
      return new Promise(resolve => { resolveCommit = resolve })
    }
    return Promise.resolve({ ok: true, json: async () => ({ ok: true }) })
  }
  const comp = loaded.exports.GuidedComposer({ t, matched: interaction, inputActions: actions, useInput: (sel) => sel({ draft }) })
  const ta = findNode(comp, n => n.tag === 'textarea')
  ta.props.onChange({ currentTarget: { value: '保留这个，删掉旧实验' } })
  assert.equal(draft, '保留这个，删掉旧实验', '编辑写回原生 InputActions.setDraft')
  assert.deepEqual(writes, ['保留这个，删掉旧实验'])
  const sendBtn = findNode(comp, n => n.tag === 'button' && n.children.includes(t('guideSend')))
  sendBtn.props.onClick()
  // 不等响应：控制权已经交还（草稿清空、接管撤下、commit 请求已发）
  assert.equal(draft, '', '按下发送键立刻清空草稿')
  assert.equal(harness.pendingInteractions.size, 0, '按下发送键立刻撤下接管（默认输入框回来）')
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], '/refuse-compaction/guide/commit?sessionId=s1')
  assert.deepEqual(JSON.parse(calls[0][1].body), { intent: '保留这个，删掉旧实验' })
  // 重复点击 / 重复 Enter 不再发第二次请求（同一接管只提交一次）
  sendBtn.props.onClick()
  ta.props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} })
  assert.equal(calls.length, 1, '同一接管只提交一次')
  // 模拟非 2xx（请求层失败）→ 客户端尝试 guide/cancel 结束服务端引导态，让提示条回到可重新操作的原样
  resolveCommit({ ok: false })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(calls.length, 2)
  assert.equal(calls[1][0], '/refuse-compaction/guide/cancel?sessionId=s1')
  // 空意图也能发送（按下发送键即开始压缩，默认提示词仍生效）
  let sentIntent = undefined
  loaded.exports.ensureGuideInteraction('s1')
  const interaction2 = [...harness.pendingInteractions.values()][0]
  loaded.sandbox.fetch = async (url, opts) => {
    sentIntent = JSON.parse(opts.body).intent
    return { ok: true, json: async () => ({ ok: true, turn: 3 }) }
  }
  const empty = loaded.exports.GuidedComposer({ t, matched: interaction2, inputActions: { setDraft() {} }, useInput: (sel) => sel({ draft: '' }) })
  findNode(empty, n => n.tag === 'button' && n.children.includes(t('guideSend'))).props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(sentIntent, '')
})

test('可引导压缩：GuidedComposer 的「取消」按钮 → 清草稿 + 撤下接管 + POST guide/cancel', async () => {
  const loaded = loadClient()
  const harness = fakeCtx()
  loaded.exports.apply(harness.ctx)
  loaded.exports.ensureGuideInteraction('s1')
  const interaction = [...harness.pendingInteractions.values()][0]
  let draft = '想保留的内容'
  const actions = { setDraft(next) { draft = next } }
  const posts = []
  loaded.sandbox.fetch = async (url, opts) => {
    posts.push([url, opts])
    return { ok: true, json: async () => ({ ok: true, cancelled: true }) }
  }
  const comp = loaded.exports.GuidedComposer({ t, matched: interaction, inputActions: actions, useInput: (sel) => sel({ draft }) })
  const { buttons } = collect(comp)
  assert.deepEqual(buttons.map(b => b.label), ['取消', '开始压缩'], '取消在左、开始压缩在右（与提示条按钮序一致）')
  const cancelBtn = buttons.find(b => b.label === '取消')
  assert.ok(cancelBtn)
  cancelBtn.node.props.onClick()
  assert.equal(draft, '', '取消立刻清空草稿')
  assert.equal(harness.pendingInteractions.size, 0, '取消立刻撤下接管（默认输入框回来）')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(posts.length, 1)
  assert.equal(posts[0][0], '/refuse-compaction/guide/cancel?sessionId=s1')
  assert.equal(JSON.stringify(posts[0][1]), JSON.stringify({ method: 'POST' }))
})

test('可引导压缩：轮询同步守卫——仅 enabled 的 active 才接管；committing / 已交还 / 实验关闭都不接管', () => {
  const loaded = loadClient()
  const harness = fakeCtx()
  loaded.exports.apply(harness.ctx)
  const { applyGuideFromState, ensureGuideInteraction, dropGuideInteraction, releaseGuide, guideRuntime } = loaded.exports
  assert.equal(ensureGuideInteraction('s1'), true)
  assert.equal(harness.pendingInteractions.size, 1)
  // 正常引导态（实验开启）：保持接管
  applyGuideFromState({ guide: { enabled: true, active: true, committing: false } }, 's1')
  assert.equal(harness.pendingInteractions.size, 1)
  // 正在提交压缩：撤下接管（客户端已交还输入框）
  applyGuideFromState({ guide: { enabled: true, active: true, committing: true } }, 's1')
  assert.equal(harness.pendingInteractions.size, 0, 'committing 期间不再接管')
  // 提交前本地释放（released=true）：即使旧轮询返回 active 且非 committing 也不重新接管
  ensureGuideInteraction('s1')
  releaseGuide('s1')
  dropGuideInteraction('s1')
  assert.equal(harness.pendingInteractions.size, 0)
  applyGuideFromState({ guide: { enabled: true, active: true, committing: false } }, 's1')
  assert.equal(harness.pendingInteractions.size, 0, 'released 标记挡住旧轮询竞态')
  // 服务端确认 guide 结束：清 released，下一次引导可正常接管
  applyGuideFromState({ guide: { enabled: true, active: false } }, 's1')
  assert.equal(guideRuntime.released.s1, undefined)
  applyGuideFromState({ guide: { enabled: true, active: true, committing: false } }, 's1')
  assert.equal(harness.pendingInteractions.size, 1)
  // 实验关闭（enabled=false）：即便 active=true 也不能接管，已有接管要撤下
  applyGuideFromState({ guide: { enabled: false, active: true, committing: false } }, 's1')
  assert.equal(harness.pendingInteractions.size, 0, 'enabled=false → 不接管')
  // 旧宿主（没有 enabled 字段）同样按关闭处理：默认关，绝不接管
  ensureGuideInteraction('s1')
  applyGuideFromState({ guide: { active: true, committing: false } }, 's1')
  assert.equal(harness.pendingInteractions.size, 0, '缺 enabled 字段 → 按关闭处理')
  // 无 data / 无 guide 字段 → 不动
  ensureGuideInteraction('s1')
  applyGuideFromState(null, 's1')
  applyGuideFromState({}, 's1')
  assert.equal(harness.pendingInteractions.size, 1)
})

test('barText：溢出接管形态不拼占用率，轮数取事件 keepRounds（缺失时回落 state 记录）', () => {
  const { barText } = loadClient().exports
  const dict = loadClient().exports.MESSAGES.zh
  const text = barText({ phase: 'takeover', event: { kind: 'overflow-takeover', keepRounds: 2 }, occupancy: 0.93 }, t)
  assert.equal(text, dict.barTakeover.replace('{k}', '2'))
  assert.doesNotMatch(text, /%/, '接管文案不复述占用率')
  const fallback = barText({ phase: 'takeover', event: {}, overflowTakeover: { last: { keepRounds: 1 } } }, t)
  assert.equal(fallback, dict.barTakeover.replace('{k}', '1'))
  const zero = barText({ phase: 'takeover', event: {} }, t)
  assert.equal(zero, dict.barTakeover.replace('{k}', '0'))
})
