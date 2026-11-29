// 喵喵机 P2 HD 打印插件的 Host 侧。
// 把面板发来的请求转成对本地 Python 桥（py/mmj_bridge.py）的调用，
// 并把结果包成 { ok, value } / { ok, error } 的信封回给浏览器面板。
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-paperang-print'
// 面板请求经由 connection.rpc 或（回落）webServer 前缀路由送达，两者都要求 webServer 已注入。
export const inject = ['webServer']

// 插件配置（写在 profile 的插件行 config 里，全部可选）：
//   dataDir    放待打印队列、日志和设置文件的目录，留空用 %LOCALAPPDATA%\\dsh-paperang
//   pythonPath Python 解释器，留空依次尝试数据目录下的 venv、PATH 里的 python
//   address    打印机蓝牙地址，留空自动扫描名字里带 Paperang 的设备
// 这里手写解析、不依赖 schemastery：本地目录安装时插件包在 profile 之外，额外依赖解析不到。
function readSettings(config) {
  const raw = config && typeof config === 'object' ? config : {}
  const text = (value) => (typeof value === 'string' ? value.trim() : '')
  return {
    dataDir: text(raw.dataDir),
    pythonPath: text(raw.pythonPath),
    address: text(raw.address),
  }
}

const RPC_CHANNEL = '/paperang'
// DSH 的精确 Fetch 路由挂在保留前缀 /api 下（endpointFromPath 要求 path 以 `${channel}/` 开头）
const FETCH_PATH = '/api/paperang'
const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url))
const PY_DIR = join(PACKAGE_DIR, 'py')
const IS_WINDOWS = process.platform === 'win32'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function defaultDataDir() {
  const local = process.env.LOCALAPPDATA
  if (local) return join(local, 'dsh-paperang')
  return join(homedir(), '.dsh-paperang')
}

function pythonName(base) {
  return IS_WINDOWS ? join(base, 'Scripts', 'python.exe') : join(base, 'bin', 'python')
}

export function apply(ctx, config) {
  try {
    activate(ctx, config)
  } catch (error) {
    if (ctx.logger && typeof ctx.logger.error === 'function') {
      ctx.logger.error('[paperang] 插件启动失败：' + ((error && error.stack) || String(error)))
    }
    throw error
  }
}

