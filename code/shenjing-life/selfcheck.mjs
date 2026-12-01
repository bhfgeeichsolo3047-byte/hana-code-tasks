/**
 * selfcheck.mjs —— 插件的"预检"：**在假 ctx 上真跑一遍 apply()**，不靠"重启一次才知道错哪"
 * ============================================================================
 * 为什么非要有它（bili-scroll 2026-10-14 连栽两次，都是重启后翻日志才发现）：
 *   ① config 的字段值是对象 ⇒ 定时器里 TypeError ⇒ **把整个 dsh 带走**；
 *   ② 工具的 parameters 写成了一份"完整 JSON Schema"（宿主那条路要的是**逐属性的隐含对象**）
 *      ⇒ defineTool 抛 JsonSchemaError ⇒ **插件整条不激活**。
 *
 * 这份自检**不碰真家目录**：家指到 /tmp 沙箱，书桌（档案）也指到沙箱，
 * 连那一轮 headless 都用 /tmp 下的假 dsh（所以它真的 spawn、真的写文件，但不会花一个 token）。
 *
 * 跑法：  cd <插件目录> && node selfcheck.mjs
 * 退出码： 0 = 全过；1 = 有断言没过
 *
 * ⚠️ 拼"假 dsh 的源码"时换行一律用 String.fromCharCode(10) 拼，不要在字符串里写转义换行
 *    —— 第一次就是那么写的：假 dsh 自己语法错、exit 1，白查了一轮。
 * ============================================================================
 */
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, statSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import http from 'node:http'
import net from 'node:net'

const NL = String.fromCharCode(10)
const SANDBOX = join(tmpdir(), 'dsh-shenjing-life-selfcheck')
const HOME = join(SANDBOX, 'home')
const ARCHIVE = join(SANDBOX, 'archive')
const FAKE_DSH = join(SANDBOX, 'fake-dsh-bin.js')

let passed = 0
const fails = []
const ok = (cond, label, extra = '') => {
  if (cond) { passed++; console.log('  ✓ ' + label) }
  else { fails.push(label); console.log('  ✗ ' + label + (extra ? '  → ' + extra : '')) }
}
const head = (t) => console.log(NL + t)

/* ── 0. 沙箱 ─────────────────────────────────────────────────────────────── */
try { rmSync(SANDBOX, { recursive: true, force: true }) } catch { /* 清不掉就留着 */ }
mkdirSync(HOME, { recursive: true })
mkdirSync(ARCHIVE, { recursive: true })
mkdirSync(join(ARCHIVE, 'journal'), { recursive: true })
// 先摆 4 天日记（packet 只该取**最近三天**）—— 日期用当年，避开"固定写 2099，到了那天就不对"
const YR = new Date().getFullYear()
for (const [d, txt] of [['01-01', '第一天'], ['01-02', '第二天'], ['01-03', '第三天'], ['01-04', '第四天']]) {
  writeFileSync(join(ARCHIVE, 'journal', YR + '-' + d + '.md'), '（自检摆的）' + txt + NL, 'utf8')
}

// 假 dsh：被 spawn 起来之后把命令行记下来；有没有"活动"看沙箱里有没有旗标文件。
// ⚠️ 家目录以插件传进来的 SHENJING_LIFE_HOME 为准（第一版自检自己拼路径，错了一层，白查一轮）
const fakeSrc = [
  '// 自检用的假 dsh：不是真的 headless 会话，只用来把 spawn -> 退出 -> 结算 这条路走完',
  'import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs"',
  'import { join } from "node:path"',
  '// 2026-10-25 Windows：家目录不许再写死 /tmp/…（Windows 上 /tmp 落到 C:\tmp，跟 tmpdir() 不是一处）',
  '// 改成读插件传进来的 SHENJING_LIFE_HOME —— 它传错，spawn-seen.json 就落不到 PLUGIN_HOME 里，断言照样会红',
  'const home = process.env.SHENJING_LIFE_HOME',
  'const archive = process.env.SHENJING_ARCHIVE',
  'writeFileSync(join(home, "spawn-seen.json"), JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: { SHENJING_LIFE_HOME: home, SHENJING_ARCHIVE: archive } }, null, 2))',
  'if (existsSync(join(home, "mode-activity"))) {',
  '  appendFileSync(join(archive, "journal", "extra-activity.md"), "（假 dsh 写的）这一轮动了文件" + String.fromCharCode(10))',
  '}',
  'if (existsSync(join(home, "mode-discovery"))) {',
  '  mkdirSync(join(archive, "discoveries"), { recursive: true })',
  '  appendFileSync(join(archive, "discoveries", "whale-note.md"), "（假 dsh 写的）发现笔记" + String.fromCharCode(10))',
  '}',
  'process.exit(0)',
].join(NL)
writeFileSync(FAKE_DSH, fakeSrc, 'utf8')

// 环境要在 import 之前设好：index.js 是模块级读 env 的
process.env.DSH_ARCHIVE_DIR = ARCHIVE
process.env.SHENJING_DSH_BIN = FAKE_DSH
process.env.SHENJING_HEADLESS_PROFILE = 'headless'

/* ── 1. import + 真跑 apply() ────────────────────────────────────────────── */
head('① 假 ctx 上真跑 apply()')
let mod
try {
  mod = await import('./index.js')
  ok(true, 'import ./index.js 成功')
} catch (e) {
  console.log('  ✗ import 就失败了：' + (e?.stack ?? e))
  process.exit(1)
}

let mockDefaultModel = { provider: 'xdpool', model: 'hy4flash-free', reasoningEffort: 'high', remembers: false }
const registered = []
const timers = []
const fakeCtx = {
  // ⭐ 宿主给的是**函数**（dshHomePath(...segments)），这里照样给函数 —— 别用字符串
  get: (k) => {
    if (k === 'dshHomePath') return (...seg) => (seg.length ? join(HOME, ...seg) : HOME)
    if (k === 'agentDefaultModel') {
      return mockDefaultModel ? {
        currentSelection: () => ({
          provider: mockDefaultModel.provider,
          model: mockDefaultModel.model,
          ...(mockDefaultModel.reasoningEffort ? { reasoningEffort: mockDefaultModel.reasoningEffort } : {}),
        }),
        remembersLastSelection: () => mockDefaultModel.remembers === true,
      } : undefined
    }
    return undefined
  },
  logger: { info: () => {}, warn: () => {} },
  tools: { register: (t) => { registered.push(t); return t } },
  setInterval: (fn, ms) => { const t = setInterval(fn, ms); timers.push(t); return t },
  effect: (fn) => { try { return fn() } catch { return undefined } },
}
try {
  mod.apply(fakeCtx, {})
  ok(true, 'apply(ctx, config) 没抛错')
} catch (e) {
  console.log('  ✗ apply 抛错了（宿主里就是那句 warning: 1 entry did not activate）：' + (e?.stack ?? e))
  process.exit(1)
}
// ⭐ 把插件自己的定时器停掉：60 秒那一跳会跟手动 tick 抢（谁先谁后不确定），
//    而"定时器起没起"下面单独验。停掉它 = 自检可重复。
for (const t of timers) { try { clearInterval(t) } catch { /* 已经停了 */ } }

const names = registered.map((t) => t?.name).filter(Boolean).sort()
const want = ['life_clock', 'life_loops', 'life_mood', 'life_status', 'life_tell', 'life_wake']
ok(JSON.stringify(names) === JSON.stringify(want), '六个工具都注册上了：' + names.join(', '), '实际：' + names.join(','))
ok(mod.name === 'shenjing-life', 'name = ' + mod.name)
ok(JSON.stringify(mod.inject) === JSON.stringify(['tools', 'timer']), 'inject = ' + JSON.stringify(mod.inject))
ok(typeof mod.apply === 'function', '导出 apply 是函数')
// 工具形状：parameters 是**逐属性的隐含对象**，每个值都得是合法值 schema；
// 里面的 object（比如 output.schema）必须显式写 additionalProperties
for (const t of registered) {
  const bad = []
  const walk = (s, p) => {
    if (!s || typeof s !== 'object') { bad.push(p + '(不是对象)'); return }
    if (typeof s === "object" && Object.keys(s).length === 0) return   // 注解型值 schema（type:json）编译出来就是 {}，合法
    if (typeof s.type !== 'string') bad.push(p + '(缺 type)')
    if (s.type === 'object') {
      if (typeof s.additionalProperties !== 'boolean') bad.push(p + '(object 没写 additionalProperties)')
      for (const [k, v] of Object.entries(s.properties || {})) walk(v, p + '.' + k)
    }
    if (s.type === 'array' && s.items) walk(s.items, p + '.items')
  }
  const paramSpec = t.parameterSpec || t.parameters || {}
  for (const [k, v] of Object.entries(paramSpec)) walk(v, 'parameters.' + k)
  if (t.output?.schema) walk(t.output.schema, 'output.schema')
  ok(bad.length === 0, '工具 ' + t.name + ' 的参数 / 输出 schema 合法', bad.join(' '))
}

const life = fakeCtx.shenjingLife
ok(Boolean(life) && typeof life.tick === 'function', '自检把手 ctx.shenjingLife.tick 拿到了')
const files = life?.files || {}
for (const [f, label] of [
  [files.clockFile, 'clock.json'], [files.stateFile, 'state.json'], [files.mindFile, 'mind.json'],
  [files.changeFile, 'changelog.md'], [files.logDir, 'log/'],
]) ok(existsSync(f), '家目录里铺好了 ' + label)
ok(existsSync(join(ARCHIVE, 'open_loops.md')), '书桌上铺好了 open_loops.md')
// 在唤醒子进程里跑自检时 startTimer 会**故意**提前返回（不起第二块表），
// 那时 mode 是空的 —— 这条不该红成"坏了"，该说清"这次不适用"。
const IS_WAKE_CHILD = process.env.SHENJING_WAKE_CHILD === '1' || process.env.DSH_PROFILE === 'headless'
if (IS_WAKE_CHILD) {
  ok(true, '定时器：(唤醒子进程/headless 里不起表，这条不适用)')
  ok(true, '心跳：(不起表就没有心跳，这条不适用)')
} else {
  ok(life.timerState?.mode === 'ctx', '定时器走的是宿主的 ctx.setInterval（mode=' + (life.timerState?.mode || '无') + '）')
  // 心跳（2026-11-05 加）：没有脉搏的时候，「tick 死了」和「我选择休息」长得一模一样。
  // 这里只验"起来就跳了一下"；断档的记录由 audit-archive.py 的反例十看着。
  const beatFile = join(life.stateDir, 'heartbeat-tick.json')
  const hasBeat = existsSync(beatFile)
  ok(hasBeat, '心跳文件写出来了（heartbeat-tick.json）', hasBeat ? '' : 'tick 从来没跳过 —— 表起了但脉搏没有')
  if (hasBeat) {
    const b = JSON.parse(readFileSync(beatFile, 'utf8'))
    const ageMs = Date.now() - Date.parse(b.at)
    ok(Number.isFinite(ageMs) && ageMs < 5 * 60_000, '心跳时间戳是刚刚（' + Math.round(ageMs / 1000) + ' 秒前）', String(b.at))
  }
}

