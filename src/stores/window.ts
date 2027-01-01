/**
 * Window store —— 窗口：最大化 / 全屏 / 壁纸模式 / 锁定 / 标题栏拖拽 / 快捷键。
 *
 * 状态与动作都只属于这一个业务域；跨域访问通过 getters 里那几个 `xxxStore`
 * 指针拿到别的 store 实例（惰性求值，所以模块之间可以互相 import 而不成环）。
 */
import { defineStore } from 'pinia';
import type { AppData } from '../types/app';
import { ElMessage } from 'element-plus';
import electronApi from '../api/electron';

import { usePlaybackStore } from './playback';
import { useUiStore } from './ui';

/**
 * 长按左右方向键：一次跳多少秒、多久跳一次
 *
 * 节奏交给自己的定时器，不用系统的按键重复：`keydown` 的重复速率是用户在系统设置里
 * 调的（默认 500ms 起、之后约 30ms），既不能保证 100ms，也完全不受我们控制。
 */
const SEEK_STEP_S = 10;
const SEEK_HOLD_INTERVAL_MS = 100;
/**
 * 时间提示最短刷新间隔
 *
 * 100ms 一条 `ElMessage` 会刷屏（还排队）。但也不能不更新 —— 用户长按时盯着的
 * 就是这个数在跳。折中：跳的频率不变，提示 150ms 刷一条。
 */
const SEEK_TOAST_INTERVAL_MS = 150;

/** 长按的重复定时器（模块级：它不是界面状态，没必要进 store 快照） */
let seekHoldTimer: ReturnType<typeof setInterval> | null = null;
/** 当前这条「时间」提示，刷新时先关掉再弹，避免 100ms 叠一屏 */
let seekToast: { close: () => void } | null = null;
let seekToastAt = 0;
/**
 * 长按期间累积到的落点（`null` = 没在累加）
 *
 * ★ 按住时**不真跳**，只在松手那一下 `changeTime` 过去。
 * 每 100ms 真 seek 一次，dash/MSE 会一直卡在 `seeking`（要清缓冲重新取分片），
 * 画面看着像抽搐，而且一次长按等于几十次无用的解码器打断。
 */
let seekHoldTarget: number | null = null;

const clearSeekTimer = (): void => {
  if (seekHoldTimer) {
    clearInterval(seekHoldTimer);
    seekHoldTimer = null;
  }
};

const clearSeekToast = (): void => {
  seekToast?.close();
  seekToast = null;
  seekToastAt = 0;
};

/** ===== state ===== */
export type WindowState = Pick<
  AppData,
  'isMaximized' | 'isFullscreen' | 'wallpaperEnabled' | 'locked' | 'trayMenuOpen' | 'isDragging' | 'dragStarted' | 'dragReady' | 'dragStartX' | 'dragStartY' | 'dragOffsetX' | 'dragOffsetY' | '_pendingMoveX' | '_pendingMoveY' | '_moveFramePending' | 'removeMaximizedListener' | 'removeFullscreenListener' | 'removeWallpaperState' | 'removeWallpaperUnavailable' | '_lockedByFullscreen'
>;

export const windowState = (): WindowState => ({
  isMaximized: false,

  isFullscreen: false,

  wallpaperEnabled: false,

  /** 界面锁定（只留左下锁定 + 右下全屏两个按钮），快捷键 S 或左下角按钮切换 */
  locked: false,

  /** 自绘托盘菜单是否正开着（开着时吞掉窗口内点击） */
  trayMenuOpen: false,

  isDragging: false,

  dragStarted: false,

  dragReady: false,

  dragStartX: 0,

  dragStartY: 0,

  dragOffsetX: 0,

  dragOffsetY: 0,

  _pendingMoveX: 0,

  _pendingMoveY: 0,

  _moveFramePending: false,

  removeMaximizedListener: null,

  removeFullscreenListener: null,

  removeWallpaperState: null,

  removeWallpaperUnavailable: null,

  /** 当前这次锁定是「进全屏自动锁的」，退出全屏时要跟着解开（手工锁的不动） */
  _lockedByFullscreen: false,
});

