import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import { counterScript, summarizeCounters } from './benchmark-wallpaper.cjs'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

// 执行完整主进程入口、壁纸控制器、Win32 封装和托盘页面。所有外部依赖由测试提供，
// 不加载 Electron、koffi 或用户数据库，也不向真实桌面发送任何消息。
const transpile = file => ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
}).outputText
const compile = name => new Function('exports', 'require', 'process', '__dirname', 'console',
  'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', transpile('../electron/main/' + name + '.ts'))
const trayPage = new Function('exports', 'require', 'window', 'document', 'ResizeObserver', 'console',
  transpile('../src/trayMenu/main.ts'))
const entry = compile('index')
const mode = compile('wallpaperMode')
const geometry = compile('windowGeometry')
const trayMenu = compile('trayMenu')
const trayController = compile('tray')
const pauseNotice = compile('pauseNotice')
const pauseReasons = compile('../common/playbackPause')
const native = compile('winWallpaper')
const desktop = 1, progman = 2, icons = 3, worker = 4
const original = { x: 40, y: 80, width: 960, height: 540 }
const display = { bounds: { x: 0, y: 0, width: 1920, height: 1080 } }
display.workArea = { ...display.bounds, height: 1040 }
const tick = () => new Promise(resolve => setImmediate(resolve))
const noop = () => {}

test('benchmark distinguishes idle GPU samples from unavailable counters', () => {
  assert.deepEqual(summarizeCounters({ decode: [0, 0], power: [] }),
    { decodePct: 0, decodeSamples: 2, powerMeter: null, powerSamples: 0 })
  assert.deepEqual(summarizeCounters({ decode: [], power: [12, 14] }),
    { decodePct: null, decodeSamples: 0, powerMeter: 13, powerSamples: 2 })
})

test('Windows PowerShell groups only valid decoder samples from the benchmark', {
  skip: process.platform !== 'win32',
}, () => {
  // 走基准实际使用的 powershell.exe 解析器，计数来自固定样本，CI 无需桌面或显卡。
  const fixture = `
    function Get-Counter {
      [pscustomobject]@{ CounterSamples = @(
        [pscustomobject]@{ InstanceName='pid_4_engtype_VideoDecode'; Status=0; CookedValue=1.5 }
        [pscustomobject]@{ InstanceName='pid_5_engtype_VideoDecode'; Status=0; CookedValue=2.5 }
        [pscustomobject]@{ InstanceName='pid_40_engtype_VideoDecode'; Status=0; CookedValue=80 }
        [pscustomobject]@{ InstanceName='pid_4_engtype_3D'; Status=0; CookedValue=90 }
        [pscustomobject]@{ InstanceName='_total'; Status=0; CookedValue=0 }
      ) }
      [pscustomobject]@{ CounterSamples = @(
        [pscustomobject]@{ InstanceName='pid_4_engtype_VideoDecode'; Status=0; CookedValue=0 }
        [pscustomobject]@{ InstanceName='_total'; Status=0; CookedValue=1200 }
      ) }
      [pscustomobject]@{ CounterSamples = @(
        [pscustomobject]@{ InstanceName='pid_4_engtype_VideoDecode'; Status=1; CookedValue=22 }
      ) }
    }
  `
  const output = execFileSync('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', fixture + counterScript([4, 5])],
    { windowsHide: true, timeout: 10000, encoding: 'utf8' })
  assert.deepEqual(JSON.parse(output), { decode: [4, 0], power: [1200] })
})