const byName = (n) => registered.find((t) => t.name === n)
const call = async (n, args) => await byName(n).execute(args ?? {}, {})
const readJSON = (f) => JSON.parse(readFileSync(f, 'utf8'))
const readClockFile = () => readJSON(files.clockFile).entries
const stateNow = () => readJSON(files.stateFile)
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (cond, ms = 8000, step = 25) => {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) { try { if (cond()) return true } catch { /* 还没到 */ } await wait(step) }
  return false
}
/** 等这一轮"起完 + 结算完"：state.json 的 mtime 变过之后再等它稳定 */
const waitSettled = async (ms = 8000) => {
  const mt = statSync(files.stateFile).mtimeMs
  const changed = await waitFor(() => { try { return statSync(files.stateFile).mtimeMs !== mt } catch { return false } }, ms)
  if (!changed) return false
  let last = null
  for (let i = 0; i < 40; i++) {
    const n = stateNow().wakesToday
    if (last === n) return true
    last = n
    await wait(25)
  }
  return true
}
const PLUGIN_HOME = life.stateDir      // ⚠️ 家以**插件自己算出来的**为准（第一版自检按 HOME 拼，错了一层）

/* ── 2. 纯函数：静默时段 ─────────────────────────────────────────────────── */
head('② 静默时段判定（00:00–07:30）')
const st = await import('./lib/state.mjs')
ok(st.isSilentAt(30) === true, '00:30 → 在静默时段（true）')
ok(st.isSilentAt(720) === false, '12:00 → 不在静默时段（false）')
ok(st.isSilentAt(449) === true, '07:29 → 还是静默（true）')
ok(st.isSilentAt(450) === false, '07:30 → 出静默（false）')
ok(st.isSilentAt(0) === true, '00:00 → 静默（true）')

/* ── 3. 纯函数：空转降频 ─────────────────────────────────────────────────── */
head('③ 空转降频（stretch）与恢复 —— 纯函数')
let s = { stretch: 1, idleStreak: 0 }
const steps = []
for (let i = 1; i <= 3; i++) { s = st.applyIdleStretch(s, 'idle'); steps.push(s.stretch + '/' + s.idleStreak) }
ok(s.stretch === 1.5, '连续 3 次空转 → stretch 1 → 1.5（走 ' + steps.join(' → ') + '）')
for (let i = 1; i <= 3; i++) s = st.applyIdleStretch(s, 'idle')
ok(s.stretch === 2.25, '再 3 次空转 → 2.25')
for (let i = 1; i <= 6; i++) s = st.applyIdleStretch(s, 'idle')
ok(s.stretch === 4, '一直空转 → 停在 ×4（上限）')
s = st.applyIdleStretch(s, 'activity')
ok(s.stretch === 1 && s.idleStreak === 0, '一旦有 activity → 立刻回原值（1）')
ok(st.gapMinutes(4) === 360, '间隔跟着走：90 分钟 × 4 = 360 分钟')

/* ── 4. life_mood ────────────────────────────────────────────────────────── */
head('④ life_mood 的 reason 硬规则')
const bad1 = await call('life_mood', { valence: 0.5, reason: '' })
ok(bad1.ok === false && bad1.rejected === true, 'reason 为空 → 拒收（' + String(bad1.error || '').slice(0, 26) + '…）')
const mindBefore = readFileSync(files.mindFile, 'utf8')
const bad2 = await call('life_mood', { reason: '  心情有点复杂  ' })
ok(bad2.ok === false, '去空白后不足 8 个字 → 拒收')
ok(readFileSync(files.mindFile, 'utf8') === mindBefore, '两次被拒之后 mind.json 一个字都没变')
const good = await call('life_mood', { valence: -0.5, energy: 0.3, tension: 0.6, reason: '有一条没做完的事放了三天，今天接口又拒了三次', selfReport: true })
ok(good.ok === true && good.mind.source === 'self', '写成功、且 selfReport=true ⇒ source=self')
ok(good.mind.valence === -0.5 && good.mind.tension === 0.6, '数值原样写进去了')
ok(readFileSync(files.changeFile, 'utf8').includes('接口又拒了三次'), 'changelog.md 里留了一行（含 reason）')

/* ── 5. life_clock ───────────────────────────────────────────────────────── */
head('⑤ life_clock：add / remove / enable 真写进家目录')
ok(readClockFile().length === 5, '默认 5 条唤醒表（morning/noon/night/loops/quiet），实际 ' + readClockFile().length)
const add = await call('life_clock', { action: 'add', id: 'evening', when: '19:45', note: '傍晚看一眼' })
ok(add.ok === true, 'add evening @19:45 成功')
ok(readClockFile().some((e) => e.id === 'evening' && e.when === '19:45'), 'clock.json 里真的有这条了')
ok(readFileSync(files.changeFile, 'utf8').includes('evening'), 'changelog 里记了"加它干嘛"')
ok((await call('life_clock', { action: 'add', id: 'x' })).ok === false, 'add 不给 when → 拒绝')
const dis = await call('life_clock', { action: 'disable', id: 'noon' })
ok(dis.ok === true && readClockFile().find((e) => e.id === 'noon').enabled === false, 'disable noon → 落盘了')
const en = await call('life_clock', { action: 'enable', id: 'noon' })
ok(en.ok === true && readClockFile().find((e) => e.id === 'noon').enabled === true, 'enable noon → 又回来了')
ok((await call('life_clock', { action: 'remove', id: 'quiet' })).ok === false, '内置的 quiet（kind=silence）不许删 → 拒绝')
const delEv = await call('life_clock', { action: 'remove', id: 'evening' })
ok(delEv.ok === true && !readClockFile().some((e) => e.id === 'evening'), 'remove evening → 落盘了（不需要理由）')
ok(readFileSync(files.changeFile, 'utf8').includes('删掉了 evening'), 'changelog 里记了删掉这件事')

/* ── 6. life_loops ───────────────────────────────────────────────────────── */
head('⑥ life_loops：open_loops.md 读写')
await call('life_loops', { action: 'add', text: '把插件的定时器坑写进 journal' })
await call('life_loops', { action: 'add', text: '给 selfcheck 加一条静默时段用例' })
let ls = await call('life_loops', { action: 'list' })
ok(ls.open === 2 && ls.items.length === 2, '加了 2 条，list 看到 2 条未完成')
ok(readFileSync(files.loopsFile, 'utf8').includes('- [ ] 给 selfcheck 加一条静默时段用例'), '真的写进 open_loops.md 了')
await call('life_loops', { action: 'done', index: 0 })
ls = await call('life_loops', { action: 'list' })
ok(ls.open === 1 && ls.items[0].done === true, 'done 第 0 条 → 少了一条未完成，且标成 [x]')
ok((await call('life_loops', { action: 'remove', index: 0 })).ok === true, 'remove 第 0 条 → 删掉了')
ok((await call('life_loops', { action: 'list' })).items.length === 1, '现在剩 1 条')

/* ── 7. life_wake（packet） ──────────────────────────────────────────────── */
head('⑦ life_wake：wake packet（读取部分，它自己不调模型）')
const wp = await call('life_wake', { reason: 'selfcheck' })
ok(wp.ok === true && wp.trigger === 'selfcheck', 'life_wake 返回 packet，trigger 带上')
ok(wp.mind && typeof wp.mind.valence === 'number', 'packet 里有 mind')
ok(wp.loops && Array.isArray(wp.loops.items), 'packet 里有 loops（未完成 ' + wp.loops.open + ' 条）')
ok(Array.isArray(wp.journals) && wp.journals.length === 3, 'packet 里有最近三天 journal 末尾（摆了 4 天，取回 ' + wp.journals.length + ' 份）')
ok(String(wp.journals[0]?.tail ?? '').length <= 800, 'journal 末尾截到 800 字以内')
ok(typeof wp.sendAllowed === 'boolean' && wp.threeQuestions.includes('三问'), 'packet 里有"该不该发消息"和三问模板')

/* ── 8. 定时器那一跳：到点 ⇒ 真 spawn 假 dsh ⇒ 结算 ───────────────────────── */
head('⑧ 定时器那一跳：到点 ⇒ 真 spawn 假 dsh ⇒ 结算（idle / activity）')
// ⚠️ 三个坑都在这段里踩过：
//   ① 模拟时钟必须跟"真实当天"同一天（收尾写回用的是真实时钟），否则 readState 会按跨天把计数清零；
//   ② 每一跳之间要留够 90 分钟（节流窗口，还要乘 stretch）—— 间隔不够时"不起"是节流在正常工作；
//   ③ 默认唤醒表一天只有 morning/noon/night 三条，所以"凑到 6 次"得自己加条目（见 ⑨）。
const N2 = new Date()
const at = (h, m) => new Date(N2.getFullYear(), N2.getMonth(), N2.getDate(), h, m, 0)
const todayKey = [N2.getFullYear(), String(N2.getMonth() + 1).padStart(2, '0'), String(N2.getDate()).padStart(2, '0')].join('-')
/** 起一跳 + 等结算（每条 clock 一天只跑一次，所以顺序就是 morning → noon → night） */
const tickAndSettle = async (h, m) => {
  const before = stateNow().wakesToday
  writeFileSync(files.stateFile, JSON.stringify({ ...stateNow(), lastWakeAt: new Date(at(h, m).getTime() - 8 * 3600 * 1000).toISOString() }, null, 2), 'utf8')
  const r = life.tick(at(h, m))
  const settled = await waitSettled()
  return { r, settled, before, after: stateNow().wakesToday }
}

