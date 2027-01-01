/**
 * 主进程入口
 *
 * 启动顺序（很重要，顺序错了会出现配置/缓存写到两个不同目录）：
 *   1. setupUserDataPath()  —— 最早期判断便携模式，改写 userData
 *   2. app.whenReady()
 *   3. initSetting()        —— 读盘 + 迁移 + 合并默认值
 *   4. registerIpcHandlers()
 *   5. createMainWindow() / tray.start()
 */

import {
  app,
  BrowserWindow,
  dialog,
  session,
  screen,
  nativeImage,
  powerMonitor,
  protocol,
} from 'electron'
import type { CustomScheme } from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import { registerIpcHandlers } from './ipcHandlers'
import { setupUserDataPath, isPortable } from './portable'
import { startUpdateWatcher } from './updater'
import { createTrayController } from './tray'
import {
  initSetting,
  flushSetting,
  getSetting,
  onSettingChange,
} from './utils/setting'
import * as biliApi from './biliApi'
import * as cacheManager from './utils/cache'
import { closeRuntimeLog, initRuntimeLog } from './utils/runtimeLog'
import { initPlaylists, flushPlaylists } from './utils/playlist'
import { ensureDefaultVideoList, getVideoLists } from './utils/videolist'
import { installMediaProtocol, mediaSchemeDescriptor } from './mediaProtocol'
import {
  installProtectedProtocol,
  protectionEnabled,
  protectedRendererUrl,
  protectedSchemeDescriptor,
} from './protection'
import type { IpcEvent, IpcEventPayload } from '@common/types/ipc'

import { isWallpaperCovered } from './winWallpaper'
import { WallpaperMode } from './wallpaperMode'
import { createWindowGeometry, currentAspect } from './windowGeometry'

const isDev = !app.isPackaged

/**
 * 应用「开机自动启动」这个开关
 *
 * ## 为什么用 `app.setLoginItemSettings()` 而不是自己写注册表
 *
 * Electron 内建了这个能力，跨平台都支持（Windows 写注册表 `Run` 键 /
 * 启动文件夹；macOS 用 `LaunchAgents`）——
 * **不需要额外的原生依赖**（对比：托盘/壁纸那些都得自己调 Win32）。
 *
 * ## ⚠️ 每次启动都重写一遍（这是刻意的）
 *
 * `setLoginItemSettings` 会把**当前 exe 的完整路径**写进系统启动项。
 * 而本项目有**便携版**（绿色版），用户可能把它挪到别的文件夹 ——
 * 那之后启动项里还是旧路径，开机时会**静默失败**（Windows 找不到那个 exe 就跳过，
 * 不会有任何提示）。
 *
 * 所以在启动时按设置重写一次：路径变了就自动纠正。
 * 代价是一次注册表写入（可忽略）。
 *
 * ## 为什么用 `execPath` 而不是 `app.getPath('exe')`
 *
 * 两者一样，但 `process.execPath` 在开发模式下指向 `electron.exe` ——
 * 那种情况我们**不注册**（见下面的 `isDev` 判断），否则会把开发环境注册成开机启动，
 * 每次开机弹一个 Electron 空窗口。
 */
const applyAutoLaunch = (): void => {
  const enabled = Boolean(getSetting()['common.autoLaunch'])
  /**
   * 开发模式（`app.isPackaged === false`）一律**关掉**开机启动
   *
   * 原因：开发时 `execPath` 是 `node_modules/electron/dist/electron.exe`，
   * 注册它没有意义（开机弹个空壳），而且会**污染用户的启动项**。
   * 这里主动写一个 `false` 把它清掉 —— 免得之前调试时留下的残留一直在。
   */
  const shouldEnable = enabled && !isDev
  try {
    app.setLoginItemSettings({
      openAtLogin: shouldEnable,
      /** 便携版 / 安装版都用真实 exe 路径（见上面那段说明） */
      path: process.execPath,
      /**
       * 开机启动**不带额外参数**：走的是「正常窗口」这条路。
       *
       * ⚠️ 不传 `--wallpaper-mode` —— 那是「这次启动直接进壁纸」的意思，
       * 而壁纸模式要不要进是 `common.wallpaperMode` 自己决定的（见 createMainWindow）。
       * 在这里再传一个参数会让两个开关打架。
       */
      args: [],
    })
    if (enabled && isDev) {
      console.log('[launch] 开发模式下不注册开机启动（已确保是关闭状态）')
    }
  } catch (err) {
    /**
     * 注册失败**不能影响启动** —— 只是开机不自启而已，
     * 记一行日志让用户知道（而不是静默吞掉、让他以为设置没用）。
     */
    console.warn('[launch] 设置开机启动失败（忽略）：', err)
  }
}

let mainWindow: BrowserWindow | null = null
let loginWindow: BrowserWindow | null = null
let wallpaper: WallpaperMode | null = null
let wallpaperListenerReady = false
let pendingWallpaperWarning: string | undefined
/** 是否正在退出应用（区分「点关闭按钮」与「真的要退出」） */
let isQuitting = false
const tray = createTrayController({
  getMainWindow: () => mainWindow,
  getWallpaper: () => wallpaper,
  sendToMain,
  createLoginWindow,
  toggleWallpaper,
  restoreWindow,
})
let geometry: ReturnType<typeof createWindowGeometry> | null = null
let isMaximized = false

/**
 * 初始窗口尺寸按哪个比例算
 *
 * 只用于**创建窗口时算初始高度**，不构成约束：
 * 用户选了 `'free'`（不限制）时窗口没有比例约束，但初始尺寸总得是个合理值，
 * 所以这里退回 16:9。真正的约束由 `currentAspect()` 决定。
 */