function activate(ctx, config) {
  const settings = readSettings(config)
  const dataDir = String(settings.dataDir || '').trim() || defaultDataDir()
  try {
    mkdirSync(dataDir, { recursive: true })
  } catch {
    /* 交给后续调用报错 */
  }

  const venvDir = join(dataDir, 'venv')
  const venvPython = pythonName(venvDir)
  const bridge = join(PY_DIR, 'mmj_bridge.py')
  const watcher = join(PY_DIR, 'mmj_watch.py')
  const pidFile = join(dataDir, 'watch.pid')
  const watchDir = join(dataDir, '待打印')
  const logger = ctx.logger

  // 面包屑：DSH 没有暴露插件日志文件，这里把启动事件追加到数据目录，方便自查通道与失败原因
  const breadcrumbFile = join(dataDir, 'plugin.log')
  function breadcrumb(text) {
    try {
      // 只留一段：超过 256KB 就停写，避免长期运行把日志撑爆
      if (existsSync(breadcrumbFile) && statSync(breadcrumbFile).size > 256 * 1024) return
      appendFileSync(breadcrumbFile, '[' + new Date().toISOString() + '] ' + text + '\n', 'utf8')
    } catch {
      /* 记不了就算了 */
    }
  }
  breadcrumb('activate 开始（版本 ' + readVersion() + '）')

  function pythonForWatch() {
    const picked = pickPython()
    if (!picked.path) return picked.path
    const dir = dirname(picked.path)
    const candidate = join(dir, IS_WINDOWS ? 'pythonw.exe' : 'python')
    return existsSync(candidate) ? candidate : picked.path
  }

  function pickPython() {
    const explicit = String(settings.pythonPath || '').trim()
    if (explicit && existsSync(explicit)) return { path: explicit, source: 'config' }
    if (existsSync(venvPython)) return { path: venvPython, source: 'venv' }
    return { path: IS_WINDOWS ? 'python.exe' : 'python3', source: 'PATH' }
  }

  const childEnv = {
    ...process.env,
    MMJ_DATA: dataDir,
    MMJ_ADDR: String(settings.address || '').trim(),
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
  }

  function spawnOnce(payload, timeoutMs) {
    return new Promise((resolve) => {
      let child
      let body = ''
      try {
        body = JSON.stringify(payload)
      } catch (error) {
        resolve({ ok: false, error: { code: 'bad-request', message: '参数无法序列化' } })
        return
      }
      try {
        // 走 stdin：base64 图片动辄几百 KB，塞进命令行会 spawn ENAMETOOLONG（Windows 上限 32767 字符）
        child = spawn(pickPython().path, [bridge], {
          cwd: PY_DIR,
          env: childEnv,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      } catch (error) {
        resolve({ ok: false, error: { code: 'spawn-failed', message: String(error && error.message ? error.message : error) } })
        return
      }
      try {
        child.stdin.on('error', () => {
          /* 子进程提前退出时忽略 EPIPE */
        })
        child.stdin.end(body, 'utf8')
      } catch (error) {
        /* ignore */
      }
      let out = ''
      let err = ''
      let settled = false
      const finish = (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      }
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          /* ignore */
        }
        finish({ ok: false, error: { code: 'timeout', message: '打印超时了，检查打印机是否还连着' } })
      }, timeoutMs)
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        out += chunk
      })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => {
        err += chunk
      })
      child.on('error', (error) => {
        finish({ ok: false, error: { code: 'spawn-failed', message: String(error && error.message ? error.message : error) } })
      })
      child.on('close', () => {
        const line = out.trim().split(/\r?\n/).filter(Boolean).pop()
        if (!line) {
          const tail = (err || '打印服务没有返回结果').trim().slice(-600)
          finish({ ok: false, error: { code: 'no-output', message: tail } })
          return
        }
        try {
          const parsed = JSON.parse(line)
          finish(parsed && typeof parsed === 'object' ? parsed : { ok: false, error: { code: 'bad-output', message: '返回格式不对' } })
        } catch {
          finish({ ok: false, error: { code: 'bad-output', message: line.slice(-600) } })
        }
      })
    })
  }

  // ---------------- 常驻打印进程 ----------------
  // 每次新起 python 都要重新 import numpy/Pillow/bleak（1~2 秒），蓝牙也要重连。
  // 这里保留一个 --serve 子进程，串行喂请求，打印之间还能复用同一条蓝牙连接。
  let worker = null
  let workerChain = Promise.resolve()
  let workerIdle = null
  const WORKER_IDLE_MS = 10 * 60 * 1000

  function startWorker() {
    let child
    try {
      child = spawn(pickPython().path, ['-u', bridge, '--serve'], {
        cwd: PY_DIR,
        env: childEnv,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch {
      return null
    }
    const state = { child, buffer: '', pending: null, dead: false }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      state.buffer += chunk
      for (;;) {
        const idx = state.buffer.indexOf('\n')
        if (idx < 0) break
        const line = state.buffer.slice(0, idx).trim()
        state.buffer = state.buffer.slice(idx + 1)
        if (!line) continue
        const pending = state.pending
        if (!pending) continue
        state.pending = null
        clearTimeout(pending.timer)
        pending.resolve(line)
        break
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', () => {
      /* python 的调试输出（如"找到打印机…"）走 stderr，忽略 */
    })
    child.stdin.on('error', () => {
      /* 子进程退出时忽略 EPIPE */
    })
    const drop = () => {
      state.dead = true
      if (worker === state) worker = null
      const pending = state.pending
      state.pending = null
      if (pending) {
        clearTimeout(pending.timer)
        pending.resolve(null)
      }
    }
    child.on('close', drop)
    child.on('error', drop)
    return state
  }

  function stopWorker() {
    if (workerIdle) {
      clearTimeout(workerIdle)
      workerIdle = null
    }
    const current = worker
    worker = null
    if (!current) return
    current.dead = true
    try {
      current.child.stdin.end()
    } catch {
      /* ignore */
    }
    try {
      current.child.kill()
    } catch {
      /* ignore */
    }
  }

  function touchWorker() {
    if (workerIdle) clearTimeout(workerIdle)
    workerIdle = setTimeout(() => stopWorker(), WORKER_IDLE_MS)
    if (typeof workerIdle.unref === 'function') workerIdle.unref()
  }

  function workerCall(payload, timeoutMs) {
    return new Promise((resolve) => {
      if (!worker || worker.dead) worker = startWorker()
      const state = worker
      if (!state) {
        resolve(null)
        return
      }
      const timer = setTimeout(() => {
        if (state.pending && state.pending.timer === timer) {
          state.pending = null
          resolve({ ok: false, error: { code: 'timeout', message: '打印超时了，检查打印机是否还连着' } })
        }
      }, timeoutMs)
      state.pending = {
        timer,
        resolve: (line) => {
          if (!line) {
            resolve(null)
            return
          }
          try {
            const parsed = JSON.parse(line)
            resolve(parsed && typeof parsed === 'object' ? parsed : { ok: false, error: { code: 'bad-output', message: line.slice(-400) } })
          } catch {
            resolve({ ok: false, error: { code: 'bad-output', message: line.slice(-400) } })
          }
        },
      }
      try {
        state.child.stdin.write(JSON.stringify(payload) + '\n', 'utf8')
      } catch {
        state.dead = true
        state.pending = null
        clearTimeout(timer)
        worker = null
        resolve(null)
      }
    })
  }

  function bridgeCall(payload, timeoutMs) {
    const ms = timeoutMs || 180000
    const task = async () => {
      let result = await workerCall(payload, ms)
      if (!result) result = await spawnOnce(payload, ms) // 常驻进程起不来就退回一次性
      touchWorker()
      if (!result || result.ok !== true) {
        const error = new Error((result && result.error && result.error.message) || '打印服务没有返回结果')
        error.code = (result && result.error && result.error.code) || 'failed'
        throw error
      }
      return result.value
    }
    // 同一个蓝牙连接不能被两个请求同时用，串行排队
    const run = workerChain.then(task, task)
    workerChain = run.then(
      () => {},
      () => {},
    )
    return run
  }

  function readPid() {
    try {
      const pid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10)
      return Number.isFinite(pid) && pid > 0 ? pid : null
    } catch {
      return null
    }
  }

  function alive(pid) {
    if (!pid) return false
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  async function watchStart() {
    const running = readPid()
    if (running && alive(running)) return { running: true, pid: running }
    const child = spawn(pythonForWatch(), [watcher], {
      cwd: PY_DIR,
      env: childEnv,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    child.unref()
    for (let i = 0; i < 24; i += 1) {
      await sleep(500)
      const pid = readPid()
      if (pid && alive(pid)) return { running: true, pid }
    }
    return { running: false, pid: null }
  }

  function watchStop() {
    const pid = readPid()
    if (!pid) return { running: false, pid: null }
    try {
      process.kill(pid)
    } catch {
      /* 可能已经退出 */
    }
    return { running: false, pid: null }
  }

  function runCapture(command, args, timeoutMs) {
    return new Promise((resolve) => {
      let out = ''
      let err = ''
      let child
      try {
        child = spawn(command, args, { cwd: PY_DIR, env: childEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      } catch (error) {
        resolve({ code: -1, out: '', err: String(error) })
        return
      }
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          /* ignore */
        }
      }, timeoutMs)
      child.stdout.on('data', (chunk) => {
        out += String(chunk)
      })
      child.stderr.on('data', (chunk) => {
        err += String(chunk)
      })
      child.on('error', (error) => {
        clearTimeout(timer)
        resolve({ code: -1, out, err: String(error) })
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        resolve({ code: typeof code === 'number' ? code : -1, out, err })
      })
    })
  }

  async function setupRuntime() {
    const steps = []
    const basePython = String(settings.pythonPath || '').trim() || (IS_WINDOWS ? 'python.exe' : 'python3')
    if (!existsSync(venvPython)) {
      steps.push('创建虚拟环境 ' + venvDir)
      const venv = await runCapture(basePython, ['-m', 'venv', venvDir], 600000)
      if (venv.code !== 0) {
        throw Object.assign(new Error('创建虚拟环境失败，请确认已安装 Python 3.10 以上：' + (venv.err || venv.out).slice(-800)), {
          code: 'setup-failed',
        })
      }
    }
    steps.push('安装依赖（bleak / Pillow / numpy）')
    const pip = await runCapture(venvPython, ['-m', 'pip', 'install', '--disable-pip-version-check', '-r', join(PY_DIR, 'requirements.txt')], 900000)
    if (pip.code !== 0) {
      throw Object.assign(new Error('安装依赖失败：' + (pip.err || pip.out).slice(-1200)), { code: 'setup-failed' })
    }
    steps.push('完成')
    return { ok: true, steps, dataDir, python: venvPython }
  }

  function resolvePaths() {
    const picked = pickPython()
    return {
      dataDir,
      watchDir,
      python: picked.path,
      pythonSource: picked.source,
      ready: picked.source !== 'PATH' || existsSync(venvPython),
    }
  }

  function openFolder() {
    try {
      const child = spawn('explorer.exe', [watchDir], { detached: true, stdio: 'ignore', windowsHide: true })
      child.unref()
      return { opened: true, dir: watchDir }
    } catch (error) {
      return { opened: false, dir: watchDir, message: String(error) }
    }
  }

  // 运行时状态：便于面板/诊断确认当前是走 connection RPC 还是回落的 webServer 路由
  const runtime = { via: 'none' }

  const handlers = {
    version: async () => ({ version: readVersion(), channel: runtime.via }),
    paths: () => resolvePaths(),
    setup: () => setupRuntime(),
    status: () => bridgeCall({ op: 'status' }, 90000),
    print: (payload) => bridgeCall({ op: 'print', ...payload }, 240000),
    preview: (payload) => bridgeCall({ op: 'preview', ...payload }, 60000),
    grab: () => bridgeCall({ op: 'grab' }, 30000),
    egg: (payload) => bridgeCall({ op: 'egg', ...(payload || {}) }, 240000),
    shortcutInfo: () => bridgeCall({ op: 'shortcutInfo' }, 20000),
    shortcutSet: (payload) => bridgeCall({ op: 'shortcutSet', ...(payload || {}) }, 60000),
    shortcutPrint: (payload) => bridgeCall({ op: 'shortcutPrint', ...(payload || {}) }, 240000),
    test: (payload) => bridgeCall({ op: 'test', ...payload }, 240000),
    settings: () => bridgeCall({ op: 'settings' }, 30000),
    save: (payload) => bridgeCall({ op: 'save', ...payload }, 30000),
    queue: () => bridgeCall({ op: 'queue' }, 30000),
    log: () => bridgeCall({ op: 'log' }, 30000),
    watch: () => bridgeCall({ op: 'watch' }, 30000),
    watchStart,
    watchStop,
    openFolder,
  }

  const invoke = async (endpoint, payload) => {
    const handler = handlers[endpoint]
    if (!handler) {
      return { ok: false, error: { code: 'bad-request', message: '未知操作：' + String(endpoint), details: {} } }
    }
    try {
      const value = await handler(payload && typeof payload === 'object' ? payload : {})
      return { ok: true, value }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: (error && error.code) || 'failed',
          message: String(error && error.message ? error.message : error),
          // connection 的客户端校验要求 error.details 必须是对象，否则整条响应被当成非法
          details: (error && error.details) || {},
        },
      }
    }
  }

  let dispose = null
  let via = 'none'

  // 首选 connection.fetch.register：注册一条「精确路径」的 Fetch 路由。
  // 这条路由由 DSH 宿主统一准入（peer 必须是 owner），插件不需要也不应该自己去判权限，
  // 也不依赖 webServer 字段（connection.rpc.handle 内部会读 owner.webServer，某些装载方式下会缺 inject）。
  try {
    const connection = ctx.get('connection')
    if (connection && connection.fetch && typeof connection.fetch.register === 'function') {
      dispose = connection.fetch.register({
        path: FETCH_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: (request) => fetchRoute(request, invoke, breadcrumb),
      })
      via = 'fetch'
    }
  } catch (error) {
    breadcrumb('connection.fetch.register 失败：' + describe(error))
    logger?.warn?.('[paperang] connection.fetch 不可用，改用 connection RPC：' + describe(error))
  }

  if (!dispose) {
    try {
      const connection = ctx.get('connection')
      if (connection && connection.rpc && typeof connection.rpc.handle === 'function') {
        dispose = connection.rpc.handle(RPC_CHANNEL, invoke)
        via = 'connection'
      }
    } catch (error) {
      breadcrumb('connection.rpc.handle 失败：' + describe(error))
      logger?.warn?.('[paperang] connection RPC 不可用，改用本地 HTTP 路由：' + describe(error))
    }
  }

  if (!dispose) {
    dispose = installWebRoute(ctx, invoke, logger)
    if (dispose) via = 'webServer'
  }

  if (!dispose) {
    logger?.warn?.('[paperang] 没有可用的 Host 通道，打印面板点不动')
    return
  }

  runtime.via = via
  breadcrumb('打印通道已就绪：' + via)
  logger?.info?.('[paperang] 打印通道已就绪（' + via + '）')

  // 预热：先把常驻进程拉起来并 import 好 numpy/Pillow/bleak（约 1~2 秒），
  // 这样用户第一次点打印时不用再等这一下。
  const warm = setTimeout(() => {
    bridgeCall({ op: 'settings' }, 60000).catch(() => {})
  }, 600)
  if (typeof warm.unref === 'function') warm.unref()

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      try {
        clearTimeout(warm)
      } catch {
        /* ignore */
      }
      stopWorker()
      try {
        dispose()
      } catch {
        /* ignore */
      }
    }, 'paperang.rpc()')
  }
}