async function start({ startup = false, layer = worker } = {}) {
  const s = {
    layer, parent: desktop, bounds: { ...original }, taskbar: true, visible: false,
    positions: [], shown: [], events: [], detaches: 0, spawns: 0, resets: 0, focuses: 0,
    warnings: [], timers: [], balloons: [], intervals: new Set(), timeouts: new Map(),
    trayBounds: { x: 1800, y: 1044, width: 32, height: 32 }, cursor: { x: 100, y: 100 }, notices: [],
  }
  const rect = (buf, x, y, w, h) => {
    ;[x, y, x + w, y + h].forEach((n, i) => buf.writeInt32LE(n, i * 4))
    return 1
  }
  const calls = {
    FindWindowA: () => progman,
    FindWindowExA: (parent, after, cls) => {
      if (parent === icons && cls === 'SHELLDLL_DefView') return 10
      return !parent && after === icons && cls === 'WorkerW' ? s.layer : 0
    },
    EnumWindows: cb => cb(icons),
    SendMessageTimeoutA: () => { s.spawns++; return 1 },
    GetDesktopWindow: () => desktop,
    GetForegroundWindow: () => { s.probes = (s.probes ?? 0) + 1; return s.foreground ?? 9 },
    GetClassNameW: (_, buf) => buf.write(s.topClass ?? 'TestWindow', 'utf16le') / 2,
    GetWindowLongPtrA: () => 0,
    GetAncestor: () => s.parent,
    SetParent: (_, parent) => {
      const old = s.parent
      if (parent) {
        if (!s.blockAttach) s.parent = parent
        if (s.throwAfterAttach) throw Error('simulated error after SetParent')
      } else {
        s.detaches++
        if (!s.blockDetach) s.parent = desktop
      }
      return old
    },
    GetClientRect: (id, buf) => {
      if (id === s.unreadableClient) return 0
      const r = id === 6 ? s.bounds : id === 9 && s.cover ? s.cover : display.bounds
      return rect(buf, 0, 0, r.width, r.height)
    },
    GetWindowRect: (_, buf) => {
      const r = s.outer ?? s.bounds
      return rect(buf, r.x, r.y, r.width, r.height)
    },
    ClientToScreen: (id, buf) => {
      if (id === s.unreadableOrigin) return 0
      if (id === 9 && s.cover) {
        buf.writeInt32LE(s.cover.x ?? 0)
        buf.writeInt32LE(s.cover.y ?? 0, 4)
      }
      if (id === 6) {
        buf.writeInt32LE(s.bounds.x + (s.offset?.x ?? 0))
        buf.writeInt32LE(s.bounds.y + (s.offset?.y ?? 0), 4)
      }
      if (id === worker && s.offset) {
        buf.writeInt32LE(s.offset.x)
        buf.writeInt32LE(s.offset.y, 4)
      }
      return 1
    },
    SetWindowPos: (_, after, x, y, width, height) => {
      s.positions.push(s.parent)
      if (s.blockFit) return 0
      s.bounds = { x: x | 0, y: y | 0, width, height }
      return 1
    },
    SystemParametersInfoA: () => { s.resets++; return 1 },
    IsWindowVisible: () => +s.visible, IsIconic: () => 0, DwmIsCompositionEnabled: () => 0,
  }
  const koffi = {
    struct: noop, proto: noop,
    load: () => ({ func: signature => {
      const name = signature.split(' ')[1].split('(')[0]
      assert.ok(calls[name], 'unmocked native API ' + name)
      return calls[name]
    } }),
  }

  // 菜单和主窗口必须有各自的几何、焦点和消息记录。
  class MenuWindow extends EventEmitter {
    visible = false
    destroyed = false
    positions = []
    states = []
    focuses = 0
    webContents = Object.assign(new EventEmitter(), {
      send: (event, state) => {
        assert.equal(event, 'trayMenu:state')
        this.states.push(structuredClone(state))
      },
      setWindowOpenHandler: noop,
    })
    loadFile() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds(bounds) { this.positions.push(bounds) }
    getBounds() { return this.positions.at(-1) }
    isDestroyed() { return this.destroyed }
    isVisible() { return this.visible }
    show() { this.visible = true }
    focus() { this.focuses++ }
    hide() { this.visible = false }
    destroy() { this.hide(); this.destroyed = true; this.emit('closed') }
  }
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super()
      if (options.skipTaskbar) {
        s.menu = new MenuWindow()
        return s.menu
      }
    }
    webContents = Object.assign(new EventEmitter(), {
      send: (...args) => s.events.push(args), setWindowOpenHandler: noop,
    })
    loadFile() {}
    async loadURL() {}
    getNativeWindowHandle() { return Buffer.from([6, 0, 0, 0, 0, 0, 0, 0]) }
    getBounds() { return { ...s.bounds } }
    getNormalBounds() { return { ...original } }
    setBounds(bounds) {
      if (s.rejectBounds) throw Error('simulated window resize failure')
      s.bounds = { ...bounds }
    }
    setSize(width, height) { Object.assign(s.bounds, { width, height }) }
    center() {}
    isDestroyed() { return false }
    isMaximized() { return !!s.maximized }
    maximize() { s.maximized = true }
    unmaximize() { s.maximized = false }
    isMinimized() { return false }
    isVisible() { return s.visible }
    setAspectRatio(value) { s.aspect = value }
    setAlwaysOnTop(value) { s.top = value }
    setResizable(value) { s.resizable = value }
    setSkipTaskbar(skip) { s.taskbar = !skip }
    setVisibleOnAllWorkspaces() {}
    show() { s.visible = true; s.shown.push({ ...s.bounds }) }
    showInactive() {
      if (s.rejectShow) throw Error('simulated show failure')
      this.show()
    }
    hide() { s.visible = false }
    focus() { s.focuses++ }
  }
  class Tray extends EventEmitter {
    constructor() { super(); s.tray = this }
    isDestroyed() { return false }
    getBounds() { return s.trayBounds }
    setToolTip(text) { s.tip = text }
    setContextMenu() {}
    displayBalloon(options) { s.balloons.push(options) }
  }
  class Notification extends EventEmitter {
    static isSupported() { return true }
    constructor(options) { super(); this.options = options }
    show() { s.notices.push(this) }
    close() { this.closed = true }
  }

  s.app = Object.assign(new EventEmitter(), {
    isPackaged: true, getAppPath: () => '.', getPath: () => '.', whenReady: async () => {},
    setLoginItemSettings: noop, requestSingleInstanceLock: () => true,
    commandLine: { appendSwitch: noop }, exit: () => assert.fail('mock startup failed'),
  })
  s.screen = Object.assign(new EventEmitter(), {
    getDisplayMatching: () => s.display ?? display, getAllDisplays: () => [display], getPrimaryDisplay: () => display,
    getCursorScreenPoint: () => s.cursor,
  })
  s.settings = { 'common.wallpaperMode': startup, 'common.wallpaperPowerSave': false, 'common.wallpaperBatteryAudio': false }
  s.power = { getSystemIdleState: () => s.locked ? 'locked' : 'active', onBatteryPower: false }
  const modules = {
    'node:fs': { existsSync: () => true }, 'node:path': path, koffi,
    electron: {
      powerMonitor: s.power, app: s.app, screen: s.screen, BrowserWindow, Tray, Notification,
      protocol: { registerSchemesAsPrivileged: noop },
      session: { defaultSession: { webRequest: { onBeforeSendHeaders: noop, onHeadersReceived: noop } } },
      nativeImage: { createFromPath: () => ({ isEmpty: () => false }) },
    },
    './ipcHandlers': { registerIpcHandlers: api => { s.api = api } },
    './portable': { setupUserDataPath: noop, isPortable: () => false },
    './utils/setting': { initSetting: noop, getSetting: () => s.settings,
      onSettingChange: fn => { s.settingChanged = fn }, flushSetting: noop },
    './utils/runtimeLog': { initRuntimeLog: noop, closeRuntimeLog: noop },
    './utils/playlist': { initPlaylists: noop, flushPlaylists: noop },
    './utils/videolist': { getVideoLists: () => [], ensureDefaultVideoList: noop },
    './mediaProtocol': { mediaSchemeDescriptor: noop, installMediaProtocol: noop },
    './protection': { protectionEnabled: () => false, protectedSchemeDescriptor: noop, installProtectedProtocol: noop },
    '@common/constants': { parseAspectRatio: () => 16 / 9, PLAY_LOOP_MODES: ['listLoop', 'singleLoop', 'random'] },
    './updater': { startUpdateWatcher: noop },
    './biliApi': {}, './utils/cache': {}, './winShowState': {},
  }
  const run = fn => {
    const output = {}
    fn(output, id => {
      assert.ok(Object.hasOwn(modules, id), 'unmocked import ' + id)
      return modules[id]
    }, { platform: 'win32', resourcesPath: '.', argv: [], env: {}, on: noop }, '.',
    { log: noop, warn: (...args) => s.warnings.push(args), error: noop },
    cb => { s.intervals.add(cb); return cb }, id => s.intervals.delete(id),
    (cb, ms) => {
      if (ms === 80) s.timers.push(cb)
      else s.timeouts.set(cb, ms)
      return cb
    }, cb => s.timeouts.delete(cb))
    return output
  }
  modules['./winWallpaper'] = run(native)
  modules['./wallpaperMode'] = run(mode)
  modules['./windowGeometry'] = run(geometry)
  modules['@common/playbackPause'] = run(pauseReasons)
  modules['./pauseNotice'] = run(pauseNotice)
  modules['./trayMenu'] = run(trayMenu)
  modules['./tray'] = run(trayController)
  run(entry)
  await tick()
  s.api.getMainWindow().emit('ready-to-show')
  await tick()
  s.shown.length = 0
  s.poll = () => s.intervals.forEach(fn => fn())
  s.fire = ms => {
    for (const [cb, delay] of [...s.timeouts]) {
      if (delay === ms && s.timeouts.delete(cb)) cb()
    }
  }
  s.finish = async () => {
    await tick()
    for (let i = 0; s.timers.length && i < 5; i++) {
      s.timers.shift()()
      await tick()
    }
    assert.equal(s.timers.length, 0, 'unbounded restore attempts')
  }
  s.messages = name => s.events.filter(([event]) => event === name).map(([, value]) => value)
  return s
}

