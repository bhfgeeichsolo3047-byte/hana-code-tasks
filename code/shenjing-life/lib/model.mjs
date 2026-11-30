/**
 * lib/model.mjs —— 唤醒轮次的模型动态解析与 headless overlay 生成
 * ============================================================================
 * 目的：唤醒子进程（dsh --profile headless）不再回退使用 dsh-base 硬编码的默认模型，
 * 而是每轮动态读取客户端当前的默认固定模型（agentDefaultModel），并通过 --patch
 * 传入临时生成的 headless-overlay.yml，使唤醒会话跟随客户端设置。
 *
 * 这里保持纯逻辑与最小文件读/写，方便在 selfcheck 中独立测试。
 * ============================================================================
 */
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** dsh-base 自带，不需要额外插件的 provider */
export const BASE_PROVIDERS = ['deepseek-official', 'deepseek-account']

/** 常见 provider 到所需插件包名的映射（仅用于诊断提示，不拦截或篡改模型选择） */
export const KNOWN_PROVIDER_PACKAGES = {
  xdpool: 'dsh-xdpool',
  'xdpool-global': 'dsh-xdpool',
  antigravity: 'dsh-agy-link',
  'auto-vision': 'dsh-omni-workstation',
}

/** 根据 provider 前缀或精确映射查找可能需要的插件包 */
export function packageForProvider(provider) {
  const id = String(provider ?? '').trim()
  if (!id) return ''
  if (Object.prototype.hasOwnProperty.call(KNOWN_PROVIDER_PACKAGES, id)) {
    return KNOWN_PROVIDER_PACKAGES[id]
  }
  if (id.startsWith('modlens-')) return '@liustack/modlens'
  if (id.startsWith('omni-workstation-')) return 'dsh-omni-workstation'
  return ''
}