function describe(error) {
  return String((error && error.message) || error)
}

function readVersion() {
  try {
    return JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8')).version || 'unknown'
  } catch {
    return 'unknown'
  }
}

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', '::'])

function normalizeHost(value) {
  return String(value || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
}

function stripPort(raw) {
  const text = String(raw || '').trim()
  if (text.startsWith('[')) {
    const end = text.indexOf(']')
    return end === -1 ? text : text.slice(1, end)
  }
  const colon = text.indexOf(':')
  return colon === -1 ? text : text.slice(0, colon)
}

function isLoopbackName(host) {
  const value = normalizeHost(host)
  if (LOOPBACK_NAMES.has(value)) return true
  return /^127\./.test(value)
}

function isTrustedLocalRequest(request, webServer) {
  const headers = request.headers || {}
  const rawHost = String(headers.host || '')
  if (!rawHost) return false
  const hostname = stripPort(rawHost)
  if (!isLoopbackName(hostname)) {
    let bindHost
    try {
      bindHost = webServer.host
    } catch {
      bindHost = undefined
    }
    if (typeof bindHost !== 'string' || normalizeHost(bindHost) !== normalizeHost(hostname)) return false
  }
  if (String(headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') return false
  const origin = String(headers.origin || '')
  if (origin) {
    try {
      if (normalizeHost(new URL(origin).host) !== normalizeHost(rawHost)) return false
    } catch {
      return false
    }
  }
  return true
}

async function readJsonBody(request, limitBytes = 32 * 1024 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of request) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    total += buffer.length
    if (total > limitBytes) return null
    chunks.push(buffer)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return null
  }
}

/**
 * 取 DSH 宿主的准入检查结果：{ available, rejection }。
 * rejection 为数字表示应回的拒绝状态码（403 跨源 / 401 未认证），undefined 表示放行；
 * available 为 false 表示这个宿主没有该 API，调用方需自己兜底围栏。
 * connection.requestRejection 内部做 Host/Origin 围栏 + 已认证 peer 校验，
 * 是 DSH 认可的“谁可以调用这条本地 HTTP 路由”的唯一判断入口。
 */
function admitRejection(connection, request) {
  if (!connection || typeof connection.requestRejection !== 'function') return { available: false }
  try {
    const rejection = connection.requestRejection(request)
    return { available: true, rejection: typeof rejection === 'number' ? rejection : undefined }
  } catch (error) {
    return { available: false }
  }
}

function installWebRoute(ctx, invoke, logger) {
  let webServer = null
  try {
    webServer = ctx.get('webServer')
  } catch (error) {
    logger?.warn?.('[paperang] webServer 服务取不到：' + describe(error))
    return null
  }
  if (!webServer || typeof webServer.register !== 'function') return null

  let connection = null
  try {
    connection = ctx.get('connection')
  } catch {
    connection = null
  }
  if (!connection || typeof connection.requestRejection !== 'function') {
    logger?.warn?.('[paperang] 宿主没有 connection.requestRejection，本地路由只能退回自带的同源/回环校验')
  }

  const route = {
    kind: 'prefix',
    path: RPC_CHANNEL,
    async handler(request, response) {
      try {
        if (request.method !== 'POST') {
          response.writeHead(405, { 'content-type': 'text/plain' })
          response.end('method not allowed')
          return
        }
        // 先走宿主准入：未通过就按它给的状态码拒绝（403 跨源 / 401 未认证）
        const admission = admitRejection(connection, request)
        if (admission.available) {
          if (admission.rejection !== undefined) {
            response.writeHead(admission.rejection, { 'content-type': 'text/plain' })
            response.end(admission.rejection === 401 ? 'unauthorized' : 'forbidden')
            return
          }
        } else if (!isTrustedLocalRequest(request, webServer)) {
          // 宿主没有这套 API（老版本）才退回自己的同源/回环围栏
          response.writeHead(403, { 'content-type': 'text/plain' })
          response.end('forbidden')
          return
        }
        if (String(request.headers && request.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
          response.writeHead(415, { 'content-type': 'text/plain' })
          response.end('content type must be application/json')
          return
        }
        const body = await readJsonBody(request)
        if (!body || typeof body !== 'object' || body.type !== 'client-request' || typeof body.method !== 'string') {
          response.writeHead(400, { 'content-type': 'text/plain' })
          response.end('invalid envelope')
          return
        }
        const prefix = RPC_CHANNEL + '/'
        const pathname = String(request.url || '').split('?', 1)[0]
        if (!pathname.startsWith(prefix)) {
          response.writeHead(404, { 'content-type': 'text/plain' })
          response.end('not found')
          return
        }
        const result = await invoke(pathname.slice(prefix.length), body.payload)
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result }))
      } catch (error) {
        logger?.warn?.('[paperang] 本地 HTTP 路由出错：' + describe(error))
        if (!response.headersSent) response.writeHead(500, { 'content-type': 'text/plain' })
        response.end('internal error')
      }
    },
  }

  try {
    return webServer.register(route)
  } catch (error) {
    logger?.warn?.('[paperang] 本地 HTTP 路由注册失败：' + describe(error))
    return null
  }
}