// 在真实页面入口上派发输入。只记录页面发出的动作，特别是 quit，不能交给应用执行。
async function startTrayPage() {
  const s = await start()
  s.api.updateTrayState({ volume: 25, duration: 120 })
  const actions = []
  let receive
  const api = {
    trayMenuGetState: async () => s.api.getTrayMenuState(),
    onTrayMenuState: fn => { receive = fn },
    trayMenuReady: async () => {},
    trayMenuAction: async (action, value) => { actions.push([action, value]) },
  }
  const elements = []
  const createElement = () => {
    const el = Object.assign(new EventTarget(), {
      style: {}, className: '', append: noop, appendChild: noop,
      getBoundingClientRect: () => ({ width: 100, left: 0, height: 271 }),
      setPointerCapture: noop, releasePointerCapture: noop,
    })
    elements.push(el)
    return el
  }
  const root = createElement()
  const document = Object.assign(new EventTarget(), { createElement, getElementById: () => root })
  const window = new EventTarget()
  trayPage({}, id => {
    if (id === '@/api/electron') return api
    assert.equal(id, '@/assets/iconfont/iconfont.css')
    return {}
  }, window, document, class { observe() {} }, { warn: noop })
  await tick()
  const find = cls => {
    const el = elements.find(node => node.className.split(' ').includes(cls))
    assert.ok(el, 'missing tray element .' + cls)
    return el
  }
  const send = (el, type, props = {}) => {
    const event = Object.assign(new Event(type), { button: 0, pointerId: 1, ...props })
    el.dispatchEvent(event)
    if (el !== window) document.dispatchEvent(event)
  }
  const push = patch => {
    s.api.updateTrayState(patch)
    receive(s.api.getTrayMenuState())
  }
  return { actions, find, send, push, window }
}