/** ===== getters ===== */
export interface WindowGetters {
  readonly playbackStore: ReturnType<typeof usePlaybackStore>;
  readonly uiStore: ReturnType<typeof useUiStore>;

}

export type WindowGetterFns = { [K in keyof WindowGetters]: () => WindowGetters[K] };

export const windowGetters: ThisType<WindowContext> = {
  playbackStore: () => usePlaybackStore(),
  uiStore: () => useUiStore(),

};

/** ===== actions ===== */
export interface WindowActions {
  toggleWallpaper(): Promise<void>;
  winMinimize(): void;
  winMaximize(): void;
  winClose(): void;
  onTitlebarMouseDown(e: MouseEvent): void;
  onTitlebarDblClick(e: MouseEvent): void;
  onDocMouseMove(e: MouseEvent): void;
  onDocMouseUp(e: MouseEvent): void;
  toggleFullscreen(): Promise<void>;
  toggleLock(force?: boolean): void;
  anyDialogOpen(): boolean;
  handleKeydown(e: KeyboardEvent): void;
  handleKeyup(e: KeyboardEvent): void;
  /** 开始长按快进 / 快退（`dir`：1 = 向后，-1 = 向前） */
  startSeekHold(dir: 1 | -1): void;
  /** 结束长按：停定时器、收掉那条时间提示 */
  stopSeekHold(): void;
  /** 跳一步并刷新时间提示（长按期间被定时器反复调用） */
  seekStep(dir: 1 | -1): void;
}

export type WindowContext = WindowState & WindowGetters & WindowActions;

