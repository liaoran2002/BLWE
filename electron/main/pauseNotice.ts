import { Notification } from 'electron'
import { pauseReasons, type PauseReason } from '@common/playbackPause'

/** 托盘会反复收到同一次暂停的状态。仅在原因变化且主窗口不可操作时发系统通知。 */
export class PauseNotice {
  private reason: PauseReason | null = null
  private notice?: Notification

  get heading(): string {
    return this.reason ? pauseReasons[this.reason][0] : ''
  }

  update(reason: PauseReason | null, background: boolean, restore: () => Promise<void>): void {
    if (reason !== null && !Object.hasOwn(pauseReasons, reason)) return
    if (reason === this.reason) return
    this.reason = reason
    try {
      this.notice?.close()
      this.notice = undefined
      if (!reason || !background || !Notification.isSupported()) return
      const notice = new Notification({ title: '播放已暂停', body: this.heading, silent: true })
      this.notice = notice
      notice.on('click', () => {
        if (this.notice === notice) void restore()
      })
      notice.show()
    } catch {
      console.warn('[player] 无法显示系统通知，可在播放器内查看暂停原因')
    }
  }
}