/** 按 YAML 单引号规则编码标量值，先拍平换行避免破坏结构 */
export function yamlQuote(value) {
  const clean = String(value ?? '').replace(/[\r\n]+/g, ' ').trim()
  return "'" + clean.replace(/'/g, "''") + "'"
}

/** 剥离 YAML 单/双引号与无引号行尾注释 */
function unquoteYamlScalar(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  if (s.startsWith("'")) {
    const end = s.indexOf("'", 1)
    if (end >= 1) {
      // 支持 YAML 单引号中的 '' 转义
      let out = ''
      for (let i = 1; i < s.length; i++) {
        if (s[i] === "'") {
          if (s[i + 1] === "'") { out += "'"; i++ }
          else break
        } else {
          out += s[i]
        }
      }
      return out.trim()
    }
  }
  if (s.startsWith('"')) {
    let out = ''
    let escaped = false
    for (let i = 1; i < s.length; i++) {
      const ch = s[i]
      if (escaped) { out += ch; escaped = false; continue }
      if (ch === '\\') { escaped = true; continue }
      if (ch === '"') break
      out += ch
    }
    return out.trim()
  }
  return s.replace(/\s+#.*$/, '').trim()
}

/**
 * 从 cordis.patch.yml 文本中防御性解析 `- id: agent-default-model` 的配置。
 * 只作无服务上下文时的兜底，不引入外部 YAML 依赖。
 */
export function parseAgentDefaultModelFromPatch(yamlText) {
  const lines = String(yamlText ?? '').replace(/\r\n?/g, '\n').split('\n')
  let inEntry = false
  let itemIndent = -1
  let inConfig = false
  let configIndent = -1
  let disabled = false
  let provider = ''
  let model = ''
  let reasoningEffort = ''
  let mode = 'unknown'

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = rawLine.length - rawLine.trimStart().length

    if (!inEntry) {
      const m = /^-\s*id:\s*(.+)$/.exec(trimmed)
      if (m && unquoteYamlScalar(m[1]) === 'agent-default-model') {
        inEntry = true
        itemIndent = indent
      }
      continue
    }

    // 碰到同级或更外层新条目，结束读取
    if (indent <= itemIndent && (trimmed.startsWith('-') || !trimmed.startsWith('#'))) {
      break
    }

    if (/^disabled:\s*(.+)$/.test(trimmed) && (!inConfig || indent <= configIndent)) {
      const v = unquoteYamlScalar(trimmed.replace(/^disabled:\s*/, ''))
      if (v === 'true') disabled = true
      inConfig = false
      continue
    }

    if (/^config:\s*(?:#.*)?$/.test(trimmed)) {
      inConfig = true
      configIndent = indent
      continue
    }

    if (inConfig && indent <= configIndent) {
      inConfig = false
    }

    if (!inConfig) continue

    const kv = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(trimmed)
    if (!kv) continue
    const [, key, rawVal] = kv
    const val = unquoteYamlScalar(rawVal)
    if (key === 'provider') provider = val
    else if (key === 'model') model = val
    else if (key === 'reasoningEffort') reasoningEffort = val
    else if (key === 'rememberLastSelection') {
      if (val === 'false') mode = 'fixed'
      else if (val === 'true') mode = 'remember-last'
    }
  }

  if (disabled || !provider || !model) return null
  return {
    provider,
    model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    mode,
    source: 'profile-patch',
  }
}

/**
 * 动态读取客户端当前的默认固定模型。
 * 优先读运行中宿主的 `agentDefaultModel` 服务；读不到且允许兜底时再读宿主 profile 的 cordis.patch.yml。
 */
export function readClientDefaultModel(ctx, opts = {}) {
  try {
    const svc = ctx?.get?.('agentDefaultModel')
    if (typeof svc?.currentSelection === 'function') {
      const sel = svc.currentSelection()
      const provider = String(sel?.provider ?? sel?.providerId ?? '').trim()
      const model = String(sel?.model ?? sel?.modelId ?? '').trim()
      const reasoningEffort = String(sel?.reasoningEffort ?? '').trim()
      let mode = 'unknown'
      if (typeof svc.remembersLastSelection === 'function') {
        mode = svc.remembersLastSelection() === false ? 'fixed' : 'remember-last'
      }
      if (provider && model) {
        return {
          provider,
          model,
          ...(reasoningEffort ? { reasoningEffort } : {}),
          mode,
          source: 'agentDefaultModel',
        }
      }
    }
  } catch { /* 读服务失败再看是否允许 patch 兜底 */ }

  if (opts?.allowPatchFallback === false) return null
  const hostProfile = String(opts?.hostProfile || 'web').trim() || 'web'
  const patchFile = opts?.patchFile
    ? String(opts.patchFile)
    : (opts?.dshHome ? join(String(opts.dshHome), 'profiles', hostProfile, 'cordis.patch.yml') : '')
  if (!patchFile) return null
  try {
    const text = readFileSync(patchFile, 'utf8')
    return parseAgentDefaultModelFromPatch(text)
  } catch {
    return null
  }
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 仅做提醒用途的适配器检查：判断 headless profile 是否装了对应 provider 插件。
 * 不拦截执行、也不私自切换模型。
 */
export function checkHeadlessProvider(provider, { dshHome = '', profile = 'headless' } = {}) {
  const id = String(provider ?? '').trim()
  if (!id) return null
  if (BASE_PROVIDERS.includes(id)) {
    return { status: 'supported', via: '@deepseek-ai/dsh-base' }
  }
  const needPkg = packageForProvider(id)
  if (!needPkg) return { status: 'unknown' }
  if (!dshHome) return { status: 'unknown' }

  const profileDir = join(String(dshHome), 'profiles', String(profile || 'headless'))
  if (!existsSync(profileDir)) return { status: 'unknown' }

  let inPkgDeps = false
  let inPkgBundles = false
  try {
    const pkg = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    inPkgDeps = Boolean(pkg?.dependencies && Object.prototype.hasOwnProperty.call(pkg.dependencies, needPkg))
    inPkgBundles = Array.isArray(pkg?.dsh?.profile?.bundles) && pkg.dsh.profile.bundles.includes(needPkg)
  } catch { /* 没有或读不成 package.json */ }

  let inPatch = false
  try {
    const patchText = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8')
    const re = new RegExp('^\\s*(?:-\\s*)?name:\\s*[\'"]?' + escapeRegExp(needPkg) + '[\'"]?\\s*(?:#.*)?$', 'm')
    for (const line of patchText.replace(/\r\n?/g, '\n').split('\n')) {
      const t = line.trim()
      if (!t || t.startsWith('#')) continue
      if (re.test(line)) { inPatch = true; break }
    }
  } catch { /* 没有或读不成 cordis.patch.yml */ }

  const nmRoot = join(profileDir, 'node_modules')
  const inNodeModules = existsSync(join(nmRoot, ...needPkg.split('/')))
  const hasDeclaration = inPkgDeps || inPkgBundles || inPatch
  const hasFiles = inNodeModules || !existsSync(nmRoot)

  if (hasDeclaration && hasFiles) {
    return { status: 'supported', via: needPkg }
  }
  return {
    status: 'likely-missing',
    needPackage: needPkg,
    hint: `profile "${profile}" 未检测到 ${needPkg}，唤醒时可能报 NO_ADAPTER；可将 ${needPkg} 装入该 profile 或切换客户端默认固定模型`,
  }
}

/** 生成传给 `dsh --profile <profile> --patch <overlay>` 的 YAML 文本 */
export function renderHeadlessOverlay(selection) {
  const lines = [
    '# Auto-generated by dsh-shenjing-life before wake round; do not hand-edit.',
    '- id: credentials',
    '  disabled: false',
    '',
    '- id: authorization',
    '  disabled: false',
    '',
    '- id: deepseek-account',
    '  disabled: false',
  ]

  const provider = String(selection?.provider ?? '').trim()
  const model = String(selection?.model ?? '').trim()
  const reasoningEffort = String(selection?.reasoningEffort ?? '').trim()
  if (provider && model) {
    lines.push(
      '',
      '- id: agent-default-model',
      '  config:',
      '    provider: ' + yamlQuote(provider),
      '    model: ' + yamlQuote(model),
      ...(reasoningEffort ? ['    reasoningEffort: ' + yamlQuote(reasoningEffort)] : []),
      '    rememberLastSelection: false',
    )
  }
  return lines.join('\n') + '\n'
}

/** 原子写入 headless-overlay.yml */
export function writeHeadlessOverlay(file, selection) {
  const content = renderHeadlessOverlay(selection)
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  try {
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, file)
    return { ok: true, file, content }
  } catch (e) {
    try { unlinkSync(tmp) } catch { /* 忽略清理失败 */ }
    try {
      writeFileSync(file, content, 'utf8')
      return { ok: true, file, content }
    } catch (e2) {
      return { ok: false, error: String(e2?.message ?? e?.message ?? e2 ?? e) }
    }
  }
}

/** 便于日志记录的模型摘要 */
export function formatModelTag(selection) {
  const provider = String(selection?.provider ?? '').trim()
  const model = String(selection?.model ?? '').trim()
  if (!provider || !model) return '(profile默认)'
  const effort = String(selection?.reasoningEffort ?? '').trim()
  return `${provider}/${model}${effort ? '(' + effort + ')' : ''}`
}

/** 从本轮新增输出片段中提取已知的启动/模型路由失败原因 */
export function diagnoseWakeFailure(logSlice) {
  const text = String(logSlice ?? '').slice(-65536)
  if (!text) return ''
  const patterns = [
    /NO_ADAPTER[^\r\n]*/,
    /MISSING_CREDENTIAL[^\r\n]*/,
    /ACCOUNT_SIGN_IN_REQUIRED[^\r\n]*/,
    /SyntaxError[^\r\n]*/,
  ]
  for (const re of patterns) {
    const m = re.exec(text)
    if (m && m[0]) return m[0].trim().slice(0, 160)
  }
  return ''
}