test('tray page ignores reversed cross-item drags and runs each normal click exactly once', async () => {
  const { actions, find, send, push } = await startTrayPage()
  const manage = find('item'), quit = find('danger')
  for (const [from, to] of [[quit, manage], [manage, quit]]) {
    send(from, 'mousedown')
    send(to, 'mouseup')
  }
  assert.deepEqual(actions, [])
  send(manage, 'mousedown')
  push({ position: 10 })
  send(manage, 'mouseup')
  send(quit, 'mousedown')
  send(quit, 'mouseup')
  send(quit, 'mouseup')
  assert.deepEqual(actions, [['showPlaylist', undefined], ['quit', undefined]])
})

test('tray page clears interrupted presses and rejects drags onto playback and mute buttons', async () => {
  const { actions, find, send, window } = await startTrayPage()
  const quit = find('danger'), play = find('icon-play'), mute = find('icon-sound-on')
  for (const [target, event] of [[find('now'), 'mouseup'], [window, 'blur'], [quit, 'pointercancel']]) {
    send(quit, 'mousedown')
    send(target, event)
    send(quit, 'mouseup')
  }
  send(quit, 'mousedown', { button: 2 })
  send(quit, 'mouseup', { button: 2 })
  for (const button of [play, mute]) {
    send(quit, 'mousedown')
    send(button, 'mouseup')
    send(button, 'mousedown')
    send(button, 'mouseup')
  }
  assert.deepEqual(actions, [['playControl', undefined], ['toggleMute', undefined]])
})

test('tray page keeps the dragged volume across progress updates and syncs again after release', async () => {
  const { actions, find, send, push } = await startTrayPage()
  const track = find('volume-track'), number = find('volume-num')
  send(track, 'pointerdown', { clientX: 80 })
  send(track, 'pointermove', { pointerId: 2, clientX: 15 })
  send(track, 'pointerup', { pointerId: 2, clientX: 15 })
  push({ position: 10 })
  assert.equal(number.textContent, '80')
  assert.equal(find('t-cur').textContent, '00:10')
  send(track, 'pointerup', { clientX: 80 })
  send(track, 'lostpointercapture')
  assert.deepEqual(actions, [['volume', 80]])
  push({ volume: 35 })
  assert.equal(number.textContent, '35')
  send(find('volume'), 'wheel', { deltaY: -1 })
  assert.deepEqual(actions.at(-1), ['volume', 40])
})