const MAX_BODY_BYTES = 32 * 1024 * 1024

function textResponse(status, text) {
  return new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } })
}

/**
 * DSH 精确 Fetch 路由的入口：把 {type:'client-request', rpcId, method, payload}
 * 信封交给 invoke，再包成 {type:'server-response', rpcId, result}。
 * 准入（Host/Origin 围栏 + 必须是 owner peer）已由 DSH 宿主在路由分发前完成，
 * 这里不再也不应该自作主张判权限。
 */
async function fetchRoute(request, invoke, breadcrumb) {
  try {
    if (request.method !== 'POST') return textResponse(405, 'method not allowed')
    const raw = await request.text()
    if (raw.length > MAX_BODY_BYTES) return textResponse(413, 'payload too large')
    let body = null
    try {
      body = JSON.parse(raw)
    } catch {
      return textResponse(400, 'invalid json')
    }
    if (!body || typeof body !== 'object' || body.type !== 'client-request' || typeof body.method !== 'string') {
      return textResponse(400, 'invalid envelope')
    }
    const result = await invoke(body.method, body.payload)
    if (typeof breadcrumb === 'function') {
      breadcrumb('请求 ' + body.method + ' → ' + (result.ok ? 'ok' : 'error:' + ((result.error && result.error.code) || 'unknown')))
    }
    return new Response(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    })
  } catch (error) {
    if (typeof breadcrumb === 'function') breadcrumb('请求处理异常：' + describe(error))
    return textResponse(500, 'internal error')
  }
}