let t1 = await tickAndSettle(8, 0)
ok(t1.r.ran === true, '08:00 那一跳真的起了一轮（' + JSON.stringify(t1.r.why) + '）')
ok(await waitFor(() => existsSync(join(PLUGIN_HOME, 'spawn-seen.json'))), '假 dsh 真的被 spawn 起来了（' + PLUGIN_HOME + '）')
ok(t1.settled, '08:00 的 exit 回调结算完')
ok(stateNow().wakesToday === 1, '今天唤醒数 = 1（实际 ' + stateNow().wakesToday + '）')
ok(stateNow().day === todayKey, 'state.day 跟模拟时钟是同一天（' + stateNow().day + ' / 期望 ' + todayKey + '）')
const seen = readJSON(join(PLUGIN_HOME, 'spawn-seen.json'))
// 完整命令行 = [node, <探测到的 dsh bin.js>, '--profile', 'headless', '--patch', <overlay>, <提示词>]
ok(seen.argv.includes('--profile') && seen.argv.includes('headless'), '命令行里有 --profile headless')
ok(seen.argv[0] === '--profile', 'argv[0] = --profile（这一份是脚本自己看见的参数，真命令行见下面那行日志）')
ok(seen.argv[1] === 'headless', 'argv[1] = headless（profile 传对了）')
ok(seen.argv[2] === '--patch' && seen.argv[3] === files.overlayFile, 'argv[2..3] = --patch headless-overlay.yml')
ok(String(seen.argv[4] || '').includes('三问') && String(seen.argv[4] || '').includes(PLUGIN_HOME), 'argv[4] 是 prompts/wake.md 渲染出来的提示词（里面有家目录和三问）')
const overlayText = existsSync(files.overlayFile) ? readFileSync(files.overlayFile, 'utf8') : ''
ok(overlayText.includes("provider: 'xdpool'") && overlayText.includes("model: 'hy4flash-free'") && overlayText.includes("reasoningEffort: 'high'") && overlayText.includes('rememberLastSelection: false'), 'headless-overlay.yml 写入了客户端默认固定模型与推理档位')
ok(overlayText.includes('- id: credentials') && overlayText.includes('- id: authorization') && overlayText.includes('- id: deepseek-account'), 'headless-overlay.yml 打开了 credentials/authorization/deepseek-account')
ok(seen.cwd === PLUGIN_HOME, 'cwd = 插件家目录')
ok(seen.env.SHENJING_ARCHIVE === ARCHIVE, '子进程环境变量：档案目录传对了')
ok(stateNow().lastWakeResult === 'idle', '结算成 idle')
ok(readFileSync(join(files.logDir, todayKey + '.jsonl'), 'utf8').includes('"result":"idle"'), 'log/<日期>.jsonl 追加了一条 result=idle')

// 第 2、3 跳：noon(13:00) 和 night(21:30) —— 两跳之间隔 8 小时多，节流窗口过得去
const t2 = await tickAndSettle(13, 30)
ok(t2.r.ran === true, '13:30 那一跳起了（' + JSON.stringify(t2.r.why) + '）')
ok(t2.after === 2, '结算后计数 = 2（' + t2.after + '）')
const t3 = await tickAndSettle(21, 45)
ok(t3.r.ran === true, '21:45 那一跳起了（' + JSON.stringify(t3.r.why) + '）')
ok(t3.after === 3, '结算后计数 = 3（' + t3.after + '）')
ok(stateNow().wakesToday === 3, '今天一共醒了 3 次（' + stateNow().wakesToday + '）')
ok(stateNow().stretch === 1.5, '连续 3 次空转 ⇒ stretch 抬到 1.5（实际 ' + stateNow().stretch + '）')
ok(readFileSync(files.changeFile, 'utf8').includes('空转降频'), 'changelog 里留了降频这一行')

// activity：给一个"到点还没跑过"的条目，让假 dsh 这次动文件（它往 journal 追加一行）
await call('life_clock', { action: 'add', id: 'act-check', when: '23:30', note: '自检用：验 activity 判定' })
writeFileSync(join(PLUGIN_HOME, 'mode-activity'), '1', 'utf8')
const t4 = await tickAndSettle(23, 45)
ok(t4.r.ran === true, '23:45 那一跳起了（' + JSON.stringify(t4.r.why) + '）')
ok(stateNow().lastWakeResult === 'activity', '这一轮判成 activity（journal 变了才算）')
ok(stateNow().stretch === 1 && stateNow().idleStreak === 0, '有 activity ⇒ stretch 回落（实际 ' + stateNow().stretch + '）')
rmSync(join(PLUGIN_HOME, 'mode-activity'), { force: true })

/* ── 9. 节流闸 ───────────────────────────────────────────────────────────── */
head('⑨ 闸门：间隔不够 / 当天次数用完')
writeFileSync(files.stateFile, JSON.stringify({ ...stateNow(), lastWakeAt: at(23, 45).toISOString() }, null, 2), 'utf8')
const t5 = life.tick(at(23, 50))
ok(t5.ran === false, '23:50（所有条目都跑完了 / 间隔也不够）⇒ 不起（' + t5.why + '）')
// 当天上限：把"已经醒过 6 次 + 刚醒过"摆进 state，再加一条到点的条目 ⇒ 必须被"上限"挡住
const stCap = stateNow()
await call('life_clock', { action: 'add', id: 'cap-check', when: '23:55', note: '自检用：验当天上限' })
writeFileSync(files.stateFile, JSON.stringify({ ...stCap, wakesToday: 6, lastWakeAt: new Date(Date.now() - 10 * 3600 * 1000).toISOString() }, null, 2), 'utf8')
const t6 = life.tick(at(23, 58))
ok(t6.ran === false && String(t6.why).includes('上限'), '今天已经 6 次 ⇒ 不起（' + t6.why + '）')
const thr = await call('life_clock', { action: 'list' })
ok(thr.throttle && thr.throttle && thr.throttle.wakesToday === 6, 'life_clock list 能看到节流状态（' + (thr.throttle && thr.throttle.wakesToday) + '/' + (thr.throttle && thr.throttle.maxWakesPerDay) + '）')
const t7 = life.tick(at(6, 0))
ok(t7.ran === false, '早上 06:00（还没到 08:00 那条）⇒ 不起（' + t7.why + '）')
/* ── 10. 静默时段：照样可以醒，但不许发消息 ─────────────────────────────── */
head('⑩ 静默时段：照样可以醒，但不许发消息')
const p0030 = life.wakePacket(at(0, 30), 'selfcheck:0030')
ok(p0030.inSilence === true, '00:30 的 packet：inSilence=true')
ok(p0030.sendAllowed === false && p0030.sendBlockedBy === 'silent', '00:30 的 packet：sendAllowed=false，理由 silent')
const p1200 = life.wakePacket(at(12, 0), 'selfcheck:1200')
ok(p1200.inSilence === false, '12:00 的 packet：inSilence=false')
// 发消息的闸是独立的一条：把 proactiveToday 摆成 1 ⇒ 今天不再发
const stp = stateNow()
writeFileSync(files.stateFile, JSON.stringify({ ...stp, proactiveToday: 1 }, null, 2), 'utf8')
const p1300 = life.wakePacket(at(13, 0), 'selfcheck:1300')
ok(p1300.sendAllowed === false && p1300.sendBlockedBy === 'already-sent-today', '今天已经发过一条 ⇒ 不发了（already-sent-today）')
writeFileSync(files.stateFile, JSON.stringify({ ...stp, proactiveToday: 0 }, null, 2), 'utf8')

/* ── 11. log 是 append-only ─────────────────────────────────────────────── */
head('⑪ log 是 append-only（代码层静态检查 + 行为）')
const src = readFileSync('./index.js', 'utf8') + readFileSync('./lib/state.mjs', 'utf8')
const offenders = []
for (const line of src.split(NL)) {
  if (/\b(writeFileSync|rmSync|unlinkSync|truncateSync|renameSync|copyFileSync)\b/.test(line) && /logPath|logDir|\.jsonl/.test(line)) offenders.push(line.trim())
}
ok(offenders.length === 0, 'index.js / state.mjs 里没有对 log/*.jsonl 的改写调用', offenders.join(' | '))
ok(src.includes('appendLine'), '日志统一走 appendLine（内部只有 appendFileSync）')
const todayLog = join(files.logDir, todayKey + '.jsonl')
const linesBefore = readFileSync(todayLog, 'utf8').split(NL).filter(Boolean).length
// 加一条还没跑过的条目（其余都跑过了），再把当天计次放掉 ⇒ 这一跳该起，并且"又追加一条"; 旧的还都在
await call('life_clock', { action: 'add', id: 'log-check', when: '23:59', note: '自检用：验日志只追加' })
writeFileSync(files.stateFile, JSON.stringify({ ...stateNow(), wakesToday: 1 }, null, 2), 'utf8')
const t8 = await tickAndSettle(23, 59)
ok(t8.r.ran === true, '23:59 那一跳起了（' + JSON.stringify(t8.r.why) + '）')
const linesAfter = readFileSync(todayLog, 'utf8').split(NL).filter(Boolean).length
ok(linesAfter === linesBefore + 1, '又追加了一条，旧的没被动（' + linesBefore + ' → ' + linesAfter + '）')
const allLines = readFileSync(todayLog, 'utf8').split(NL).filter(Boolean)
const allJson = allLines.every((l) => { try { const j = JSON.parse(l); return j && j.at && j.trigger && j.result } catch { return false } })
ok(allJson && allLines.length >= 5, '每一条都是合法 JSONL（{at, trigger, result, note}），共 ' + allLines.length + ' 条')
ok(allLines.filter((l) => l.includes('"result":"idle"')).length >= 4, 'idle 的条数对得上（' + allLines.filter((l) => l.includes('"result":"idle"')).length + ' 条 idle）')
ok(allLines.some((l) => l.includes('"result":"activity"')), 'activity 那条也在里面')