const INITIAL_SIZE_FALLBACK_ASPECT = 16 / 9

app.commandLine.appendSwitch('force-device-scale-factor', '1')

/**
 * 资源路径解析（窗口图标 / 托盘图标）
 *
 * 同一个文件在三种环境里位置不同，所以要按顺序找，不能只拼一个路径：
 *  1. 打包后：`extraResources` 把 public/ 里的图标放到了 resources/icons（**不在 asar 里**，
 *     真实文件路径，nativeImage 读起来最稳）；
 *  2. 开发期：项目根目录的 public/；
 *  3. 兜底：renderer 产物里的同名文件（Vite 会把 public/ 整个拷到 out/renderer/）。
 *
 * 等等：以前这里打包后直接拼的是 `app.getAppPath()/bili.ico`（也就是 resources/app.asar/bili.ico），
 * 那个路径根本不存在 —— 表现就是「portable 版托盘没图标、窗口图标也是空的」。
 */
const resolveAsset = (file: string): string => {
  const candidates = [
    path.join(process.resourcesPath, 'icons', file),
    path.join(app.getAppPath(), 'public', file),
    path.join(__dirname, '..', 'renderer', file),
  ]
  return candidates.find((p) => fs.existsSync(p)) ?? candidates[0]
}

/** 读图标：找不到 / 解不出来都要留一条日志，别静默变成空白图标 */
const loadIcon = (file: string): Electron.NativeImage => {
  const iconPath = resolveAsset(file)
  const icon = nativeImage.createFromPath(iconPath)
  if (icon.isEmpty()) console.warn('[icon] 图标加载失败（会是空白图标）:', iconPath)
  return icon
}