test('tray page resumes volume updates if pointer capture ends early', async () => {
  const { actions, find, send, push } = await startTrayPage()
  const track = find('volume-track')
  send(track, 'pointerdown', { clientX: 50 })
  send(track, 'pointermove', { clientX: 65 })
  push({ volume: 30, position: 5 })
  send(track, 'lostpointercapture')
  push({ volume: 45 })
  assert.equal(find('volume-num').textContent, '45')
  assert.deepEqual(actions.at(-1), ['volume', 65])
  const count = actions.length
  send(track, 'pointerup', { clientX: 70 })
  send(track, 'pointermove', { clientX: 80 })
  assert.equal(actions.length, count)
})

test('ordinary tray restore and quit do not ask Explorer to create or reset a layer', async () => {
  const s = await start()
  s.tray.emit('click')
  await s.finish()
  s.app.emit('before-quit')
  assert.deepEqual([s.focuses, s.spawns, s.resets, s.detaches], [1, 0, 0, 0])
})

test('restoring before menu ready cancels the pending popup and late height reports', async () => {
  const s = await start({ startup: true })
  s.tray.emit('right-click')
  s.tray.emit('click')
  s.api.sizeTrayMenu(271)
  s.fire(1000)
  await s.finish()
  assert.deepEqual(s.menu.positions, [])
  assert.equal(s.menu.visible, false)
  assert.deepEqual(s.bounds, original)
  assert.equal(s.messages('tray:unlock').length, 1)
})

test('tray fallback, late resize and duplicate clicks show and focus once per opening', async () => {
  const s = await start()
  const open = () => s.tray.emit('right-click')
  open()
  open()
  const menu = s.menu
  s.fire(120)
  assert.equal(menu.visible, false)
  s.fire(1000)
  assert.deepEqual(menu.getBounds(), { x: 1708, y: 764, width: 208, height: 272 })
  s.api.sizeTrayMenu(300)
  s.api.sizeTrayMenu(301)
  open()
  assert.equal(menu.positions.length, 2)
  assert.equal(menu.getBounds().y, 736)
  assert.equal(menu.focuses, 1)
  s.api.hideTrayMenu()
  s.api.sizeTrayMenu(290)
  assert.equal(menu.visible, false)
  open()
  s.fire(120)
  assert.equal(menu.getBounds().height, 290)
  assert.equal(menu.focuses, 2)
  s.tray.emit('click')
  assert.equal(menu.visible, false)
  assert.deepEqual(s.messages('trayMenu:visibility'), [true, false, true, false])
})

test('tray keeps playback controls open, merges partial updates and restores before opening a panel', async () => {
  const s = await start({ startup: true })
  s.api.updateTrayState({ title: ' <em>track</em> ', mode: 'mv', loopMode: 'random',
    abEnabled: true, abA: 12, abB: 24, sleepActive: true, sleepRemainSec: 3.6 })
  s.tray.emit('right-click')
  s.api.sizeTrayMenu(270)
  s.api.updateTrayState({ paused: false, volume: 0, position: 15, duration: 90, loopMode: 'invalid' })
  assert.deepEqual(s.menu.states.at(-1), {
    title: 'track', mode: 'mv', loopModeIndex: 2, loopModeName: '随机播放', abEnabled: true, abA: 12,
    abB: 24, sleepActive: true, sleepRemainSec: 4, paused: false, volume: 0, muted: false,
    position: 15, duration: 90, isLoggedIn: false, windowHidden: false,
    wallpaperEnabled: true, wallpaperRestoreFailed: false,
  })
  assert.match(s.tip, /壁纸模式\ntrack\n/)
  for (const action of ['prev', 'next', 'playControl', 'toggleMode', 'toggleMute', 'seek', 'volume']) {
    const value = action === 'seek' ? 0.25 : action === 'volume' ? 0 : undefined
    s.api.runTrayMenuAction(action, value)
    assert.deepEqual(s.messages('tray:' + action), [value])
    assert.ok(s.menu.visible)
  }
  s.api.runTrayMenuAction('showPlaylist')
  assert.equal(s.menu.visible, false)
  assert.equal(s.messages('tray:showPlaylist').length, 0)
  await s.finish()
  assert.equal(s.messages('tray:showPlaylist').length, 1)
  assert.deepEqual(s.bounds, original)
})