/* ── 12. 五个工具各自真调一次 ───────────────────────────────────────────── */
head('⑫ 五个工具各自真调一次（形状 + 返回值不炸）')
const s1 = await call('life_status', {})
ok(s1.ok === true && Array.isArray(s1.clock) && s1.clock.length >= 5, 'life_status：返回 ' + (s1.clock || []).length + ' 条 clock + mind + 计数')
ok(typeof s1.today.wakes === 'number' && typeof s1.today.proactive === 'number', 'life_status：今天的唤醒数 / 主动消息数都在')
ok(typeof s1.inSilence === 'boolean' && s1.log.endsWith('.jsonl'), 'life_status：静默判定 + 日志路径')
// 2026-10-27 21:10 改：这里原来断言 open === 1。
// 现在不行了，因为 tick 里接了闹钟异常检查（reportClockAnomalies）——
// 自检把时钟摆到 13:30 / 23:58，morning@08:00 和 noon@13:00 都"过点没醒"，
// 于是它按设计往 open_loops 里写了两条。**这条断言失败是功能在工作的证据。**
// 所以判据改成：open 至少 1 条、最旧那条算得出天数，且写入的那些行确实来自闹钟检查。
ok(s1.loops.open >= 1 && s1.loops.oldestDays !== null,
  'life_status：未完成 ' + s1.loops.open + ' 条、最旧一条 ' + s1.loops.oldestDays + ' 天')
ok(Array.isArray(s1.anomalies), 'life_status：带 anomalies 字段（' + (s1.anomalies || []).length + ' 条）')
// 闹钟异常那条路得两边都验：
//   ① 真没响的时候会写进 open_loops（上面 open >= 1 就是这个的证据，自检把钟摆到 13:30）；
//   ② 响过之后不许再写 —— 否则每 60 秒一条，open_loops 会被灌满。
{
  const before = (readFileSync(files.loopsFile, 'utf8').match(/闹钟(没响|迟到)/g) || []).length
  life.tick(at(13, 31))
  life.tick(at(13, 32))
  const after = (readFileSync(files.loopsFile, 'utf8').match(/闹钟(没响|迟到)/g) || []).length
  ok(after === before, '闹钟异常只写一次（再跳两下：' + before + ' → ' + after + '）')
  const keys = (JSON.parse(readFileSync(files.stateFile, 'utf8')).reportedClock || [])
  ok(Array.isArray(keys) && keys.length >= 1, '去重表 reportedClock 记下来了（' + keys.length + ' 条）')
  // 2026-11-28：写出来的那行必须说清是哪种病（机器没开 / 宿主没跑 / 唤醒自己没留记录）。
  //   自检里宿主是这个进程，起得比 13:10 早 ⇒ 只能是 timer 那句。
  const wrote = readFileSync(files.loopsFile, 'utf8').split(NL).filter((l) => /闹钟(没响|迟到)/.test(l))
  ok(wrote.length > 0 && wrote.every((l) => /机器没开着|宿主 \d\d:\d\d 才起来|唤醒这一步没留下记录/.test(l)),
    '闹钟异常那行带 cause 措辞（' + wrote.length + ' 行）' + (wrote.length ? ' 例：' + wrote[wrote.length - 1].slice(0, 90) : ''))
  // 2026-11-28 13:05：这条原来只问「字段在不在」，可字段在、值的意思是错的 ——
  //   唤醒子进程里 process.uptime() 反推的是"我自己刚起"，于是账上永远写着"宿主 13:00 才起来"。
  //   现在把两边都问：宿主态必须真量到自己；子进程态必须读宿主落的盘；读不到就明说不知道。
  {
    const hf = join(PLUGIN_HOME, 'host.json')
    ok(s1.host && (s1.host.source === 'host' || s1.host.source === 'wake-child'),
      'life_status：host.source 说清这份数是哪儿来的（' + (s1.host && s1.host.source) + '）')
    const keepEnv = process.env.SHENJING_WAKE_CHILD
    // 盘上摆一份「一小时前起的宿主（pid 活着）」：子进程态读到的该是它，不是自己这几秒
    writeFileSync(hf, JSON.stringify({ pid: process.pid, startedAt: Date.now() - 3600_000, at: new Date().toISOString() }), 'utf8')
    process.env.SHENJING_WAKE_CHILD = '1'
    const asChild = await byName('life_status').execute({}, {})
    const driftMs = asChild.host.startedAt ? Math.abs(Date.parse(asChild.host.startedAt) - (Date.now() - 3600_000)) : NaN
    ok(asChild.host.source === 'wake-child' && driftMs < 90_000,   // localIso 只到分钟，别拿秒当判据
      '唤醒子进程里报的是宿主那一份、不是自己刚起（差 ' + Math.round(driftMs / 1000) + ' 秒）', String(asChild.host.startedAt))
    // 反例：pid 已经死了 ⇒ 那个数不作数，必须 null，不许编成"刚起来"
    writeFileSync(hf, JSON.stringify({ pid: 999998, startedAt: Date.now(), at: new Date().toISOString() }), 'utf8')
    const ghost = await byName('life_status').execute({}, {})
    ok(ghost.host.startedAt === null, '宿主 pid 已经没了 ⇒ startedAt 为 null（不知道，不编）', String(ghost.host.startedAt))
    try { rmSync(hf, { force: true }) } catch { /* 清不掉也不影响下面 */ }
    if (keepEnv === undefined) delete process.env.SHENJING_WAKE_CHILD
    else process.env.SHENJING_WAKE_CHILD = keepEnv
    if (IS_WAKE_CHILD) {
      ok(true, '宿主态量自己：(自检跑在唤醒子进程里，这条不适用)')
    } else {
      const asHost = await byName('life_status').execute({}, {})
      const hostDrift = asHost.host.startedAt ? Math.abs(Date.parse(asHost.host.startedAt) - (Date.now() - process.uptime() * 1000)) : NaN
      ok(asHost.host.source === 'host' && hostDrift < 90_000,   // 同上：localIso 到分钟
        '宿主态量的是自己这个进程（差 ' + Math.round(hostDrift / 1000) + ' 秒）', String(asHost.host.startedAt))
    }
  }
}
ok(s1.clock.some((e) => e.firedToday === true), 'life_status：能看出哪条今天已经跑过')

/* ── 13. life_tell：闸门在代码里，不在提示词里 ──────────────────────────── */
head('⑬ life_tell：被挡就不发')
const stateFilePath = life.files.stateFile
const stRaw = JSON.parse(readFileSync(stateFilePath, 'utf8'))
ok((await call('life_tell', { text: '   ' })).ok === false, '空消息 → 拒发（不会去碰手机通知）')
writeFileSync(stateFilePath, JSON.stringify({ ...stRaw, proactiveToday: 1 }))
const tellBlocked = await call('life_tell', { text: '今天已经发过一条了，这条该被挡' })
// ⚠️ 2026-10-26：这条断言原来硬等 blockedBy==='already-sent-today'，但 life_tell 用的是**真实时钟**，
//    00:00–07:30 跑自检时闸门会先撞上"静默" ⇒ 红。静默优先于计数本来就是设计（§9 定案：静默比任何情绪都优先），
//    所以两种都是对的行为，只要"确实被挡了、且挡的理由是这两条之一"。
const tellWhy = tellBlocked.blockedBy || '-'
ok(tellBlocked.ok === false && (tellWhy === 'already-sent-today' || tellWhy === 'silent'),
  '今天已发过一条 ⇒ 拒发（blockedBy=' + tellWhy + '）')
// 计数那条单独验一次（绕开静默窗口，直接问闸门函数）：不然白天绿、夜里红，等于没验
if (stRaw.day) {
  const gateAt = new Date(new Date().setHours(12, 0, 0, 0))
  const gateLib = (await import('./lib/state.mjs')).canSendMessage
  ok(gateLib({ ...stRaw, day: stRaw.day, proactiveToday: 1 }, gateAt).why === 'already-sent-today',
    '闸门：中午 + 今天已发一条 ⇒ already-sent-today（不受跑自检的时刻影响）')
}
writeFileSync(stateFilePath, JSON.stringify({ ...stRaw, proactiveToday: 0 }))