function createMainWindow(): void {
  /**
   * 初始尺寸：尽量用「屏幕宽的 0.8」，但要**等比夹紧到屏幕内**
   *
   * **高必须显式给**（实测过）：只给 `width` 时 Electron 用默认高度 600，
   * 而 `setAspectRatio` 会**按高度反推宽度**，你指定的宽度会被覆盖掉
   * （实测给 1138 结果变成 1069）。所以这里自己算高。
   *
   * 但只按宽度算高会**超出屏幕**（实测）：
   *   - `4:3`  → 1138×854，已经比 771 的可用高还高；
   *   - `9:16` → 1138×2023，是屏幕高的 2.6 倍。
   * 窗口一旦高过屏幕，用户看不到底部的控制栏，而且拖动/还原的位置会很怪。
   * 所以两条边都按可用区域的 0.8 封顶，超了就**等比缩回来**（比例不能动，
   * 否则 `setAspectRatio` 会跟初始尺寸打架）。
   *
   * 用 `workArea` 而不是 `bounds`：任务栏要扣掉。
   */
  const workArea = screen.getPrimaryDisplay().workArea
  const maxWidth = Math.round(workArea.width * 0.8)
  const maxHeight = Math.round(workArea.height * 0.8)
  // 解析不出比例（用户选了「不限制」或填了非法值）时，退回 16:9 只为算一个合理初始尺寸
  const initialAspect = currentAspect() || INITIAL_SIZE_FALLBACK_ASPECT

  let initialWidth = maxWidth
  let initialHeight = Math.round(maxWidth / initialAspect)
  if (initialHeight > maxHeight) {
    initialHeight = maxHeight
    initialWidth = Math.round(maxHeight * initialAspect)
  }

  mainWindow = new BrowserWindow({
    width: initialWidth,
    height: initialHeight,
    minWidth: 800,
    minHeight: 450,
    title: '某站音乐视频',
    frame: false,
    center: true,
    /**
     * **不透明窗口**（刻意不用 `transparent: true`）
     *
     * 踩过：透明窗口在**没有 GPU 加速**的环境（虚拟机、远程桌面、显卡驱动异常、
     * `--disable-gpu`）下，Chromium 会退回 GDI「分层窗口」来实现透明，于是窗口被设上
     * `WS_EX_LAYERED`。而分层窗口一旦 `SetParent` 到桌面壁纸层（WorkerW），
     * 桌面层的合成路径画不出它 —— 现象是**声音还在、画面没了**（实测可复现：
     * 同一台物理机加 `--disable-gpu` 立刻复现，`exstyle` 从 0x0 变成 0x80000）。
     *
     * 不透明窗口不需要分层，`exstyle` 干净（实测 `0x100`，无 `WS_EX_LAYERED`），
     * 从根上绕开这个问题。
     *
     * 界面上的毛玻璃（`--glass-bg` + `backdrop-filter`）**不受影响** ——
     * 那些元素模糊的是页面内部的视频画面，不需要窗口本身透明。
     */
    transparent: false,
    backgroundColor: '#000000',
    icon: loadIcon('bili.ico'),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      // contextIsolation 必须保持开启：preload 通过 contextBridge 暴露类型化 api，
      // 页面本身拿不到 ipcRenderer，这是安全边界，不做简化
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      /**
       * 关掉后台节流
       *
       * 「关闭到托盘」之后窗口是隐藏的，Chromium 默认会把隐藏窗口的定时器压到约 1 次/分钟：
       * 片尾看门狗、缓冲刷新、任务栏进度都会跟着失灵。音乐播放器缩到托盘还要继续正常播，
       * 所以这里关掉节流。
       */
      backgroundThrottling: false,
      // 允许在同一个媒体元素上单独停用视频轨，音频、媒体键和播放时钟不换源。
      enableBlinkFeatures: 'AudioVideoTracks',
    },
    show: false,
  })

  if (isDev && process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else if (protectionEnabled()) {
    // 打包后渲染层产物是加密的，走自定义协议边解密边喂给页面
    void mainWindow.loadURL(protectedRendererUrl('index.html'))
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  }
  geometry = createWindowGeometry(mainWindow, () => wallpaper, full => sendToMain('window:fullscreen', full))
  geometry.applyAspectRatio()

  /**
   * 导航护栏：只允许留在我们自己的页面上。
   *
   * preload 会附加到主窗口的每一次导航上，一旦被导航到站外（比如以后谁加了个外链跳转），
   * 那个源就能直接拿到整套 `electronAPI`（改配置、退登录、关窗口、开外链），
   * 而渲染层现在没有任何站外跳转需求 —— 打开外链一律走 `app:openExternal`。
   */
  const appOrigin =
    isDev && process.env.ELECTRON_RENDERER_URL
      ? process.env.ELECTRON_RENDERER_URL
      : protectionEnabled()
        ? protectedRendererUrl('')
        : 'file://'
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(appOrigin)) {
      event.preventDefault()
      console.warn('[win] 已拦截站外导航:', url)
    }
  })
  /**
   * 把渲染层的 `console.log` 转发到主进程终端
   *
   * 渲染进程的日志默认只留在 DevTools 里，而有些操作（拖 A/B 把手）
   * 根本没法一边拖一边开着 DevTools 看 —— 转发出来才能在 dev 终端里读到。
   * 只在开发时挂：打包后没有终端，白白多一个 IPC 回流。
   */
  if (!app.isPackaged) {
    mainWindow.webContents.on('console-message', (event) => {
      console.log(`[renderer] ${event.message}`)
    })
  }
  // 不允许弹出新窗口（外链走系统浏览器）
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  wallpaperListenerReady = false
  pendingWallpaperWarning = undefined
  wallpaper = new WallpaperMode(mainWindow, {
    captureGeometry: geometry.captureWallpaperRestore,
    restoreGeometry: geometry.exitWallpaperGeometry,
    publish: publishWallpaperState,
    checkPower: updateWallpaperPower,
    warn: warnWallpaper,
  })

  mainWindow.once('ready-to-show', () => {
    if (!mainWindow) return
    mainWindow.show()
    // 配置里的壁纸模式优先，命令行 --wallpaper-mode 作为兜底
    const wantWallpaper =
      getSetting()['common.wallpaperMode'] || process.argv.includes('--wallpaper-mode')
    if (wantWallpaper) {
      void wallpaper?.setEnabled(true)
    }
  })

  /**
   * 关闭按钮：按设置决定「真退出」还是「收到托盘」
   *
   * `isQuitting` 由 `before-quit` 置位 —— 否则「退出应用」菜单项 / 系统关机时
   * 也会被这里拦下来，变成永远退不掉。
   */
  mainWindow.on('close', (event) => {
    if (isQuitting) return
    if (!getSetting()['common.closeToTray']) return
    event.preventDefault()
    mainWindow?.hide()
    // 藏起来了：托盘「恢复窗口」那一项要跟着变，tooltip 也说明一下
    tray.refresh()
    console.log('[win] 已最小化到托盘（设置里关掉「关闭窗口时最小化到托盘」即可恢复直接退出）')
  })

  mainWindow.on('closed', () => {
    wallpaper?.dispose()
    wallpaper = null
    geometry = null
    mainWindow = null
    // 隐藏的菜单窗口也会阻止 window-all-closed。
    tray.disposeMenu()
  })

  mainWindow.on('maximize', () => {
    if (!mainWindow) return
    isMaximized = mainWindow.isMaximized()
    sendToMain('window:maximized', isMaximized)
  })

  mainWindow.on('unmaximize', () => {
    if (!mainWindow) return
    isMaximized = mainWindow.isMaximized()
    sendToMain('window:maximized', isMaximized)
  })

  mainWindow.on('resize', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    // 注意：这里只同步「最大化」，不再回写 isFullScreen。
    // 全屏是应用层模拟的，窗口尺寸会被撑到整屏，
    // 一旦从原生状态回读就会把全屏标志抹成 false（老 bug 的根源之一）。
    const realMaximized = mainWindow.isMaximized()
    if (isMaximized !== realMaximized) {
      isMaximized = realMaximized
      sendToMain('window:maximized', isMaximized)
    }
  })
}

/**
 * 向主窗口发送广播（窗口不存在时静默忽略）
 *
 * 用 `mainSend` 的类型化签名 + `BROADCAST_EVENT_NAME` 里的常量：
 * 以前这里是 `channel: string`，主进程各处直接写裸字符串（`'tray:prev'` 之类），
 * 打错一个字母不报错，渲染层就永远收不到。
 */
function sendToMain<E extends IpcEvent>(event: E, payload?: IpcEventPayload<E>): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(event, payload)
  }
}

function isWallpaperEnabled(): boolean {
  return wallpaper?.enabled ?? false
}

let wallpaperAudioOnly = false

/** 复用壁纸守护的秒级检查。两个开关都关闭时不查询电源或前台窗口。 */
function updateWallpaperPower(force = false): void {
  const settings = getSetting()
  let next = false
  if (isWallpaperEnabled() && mainWindow) {
    try {
      next = (settings['common.wallpaperBatteryAudio'] && powerMonitor.onBatteryPower) ||
        (settings['common.wallpaperPowerSave'] &&
          (powerMonitor.getSystemIdleState(60) === 'locked' || isWallpaperCovered(mainWindow)))
    } catch {
      // 系统状态未知，保留正常播放。
    }
  }
  if (force || wallpaperAudioOnly !== next) {
    wallpaperAudioOnly = next
    sendToMain('wallpaper:audioOnly', next)
  }
}

function publishWallpaperState(): void {
  geometry?.wallpaperChanged(isWallpaperEnabled())
  sendToMain('wallpaper:state', isWallpaperEnabled())
  updateWallpaperPower()
  tray.refresh()
}