export const windowActions: ThisType<WindowContext> = {
  async toggleWallpaper(): Promise<void> {
    this.wallpaperEnabled = await electronApi.wallpaperToggle();
  },

  winMinimize(): void {
    electronApi.winMinimize();
  },

  winMaximize(): void {
    if (this.isFullscreen) this.toggleFullscreen();
    else electronApi.winMaximize();
  },

  winClose(): void {
    electronApi.winClose();
  },

  /**
   * 标题栏按下 = 开始拖动
   *
   * 全屏和壁纸模式下都不拖：
   *  - 壁纸模式：窗口是桌面的一部分，拖动没有意义，标题栏本来也隐藏了；
   *  - 全屏：和原生全屏一致（用户要求），只能按 F / Esc / 右下角按钮退出全屏。
   *    以前这里是允许的，拖一下就会「退出全屏」，很容易误触。
   */
  onTitlebarMouseDown(e: MouseEvent): void {
    if (e.button !== 0 || this.wallpaperEnabled || this.isFullscreen) return;
    this.isDragging = true;
    this.dragStarted = false;
    this.dragReady = false;
    this.dragStartX = e.screenX;
    this.dragStartY = e.screenY;
  },

  onTitlebarDblClick(e: MouseEvent): void {
    if (e.button !== 0 || this.wallpaperEnabled || this.isFullscreen) return;
    this.isDragging = false;
    electronApi.winMaximize();
  },

  onDocMouseMove(e: MouseEvent): void {
    if (!this.isDragging) return;
    if (!this.dragStarted) {
      const dx = Math.abs(e.screenX - this.dragStartX);
      const dy = Math.abs(e.screenY - this.dragStartY);
      if (dx < 5 && dy < 5) return;
      this.dragStarted = true;
      this.dragReady = false;
      electronApi.winStartDrag().then((info) => {
        if (info) {
          this.dragOffsetX = info.offsetX;
          this.dragOffsetY = info.offsetY;
          this.dragReady = true;
        }
      });
      return;
    }
    if (!this.dragReady) return;
    this._pendingMoveX = e.screenX - this.dragOffsetX;
    this._pendingMoveY = e.screenY - this.dragOffsetY;
    if (!this._moveFramePending) {
      this._moveFramePending = true;
      requestAnimationFrame(() => {
        this._moveFramePending = false;
        electronApi.winMoveWindow(this._pendingMoveX, this._pendingMoveY);
      });
    }
  },

  onDocMouseUp(e: MouseEvent): void {
    if (!this.isDragging) return;
    this.isDragging = false;
    if (this.dragStarted && this.dragReady) {
      electronApi.winGetScreenWorkArea().then((workArea) => {
        if (workArea && e.screenY <= workArea.y + 8 && !this.isMaximized) {
          electronApi.winMaximize();
        }
      });
    }
  },

  async toggleFullscreen(): Promise<void> {
    this.isFullscreen = await electronApi.winToggleFullscreen();
    ElMessage.info(
      this.isFullscreen
        ? '进入全屏,按esc或F键可以退出全屏'
        : '退出全屏,按F键可以再次进入全屏',
    );
  },

  /**
   * 锁定 / 解锁
   *
   * 锁定 = 把标题栏、控制栏、歌单入口全藏起来（`.wm-hidden`），窗口只剩画面，
   * 只留左下（锁定）和右下（全屏）两个按钮 —— 那俩是唯一的解锁入口，不能一起藏。
   * 快捷键 S 走同一个方法。
   *
   * 提示文案照全屏那条抄（同样的语气与「按 X 可以…」结构）。
   */
  toggleLock(force?: boolean): void {
    const next = typeof force === 'boolean' ? force : !this.locked;
    if (next === this.locked) return;
    this.locked = next;
    // 手工解锁之后就别再让「退出全屏」把它又改回去
    if (!next) this._lockedByFullscreen = false;
    ElMessage.info(
      next ? '已锁定,按S键或点左下角按钮可以解锁' : '已解锁,按S键可以再次锁定',
    );
  },

  /**
   * 有没有弹窗开着
   *
   * 弹窗是模态的（遮罩挡住整窗），这时按 S 锁定会在弹窗底下藏界面，
   * 所以快捷键在这种情况下直接不响应 —— 锁定按钮本来也点不到。
   */
  anyDialogOpen(): boolean {
    return (
      this.playbackStore.interruption?.open === true ||
      this.uiStore.listType !== 'none' ||
      this.uiStore.playlistManagerVisible ||
      this.uiStore.settingsVisible ||
      this.uiStore.aboutVisible ||
      this.uiStore.addVideoVisible
    );
  },

  handleKeydown(e: KeyboardEvent): void {
    if (e.target instanceof HTMLElement) {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
    }
    if (this.wallpaperEnabled || this.playbackStore.interruption?.open) return;
  
    switch (e.code) {
      case 'Space':
        e.preventDefault();
        this.playbackStore.playControl();
        break;
      case 'ArrowUp':
        e.preventDefault();
        this.playbackStore.changeVolume(Math.min(100, this.playbackStore.currentVolume + 5));
        ElMessage.success(`当前音量:${this.playbackStore.currentVolume}`);
        break;
      case 'ArrowDown':
        e.preventDefault();
        this.playbackStore.changeVolume(Math.max(0, this.playbackStore.currentVolume - 5));
        ElMessage.success(`当前音量:${this.playbackStore.currentVolume}`);
        break;
      case 'ArrowRight':
      case 'ArrowLeft': {
        e.preventDefault();
        /**
         * 系统的按键重复（`e.repeat`）不接力：节奏已经交给 `startSeekHold` 的定时器，
         * 两条一起跑会变成「系统重复 + 100ms 定时器」叠加，越按跳得越快。
         */
        if (e.repeat) break;
        this.startSeekHold(e.code === 'ArrowRight' ? 1 : -1);
        break;
      }
      case 'KeyF':
        e.preventDefault();
        this.toggleFullscreen();
        break;
      case 'KeyS':
        // 锁定 / 解锁；输入框里打字不受影响（上面挡掉了 INPUT/TEXTAREA），
        // 弹窗开着时也不响应（模态遮罩下按 S 会在弹窗背后藏界面）
        if (this.anyDialogOpen()) break;
        e.preventDefault();
        this.toggleLock();
        break;
      case 'Escape':
        e.preventDefault();
        if (this.isFullscreen) this.toggleFullscreen();
        break;
    }
  },

  handleKeyup(e: KeyboardEvent): void {
    if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') this.stopSeekHold();
  },

  /**
   * 长按开始：先算一步落点，再挂上 100ms 的重复
   *
   * 「先算一步」是刻意的：轻点一下（按下就松开）也应该跳 10 秒，
   * 不能因为没到 100ms 就什么都不做。
   */
  startSeekHold(dir: 1 | -1): void {
    clearSeekTimer();
    clearSeekToast();
    seekHoldTarget = null;
    /** 上一轮要是没提交（比如窗口失去焦点），先把界面拉回真实位置 */
    this.playbackStore.cancelSeekPreview();
    this.seekStep(dir);
    seekHoldTimer = setInterval(() => this.seekStep(dir), SEEK_HOLD_INTERVAL_MS);
  },

  /**
   * 结束长按：**这时候才真的跳**
   *
   * 按住期间只把界面（时间 + 进度条）推到预览落点，视频原地不动 —— 每 100ms
   * 真 seek 一次，dash/MSE 会一直卡在 `seeking`（要清缓冲重新取分片），
   * 网络请求也跟着刷。松手一次 `changeTime` 过去，走的是和拖进度条同一条路。
   */
  stopSeekHold(): void {
    clearSeekTimer();
    clearSeekToast();
    const target = seekHoldTarget;
    seekHoldTarget = null;
    if (target === null) {
      this.playbackStore.cancelSeekPreview();
      return;
    }
    this.playbackStore.commitSeekPreview();
  },

  /**
   * 往落点方向再走一步（只算位置，不碰视频）
   *
   * ★ 基准只用 `seekHoldTarget` / store 的 `currentTime`，**绝不读 `el.currentTime`**
   *
   * 踩过的坑：原来第一次步进（`seekHoldTarget` 还是 null）会拿 `<video>` 的
   * `currentTime` 当基准。而上一次长按提交、视频正在 seek 的那个瞬间，
   * `el.currentTime` 会短暂返回 **0**（数据还没到，播放器把位置当未知）——
   * 于是第二次长按从 0 起算，一跳就回到开头。日志里的现场正是
   * `t=111.6` 之后 4 毫秒变成 `t=0.0`。
   *
   * store 的 `currentTime` 是「用户认知的位置」：`changeTime` 会立刻写回，
   * 进度条显示的也是它，拿它当基准才是对的。
   */
  seekStep(dir: 1 | -1): void {
    const playback = this.playbackStore;
    /** 时长还没就绪（正在解析 / 缓冲）时不跳，否则夹出来的位置没有意义 */
    if (!playback.duration) return;
    const base = seekHoldTarget ?? playback.currentTime;
    const duration = playback.duration;
    const next = Math.max(0, Math.min(duration, base + dir * SEEK_STEP_S));
    /** 已经顶到 0 / 片尾：停掉重复，落点留着等松手提交 */
    if (next === base) {
      clearSeekTimer();
      if (seekHoldTarget === null) seekHoldTarget = next;
      return;
    }
    seekHoldTarget = next;
    /** 进度条 / 时间跟着走（只是预览，视频还在原地） */
    playback.previewSeek(next);

    const now = Date.now();
    if (now - seekToastAt < SEEK_TOAST_INTERVAL_MS) return;
    seekToastAt = now;
    /** 先关再弹：100ms 一条会叠成一列，看着像卡住了 */
    seekToast?.close();
    seekToast = ElMessage.success(
      `${playback.formatTime(next)}/${playback.formatTime(duration)}`,
    );
  }
};

export const useWindowStore = defineStore<
  'window',
  WindowState,
  WindowGetterFns,
  WindowActions
>('window', {
  state: windowState,
  getters: windowGetters as never,
  actions: windowActions as WindowActions,
});

/** 组件侧需要标注 store 类型时用它 */
export type WindowStore = ReturnType<typeof useWindowStore>;