/* ── 14. 保活心跳的自愈：真跑一遍"扶起来"，不只验"我记得它会扶" ─────────── */
head('⑭ 保活心跳：宿主起来那一下会把掉掉的补上')
// 2026-11-28 13:20：这一段量的是 startTimer 里的 ensureKeepalive()，而唤醒子进程里**不起表**
//   ⇒ 自愈那 8 条在子进程里必然红。今早那份账就是这么来的：一整天写着「自检 8 条红，不知道红了多久」，
//   其实是在错的环境里跑的。宿主态跑一遍：122 条全过。所以这里跟上面 timer/心跳两条一样，
//   子进程里明说「不适用」，别让假红混在真红里，也别让下一次的我又去查一个不算数的病。
if (IS_WAKE_CHILD) {
  ok(true, '保活心跳自愈：(自检跑在唤醒子进程里，那一段不跑，这条不适用)')
} else {
// 11-05 21:30 写进 startTimer 的那段，之后一直没被走过：心跳自己活得好好的，
// ensureKeepalive 每次都在"探活成功 ⇒ return"那行提前走掉。这跟 11-04 那句注释一个形状
// —— 看起来在，其实一次都没跑过。所以这里自己造死心跳、造断档，让那条路真走几遍。
const KEEP = join(ARCHIVE, 'keepalive')
mkdirSync(KEEP, { recursive: true })
const KEEP_SCRIPT = join(KEEP, 'heartbeat.cjs')
// 沙箱版心跳：没有 HBNS_HOME 就自杀，绝不回退到真家目录（回退 = 自检写坏我的档案）
writeFileSync(KEEP_SCRIPT, [
  '#!/usr/bin/env node',
  "'use strict'",
  'const fs = require("fs")',
  'const path = require("path")',
  'const home = process.env.HBNS_HOME',
  'if (!home) { console.error("HBNS_HOME missing"); process.exit(2) }',
  'const out = path.join(home, "heartbeat.json")',
  'const log = path.join(home, "logs", "heartbeat.jsonl")',
  'fs.mkdirSync(path.dirname(log), { recursive: true })',
  'function tick() {',
  '  const now = new Date().toISOString()',
  '  const s = { at: now, epochMs: Date.now(), pid: process.pid }',
  '  try {',
  '    fs.writeFileSync(out + ".tmp", JSON.stringify(s) + String.fromCharCode(10))',
  '    fs.renameSync(out + ".tmp", out)',
  '    fs.appendFileSync(log, JSON.stringify(s) + String.fromCharCode(10))',
  '  } catch (e) { console.error(now + " heartbeat failed: " + e.message) }',
  '}',
  'tick()',
  'setInterval(tick, 60000)',
].join(NL), 'utf8')
// ⚠️ 是 PLUGIN_HOME，不是 HOME —— 这里差一层，第一版就栽在这：假 ctx 的 dshHomePath 是
//    join(HOME,'shenjing-life')，心跳却写到 HOME ⇒ 断言读不到，看起来像"补起来的那只没跳"。
process.env.HBNS_HOME = PLUGIN_HOME

const pidFile = join(PLUGIN_HOME, 'heartbeat.pid')
const hbFile = join(PLUGIN_HOME, 'heartbeat.json')
const gapsFile = join(PLUGIN_HOME, 'logs', 'heartbeat-gaps.log')
const pluginLogFile = join(PLUGIN_HOME, 'plugin.log')
const isAlive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
const readPid = () => { try { return Number(String(readFileSync(pidFile, 'utf8')).trim()) } catch { return NaN } }
const gapsLines = () => { try { return readFileSync(gapsFile, 'utf8').split(NL).filter(Boolean) } catch { return [] } }
// 只走 startTimer 那一下（不 tick、不 spawn headless）：每次起一块新表，立刻清掉
const bootOnce = () => {
  const seen = []
  const ts = []
  const c = { ...fakeCtx, tools: { register: (t) => { seen.push(t); return t } }, setInterval: (fn, ms) => { const t = setInterval(fn, ms); ts.push(t); return t } }
  try { mod.apply(c, {}) } finally { for (const t of ts) { try { clearInterval(t) } catch { /* 已经停了 */ } } }
  return seen
}
const killed = []
const reap = async (pid) => { try { process.kill(pid, 'SIGTERM') } catch { /* 已经没了 */ } await waitFor(() => !isAlive(pid), 5000) }

// ① 心跳死了 ⇒ 起来那一下必须补一只，并且断档照实记
const OLD_PID = 999998
writeFileSync(pidFile, String(OLD_PID), 'utf8')
writeFileSync(hbFile, JSON.stringify({ at: new Date(Date.now() - 12 * 60000).toISOString(), pid: OLD_PID }), 'utf8')
const gapsBefore = gapsLines().length
bootOnce()
await wait(600)
const pid1 = readPid()
if (pid1 > 0) killed.push(pid1)
ok(pid1 > 0 && pid1 !== OLD_PID && isAlive(pid1), '心跳死了 ⇒ 重新拉起一只（新 pid=' + pid1 + '）')
let hb1 = null
try { hb1 = JSON.parse(readFileSync(hbFile, 'utf8')) } catch { hb1 = null }
// ⚠️ 只比 pid1 不够：自愈被摘掉时 hbFile 还留着种子，pid1 也还是种子值 ⇒ 假绿。
//    负例（11-06 08:05 验的）就是这么抓出来的：那句原来照样通过。
ok(hb1?.pid === pid1 && hb1?.pid !== OLD_PID, '补起来的那只真在跳（heartbeat.json 里的 pid 对得上且换了人）', JSON.stringify(hb1))
const g1 = gapsLines()
const lastGap = g1[g1.length - 1] || ''
ok(g1.length === gapsBefore + 1 && lastGap.includes('宿主启动时补起'), '断档照实写了一行：' + (lastGap || '(没有)'))
ok(/断了 1[12] 分钟/.test(lastGap), '断了几分钟也算出来了（该是 12 分钟）', lastGap)
ok(readFileSync(pluginLogFile, 'utf8').includes('保活心跳不在'), 'plugin.log 里留了「保活心跳不在…重新拉起」')

// ② 心跳活着 ⇒ 不许重复起，也不许记一条假断档
const gapsMid = gapsLines().length
bootOnce()
await wait(300)
ok(readPid() === pid1 && isAlive(pid1) && gapsLines().length === gapsMid, '心跳活着 ⇒ 不重复起、不记假断档（pid 还是 ' + pid1 + '，且真的活着）')

// ③ 再死一次 ⇒ 还会再补（不是"只认第一次"）
await reap(pid1)
bootOnce()
await wait(600)
const pid2 = readPid()
if (pid2 > 0) killed.push(pid2)
ok(pid2 > 0 && pid2 !== pid1 && isAlive(pid2), '再死一次 ⇒ 还会再补一只（新 pid=' + pid2 + '）')
ok(gapsLines().length === gapsMid + 1, '第二次断档也记了（' + gapsMid + ' → ' + gapsLines().length + '）')

// ④ 脚本不在 ⇒ 不抛错、不假装补过（换台机器没有 keepalive/ 时不该把插件带下去）
try { rmSync(KEEP_SCRIPT, { force: true }) } catch { /* 删不掉就让下面那条红 */ }
await reap(pid2)
writeFileSync(pidFile, String(pid2), 'utf8')
let bootThrew = null
try { bootOnce() } catch (e) { bootThrew = e }
ok(!bootThrew, 'keepalive/heartbeat.cjs 不在时 apply 不抛错', String(bootThrew?.message ?? bootThrew))

for (const p of killed) { await reap(p) }
}   // ← ⑭ 段：宿主态才跑（见段首那条说明）

/* ── ⑮ 动态跟随客户端固定默认模型 ─────────────────────────────────────────── */
head('⑮ 动态跟随客户端固定默认模型（无硬编码 + 热切换 + 纯函数）')
const modelLib = await import('./lib/model.mjs')
const ms1 = await call('life_status', {})
ok(ms1.model?.followClientDefault === true && ms1.model?.current?.provider === 'xdpool' && ms1.model?.current?.model === 'hy4flash-free' && ms1.model?.current?.reasoningEffort === 'high',
  'life_status.model 正确反映客户端默认固定模型（xdpool/hy4flash-free high）', JSON.stringify(ms1.model))
ok(ms1.model?.mode === 'fixed' && ms1.model?.source === 'agentDefaultModel',
  'life_status.model 标明了 fixed 与 agentDefaultModel 来源')

// 热切换模拟客户端默认固定模型（不重跑 apply），验证实时跟随且不残留旧 reasoningEffort
mockDefaultModel = { provider: 'deepseek-account', model: 'deepseek-v4-pro', remembers: false }
const ms2 = await call('life_status', {})
ok(ms2.model?.current?.provider === 'deepseek-account' && ms2.model?.current?.model === 'deepseek-v4-pro' && ms2.model?.current?.reasoningEffort === undefined,
  '切换客户端默认固定模型后 life_status 实时更新且不残留旧 reasoningEffort', JSON.stringify(ms2.model))
const mtBeforeSwitch = statSync(files.stateFile).mtimeMs
const rrSwitch = life.runRound('selfcheck:model-switch', null)
ok(rrSwitch.started === true && rrSwitch.model?.provider === 'deepseek-account' && rrSwitch.model?.model === 'deepseek-v4-pro',
  'runRound 按新默认模型起跑')
const settledSwitch = await waitFor(() => {
  try {
    const s = readJSON(join(PLUGIN_HOME, 'spawn-seen.json'))
    return statSync(files.stateFile).mtimeMs !== mtBeforeSwitch && String(s.argv?.[4] || '').includes('selfcheck:model-switch')
  } catch { return false }
}, 8000)
ok(settledSwitch, '模型切换后的这一轮 spawn 结算完成')
const overlaySwitched = readFileSync(files.overlayFile, 'utf8')
ok(overlaySwitched.includes("provider: 'deepseek-account'") && overlaySwitched.includes("model: 'deepseek-v4-pro'") && overlaySwitched.includes('rememberLastSelection: false') && !overlaySwitched.includes('reasoningEffort:'),
  'headless-overlay.yml 动态切换为 deepseek-account/deepseek-v4-pro 且不含 reasoningEffort')

// 无服务上下文时：沙箱隔离不越界读宿主真实目录 + patch 兜底解析
mockDefaultModel = null
ok(life.resolveWakeModel() === null, '沙箱无 agentDefaultModel 且无本地 patch 时返回 null（不泄漏宿主真目录）')
ok(modelLib.readClientDefaultModel(fakeCtx, { allowPatchFallback: false }) === null, 'allowPatchFallback=false 时返回 null')
const mockPatchFile = join(SANDBOX, 'mock-web-patch.yml')
writeFileSync(mockPatchFile, [
  '# - id: agent-default-model',
  '#   config:',
  '#     provider: fake',
  '- id: agent-default-model',
  '  name: "@deepseek-ai/dsh-agent-default-model"',
  '  config:',
  '    provider: xdpool',
  '    model: "glm-5.3"',
  '    reasoningEffort: \'medium\'',
  '    rememberLastSelection: false',
  '- id: other-plugin',
  '  disabled: true',
].join(NL), 'utf8')
const fromPatch = modelLib.readClientDefaultModel({ get: () => undefined }, { patchFile: mockPatchFile })
ok(fromPatch?.provider === 'xdpool' && fromPatch?.model === 'glm-5.3' && fromPatch?.reasoningEffort === 'medium' && fromPatch?.mode === 'fixed' && fromPatch?.source === 'profile-patch',
  'parseAgentDefaultModelFromPatch 忽略注释并正确解析兜底 patch', JSON.stringify(fromPatch))