function warnWallpaper(reason: string): void {
  console.warn('[wallpaper] 切换失败:', reason)
  if (wallpaper?.restoreFailed) {
    tray.warnRestoreFailed()
  } else if (wallpaperListenerReady) {
    sendToMain('wallpaper:unavailable', reason)
  } else {
    // ready-to-show 可能早于渲染端完成设置加载和事件订阅。
    pendingWallpaperWarning = reason
  }
}

async function toggleWallpaper(): Promise<boolean> {
  return wallpaper ? wallpaper.toggle() : false
}

function createLoginWindow(): void {
  if (loginWindow && !loginWindow.isDestroyed()) {
    loginWindow.focus()
    return
  }

  loginWindow = new BrowserWindow({
    width: 1150,
    height: 600,
    parent: mainWindow ?? undefined,
    modal: true,
    title: '账号登录',
    frame: false,
    webPreferences: {
      session: session.defaultSession,
    },
  })

  /**
   * 登录窗口加载的是真实某站页面，必须自己带护栏
   *
   * 主窗口那套 `setWindowOpenHandler` + `will-navigate` 是给自家页面用的，
   * 远程页面一旦 window.open / 被重定向，就会开出应用不跟踪的新窗口
   * （共用 defaultSession，用户看到的是一个凭空冒出来的浏览器窗口）。
   * 外链一律走 `app:openExternal`，所以这里直接拒绝。
   */
  loginWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  loginWindow.webContents.on('will-navigate', (event, url) => {
    const ok = url.startsWith('https://passport.bilibili.com/') || url.startsWith('https://www.bilibili.com/')
    if (!ok) {
      console.warn('[win] 登录窗口已拦截站外导航:', url)
      event.preventDefault()
    }
  })
  loginWindow.loadURL('https://passport.bilibili.com/login').catch((err) => {
    console.warn('[win] 登录页加载失败:', err)
  })

  let loginAutoCloseTimer: ReturnType<typeof setTimeout> | null = null
  let loginPollTimer: ReturnType<typeof setInterval> | null = null
  const isLoginWallpaper = isWallpaperEnabled()
  if (isLoginWallpaper) {
    loginAutoCloseTimer = setTimeout(() => {
      if (loginWindow && !loginWindow.isDestroyed()) loginWindow.close()
    }, 15000)
  }

  /**
   * 打开登录窗口时已有的 SESSDATA（可能是已经过期的旧值）
   *
   * `null` 表示基线还没读出来，此时不做任何判断。
   */
  let initialSessdata: string | null = null
  const readSessdata = async (): Promise<string> => {
    try {
      const cookies = await session.defaultSession.cookies.get({})
      return cookies.find((c) => c.name === 'SESSDATA' && c.value)?.value ?? ''
    } catch {
      return ''
    }
  }
  void readSessdata().then((value) => {
    initialSessdata = value
  })

  /**
   * 检查是否登录成功，成功则收尾
   *
   * 两步走，缺一不可：
   *  1. **cookie 变化当触发器** —— SESSDATA 必须和打开窗口时的值不同，
   *     否则「本来就有一个过期 SESSDATA」会被误判成登录成功，窗口一闪就关；
   *  2. **接口裁定** —— cookie 存在不代表登录有效（可能被风控或已过期），
   *     清掉 nav 缓存后问一次 `isLogin`，以接口为准。
   *
   * 之所以不能只靠 `did-navigate`：某站登录可能走 SPA 内部跳转，
   * 用户也可能登录完直接手动关窗 —— 这两条路都触发不了导航事件，
   * 于是「登录成功」没人告诉主进程，必须重启一次才生效。
   *
   * 轮询（1s）和 `did-navigate` 都会调它，函数里又有两个 await，
   * 所以必须加 in-flight 标记：否则两次调用会一起越过上面的判断，
   * `auth:loginSuccess` 发两遍，渲染层跟着把同一个视频重复解析两次。
   */
  let finishingLogin = false
  let loginFinished = false
  const finishLoginIfReady = async (): Promise<boolean> => {
    if (loginFinished || finishingLogin) return loginFinished
    if (initialSessdata === null) return false
    const sessdata = await readSessdata()
    if (!sessdata || sessdata === initialSessdata) return false

    finishingLogin = true
    try {
      // 丢掉「未登录时」拿到的 nav / wbi / 用户信息缓存，
      // 否则 isLoggedIn() 还是 false，解析播放地址时仍按未登录处理
      biliApi.clearNavData()
      const ok = await biliApi.ensureLoginState()
      if (!ok) return false

      loginFinished = true
      if (loginPollTimer) {
        clearInterval(loginPollTimer)
        loginPollTimer = null
      }
      if (loginAutoCloseTimer) {
        clearTimeout(loginAutoCloseTimer)
        loginAutoCloseTimer = null
      }
      if (loginWindow && !loginWindow.isDestroyed()) loginWindow.close()
      loginWindow = null
      tray.ipc.setLoggedIn(true)
      sendToMain('auth:loginSuccess')
      return true
    } finally {
      finishingLogin = false
    }
  }

  // 登录页可能不触发顶层导航，轮询 cookie 兜底
  loginPollTimer = setInterval(() => {
    void finishLoginIfReady()
  }, 1000)

  loginWindow.webContents.on('did-navigate', () => {
    void finishLoginIfReady()
  })

  loginWindow.webContents.on('dom-ready', () => {
    if (!loginWindow || loginWindow.isDestroyed()) return
    // dom-ready 每次主框架导航都会触发（登录成功后某站自己就会跳一次），
    // 不判重就会叠出好几个关闭按钮和倒计时（文字重影）
    void loginWindow.webContents
      .executeJavaScript(
        `!document.querySelector('.mimo-close-btn') && !document.querySelector('.mimo-countdown')`,
      )
      .then(async (clean: boolean) => {
        if (!clean || !loginWindow || loginWindow.isDestroyed()) return
        await loginWindow.webContents.insertCSS(`
      .mimo-close-btn {
        position: fixed; top: 0; right: 0; z-index: 99999;
        width: 36px; height: 36px;
        display: flex; align-items: center; justify-content: center;
        cursor: pointer; color: rgba(0,0,0,0.4);
        transition: background 0.15s, color 0.15s;
      }
      .mimo-close-btn:hover { background: #e81123; color: white; }
      .mimo-countdown {
        position: fixed; top: 0; left: 0; z-index: 99999;
        padding: 4px 12px;
        font-size: 30px; font-weight: 700;
        color: #e81123;
        pointer-events: none;
        font-family: system-ui, sans-serif;
      }
    `)
        if (!loginWindow || loginWindow.isDestroyed()) return
        await loginWindow.webContents.executeJavaScript(`
      ${
        !isLoginWallpaper
          ? `
      const btn = document.createElement('div');
      btn.className = 'mimo-close-btn';
      btn.innerHTML = '<svg width="14" height="14" viewBox="0 0 14 14"><path d="M1 1L13 13M1 13L13 1" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
      btn.onclick = () => window.close();
      document.body.appendChild(btn);
      `
          : ''
      }
      ${
        isLoginWallpaper
          ? `
      const cd = document.createElement('div');
      cd.className = 'mimo-countdown';
      document.body.appendChild(cd);
      let remain = 15;
      cd.textContent = remain + '秒 后自动关闭,请尽快登录';
      const iv = setInterval(() => {
        remain--;
        if (remain <= 0) { clearInterval(iv); return; }
        cd.textContent = remain + '秒 后自动关闭,请尽快登录';
      }, 1000);
      `
          : ''
      }
    `)
      })
  })

  loginWindow.on('closed', () => {
    if (loginPollTimer) {
      clearInterval(loginPollTimer)
      loginPollTimer = null
    }
    if (loginAutoCloseTimer) {
      clearTimeout(loginAutoCloseTimer)
      loginAutoCloseTimer = null
    }
    loginWindow = null
    // 手动关窗也再确认一次：用户很可能就是登录完直接把窗口关掉的
    void finishLoginIfReady()
  })
}