test('tray follows taskbar edges on offset displays and uses cursor when the icon has no bounds', async () => {
  const s = await start()
  const bounds = { x: -1280, y: -80, width: 1280, height: 800 }
  for (const [area, icon, expected] of [
    [{ x: -1240, width: 1240 }, [-1276, 600], [-1236, 360]],
    [{ width: 1240 }, [-36, 600], [-252, 360]],
    [{ y: -40, height: 760 }, [-500, -76], [-588, -36]],
    [{ height: 760 }, [-500, 684], [-588, 404]],
    [{}, null, [-212, -36]],
  ]) {
    s.display = { bounds, workArea: { ...bounds, ...area } }
    s.cursor = { x: -8, y: -60 }
    s.trayBounds = icon ? { x: icon[0], y: icon[1], width: 32, height: 32 } : { width: 0, height: 0 }
    s.tray.emit('right-click')
    s.api.sizeTrayMenu(272)
    assert.deepEqual(s.menu.getBounds(), { x: expected[0], y: expected[1], width: 208, height: 272 })
    s.api.hideTrayMenu()
  }
})

test('tray blur waits for the cursor to leave, refocus cancels a delayed hide and closing releases timers', async () => {
  const s = await start()
  s.tray.emit('right-click')
  s.api.sizeTrayMenu(271)
  s.cursor = s.menu.getBounds()
  s.menu.emit('blur')
  s.fire(400)
  assert.ok(s.menu.visible)
  s.cursor = { x: 0, y: 0 }
  s.menu.emit('focus')
  s.fire(400)
  assert.ok(s.menu.visible)
  s.menu.emit('blur')
  s.fire(400)
  assert.equal(s.menu.visible, false)
  s.tray.emit('right-click')
  s.api.getMainWindow().emit('closed')
  assert.ok(s.menu.destroyed)
  assert.ok(![...s.timeouts.values()].some(ms => [120, 400, 1000].includes(ms)))
})

test('a background pause updates the tooltip once and notification restore dismisses the tray menu', async () => {
  const s = await start({ startup: true })
  s.tray.emit('right-click')
  s.api.sizeTrayMenu(271)
  s.api.updateTrayState({ paused: true, title: 'test track', pauseReason: 'DEVICE' })
  s.api.updateTrayState({ position: 41, pauseReason: 'DEVICE' })
  assert.equal(s.notices.length, 1)
  const [notice] = s.notices
  assert.ok(notice.options.silent)
  assert.equal(notice.options.body, '检测到音频设备变化')
  assert.ok(s.tip.includes(notice.options.body))
  notice.emit('click')
  assert.equal(s.menu.visible, false)
  await s.finish()
  assert.deepEqual(s.bounds, original)
  assert.equal(s.focuses, 1)
  s.api.updateTrayState({ paused: false, pauseReason: null })
  assert.ok(notice.closed)
  assert.ok(!s.tip.includes(notice.options.body))
})

test('closing to tray and login changes refresh an open menu without losing playback progress', async () => {
  const s = await start()
  s.settings['common.closeToTray'] = true
  s.api.updateTrayState({ position: 38, duration: 80 })
  s.tray.emit('right-click')
  s.api.sizeTrayMenu(271)
  s.api.setLoggedIn(true)
  assert.ok(s.menu.states.at(-1).isLoggedIn)
  let prevented = false
  s.api.getMainWindow().emit('close', { preventDefault: () => { prevented = true } })
  assert.ok(prevented && s.menu.states.at(-1).windowHidden)
  assert.equal(s.menu.states.at(-1).position, 38)
  s.api.runTrayMenuAction('restoreWindow')
  await s.finish()
  assert.ok(!s.menu.visible && s.visible)
  assert.equal(s.api.getTrayMenuState().windowHidden, false)
  assert.equal(s.spawns, 0)
})

test('startup failure reaches a late subscriber once, without detaching or resetting', async () => {
  const s = await start({ startup: true, layer: 0 })
  assert.equal(s.api.isWallpaperEnabled(), false)
  s.api.isWallpaperEnabled()
  assert.equal(s.messages('wallpaper:unavailable').length, 1)
  assert.deepEqual([s.spawns, s.resets, s.detaches], [1, 0, 0])
  assert.deepEqual(s.bounds, original)
})

test('fullscreen survives a rejected attachment, first F returns to the original window', async () => {
  const s = await start()
  s.api.isWallpaperEnabled()
  s.api.toggleFullScreen()
  s.blockAttach = true
  const pending = s.api.toggleWallpaper()
  await s.finish()
  assert.equal(await pending, false)
  assert.equal(s.messages('wallpaper:unavailable').length, 1)
  assert.equal(s.messages('window:fullscreen').at(-1), true)
  assert.ok(s.api.isFullScreen() && s.top && !s.resizable)
  s.api.toggleFullScreen()
  assert.deepEqual(s.bounds, original)
  assert.ok(!s.top && s.resizable)
})

