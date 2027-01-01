import { app, BrowserWindow, screen, type Display, type Rectangle, type Tray } from 'electron'
import path from 'node:path'
import type { TrayMenuState } from '@common/types/ipc'
import { protectedRendererUrl, protectionEnabled } from './protection'

const TRAY_MENU_WIDTH = 208
const TRAY_MENU_DEFAULT_HEIGHT = 272
const BLUR_RECHECK_LIMIT = 5

type TaskbarEdge = 'top' | 'bottom' | 'left' | 'right'

/** 工作区四边缩进最大的一侧为任务栏。自动隐藏或副屏没有任务栏时按图标位置弹出。 */
function detectTaskbarEdge({ bounds: b, workArea: a }: Display): TaskbarEdge | null {
  const insets = {
    top: a.y - b.y,
    bottom: b.y + b.height - a.y - a.height,
    left: a.x - b.x,
    right: b.x + b.width - a.x - a.width,
  }
  let edge: TaskbarEdge | null = null
  let widest = 2
  for (const key of ['top', 'bottom', 'left', 'right'] as const) {
    if (insets[key] > widest) {
      widest = insets[key]
      edge = key
    }
  }
  return edge
}

function menuBounds(tray: Tray, height: number): Rectangle {
  let icon = tray.getBounds()
  // 任务栏重排时可能暂时拿不到图标矩形。右键触发时用光标定位。
  if (icon.width <= 0 || icon.height <= 0) {
    const cursor = screen.getCursorScreenPoint()
    icon = { x: cursor.x - 16, y: cursor.y - 16, width: 32, height: 32 }
  }
  const display = screen.getDisplayMatching(icon)
  const area = display.workArea
  const width = TRAY_MENU_WIDTH
  const gap = 8
  const edge = detectTaskbarEdge(display)
  let x: number
  let y: number
  if (edge === 'left' || edge === 'right') {
    // 竖排任务栏向工作区内弹，菜单底边对齐图标底边。
    x = edge === 'left' ? icon.x + icon.width + gap : icon.x - width - gap
    y = icon.y + icon.height - height
  } else {
    x = icon.x + (icon.width - width) / 2
    y = icon.y - height - gap
    if (edge === 'top' || y < area.y + 4) y = icon.y + icon.height + gap
  }
  return {
    x: Math.max(area.x + 4, Math.min(Math.round(x), area.x + area.width - width - 4)),
    y: Math.max(area.y + 4, Math.min(Math.round(y), area.y + area.height - height - 4)),
    width,
    height,
  }
}

/** 每个托盘复用一个菜单窗口。关闭菜单后仍可缓存页面测量结果，只有右键能请求显示。 */
export function createTrayMenu(
  tray: Tray,
  getState: () => TrayMenuState,
  onVisibility: (visible: boolean) => void,
) {
  let win: BrowserWindow | null = null
  let height = 0
  let openRequested = false
  let shown = false
  let blurTimer: ReturnType<typeof setTimeout> | undefined
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined

  function cancelBlur(): void {
    clearTimeout(blurTimer)
    blurTimer = undefined
  }

  function hide(): void {
    openRequested = false
    cancelBlur()
    clearTimeout(fallbackTimer)
    fallbackTimer = undefined
    if (win && !win.isDestroyed() && win.isVisible()) win.hide()
    if (shown) onVisibility(false)
    shown = false
  }

  // 失焦时可能仍在按住某一项。给鼠标抬起留出时间，重新聚焦则取消检查。
  function scheduleHideAfterBlur(recheck = 0): void {
    if (!openRequested || !shown) return
    cancelBlur()
    blurTimer = setTimeout(() => {
      blurTimer = undefined
      if (!openRequested || !win || win.isDestroyed() || !win.isVisible()) return
      const b = win.getBounds()
      const c = screen.getCursorScreenPoint()
      const inside = c.x >= b.x && c.x < b.x + b.width && c.y >= b.y && c.y < b.y + b.height
      if (!inside) hide()
      else if (recheck < BLUR_RECHECK_LIMIT) scheduleHideAfterBlur(recheck + 1)
    }, 400)
  }

  function createWindow(): BrowserWindow {
    const menu = new BrowserWindow({
      width: TRAY_MENU_WIDTH, height: TRAY_MENU_DEFAULT_HEIGHT,
      // 不透明底色与页面一致，避免首帧闪烁。去掉 Windows 隐形缩放边框，客户区才与定位尺寸一致。
      show: false, frame: false, transparent: false, backgroundColor: '#232329', thickFrame: false,
      resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
      skipTaskbar: true, alwaysOnTop: true, hasShadow: true,
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: false,
      },
    })
    menu.setAlwaysOnTop(true, 'screen-saver')
    menu.setVisibleOnAllWorkspaces(true)
    menu.on('blur', () => scheduleHideAfterBlur())
    menu.on('focus', cancelBlur)
    menu.on('closed', () => {
      if (win !== menu) return
      win = null
      height = 0
      hide()
    })
    menu.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    menu.webContents.on('will-navigate', event => event.preventDefault())
    const devUrl = !app.isPackaged && process.env.ELECTRON_RENDERER_URL
    if (devUrl) void menu.loadURL(devUrl + '/tray-menu.html')
    else if (protectionEnabled()) void menu.loadURL(protectedRendererUrl('tray-menu.html'))
    else void menu.loadFile(path.join(__dirname, '../renderer/tray-menu.html'))
    return menu
  }

  function pushState(): void {
    if (openRequested && win && !win.isDestroyed()) win.webContents.send('trayMenu:state', getState())
  }

  function placeAndShowTrayMenu(): void {
    if (!openRequested || !win || win.isDestroyed() || tray.isDestroyed()) return
    clearTimeout(fallbackTimer)
    fallbackTimer = undefined
    win.setBounds(menuBounds(tray, height || TRAY_MENU_DEFAULT_HEIGHT))
    // 首次测量可能晚于兜底显示。校正位置时不抢焦点，不重复广播。
    if (shown && win.isVisible()) return
    shown = true
    win.show()
    win.focus()
    onVisibility(true)
  }

  function showTrayMenu(): void {
    cancelBlur()
    if (openRequested && win && !win.isDestroyed() && (fallbackTimer || win.isVisible())) return
    if (!win || win.isDestroyed()) win = createWindow()
    openRequested = true
    pushState()
    // 页面只在高度变化时回报。首次等页面加载，以后按上次测得的高度快速打开。
    fallbackTimer = setTimeout(placeAndShowTrayMenu, height > 0 ? 120 : 1000)
  }

  function sizeTrayMenu(measured: number): void {
    const next = Math.max(60, Math.round(measured))
    if (shown && Math.abs(next - height) <= 1) return
    height = next
    if (openRequested) placeAndShowTrayMenu()
  }

  function dispose(): void {
    hide()
    if (win && !win.isDestroyed()) win.destroy()
  }

  return { showTrayMenu, sizeTrayMenu, pushState, hide, dispose }
}