/** 托盘、系统通知和第二个实例共用恢复流程。仍在桌面层时不弹面板。 */
async function restoreWindow(afterRestore?: () => void): Promise<void> {
  // 包括仍在等待首次测量的菜单，避免恢复窗口后迟到的回报又抢走焦点。
  tray.ipc.hideTrayMenu()
  if (await wallpaper?.restoreWindow()) afterRestore?.()
}

async function grabCookiesSilently(): Promise<void> {
  const cookieWindow = new BrowserWindow({
    width: 1280,
    height: 720,
    show: false,
    webPreferences: { session: session.defaultSession },
  })

  return new Promise((resolve) => {
    let settled = false
    const settle = (): void => {
      if (settled) return
      settled = true
      if (!cookieWindow.isDestroyed()) cookieWindow.destroy()
      resolve()
    }

    /**
     * 绝对超时兜底
     *
     * 这个隐藏窗口只要还在世，`window-all-closed` 就不会触发 —— 而它是 `app.quit()`
     * 的唯一入口。原来的「20 × 500ms 轮询」只在 `did-finish-load` 之后才开始跑：
     * 万一 `did-finish-load` / `did-fail-load` 都不来（加载卡死），这个窗口永不销毁，
     * 用户此后**再也无法通过关窗退出应用**（启动后十几秒内点 X 也会卡住）。
     * 所以这里给一个独立于加载事件的硬超时。
     */
    const hardTimeout = setTimeout(() => settle(), 8000)

    const wrappedSettle = (): void => {
      clearTimeout(hardTimeout)
      settle()
    }

    let pollCount = 0
    const poll = async (): Promise<void> => {
      if (settled) return
      pollCount++
      try {
        const cookies = await session.defaultSession.cookies.get({})
        if (cookies.some((c) => c.name === 'buvid3')) {
          wrappedSettle()
          return
        }
      } catch {
        /* ignore */
      }
      if (pollCount < 20) setTimeout(() => void poll(), 500)
      else wrappedSettle()
    }

    cookieWindow.webContents.on('did-finish-load', () => {
      setTimeout(() => void poll(), 1000)
    })
    cookieWindow.webContents.on('did-fail-load', () => wrappedSettle())
    cookieWindow.webContents.on('render-process-gone', () => wrappedSettle())
    // 隐藏窗口加载的是真实某站页面：不许它开新窗口（弹出来会凭空出现在用户桌面上）
    cookieWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    cookieWindow.webContents.on('will-navigate', (event, url) => {
      if (!url.startsWith('https://www.bilibili.com/')) event.preventDefault()
    })
    cookieWindow.loadURL('https://www.bilibili.com/').catch(() => wrappedSettle())
  })
}

