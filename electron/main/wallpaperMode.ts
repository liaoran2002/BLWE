import type { BrowserWindow } from 'electron'
import {
  attachWallpaper,
  detachWallpaper,
  fitWallpaperWindow,
  getUnavailableReason,
  getWallpaperLayer,
  getWindowParent,
  isWallpaperAvailable,
  readWallpaperAttachment,
  resetWallpaper,
  type WallpaperAttachment,
} from './winWallpaper'

interface WallpaperHooks {
  captureGeometry(): void
  restoreGeometry(): void
  publish(): void
  checkPower(): void
  warn(reason: string): void
}

const MAX_ATTEMPTS = 3
const waitForDesktop = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 80))

/** 一个主窗口对应一次生命周期。退出、回滚和托盘恢复共用同一条脱离路径。 */
export class WallpaperMode {
  private attachment?: WallpaperAttachment
  private requested = false
  private transition?: Promise<void>
  private restoring?: Promise<boolean>
  private guard?: ReturnType<typeof setInterval>
  private failures = 0
  private disposed = false
  restoreFailed = false

  constructor(private readonly win: BrowserWindow, private readonly hooks: WallpaperHooks) {}

  /** 直到确认脱离并还原几何，都不向外报告窗口模式。 */
  get enabled(): boolean {
    return !!this.attachment
  }

  private get alive(): boolean {
    return !this.disposed && !this.win.isDestroyed()
  }

  async toggle(): Promise<boolean> {
    await this.setEnabled(!this.requested)
    return this.enabled
  }

  /** 连点只改变最终目标。所有调用者都等同一轮切换完成，避免等待期间提前 show。 */
  setEnabled(want: boolean): Promise<void> {
    this.requested = want
    this.transition ??= Promise.resolve().then(async () => {
      try {
        while (this.alive && this.requested !== this.enabled) {
          const problem = this.requested ? await this.enter() : await this.leave()
          if (!this.alive) return
          if (problem) this.requested = this.enabled
          this.hooks.publish()
          if (problem) this.hooks.warn(problem)
        }
      } finally {
        this.transition = undefined
      }
    })
    return this.transition
  }

  private async enter(): Promise<string | undefined> {
    if (!isWallpaperAvailable()) return getUnavailableReason() ?? '原生壁纸模块不可用'
    const win = this.win
    this.hooks.captureGeometry()
    let problem: string
    try {
      win.setAspectRatio(0)
      win.setAlwaysOnTop(false)
      if (win.isMinimized()) win.restore()
      const result = attachWallpaper(win)
      this.attachment = result.attachment
      if (!result.ok) {
        problem = result.reason
      } else {
        const fit = fitWallpaperWindow(win, result.attachment.layer)
        if (fit.ok) {
          win.setSkipTaskbar(true)
          win.setVisibleOnAllWorkspaces(true)
          if (!win.isVisible()) win.showInactive()
          this.startGuard()
          return
        }
        problem = fit.reason ?? '壁纸无法铺满桌面'
      }
    } catch (err) {
      problem = String(err)
    }

    if (!this.alive) return
    if (this.attachment) return (await this.leave()) ?? problem
    // 连 SetParent 都没执行，无需修改桌面。全屏标志由还原点决定。
    this.hooks.restoreGeometry()
    return problem
  }

  private async leave(): Promise<string | undefined> {
    this.stopGuard()
    const { win, attachment } = this
    if (!attachment) return
    let reason = '无法确认窗口已脱离桌面'
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        if (win.isVisible()) win.hide()
        const result = detachWallpaper(win, attachment)
        if (result.reason) reason = result.reason
        // Windows 需要一点时间才能接受顶层窗口尺寸。等待期间不能清除挂载记录。
        await waitForDesktop()
        if (!this.alive) return
        if (!result.ok || getWindowParent(win) !== attachment.originalParent) continue

        win.setVisibleOnAllWorkspaces(false)
        win.setSkipTaskbar(false)
        win.setAlwaysOnTop(false)
        this.hooks.restoreGeometry()
        if (!win.isVisible()) win.showInactive()
        this.attachment = undefined
        this.restoreFailed = false
        resetWallpaper()
        return
      } catch (err) {
        if (!this.alive) return
        reason = String(err)
      }
    }

    // 无法确认脱离，保留原始还原点、挂载记录和托盘重试入口。不要把全屏窗口推到前台。
    this.restoreFailed = true
    return reason
  }

  /** 只有返回 true 才能解锁或打开管理面板。 */
  restoreWindow(): Promise<boolean> {
    if (!this.alive) return Promise.resolve(false)
    if (!this.attachment && !this.transition) this.attachment = readWallpaperAttachment(this.win)
    const done = this.setEnabled(false)
    this.restoring ??= done.then(() => {
      if (!this.alive || this.enabled || this.requested) return false
      if (this.win.isMinimized()) this.win.restore()
      if (!this.win.isVisible()) this.win.show()
      this.win.focus()
      return true
    }).finally(() => { this.restoring = undefined })
    return this.restoring
  }

  private startGuard(): void {
    this.stopGuard()
    this.failures = 0
    let ticks = 0
    this.guard = setInterval(() => {
      this.refit(++ticks % 5 === 0)
      if (this.alive && !this.transition) this.hooks.checkPower()
    }, 1000)
  }

  private stopGuard(): void {
    if (this.guard) clearInterval(this.guard)
    this.guard = undefined
  }

  /** 每秒核对实际父窗口，每五秒及显示器变化时再枚举确认目标层。 */
  refit(checkLayer = true): void {
    if (!this.alive || !this.guard || this.transition) return
    try {
      this.checkAndFit(checkLayer)
    } catch (err) {
      this.failedFit(String(err))
    }
  }

  private checkAndFit(checkLayer: boolean): void {
    const { attachment, win } = this
    if (!attachment) return

    let layer = attachment.layer
    const parent = getWindowParent(win)
    const check = checkLayer || this.failures > 0
    const lost = parent !== layer || (check && getWallpaperLayer() !== layer)
    if (lost) {
      // 旧层已失效。先藏好窗口，避免把顶层窗口误铺到图标上面。
      if (win.isVisible()) win.hide()
      const retry = attachWallpaper(win, attachment)
      if (!retry.ok) {
        this.failedFit(retry.reason)
        return
      }
      this.attachment = retry.attachment
      layer = retry.attachment.layer
    }

    const fit = fitWallpaperWindow(win, layer)
    if (!fit.ok) {
      this.failedFit(fit.reason ?? '壁纸无法铺满桌面')
      return
    }
    if ((lost || this.failures > 0) && !win.isVisible()) win.showInactive()
    this.failures = 0
  }

  private failedFit(reason: string): void {
    console.warn('[wallpaper] 贴合失败:', reason)
    if (++this.failures < MAX_ATTEMPTS) return
    this.stopGuard()
    void this.setEnabled(false).then(() => {
      if (this.alive && !this.enabled) this.hooks.warn(reason)
    })
  }

  /** before-quit 不能等待异步还原，关闭中的窗口也不能再被延迟任务显示出来。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopGuard()
    if (this.win.isDestroyed()) return
    const attachment = this.attachment ?? readWallpaperAttachment(this.win)
    if (!attachment) return
    if (this.win.isVisible()) this.win.hide()
    this.win.setAlwaysOnTop(false)
    const result = detachWallpaper(this.win, attachment)
    if (result.ok) resetWallpaper()
    else console.warn('[wallpaper] 退出前未能脱离桌面:', result.reason)
  }
}