test('a throw after SetParent or a failed first fit rolls back the actual parent', async () => {
  for (const cause of ['throwAfterAttach', 'blockFit']) {
    const s = await start()
    s[cause] = true
    const pending = s.api.toggleWallpaper()
    await s.finish()
    assert.equal(await pending, false)
    assert.deepEqual([s.parent, s.detaches, s.intervals.size], [desktop, 1, 0])
    assert.deepEqual(s.bounds, original)
    assert.ok(s.taskbar && s.visible)
  }
})

for (const layer of [0, 8, worker]) {
  test('restore failure preserves geometry and permits retry when the current layer is ' + layer, async () => {
    const s = await start()
    assert.equal(await s.api.toggleWallpaper(), true)
    s.layer = layer
    s.blockDetach = true
    s.api.runTrayMenuAction('showPlaylist')
    await s.finish()
    assert.equal(s.detaches, 3)
    assert.equal(s.parent, worker)
    assert.equal(s.api.isWallpaperEnabled(), true)
    assert.equal(s.api.getTrayMenuState().wallpaperRestoreFailed, true)
    assert.match(s.tip, /重试/)
    assert.equal(s.balloons.length, 1)
    assert.equal(s.messages('tray:showPlaylist').length, 0)
    assert.ok(!s.messages('wallpaper:state').includes(false))
    assert.deepEqual([s.shown.length, s.focuses, s.resets, s.spawns], [0, 0, 0, 1])
    s.blockDetach = false
    s.api.runTrayMenuAction('showPlaylist')
    await s.finish()
    assert.deepEqual(s.shown, [original])
    assert.equal(s.messages('tray:showPlaylist').length, 1)
    assert.deepEqual([s.parent, s.taskbar, s.api.isWallpaperEnabled()], [desktop, true, false])
    assert.equal(s.api.getTrayMenuState().wallpaperRestoreFailed, false)
  })
}

test('overlapping tray, second instance and menu requests wait for the original geometry', async () => {
  const s = await start({ startup: true })
  assert.deepEqual(s.bounds, display.bounds)
  for (let i = 0; i < 10; i++) s.poll()
  assert.equal(s.spawns, 1)
  s.tray.emit('click')
  await tick()
  assert.equal(s.timers.length, 1)
  s.app.emit('second-instance')
  s.api.runTrayMenuAction('showSleepTimer')
  await tick()
  assert.deepEqual([s.shown.length, s.focuses, s.messages('tray:showSleepTimer').length], [0, 0, 0])
  await s.finish()
  assert.deepEqual(s.shown, [original])
  assert.deepEqual([s.focuses, s.detaches, s.intervals.size], [1, 1, 0])
  assert.equal(s.messages('tray:showSleepTimer').length, 1)
  assert.equal(s.messages('tray:unlock').length, 1)
})

test('a missing layer cannot stretch the top-level window, a delayed replacement reattaches', async () => {
  const s = await start({ startup: true })
  s.parent = desktop
  s.layer = 0
  s.bounds = { ...original }
  s.poll()
  assert.deepEqual(s.positions, [worker])
  assert.equal(s.visible, false)
  s.layer = 12
  s.poll()
  assert.ok(s.visible && s.api.isWallpaperEnabled())
  assert.deepEqual(s.positions, [worker, 12])
  s.tray.emit('click')
  await s.finish()
  assert.deepEqual(s.bounds, original)
  assert.equal(s.parent, desktop)
})

test('missing layer and persistent positioning failures both return to a usable window', async () => {
  for (const cause of ['missing', 'wrong-parent', 'fit']) {
    const s = await start({ startup: true })
    s.api.isWallpaperEnabled()
    s.bounds = { ...original }
    if (cause === 'fit') s.blockFit = true
    else {
      s.layer = 0
      if (cause === 'wrong-parent') s.parent = desktop
    }
    s.screen.emit('display-removed')
    for (let i = 0; i < 6; i++) s.poll()
    await s.finish()
    assert.ok(s.visible && s.taskbar && !s.api.isWallpaperEnabled())
    assert.equal(s.messages('wallpaper:unavailable').length, 1)
    assert.deepEqual(s.bounds, original)
    assert.equal(s.intervals.size, 0)
    assert.equal(s.positions.length, cause === 'fit' ? 4 : 1)
    assert.ok(s.positions.every(id => id === worker))
  }
})

test('a parent that changes during the restore delay is verified again', async () => {
  const s = await start({ startup: true })
  s.tray.emit('click')
  await tick()
  s.parent = 22
  await s.finish()
  assert.equal(s.detaches, 2)
  assert.equal(s.parent, desktop)
  assert.deepEqual(s.shown, [original])
})