/** 清除某站登录态 cookie */
async function executeLogout(): Promise<void> {
  tray.ipc.setLoggedIn(false)
  biliApi.clearNavData()
  const cookies = await session.defaultSession.cookies.get({})
  for (const c of cookies) {
    if (c.name === 'SESSDATA' || c.name === 'bili_jct' || c.name === 'DedeUserID') {
      await session.defaultSession.cookies.remove(
        `http${c.secure ? 's' : ''}://${(c.domain ?? '').replace(/^\./, '')}${c.path}`,
        c.name,
      )
    }
  }
  sendToMain('auth:logout')
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

// 第 1 步：必须最早执行，改写 userData 之后再碰任何路径相关的 API
setupUserDataPath()

/**
 * ★ 第 1.2 步：**单实例锁**（必须在 `app.whenReady()` 之前）
 *
 * ## 不加会怎样（踩过）
 *
 * 双击第二次图标 → 第二个实例完整跑起来 → 它也去开同一个 `blwe.db`。
 * 而 **SQLite 允许多个连接打开同一个文件**（`new Database()` 根本不会失败），
 * 于是第二个实例读到的歌单是空的（WAL 里第一个实例还没 checkpoint 的部分
 * 它看不见）—— 用户看到的就是「再开一个窗口，里面一个歌单都没有」。
 *
 * ## 为什么不是「检测数据库文件有没有被占用」
 *
 * 那个思路不可靠还会误伤：SQLite 允许多连接，检测不出「被占用」；
 * 就算能检测文件锁，它也不代表是另一个本程序实例 —— 用户开着 DB 浏览器
 * 或备份工具在读，都会被误判成「别开了」。
 *
 * 单实例锁是 Electron 自己的机制，语义精确：同一个 app 只允许一个进程。
 *
 * ## 第二个实例的处理
 *
 * 直接 `app.quit()`；第一个实例通过 `second-instance` 事件**把窗口拉到前台** ——
 * 用户点图标后能看到窗口弹出来，窗口本身就是反馈，不需要再弹「已在运行」。
 *
 * 用现成的 `restoreWindow()` 而不是裸 `mainWindow.show()`：前者会处理
 * 「窗口最小化了」「壁纸模式下窗口挂在桌面层」这些情况
 * （裸 `show()` 对挂在 WorkerW 上的子窗口是无效的，点图标毫无反应）。
 */
/**
 * 本进程有没有拿到单实例锁（`true` = 我是唯一的那个实例）
 *
 * 单独存一个变量是因为 `app.quit()` 是**异步**的：拿不到锁时光调 quit，
 * 已排队的 `whenReady` 回调照样会跑完（照样打开数据库）。所以那个回调里
 * 需要一个标记来提前返回 —— 见下面 `whenReady` 里那道守卫。
 */
let singleInstanceLockHeld = false

if (!app.requestSingleInstanceLock()) {
  /** 第二个实例：立刻退出，什么都不初始化 */
  app.quit()
} else {
  /** 拿不到锁时上面就走了，这里说明「锁拿到了」—— 供 `whenReady` 里再守一道 */
  singleInstanceLockHeld = true
  app.on('second-instance', () => {
    console.log('[main] 检测到重复启动，激活已运行的窗口')
    void restoreWindow()
  })
}

/**
 * 第 1.5 步：注册**全部**自定义协议（一次注册完）
 *
 * 两个约束叠在一起，才有这段「看起来多此一举」的合并：
 *  1. `privileges`（standard / secure / stream）**只有在 `app.whenReady()` 之前**
 *     注册才生效 —— 否则协议会被当成普通自定义协议，页面拿不到安全上下文，
 *     fetch / MSE / 媒体流全都受限；
 *  2. `registerSchemesAsPrivileged` **一生只能调用一次**，第二次会被
 *     **静默忽略**（不报错、不警告）。所以「各模块自己注册各的」这种写法
 *     会在加了第二个协议那天悄悄坏掉 —— 表现是「能导入、点了没画面」。
 *
 * 因此各模块只交出描述（`*SchemeDescriptor()`），这里统一注册一次。
 *
 * 两个协议分别是：
 *  - `blwe://`        加密后的渲染层产物（只在打包构建里启用）；
 *  - `blwe-media://`  本地视频文件的流（开发 / 打包都要）。
 */
const CUSTOM_SCHEMES: CustomScheme[] = []
{
  const protectedScheme = protectedSchemeDescriptor()
  if (protectedScheme) CUSTOM_SCHEMES.push(protectedScheme)
  CUSTOM_SCHEMES.push(mediaSchemeDescriptor())
  protocol.registerSchemesAsPrivileged(CUSTOM_SCHEMES)
}

void app.whenReady().then(async () => {
  /**
   * ★ 第二个实例在 `whenReady` 跑起来之前就退出了 —— 这里**再守一道**
   *
   * `app.quit()` 是**异步**的，它不会中断正在执行的同步代码流：上面那句
   * `if (!app.requestSingleInstanceLock()) app.quit()` 之后，Node 照样会把
   * 已排队的 `whenReady` 回调跑完 —— 于是第二个实例**依然会打开数据库**
   * （实测日志里能看到 `[playlist] 已加载 0 个歌单`）。
   *
   * 所以这里必须早退，什么都不初始化。
   *
   * 为什么用 `return` 而不是再 `app.quit()` 一次：已经 quit 过了，
   * 这里只需**停止后续初始化**；再调一次 quit 也不会更快，只是重复。
   */
  if (!singleInstanceLockHeld) return

  /**
   * 第 1.9 步：接上运行日志（`userData/runtime.log`，每次启动清空）
   *
   * 放在这里而不是更早：必须在**拿到单实例锁之后**，否则第二个实例会以 `'w'`
   * 打开同一个文件，把第一个实例正在写的内容清掉。
   * 也必须早于 `initSetting` / `initPlaylists`，这样启动阶段的日志才收得到。
   * dev 与打包版**都写**（两个 userData 目录不同，两份日志可以对着看）。
   */
  initRuntimeLog()

  /**
   * 数据目录已经由 `setupUserDataPath()` 定好（默认 / 便携 / 用户自定义），
   * 这里补一条日志：出问题时第一件事就是确认「现在读写的是哪个目录」。
   * 必须放在 `initRuntimeLog` 之后才收得到 —— 那之前 console 还没被接管。
   */
  console.log(`[data] userData = ${app.getPath('userData')}`)

  // 第 2 步：初始化配置（读盘 + 迁移 + 合并默认值）与歌单集合
  initSetting()
  initPlaylists()

  /**
   * 第 2.1 步：确保有一个「默认列表」（拖入单条视频的落点）
   *
   * **只在库彻底空的时候建**（第一次启动）：老用户可能已经有列表了，
   * 这时不主动塞一个新列表给他，而是把「最早的本地列表」认作默认的
   * （`ensureDefaultVideoList` 内部按「设置 → 已有本地列表 → 新建」三级兜底）。
   * 这一句同时也是「第一次打开就有一个能拖视频进去的落点」的实现。
   */
  ensureDefaultVideoList({ create: getVideoLists().length === 0 })

  /**
   * 第 2.2 步：按设置把「开机自动启动」写进系统启动项
   *
   * **每次启动都重写**（不是只在第一次）—— 见 `applyAutoLaunch` 的说明：
   * 便携版被挪动后旧路径会失效，重写一次能自动纠正。
   */
  applyAutoLaunch()

  // 第 2.5 步：装上加密资源 / 本地视频的请求处理器（要在创建窗口之前）
  installProtectedProtocol()
  installMediaProtocol()

  /**
   * 配置变化时同步托盘菜单
   *
   * 注意「启动时进入桌面壁纸模式」这个 key **故意什么都不做**：
   * 它是「下次开机进不进壁纸」的开关，不该在打开/关闭的瞬间改变当前状态
   * （用户明确要求：打开这个开关也不要立刻进壁纸模式）。
   * 当前状态只由按钮/托盘切换（`toggleWallpaper`），那边也**不回写**这个设置 —— 两件事互不干涉。
   */
  onSettingChange((_updated, keys) => {
    if (keys.includes('common.wallpaperPowerSave') || keys.includes('common.wallpaperBatteryAudio')) {
      updateWallpaperPower()
    }
    /**
     * 宽高比改了就立刻生效（改了设置要马上看到效果，不能等重启）
     *
     * 但**全屏 / 壁纸模式下不要动**：那两种状态由 `applyFullScreenGeometry()`
     * 用 `setAspectRatio(0)` 解除了约束，这里插一脚会把窗口缩回去。
     * 那两个状态退出时都会调 `applyAspectRatio()`，所以新比例不会丢。
     */
    if (keys.includes('common.windowAspectRatio') && !geometry?.fullScreen && !isWallpaperEnabled()) {
      geometry?.applyAspectRatio()
    }
    /**
     * 「搜索结果过期时间」改小了要立刻见效
     *
     * 这个值只在**清理时**被读取（`prune` / 启动时的一次），所以如果不在改动的当下
     * 跑一遍清理，用户把 365 天改成 0 天之后**看不到任何变化**（既没有地址被清，
     * 也没有日志），会以为设置没生效。这里改成变化时立刻清一次：
     * 新值更短就真清掉一批，更长（或 0=永久）时这次 `clearExpiredPlayurl`
     * 自然什么都不做 —— 于是「改设置 -> 立刻看到结果」是成立的。
     */
    if (keys.includes('cache.searchResultExpireMs')) {
      /**
       * 用 `_updated` 里的**新值**而不是 `getSetting()`：两者此时一致，
       * 但显式取新值能表明「本次变化就是要用这个值算过期」，不会被以后
       * 改动 updateSetting 的时序搞坏（比如将来改成先广播再落内存）。
       */
      const maxAge = Number(_updated['cache.searchResultExpireMs']) || 0
      cacheManager.clearExpiredPlayurl(maxAge)
    }
    /**
     * 「开机自动启动」改了要**立刻写进系统启动项**
     *
     * 不能只存设置 —— 那个值只在启动时被读（`applyAutoLaunch`），
     * 用户打开开关后要等下次重启才生效，会以为没起作用。
     */
    if (keys.includes('common.autoLaunch')) {
      applyAutoLaunch()
    }
    tray.refresh()
  })

  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ['*://*.bilivideo.com/*', '*://*.bilibili.com/*'] },
    (details, callback) => {
      /**
       * 登录窗口自己的请求不能改 Referer：`passport.bilibili.com` 也匹配上面的规则，
       * 给登录页的 XHR 塞一个 www.bilibili.com 的 Referer 有可能被风控当成异常来源。
       */
      if (details.webContentsId != null && details.webContentsId === loginWindow?.webContents.id) {
        callback({ requestHeaders: details.requestHeaders })
        return
      }
      details.requestHeaders['Referer'] = 'https://www.bilibili.com/'
      callback({ requestHeaders: details.requestHeaders })
    },
  )

  /**
   * 给某站媒体直链的响应**统一改** CORS 头
   *
   * 渲染层是用 `fetch()` 把 dash 音视频流拉下来喂给 MSE 的（见 `src/utils/dashPlayer.ts`），
   * 所以受同源策略约束。实测两种翻车：
   *  1. 有些 CDN 响应**不带** `Access-Control-Allow-Origin` → 直接拦；
   *  2. 有些 CDN 会把**第一个请求者的 Origin** 写进 ACAO 并按 URL 缓存下来
   *     （报错原话：`ACAO has a value 'http://localhost:5173' that is not equal to the supplied origin`，
   *     那个 5173 就是开发服务器），于是别的来源（打包后的 `blwe://app`、或 `file://`）拿到一个对不上的值。
   * 所以这里**不判断、一律覆盖成 `*`**，并且删掉 `Access-Control-Allow-Credentials`
   * —— `*` 和「允许带凭据」是浏览器眼里的非法组合。
   *
   * 安全性：这些直链是带签名的时效地址，请求本身不带 cookie（要凭据的接口都在主进程 `net.fetch` 里），
   * 因此开放 `*` 不会把带凭据的响应暴露给任意站点。只动媒体域，不碰 `*.bilibili.com` 接口域。
   */
  session.defaultSession.webRequest.onHeadersReceived(
    { urls: ['*://*.bilivideo.com/*', '*://*.bilivideo.cn/*'] },
    (details, callback) => {
      const headers = details.responseHeaders ?? {}
      /**
       * 必须先按**大小写不敏感**把原来的删掉再设
       *
       * 踩过：CDN 回的是小写 `access-control-allow-origin`，我直接
       * `headers['Access-Control-Allow-Origin'] = ['*']` 等于**又加了一条**，
       * 浏览器看到的是 `ACAO: blwe://app, *` —— 两个值直接判非法，
       * 本来能用的那些请求也被我搞挂了（报错从 1 条变成 20 条）。
       */
      for (const key of Object.keys(headers)) {
        const lower = key.toLowerCase()
        if (
          lower === 'access-control-allow-origin' ||
          lower === 'access-control-allow-credentials'
        ) {
          delete headers[key]
        }
      }
      headers['Access-Control-Allow-Origin'] = ['*']
      callback({ responseHeaders: headers })
    },
  )

  // 第 3 步：注册 IPC
  registerIpcHandlers({
    getMainWindow: () => mainWindow,
    createLoginWindow,
    toggleFullScreen: () => geometry?.toggleFullScreen(),
    isFullScreen: () => geometry?.fullScreen ?? false,
    toggleWallpaper,
    isWallpaperEnabled: () => {
      // bootstrap 先订阅 onWallpaperUnavailable，再读取初始状态。
      wallpaperListenerReady = true
      updateWallpaperPower(true)
      if (pendingWallpaperWarning) {
        sendToMain('wallpaper:unavailable', pendingWallpaperWarning)
        pendingWallpaperWarning = undefined
      }
      return isWallpaperEnabled()
    },
    startWindowDrag: () => geometry?.startWindowDrag() ?? null,
    moveWindow: (x, y) => {
      // 窗口已销毁时 setPosition 会抛，而渲染层拿到的会是 rejected promise
      if (!mainWindow || mainWindow.isDestroyed()) return
      mainWindow.setPosition(Math.round(x), Math.round(y))
    },
    getScreenWorkArea: () => geometry?.getScreenWorkArea() ?? null,
    ...tray.ipc,
    setProgress: (progress, paused) => {
      if (!mainWindow || mainWindow.isDestroyed()) return
      if (progress < 0) {
        mainWindow.setProgressBar(-1)
        return
      }
      // 任务栏进度：暂停时用「已暂停」样式（Windows 上是黄色）
      mainWindow.setProgressBar(Math.min(1, Math.max(0, progress)), {
        mode: paused ? 'paused' : 'normal',
      })
    },
    executeLogout,
    quitApp: () => app.quit(),
  })

  // 第 4 步：创建窗口与托盘
  createMainWindow()
  tray.start(loadIcon('bili.ico'))

  // 第 5 步：显示器变化（拔屏 / 改分辨率）时重算全屏与壁纸的几何
  watchDisplayChanges()

  /**
   * 第 6 步：检查更新（只查 + 提示，不自动安装）
   *
   * 启动后延迟一段时间才发请求，壁纸模式 / 关到托盘时改用系统通知；
   * 连不上 GitHub 就静默放弃（国内常态，见 `updater.ts` 文件头）。
   */
  startUpdateWatcher({
    isWallpaperMode: isWallpaperEnabled,
    getMainWindow: () => mainWindow,
  })

  void grabCookiesSilently()

  console.log(`[main] ready (dev=${String(isDev)}, portable=${String(isPortable())})`)
})
  /**
   * 启动失败要留个痕迹并退出。
   *
   * 以前这里是裸的 `void app.whenReady().then(...)`：`initSetting` / `initPlaylists`
   * 万一因为磁盘只读、JSON 异常抛错，进程会静默留在「没有窗口」的状态，
   * 用户只看到双击没反应。
   */
  .catch((err: unknown) => {
    console.error('[main] 启动失败:', err)
    try {
      dialog.showErrorBox(
        '启动失败',
        `应用初始化时出错，即将退出。\n\n${err instanceof Error ? err.message : String(err)}`,
      )
    } catch {
      /* 弹窗失败就只留日志 */
    }
    app.exit(1)
  })

app.on('window-all-closed', () => {
  app.quit()
})

app.on('activate', () => {
  if (!mainWindow) createMainWindow()
})

/**
 * 监听显示器变化
 *
 * 必须等 `app.ready` 之后再注册：`screen` 模块在 ready 之前取用会直接抛
 * 「The 'screen' module can't be used before the app 'ready' event」——
 * 放在模块顶层会让整个主进程起不来。
 */
const watchDisplayChanges = (): void => {
  const handleDisplayChange = () => geometry?.handleDisplayChange()
  screen.on('display-metrics-changed', handleDisplayChange)
  screen.on('display-removed', handleDisplayChange)
  screen.on('display-added', handleDisplayChange)
}

// 退出前把防抖里待写入的配置/歌单刷到磁盘，避免最后几秒的修改丢失
app.on('before-quit', () => {
  // 置位后「关闭到托盘」就不再拦截窗口关闭了，否则会永远退不掉
  isQuitting = true
  wallpaper?.dispose()
  flushSetting()
  flushPlaylists()
  closeRuntimeLog()
})

// 兜底：进程即将退出时同步再刷一次
process.on('exit', () => {
  try {
    flushSetting()
    flushPlaylists()
  } catch {
    /* ignore */
  }
})