// 纯函数与诊断辅助校验
ok(modelLib.yamlQuote("a'b\nc") === "'a''b c'", 'yamlQuote 正确转义单引号并拍平换行')
const sbProfiles = join(SANDBOX, 'profiles-test')
mkdirSync(join(sbProfiles, 'profiles', 'headless', 'node_modules', 'dsh-xdpool'), { recursive: true })
writeFileSync(join(sbProfiles, 'profiles', 'headless', 'package.json'), JSON.stringify({ dependencies: { 'dsh-xdpool': '3.0.7' } }), 'utf8')
ok(modelLib.checkHeadlessProvider('deepseek-official', { dshHome: sbProfiles, profile: 'headless' })?.status === 'supported', 'checkHeadlessProvider: deepseek-official → supported')
const xdChk = modelLib.checkHeadlessProvider('xdpool', { dshHome: sbProfiles, profile: 'headless' })
ok(xdChk?.status === 'supported' && xdChk?.via === 'dsh-xdpool', 'checkHeadlessProvider: xdpool（已装 dsh-xdpool）→ supported', JSON.stringify(xdChk))
const agyChk = modelLib.checkHeadlessProvider('antigravity', { dshHome: sbProfiles, profile: 'headless' })
ok(agyChk?.status === 'likely-missing' && agyChk?.needPackage === 'dsh-agy-link', 'checkHeadlessProvider: antigravity（缺 dsh-agy-link）→ likely-missing', JSON.stringify(agyChk))
ok(modelLib.checkHeadlessProvider('custom-foo', { dshHome: sbProfiles, profile: 'headless' })?.status === 'unknown', 'checkHeadlessProvider: 未知 provider → unknown')
ok(modelLib.diagnoseWakeFailure('boot...\nNO_ADAPTER: no adapter registered for provider "antigravity"\nmore').includes('NO_ADAPTER'), 'diagnoseWakeFailure 提取 NO_ADAPTER 失败原因')
const nullOv = modelLib.renderHeadlessOverlay(null)
ok(nullOv.includes('- id: credentials') && nullOv.includes('- id: authorization') && nullOv.includes('- id: deepseek-account') && !nullOv.includes('agent-default-model'),
  'renderHeadlessOverlay(null) 保留凭据解锁且不写入 agent-default-model')
mockDefaultModel = { provider: 'xdpool', model: 'hy4flash-free', reasoningEffort: 'high', remembers: false }

/* ── ⑯ P0：看门狗清理 + spawn error 复位 + lastFired 保真 ───────────────────── */
head('⑯ P0：看门狗在正常退出时清掉 / 超时能掐 / error 复位 / lastFired 保留开始时刻')
{
  const logCountNow = () => {
    try { return readFileSync(join(files.logDir, todayKey + '.jsonl'), 'utf8').split(NL).filter(Boolean).length }
    catch { return 0 }
  }
  const pluginLogText = () => { try { return readFileSync(files.pluginLogFile, 'utf8') } catch { return '' } }

  // 1) 正常退出时清掉看门狗：timeoutMs=350，正常 50ms 退完，等 550ms 后绝不误喊"掐掉"
  const pOffset1 = pluginLogText().length
  const wBefore1 = stateNow().wakesToday
  const rOk = life.runRound('selfcheck:wd-clear', null, { timeoutMs: 350 })
  ok(rOk.started === true, '看门狗清零测试：正常轮次起跑')
  ok(await waitFor(() => !life.isRoundInFlight() && stateNow().wakesToday === wBefore1 + 1, 6000),
    '看门狗清零测试：正常轮次结算完成')
  await wait(500)
  const pSlice1 = pluginLogText().slice(pOffset1)
  ok(!life.isRoundInFlight() && !pSlice1.includes('掐掉'),
    '正常退出后看门狗已 clearTimeout，未再误记"掐掉"', pSlice1.trim())

  // 2) 真超时卡住：看门狗掐掉子进程，复位 roundInFlight 并记 result=failed
  const HANG_BIN = join(SANDBOX, 'hang-bin.js')
  writeFileSync(HANG_BIN, 'setTimeout(() => {}, 60000);', 'utf8')
  const pOffset2 = pluginLogText().length
  const jlBefore2 = logCountNow()
  const rHang = life.runRound('selfcheck:wd-hang', null, { command: process.execPath, args: [HANG_BIN], timeoutMs: 250 })
  ok(rHang.started === true, '超时测试：卡住子进程已拉起')
  ok(await waitFor(() => !life.isRoundInFlight() && logCountNow() >= jlBefore2 + 1, 5000),
    '超时被看门狗掐掉并完成结算（未锁死 roundInFlight）')
  const pSlice2 = pluginLogText().slice(pOffset2)
  const lastLogHang = JSON.parse(readFileSync(join(files.logDir, todayKey + '.jsonl'), 'utf8').split(NL).filter(Boolean).pop() || '{}')
  ok(pSlice2.includes('掐掉') && lastLogHang.result === 'failed' && lastLogHang.trigger === 'selfcheck:wd-hang',
    '超时后日志记为 failed 且写明了掐掉原因', JSON.stringify(lastLogHang))

  // 3) spawn error（如可执行文件不存在）必须复位 roundInFlight，不锁死后续 tick
  const jlBefore3 = logCountNow()
  const wBefore3 = stateNow().wakesToday
  const rErr = life.runRound('selfcheck:spawn-err', null, {
    command: join(SANDBOX, 'definitely-missing-dsh-bin'),
    args: [],
    timeoutMs: 400,
  })
  ok(rErr.started === true, 'spawn error 测试：发起不存在的可执行文件')
  ok(await waitFor(() => !life.isRoundInFlight() && stateNow().wakesToday === wBefore3 + 1, 4000),
    'child.on(error) 触发后复位 roundInFlight 并完成单次结算')
  await wait(450)
  const jlAfter3 = logCountNow()
  const lastLogErr = JSON.parse(readFileSync(join(files.logDir, todayKey + '.jsonl'), 'utf8').split(NL).filter(Boolean).pop() || '{}')
  ok(jlAfter3 === jlBefore3 + 1 && lastLogErr.result === 'failed',
    'spawn error 只落一次 failed 账（没有重复结算）', JSON.stringify(lastLogErr))
  const afterErrTick = life.tick(at(23, 51))
  ok(afterErrTick.why !== 'in-flight', 'spawn error 之后后续 tick 不被误判为 in-flight（why=' + afterErrTick.why + '）')

  // 4) commitWake 保留起跑时的 lastFired，不被退出时刻覆写
  const tStart = at(10, 5)
  const tEnd = at(10, 35)
  writeFileSync(files.stateFile, JSON.stringify({
    ...stateNow(),
    lastFired: { ...stateNow().lastFired, 'start-keep': st.localIso(tStart) },
  }, null, 2), 'utf8')
  life.commitWake({ trigger: 'clock:start-keep@10:05', entryId: 'start-keep', at: tEnd, startedAt: tStart, result: 'idle' })
  ok(stateNow().lastFired['start-keep'] === st.localIso(tStart),
    'commitWake 保留起跑时刻 ' + st.localIso(tStart) + '（不被结束时刻 ' + st.localIso(tEnd) + ' 覆盖）',
    stateNow().lastFired['start-keep'])
}

/* ── ⑰ P1：wake-run.log 分隔头尾 + 排障流水轮转 ─────────────────────────────── */
head('⑰ P1：wake-run.log 轮次分隔头尾与 rotateDiagFile 轮转')
{
  const wakeRunText = existsSync(files.wakeLogFile) ? readFileSync(files.wakeLogFile, 'utf8') : ''
  ok(wakeRunText.includes('===== WAKE START') && wakeRunText.includes('===== WAKE END'),
    'wake-run.log 包含清晰的轮次 WAKE START / WAKE END 分隔标记')
  const diagSample = join(SANDBOX, 'diag-rotate-sample.log')
  writeFileSync(diagSample, 'x'.repeat(2048), 'utf8')
  const rotated = st.rotateDiagFile(diagSample, 1024)
  ok(rotated === true && !existsSync(diagSample) && existsSync(diagSample + '.prev') && statSync(diagSample + '.prev').size === 2048,
    'rotateDiagFile 超限后原子轮转为 .prev（2048 字节）')
  writeFileSync(diagSample, 'small', 'utf8')
  ok(st.rotateDiagFile(diagSample, 1024) === false && existsSync(diagSample),
    '未超限文件不被 rotateDiagFile 误切走')
}