test('failed geometry or display retains the restore point even after native detach', async () => {
  for (const failure of ['rejectBounds', 'rejectShow']) {
    const s = await start({ startup: true })
    s[failure] = true
    s.tray.emit('click')
    await s.finish()
    assert.equal(s.api.getTrayMenuState().wallpaperRestoreFailed, true)
    assert.deepEqual(s.shown, [])
    assert.equal(s.parent, desktop)
    s[failure] = false
    s.tray.emit('click')
    await s.finish()
    assert.deepEqual(s.shown, [original])
    assert.equal(s.detaches, 1)
    assert.equal(s.api.isWallpaperEnabled(), false)
  }
})

test('a late change of parent while measuring cannot resize a top-level window', async () => {
  const s = await start({ startup: true })
  let dimensions = { ...original }
  Object.defineProperty(s, 'bounds', {
    get() { s.parent = desktop; return dimensions },
    set(bounds) { dimensions = bounds },
  })
  s.poll()
  assert.deepEqual(s.positions, [worker])
  s.app.emit('before-quit')
})

test('quit releases the guard and never shows a window from a pending restore', async () => {
  for (const pending of [false, true]) {
    const s = await start({ startup: true })
    if (pending) s.tray.emit('click')
    await tick()
    s.app.emit('before-quit')
    await s.finish()
    assert.deepEqual([s.parent, s.intervals.size, s.resets, s.spawns], [desktop, 0, 1, 1])
    assert.deepEqual(s.shown, [])
    assert.equal(s.focuses, 0)
  }
})

test('a maximized window gets its normal bounds back, a fullscreen window can still exit', async () => {
  for (const fullscreen of [false, true]) {
    const s = await start()
    if (fullscreen) s.api.toggleFullScreen()
    else s.maximized = true
    assert.equal(await s.api.toggleWallpaper(), true)
    s.tray.emit('click')
    await s.finish()
    assert.equal(s.api.isFullScreen(), fullscreen)
    if (fullscreen) s.api.toggleFullScreen()
    else assert.ok(s.maximized)
    assert.deepEqual(s.bounds, original)
  }
})

test('opt-in wallpaper power saving follows lock, battery and full coverage of the same display', async () => {
  const s = await start({ startup: true })
  assert.ok(s.api.isWallpaperEnabled())
  const updates = () => s.messages('wallpaper:audioOnly')
  s.poll()
  assert.equal(s.probes, undefined)
  const set = (key, value) => {
    s.settings[key] = value
    s.settingChanged(s.settings, [key])
  }
  s.topClass = 'WorkerW'
  set('common.wallpaperPowerSave', true)
  s.poll()
  assert.equal(updates().at(-1), false)
  s.topClass = 'TestFullscreen'
  s.cover = { ...display.bounds, x: 1920 }
  s.poll()
  s.cover = { ...display.workArea }
  s.poll()
  assert.equal(updates().at(-1), false)
  s.cover = display.bounds
  s.poll()
  assert.equal(updates().at(-1), true)
  const total = updates().length
  s.poll()
  s.foreground = 0
  s.locked = true
  s.poll()
  assert.equal(updates().length, total)
  s.locked = false
  s.power.onBatteryPower = true
  s.poll()
  assert.equal(updates().at(-1), false)
  set('common.wallpaperBatteryAudio', true)
  assert.equal(updates().at(-1), true)
  s.power.onBatteryPower = false
  s.poll()
  assert.equal(updates().at(-1), false)
  s.locked = true
  s.poll()
  assert.equal(updates().at(-1), true)
  const restore = s.api.toggleWallpaper()
  await s.finish()
  await restore
  assert.equal(updates().at(-1), false)
  assert.equal(s.intervals.size, 0)
})

test('fullscreen uses the visible wallpaper client, excluding invisible resize borders on an offset display', async () => {
  const s = await start({ startup: true })
  s.offset = { x: -1920, y: -120 }
  s.outer = { x: -1928, y: -120, width: 1936, height: 1088 }
  s.cover = { ...display.bounds, ...s.offset }
  s.settings['common.wallpaperPowerSave'] = true
  const check = expected => {
    s.poll()
    assert.equal(s.messages('wallpaper:audioOnly').at(-1), expected)
  }
  check(true)
  s.cover.height--
  check(false)
  s.cover.height++
  check(true)
  s.cover.y++
  check(false)
  s.cover.y--
  check(true)
  s.unreadableOrigin = 6
  check(false)
  s.unreadableOrigin = undefined
  check(true)
  s.unreadableClient = 6
  check(false)
})
