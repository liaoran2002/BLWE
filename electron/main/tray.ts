import { app, Tray, type NativeImage } from 'electron'
import { PLAY_LOOP_MODES } from '@common/constants'
import type { IpcEvent, IpcEventPayload, TrayMenuAction, TrayMenuState, TrayState } from '@common/types/ipc'
import type { IpcContext } from './ipcHandlers'
import { PauseNotice } from './pauseNotice'
import { createTrayMenu } from './trayMenu'
import type { WallpaperMode } from './wallpaperMode'

interface TrayHooks extends Pick<IpcContext, 'getMainWindow' | 'createLoginWindow' | 'toggleWallpaper'> {
  getWallpaper(): WallpaperMode | null
  restoreWindow(afterRestore?: () => void): Promise<void>
  sendToMain<E extends IpcEvent>(event: E, payload?: IpcEventPayload<E>): void
}

const MODE_NAMES = ['列表循环', '单曲循环', '随机播放']
const KEEP_MENU_OPEN: ReadonlySet<TrayMenuAction> = new Set([
  'seek', 'volume', 'toggleMute', 'playControl', 'prev', 'next', 'toggleMode',
])

/** IPC 注册早于建窗。先建立播放器快照，等 app ready 且主窗口已创建后再创建托盘图标。 */
export function createTrayController(hooks: TrayHooks) {
  const { sendToMain, restoreWindow } = hooks
  const pauseNotice = new PauseNotice()
  let tray: Tray | undefined
  let menu: ReturnType<typeof createTrayMenu> | undefined
  let lastTrayTip = ''
  const player = {
    paused: true, loopModeIndex: 0, isLoggedIn: false, title: '', position: 0, duration: 0,
    abEnabled: false, abA: 0, abB: 0, volume: 70, muted: false, sleepActive: false,
    sleepRemainSec: 0, mode: 'ov' as TrayMenuState['mode'],
  }

  function getTrayMenuState(): TrayMenuState {
    const main = hooks.getMainWindow()
    const wallpaper = hooks.getWallpaper()
    return {
      ...player,
      loopModeName: MODE_NAMES[player.loopModeIndex],
      wallpaperEnabled: wallpaper?.enabled ?? false,
      wallpaperRestoreFailed: wallpaper?.restoreFailed ?? false,
      windowHidden: !!main && !main.isDestroyed() && !main.isVisible(),
    }
  }

  function refresh(): void {
    if (!tray || tray.isDestroyed()) return
    const title = player.title || '未在播放'
    const wallpaper = hooks.getWallpaper()
    const status = pauseNotice.heading ? `已暂停 · ${pauseNotice.heading}\n` : ''
    const tip = wallpaper?.restoreFailed
      ? `BLWE · 恢复窗口失败，单击重试\n${status}${title}`
      : wallpaper?.enabled
        ? `BiLiWallpaperEngine · 壁纸模式\n${status}${title}\n单击：回到窗口　右键：菜单`
        : `BiLiWallpaperEngine\n${status}${title}\n单击：显示窗口　右键：菜单`
    if (tip !== lastTrayTip) {
      tray.setToolTip(tip)
      lastTrayTip = tip
    }
    menu?.pushState()
  }

  function updateTrayState(state: TrayState): void {
    // 播放器分批推送字段，0 和 false 都是有效值。倒计时、工作区和 A/B 只取渲染端快照。
    if (state.paused !== undefined) player.paused = state.paused
    if (state.pauseReason !== undefined) {
      const main = hooks.getMainWindow()
      const background = !!hooks.getWallpaper()?.enabled || !main || main.isDestroyed()
        || !main.isVisible() || main.isMinimized()
      pauseNotice.update(state.pauseReason, background, restoreWindow)
    }
    if (state.loopMode !== undefined) {
      const index = PLAY_LOOP_MODES.indexOf(state.loopMode as (typeof PLAY_LOOP_MODES)[number])
      if (index >= 0) player.loopModeIndex = index
    }
    if (state.title !== undefined) player.title = (state.title || '').replace(/<[^>]*>/g, '').trim()
    if (state.position !== undefined) player.position = state.position
    if (state.duration !== undefined) player.duration = state.duration
    if (state.abEnabled !== undefined) player.abEnabled = state.abEnabled
    if (state.abA !== undefined) player.abA = state.abA
    if (state.abB !== undefined) player.abB = state.abB
    if (state.volume !== undefined) player.volume = state.volume
    if (state.muted !== undefined) player.muted = state.muted
    if (state.sleepActive !== undefined) player.sleepActive = state.sleepActive
    if (state.sleepRemainSec !== undefined) player.sleepRemainSec = Math.max(0, Math.round(state.sleepRemainSec))
    if (state.isLoggedIn !== undefined) player.isLoggedIn = state.isLoggedIn
    if (state.mode !== undefined) player.mode = state.mode
    refresh()
  }

  function runTrayMenuAction(action: TrayMenuAction, value?: number): void {
    if (!KEEP_MENU_OPEN.has(action)) menu?.hide()
    switch (action) {
      case 'playControl': return sendToMain('tray:playControl')
      case 'prev': return sendToMain('tray:prev')
      case 'next': return sendToMain('tray:next')
      case 'toggleMode': return sendToMain('tray:toggleMode')
      case 'toggleMute': return sendToMain('tray:toggleMute')
      case 'seek':
        if (typeof value === 'number') sendToMain('tray:seek', value)
        return
      case 'volume':
        if (typeof value === 'number') sendToMain('tray:volume', value)
        return
      // 壁纸模式下看不到弹窗。恢复成功后再通知播放器打开相应面板。
      case 'showPlaylist': return void restoreWindow(() => sendToMain('tray:showPlaylist'))
      case 'showSleepTimer': return void restoreWindow(() => sendToMain('tray:showSleepTimer'))
      case 'logout': return void restoreWindow(() => sendToMain('tray:showLogoutConfirm'))
      case 'toggleWallpaper': return void hooks.toggleWallpaper()
      case 'restoreWindow': return void restoreWindow()
      case 'login': return hooks.createLoginWindow()
      case 'quit': return app.quit()
    }
  }

  function start(icon: NativeImage): void {
    tray = new Tray(icon)
    tray.setContextMenu(null)
    menu = createTrayMenu(tray, getTrayMenuState, visible => sendToMain('trayMenu:visibility', visible))
    tray.on('click', () => void restoreWindow(() => sendToMain('tray:unlock')))
    tray.on('right-click', () => menu?.showTrayMenu())
    refresh()
  }

  function warnRestoreFailed(): void {
    try {
      tray?.displayBalloon({
        title: '暂时无法恢复播放器窗口',
        content: '请稍后单击托盘图标，重试恢复窗口。',
        iconType: 'warning',
        noSound: true,
      })
    } catch {
      console.warn('[wallpaper] 无法显示托盘通知')
    }
  }

  const ipc = {
    setLoggedIn: (isLoggedIn: boolean) => updateTrayState({ isLoggedIn }),
    updateTrayState, getTrayMenuState, runTrayMenuAction,
    sizeTrayMenu: (height: number) => menu?.sizeTrayMenu(height),
    hideTrayMenu: () => menu?.hide(),
  }
  return { start, refresh, warnRestoreFailed, disposeMenu: () => menu?.dispose(), ipc }
}