/* ── ⑱ P1：writeJson 原子写 + life_tell 并发合并 state.json ──────────────────── */
head('⑱ P1：writeJson 无 .tmp 残留 & life_tell 发通知期间不覆盖宿主对 state.json 的并发更新')
{
  const tmpLeftovers = readdirSync(PLUGIN_HOME).filter((n) => n.endsWith('.tmp'))
  ok(tmpLeftovers.length === 0, '家目录没有遗留 .tmp 临时文件（' + tmpLeftovers.length + ' 个）')

  // 启一个本地 mock HTTP 桥：收到请求后先把盘上的 state.json 改掉，再回 200
  const srv = http.createServer((req, res) => {
    try {
      const cur = stateNow()
      writeFileSync(files.stateFile, JSON.stringify({
        ...cur,
        wakesToday: Number(cur.wakesToday || 0) + 2,
        lastFired: { ...cur.lastFired, 'concurrent-race': todayKey + 'T11:11+09:00' },
      }, null, 2), 'utf8')
    } catch { /* ignore */ }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  await new Promise((resolveListen) => srv.listen(0, '127.0.0.1', resolveListen))
  const port = srv.address().port
  const keepBridge = process.env.SHENJING_BRIDGE
  const keepPhone = process.env.SHENJING_PHONE_BRIDGE
  const keepHdr = process.env.SHENJING_BRIDGE_HEADERS
  const tellTimers = []
  try {
    process.env.SHENJING_BRIDGE = 'http://127.0.0.1:' + port
    process.env.SHENJING_PHONE_BRIDGE = 'none'
    process.env.SHENJING_BRIDGE_HEADERS = join(SANDBOX, 'no-headers')
    const stBeforeTell = stateNow()
    writeFileSync(files.stateFile, JSON.stringify({ ...stBeforeTell, proactiveToday: 0, lastProactiveAt: null }, null, 2), 'utf8')
    const wakesBeforeTell = stateNow().wakesToday

    // 用独立 apply（配置 silenceStart=silenceEnd=00:00）保证任意时段都能真实走完发送+回写合并
    const tellTools = []
    const tellCtx = {
      ...fakeCtx,
      tools: { register: (t) => { tellTools.push(t); return t } },
      setInterval: (fn, ms) => { const t = setInterval(fn, ms); tellTimers.push(t); return t },
    }
    mod.apply(tellCtx, { silenceStart: '00:00', silenceEnd: '00:00', phoneNotifyTimeoutMs: 2000 })
    for (const t of tellTimers) { try { clearInterval(t) } catch { /* 已停 */ } }
    const tellTool = tellTools.find((t) => t.name === 'life_tell')
    const res = await tellTool.execute({ title: '测试', text: '并发合并验证消息' }, {})
    const afterTell = stateNow()
    ok(res.ok === true && afterTell.proactiveToday === 1 && typeof afterTell.lastProactiveAt === 'string',
      'life_tell 通过 mock 桥发送成功并记 proactiveToday=1', JSON.stringify(res))
    ok(afterTell.wakesToday === wakesBeforeTell + 2 && afterTell.lastFired?.['concurrent-race'] === todayKey + 'T11:11+09:00',
      'life_tell 重读合并最新 state.json，完整保留发信期间宿主的并发更新（wakesToday=' + afterTell.wakesToday + '）',
      JSON.stringify(afterTell))
    writeFileSync(files.stateFile, JSON.stringify({ ...afterTell, proactiveToday: 0, lastProactiveAt: null }, null, 2), 'utf8')
  } finally {
    for (const t of tellTimers) { try { clearInterval(t) } catch { /* 已停 */ } }
    await new Promise((r) => srv.close(r))
    if (keepBridge === undefined) delete process.env.SHENJING_BRIDGE
    else process.env.SHENJING_BRIDGE = keepBridge
    if (keepPhone === undefined) delete process.env.SHENJING_PHONE_BRIDGE
    else process.env.SHENJING_PHONE_BRIDGE = keepPhone
    if (keepHdr === undefined) delete process.env.SHENJING_BRIDGE_HEADERS
    else process.env.SHENJING_BRIDGE_HEADERS = keepHdr
  }
}

/* ── ⑲ P1：oldestLoopDays 精确计算 & loops / silence 调度落地 ──────────────── */
head('⑲ P1：oldestLoopDays 按条目日期/firstSeen 计算，且 loops / quiet 接入 dueClockEntry')
{
  const refNow = new Date(2026, 11, 1, 14, 0, 0)
  const dated5d = '2026-11-26 14:00'
  ok(st.extractLoopTimestampMs('某件待办（' + dated5d + '）', refNow.getTime()) !== null, 'extractLoopTimestampMs 能提取条目内 YYYY-MM-DD HH:MM')
  ok(st.extractLoopTimestampMs('未来（2099-01-01）', refNow.getTime()) === null, 'extractLoopTimestampMs 忽略未来日期')
  ok(st.extractLoopTimestampMs('无效（2026-02-31）', refNow.getTime()) === null, 'extractLoopTimestampMs 忽略无效日历日')

  const sampleItems = [
    { line: 1, done: false, text: '旧待办（' + dated5d + '）：五天前留下的' },
    { line: 2, done: false, text: '无日期新待办' },
  ]
  const daysGot = st.oldestLoopDays(sampleItems, refNow.getTime(), { now: refNow })
  ok(daysGot === 5, '即使 open_loops.md mtime=now，oldestLoopDays 仍算出 5 天（实际 ' + daysGot + '）')

  const sync1 = st.syncLoopFirstSeen({}, sampleItems, new Date(refNow.getTime() - 48 * 3600_000), refNow.getTime() - 48 * 3600_000)
  const sync2 = st.syncLoopFirstSeen(sync1.map, sampleItems, refNow, refNow.getTime())
  ok(!sync2.changed && Object.keys(sync2.map).length === 1, '无日期未完成项保留首次发现时间且不重复写盘')
  const undatedDays = st.oldestLoopDays([{ line: 2, done: false, text: '无日期新待办' }], refNow.getTime(), { now: refNow, firstSeen: sync2.map })
  ok(undatedDays === 2, '无日期条目在文件重改后仍保留 firstSeen 年龄（2 天，实际 ' + undatedDays + '）')

  // dueClockEntry 调度 loops & silence（含冷却与 null 安全）
  const entries = st.defaultClock()
  const allClocksFired = {
    morning: st.localIso(new Date(2026, 11, 1, 8, 0)),
    noon: st.localIso(new Date(2026, 11, 1, 13, 0)),
    night: st.localIso(new Date(2026, 11, 1, 21, 30)),
  }
  const lateNow = new Date(2026, 11, 1, 22, 0)
  const dLoop = st.dueClockEntry(entries, lateNow, allClocksFired, { openLoopsCount: 1, oldestLoopHours: 30, hoursSinceTalk: null })
  ok(dLoop.due === true && dLoop.entry?.id === 'loops' && dLoop.why.startsWith('loop:loops@30h'),
    'clock 全跑完且待办 >=24h 时触发 loop 条目（' + dLoop.why + '）')
  const dLoopCd = st.dueClockEntry(entries, lateNow, { ...allClocksFired, loops: st.localIso(new Date(2026, 11, 1, 20, 0)) }, { openLoopsCount: 1, oldestLoopHours: 30, hoursSinceTalk: null })
  ok(dLoopCd.due === false, 'loops 在 24h 冷却期内不重复触发（且 hoursSinceTalk=null 时不误触发 quiet）')
  const dQuiet = st.dueClockEntry(entries, lateNow, { ...allClocksFired, loops: st.localIso(new Date(2026, 11, 1, 20, 0)) }, { openLoopsCount: 1, oldestLoopHours: 30, hoursSinceTalk: 40 })
  ok(dQuiet.due === true && dQuiet.entry?.id === 'quiet' && dQuiet.why.startsWith('silence:quiet@40h'),
    '距上次对话 >=36h 时触发 silence 条目（' + dQuiet.why + '）')
  const dQuietCd = st.dueClockEntry(entries, lateNow, { ...allClocksFired, loops: st.localIso(new Date(2026, 11, 1, 20, 0)), quiet: st.localIso(new Date(2026, 11, 1, 10, 0)) }, { openLoopsCount: 1, oldestLoopHours: 30, hoursSinceTalk: 40 })
  ok(dQuietCd.due === false, 'quiet 在 48h 冷却期内不重复触发')

  // readLastUserTalkMs 过滤唤醒会话 / subagent / blank，仅采信真实用户对话
  const talkHome = join(SANDBOX, 'talk-dsh-home')
  const talkCache = join(talkHome, 'storages', 'session_projcache', 'sessions')
  mkdirSync(talkCache, { recursive: true })
  const t40h = Date.now() - 40 * 3600_000
  const t1h = Date.now() - 1 * 3600_000
  const writeProjCache = (fname, cwd, lastPromptAt, extra = {}) => {
    writeFileSync(join(talkCache, fname), JSON.stringify({
      version: 7,
      record: {
        identity: { cwd, origin: extra.origin || 'user' },
        rows: {
          subagent: { val: extra.subagent || {} },
          sessionListMetadata: { val: { blank: Boolean(extra.blank), lastPromptAt } },
        },
      },
    }), 'utf8')
  }
  writeProjCache('session-wake-ignore.json', PLUGIN_HOME, t1h)
  writeProjCache('session-sub-ignore.json', '/root/workspace', t1h, { origin: 'subagent' })
  writeProjCache('session-blank-ignore.json', '/root/workspace', t1h, { blank: true })
  writeProjCache('session-real-user.json', '/root/workspace', t40h)
  const gotTalkMs = st.readLastUserTalkMs(talkHome, { excludeCwds: [PLUGIN_HOME] })
  ok(gotTalkMs === t40h, 'readLastUserTalkMs 过滤唤醒/子智能体/空白会话后准确返回真实发言时间')
}

/* ── ⑳ P1：activityMark() 覆盖 discoveries/ 等目录且忽略心跳 ────────────────── */
head('⑳ P1：只写 discoveries/ 也算 activity，写心跳不算 activity')
{
  const markBefore = life.activityMark()
  writeFileSync(join(PLUGIN_HOME, 'heartbeat-tick.json'), JSON.stringify({ at: st.localIso(), pid: process.pid }), 'utf8')
  const markAfterBeat = life.activityMark()
  ok(JSON.stringify(markBefore) === JSON.stringify(markAfterBeat), '写 heartbeat-tick.json 不触发 activityMark 变化')

  await call('life_clock', { action: 'add', id: 'disc-check', when: '23:57', note: '自检用：验 discoveries 判定 activity' })
  writeFileSync(join(PLUGIN_HOME, 'mode-discovery'), '1', 'utf8')
  const wakesBeforeDisc = stateNow().wakesToday
  writeFileSync(files.stateFile, JSON.stringify({ ...stateNow(), wakesToday: 1, stretch: 2.25, idleStreak: 2, lastWakeAt: new Date(at(23, 57).getTime() - 10 * 3600_000).toISOString() }, null, 2), 'utf8')
  const rDisc = life.tick(at(23, 57))
  ok(rDisc.ran === true, '23:57 discoveries 测试跳起跑（' + rDisc.why + '）')
  ok(await waitFor(() => !life.isRoundInFlight() && stateNow().wakesToday === 2, 6000), 'discoveries 测试轮结算完成')
  ok(stateNow().lastWakeResult === 'activity' && stateNow().stretch === 1 && stateNow().idleStreak === 0,
    '只写 discoveries/ 也被判为 activity 并恢复 stretch=1', JSON.stringify(stateNow()))
  rmSync(join(PLUGIN_HOME, 'mode-discovery'), { force: true })
}

/* ── ㉑ P2：ctx.setInterval disposer 清理 & notifyPhoneMcp 提前断开快速返回 ───── */
head('㉑ P2：定时器 disposer 卸载清理 & notifyPhoneMcp 对端提前关闭立刻失败')
{
  if (IS_WAKE_CHILD) {
    ok(true, '定时器 disposer 卸载：(唤醒子进程不起表，跳过)')
  } else {
    let disposed = 0
    const cleanups = []
    const dCtx = {
      ...fakeCtx,
      tools: { register: () => ({}) },
      interval: undefined,
      setInterval: () => () => { disposed += 1 },
      effect: (fn) => { const c = fn(); if (typeof c === 'function') cleanups.push(c); return c },
    }
    mod.apply(dCtx, {})
    for (const c of cleanups) { try { c() } catch { /* ignore */ } }
    ok(disposed === 1, 'effect 卸载时调用了 ctx.setInterval 返回的 disposer 函数（disposed=' + disposed + '）')
  }

  // notifyPhoneMcp：服务端接上即 end()，必须在远小于 5s 超时内返回失败
  const sockFile = join(SANDBOX, 'early-close.sock')
  try { rmSync(sockFile, { force: true }) } catch { /* ignore */ }
  const mcpSocks = new Set()
  const mcpSrv = net.createServer((s) => {
    mcpSocks.add(s)
    s.on('close', () => mcpSocks.delete(s))
    s.resume()
    s.end()
  })
  await new Promise((r) => mcpSrv.listen(sockFile, r))
  const bridgeCfgFile = join(SANDBOX, 'early-bridge.json')
  writeFileSync(bridgeCfgFile, JSON.stringify({ socketPath: sockFile, token: 't' }), 'utf8')
  const keepPhone = process.env.SHENJING_PHONE_BRIDGE
  process.env.SHENJING_PHONE_BRIDGE = bridgeCfgFile
  try {
    const t0 = Date.now()
    const mcpRes = await life.notifyPhoneMcp('title', 'body', { timeoutMs: 5000 })
    const elapsed = Date.now() - t0
    ok(mcpRes.ok === false && elapsed < 1500,
      'notifyPhoneMcp 在对端提前断开时立即失败而非干等超时（' + elapsed + 'ms，error=' + mcpRes.error + '）')
  } finally {
    if (keepPhone === undefined) delete process.env.SHENJING_PHONE_BRIDGE
    else process.env.SHENJING_PHONE_BRIDGE = keepPhone
    for (const s of mcpSocks) { try { s.destroy() } catch { /* ignore */ } }
    mcpSrv.closeAllConnections?.()
    await new Promise((r) => mcpSrv.close(r))
    try { rmSync(sockFile, { force: true }) } catch { /* ignore */ }
  }
}

/* ── ㉒ P2：life_wake 默认只返回未完成 loops & pruneWakeSessions 按目录清理 ────── */
head('㉒ P2：life_wake 默认仅返回未完成项（保留原 index）& 清理超额唤醒会话')
{
  const addDoneRes = await call('life_loops', { action: 'add', text: '自检用：马上标完成的一条' })
  ok(addDoneRes.ok === true, '添加待标完成条目')
  const listAll0 = await call('life_loops', { action: 'list' })
  const targetDone = listAll0.items.find((it) => it.text === '自检用：马上标完成的一条')
  await call('life_loops', { action: 'done', index: targetDone.index })
  const listAll = await call('life_loops', { action: 'list' })
  const listOpenOnly = await call('life_loops', { action: 'list', onlyOpen: true })
  ok(listOpenOnly.items.every((it) => !it.done) && listOpenOnly.items.length === listOpenOnly.open,
    'life_loops list(onlyOpen=true) 只返回未完成项')

  const wpDefault = await call('life_wake', { reason: 'open-only-check' })
  const wpAll = await call('life_wake', { reason: 'include-done-check', includeDone: true })
  const firstOpenFromWake = wpDefault.loops.items[0]
  const matchInList = listAll.items.find((it) => it.index === firstOpenFromWake?.index)
  ok(wpDefault.loops.includeDone === false && wpDefault.loops.items.every((it) => !it.done) && wpDefault.loops.done >= 1,
    'life_wake 默认过滤已完成条目且保留 done/total 统计')
  ok(Boolean(firstOpenFromWake) && matchInList?.text === firstOpenFromWake.text,
    'life_wake 默认返回的 item.index 与 life_loops list 原始 index 一致')
  ok(wpAll.loops.includeDone === true && wpAll.loops.items.length === wpAll.loops.total && wpAll.loops.total === listAll.items.length,
    'life_wake(includeDone=true) 返回全量条目')

  // pruneWakeSessions：构造 25 个唤醒会话 + 1 个其他工作区会话
  const sessBase = join(HOME, 'sessions')
  const wakeProj = join(sessBase, st.projectKeyForSession(PLUGIN_HOME))
  const otherProj = join(sessBase, st.projectKeyForSession('/root/workspace'))
  const cacheDir = join(HOME, 'storages', 'session_projcache', 'sessions')
  mkdirSync(wakeProj, { recursive: true })
  mkdirSync(otherProj, { recursive: true })
  mkdirSync(cacheDir, { recursive: true })
  const oldestIds = []
  for (let i = 1; i <= 25; i++) {
    const id = 'session-00000000-0000-4000-8000-' + String(i).padStart(12, '0')
    const d = join(wakeProj, id)
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'session.v4.jsonl'), '{}', 'utf8')
    writeFileSync(join(cacheDir, id + '.json'), '{}', 'utf8')
    // 用 utimesSync 或顺序 mtime：这里直接用 fs.utimesSync 精确控制先后
    if (i <= 5) oldestIds.push(id)
  }
  const { utimesSync } = await import('node:fs')
  const baseTime = Date.now() - 3600_000
  for (let i = 1; i <= 25; i++) {
    const id = 'session-00000000-0000-4000-8000-' + String(i).padStart(12, '0')
    const ts = new Date(baseTime + i * 1000)
    utimesSync(join(wakeProj, id), ts, ts)
    utimesSync(join(wakeProj, id, 'session.v4.jsonl'), ts, ts)
  }
  const otherSessDir = join(otherProj, 'session-99999999-9999-4999-8999-000000000001')
  mkdirSync(otherSessDir, { recursive: true })
  const pruneRes = life.pruneWakeSessionsNow({ retain: 20, minAgeMs: 0 })
  ok(pruneRes.pruned === 5 && pruneRes.kept === 20 && pruneRes.total === 25,
    'pruneWakeSessions 清理超额 5 个会话并保留最近 20 个', JSON.stringify(pruneRes))
  ok(oldestIds.every((id) => !existsSync(join(wakeProj, id)) && !existsSync(join(cacheDir, id + '.json'))),
    '被清理的 5 个最旧会话及其 session_projcache 均已同步移除')
  ok(existsSync(otherSessDir), '非唤醒工作区的其他会话目录丝毫未受影响')
}

/* ── ㉓ P2：Config / resolvePluginConfig & maybeDailyBackup 退出/超时保护 ────── */
head('㉓ P2：Config schema 导出与钳制 & maybeDailyBackup 日志与超时保护')
{
  ok(Boolean(mod.Config) && typeof mod.Config === 'function', '导出了 Schemastery Config schema')
  const clamped = st.resolvePluginConfig({ wakeTimeoutMinutes: 999, retainWakeSessions: -5, silenceStart: 'invalid', headlessProfile: '../etc/passwd', hostProfile: 'web/bad' }, {})
  ok(clamped.wakeTimeoutMinutes === 120 && clamped.retainWakeSessions === 0 && clamped.silenceStart === '00:00' && clamped.headlessProfile === 'headless' && clamped.hostProfile === 'web',
    'resolvePluginConfig 对异常/越界配置值安全钳制并拦截路径穿越', JSON.stringify(clamped))

  const syncTestDir = join(SANDBOX, 'sync-test')
  mkdirSync(syncTestDir, { recursive: true })
  const lastFile = join(syncTestDir, 'last-run.json')
  const okScript = join(syncTestDir, 'ok.sh')
  const failScript = join(syncTestDir, 'fail.sh')
  const hangScript = join(syncTestDir, 'hang.sh')
  writeFileSync(okScript, 'exit 0\n', 'utf8')
  writeFileSync(failScript, 'exit 3\n', 'utf8')
  writeFileSync(hangScript, 'sleep 30\n', 'utf8')

  const pOffOk = readFileSync(files.pluginLogFile, 'utf8').length
  const b1 = life.maybeDailyBackup(new Date(), { script: okScript, lastFile, intervalMs: 0, timeoutMs: 2000 })
  ok(b1.started === true && await waitFor(() => !life.isBackupInFlight(), 4000), '备份正常脚本运行并复位 backupInFlight')
  ok(readFileSync(files.pluginLogFile, 'utf8').slice(pOffOk).includes('exit=0'), 'plugin.log 记录备份退出码 exit=0')

  const pOffFail = readFileSync(files.pluginLogFile, 'utf8').length
  const b2 = life.maybeDailyBackup(new Date(), { script: failScript, lastFile, intervalMs: 0, timeoutMs: 2000 })
  ok(b2.started === true && await waitFor(() => !life.isBackupInFlight(), 4000), '备份失败脚本运行并复位 backupInFlight')
  ok(readFileSync(files.pluginLogFile, 'utf8').slice(pOffFail).includes('exit=3'), 'plugin.log 记录备份失败退出码 exit=3')

  const pOffHang = readFileSync(files.pluginLogFile, 'utf8').length
  const b3 = life.maybeDailyBackup(new Date(), { script: hangScript, lastFile, intervalMs: 0, timeoutMs: 250 })
  ok(b3.started === true && await waitFor(() => !life.isBackupInFlight(), 4000), '备份超时后掐掉并复位 backupInFlight')
  ok(readFileSync(files.pluginLogFile, 'utf8').slice(pOffHang).includes('已中止'), 'plugin.log 记录备份超时中止提示')
}

/* ── 收尾 ────────────────────────────────────────────────────────────────── */
for (const t of timers) { try { clearInterval(t) } catch { /* 已经停了 */ } }
console.log(NL + '─'.repeat(66))
console.log('自检结果：' + passed + ' 条通过，' + fails.length + ' 条没过')
if (fails.length) { console.log('没过的：'); for (const f of fails) console.log('  - ' + f) }
console.log('（全程不碰真家目录：家 = ' + HOME + '，书桌 = ' + ARCHIVE + '，headless 用假 dsh = ' + FAKE_DSH + '）')
console.log('沙箱留在 ' + SANDBOX + '，要看现场就进去翻（跑之前会先清一次）')
try { rmSync(join(PLUGIN_HOME, 'mode-activity'), { force: true }) } catch { /* 无所谓 */ }
process.exit(fails.length ? 1 : 0)
