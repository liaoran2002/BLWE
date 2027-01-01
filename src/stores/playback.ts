/**
 * Playback store 负责播放状态与引擎回调。A/B 循环、缓冲恢复和预热动作各自维护。
 *
 * 状态与动作都只属于这一个业务域；跨域访问通过 getters 里那几个 `xxxStore`
 * 指针拿到别的 store 实例（惰性求值，所以模块之间可以互相 import 而不成环）。
 */
import { defineStore } from 'pinia';
import { songId } from '@common/types/playlist';
import { isVideoItem, keyOf } from '../types/playItem';
import type { PlayItem } from '../types/playItem';
import type { VideoElement, VideoControlAction, AppData } from '../types/app';
import { ElMessage, ElMessageBox } from 'element-plus';
import defaultSetting from '@common/defaultSetting';
import electronApi from '../api/electron';
import type { QualityOptionsPayload, DashStreamsPayload } from '@common/types/ipc';
import { markRaw, nextTick, watch } from 'vue';
import { canContinue, failureReason, pauseReasons, type PauseReason } from '../utils/playbackIssue';
import { PLAY_LOOP_MODES } from '@common/constants';
import { qualityLabelOf } from '../utils/videoQuality';
import { OV_MAX_AUTO_SKIP } from './constants';
import { PlaybackEngine } from '../utils/playbackEngine';
import type { LoadOptions, ResolvedStream } from '../utils/playbackEngine';
import { normalizeImageUrl } from '../utils/image';
import { abLoopActions, type AbLoopActions } from './playback/abLoop';
import { bufferActions, type BufferActions } from './playback/buffer';
import { warmActions, type WarmActions } from './playback/warm';

import { usePlaylistStore } from './playlists';
import { useQueueStore } from './queue';
import { useSessionStore } from './session';
import { useSettingStore } from './setting';
import { useSleepStore } from './sleep';
import { useSystemStore } from './system';
import { useUiStore } from './ui';
import { useVideoListStore } from './videoLists';
import { useWindowStore } from './window';

/** ===== state ===== */
export interface PlaybackState extends Pick<
  AppData,
  'engine' | 'videoPic' | 'videoQuality' | 'videoQualityDesc' | 'videoQualityPixels' | 'audioQuality' | 'audioQualityDesc' | 'qualityOptions' | 'selectedQn' | 'selectedAudioId' | 'videoUrl' | 'dashSource' | 'currentBvid' | 'currentVolume' | 'currentTime' | 'duration' | 'isMuted' | 'paused' | 'lastNonZeroVolume' | '_videoErrorCount' | 'currentBvidIsLocal' | 'seekAfterLoad' | 'seekAfterLoadFor' | '_seekPreview' | 'abEnabled' | 'abA' | 'abB' | '_abDragging' | '_abTimer' | 'buffering' | 'bufferPercent' | 'bufferSeconds' | 'bufferedRanges' | '_bufferTimer' | '_endWatchTimer' | '_bufferOverlayTimer' | '_warm' | '_warmed' | '_warming' | '_warmTries' | '_warmFailed' | '_warmRetryAt' | '_warmEl' | '_warmSession' | '_warmTimer' | '_lastProgressAt' | '_progressPos' | '_endStallHandled' | '_stallSince' | '_stallRecoveries' | '_stallGivenUp' | '_localStallReloaded' | '_stallUrlIndex' | '_stallQualityDrops'
> {
  /** `<video>` 元素（markRaw 持有，DOM 节点绝不能进响应式系统） */
  _videoHolder: { el: VideoElement | null };
  interruption: { reason: PauseReason; detail?: string; at: number; open: boolean } | null;
  _resumeBvid: string;
  _awaitingFrame: boolean;
  _rememberOnLoad: boolean;
  _recovering: boolean;
  _cancelEnd: (() => void) | null;
  _warmTarget: Record<'next' | 'prev', string>;
  _warmRequest: Record<'next' | 'prev', number>;
  /** bootstrap 里建立的 watch 的退订函数 */
  _stopWatchers: (() => void)[];
}

export const playbackState = (): PlaybackState => ({
  _videoHolder: markRaw({ el: null }),
  interruption: null,
  _resumeBvid: '',
  _awaitingFrame: false,
  _rememberOnLoad: false,
  _recovering: false,
  _cancelEnd: null,
  _warmTarget: { next: '', prev: '' },
  _warmRequest: { next: 0, prev: 0 },

  _stopWatchers: [],

  /** 播放引擎（markRaw 持有，避免被 Vue 代理 —— 它自带令牌与 MSE 会话） */
  engine: null as PlaybackEngine | null,

  /**
   * 正在播的那个视频的封面（主进程回传）
   *
   * 不能只靠 `videoList` 里查：`selectedBvid` 可能不在本次搜索结果里，
   * 而且缓存里的条目可能缺 `pic`，那时封面就空了。
   */
  videoPic: '',

  /** 正在播的视频清晰度短标签（playurl 响应报的档位），例如 1080P */
  videoQuality: '',

  /** 清晰度完整描述（playurl 的 new_description），例如 1080P 高清 */
  videoQualityDesc: '',

  /** `<video>` 实际解码出的分辨率，仅用于悬浮提示交叉印证 */
  videoQualityPixels: '',

  /** 正在播的音频流音质（playurl 响应报的档位），例如 192K */
  audioQuality: '',

  /** 音质完整描述，例如 192K 高音质 */
  audioQualityDesc: '',

  /** 这个视频当前可选的清晰度 / 音质（播放器上的切换菜单用） */
  qualityOptions: null as QualityOptionsPayload | null,

  /** 本次会话手动选过的清晰度（null 表示用设置里的默认值） */
  selectedQn: null as number | null,

  /** 本次会话手动选过的音质 */
  selectedAudioId: null as number | null,

  videoUrl: '',

  /** dash 双轨信息（非空时用 MSE 播放，取不到高清时才退回 durl） */
  dashSource: null as DashStreamsPayload | null,

  /** 正在播的视频 bvid（`currentVideoIndex` 可能是 -1，所以单独记一个） */
  currentBvid: '',

  currentVolume: 70,

  currentTime: 0,

  duration: 0,

  isMuted: false,

  paused: false,

  lastNonZeroVolume: 0,

  /** 同一条视频只自动重取一次媒体地址，再失败就暂停并给出重试入口 */
  _videoErrorCount: 0,

  /**
   * 正在播的这条是不是**本地文件**
   *
   * 由 `api:resolveVideo` 回的 `isLocal` 决定，渲染层**不自己看 `lf_` 前缀** ——
   * 那是主进程的命名细节，改一次就得全渲染层跟着改。
   *
   * 用途只有一个：`<video>` 报错时分开处理 —— 本地文件只有「丢了」和
   * 「解不出来」两种可能，不该走某站那套「跳过缓存重试 → 跳下一条」。
   */
  currentBvidIsLocal: false,

  /** 视频加载完成后要跳转到的秒数（续播用） */
  seekAfterLoad: 0,

  /**
   * `seekAfterLoad` 是为哪一首歌设的
   *
   * 这个字段必须一起带上：`seekAfterLoad` 是跨源共享的，
   * 若切歌后还拿旧的秒数去 seek，短一点的歌会直接被定位到 duration 之外。
   */
  seekAfterLoadFor: '',

  /** 长按快进的预览落点（`null` = 没在预览），见 `AppData._seekPreview` */
  _seekPreview: null,

  /** A/B 区间循环：默认关，区间为空 —— 点亮那一刻才置成 0 ~ 片长 */
  abEnabled: false,

  abA: 0,

  abB: 0,

  _abDragging: false,

  _abTimer: null,

  /** 是否正在缓冲（切换清晰度 / 切歌时 MSE 重新拉流的那段） */
  buffering: false,

  /** 缓冲进度百分比（0-100，朝「够播」推进） */
  bufferPercent: 0,

  /** 播放位置之后已缓冲的秒数 */
  bufferSeconds: 0,

  /** 已加载的区间（进度条上那条暗一点的「已缓存」），见 `AppData.bufferedRanges` */
  bufferedRanges: [] as { start: number; end: number }[],

  /** 缓冲百分比的定时刷新句柄（只在缓冲期间跑） */
  _bufferTimer: null as ReturnType<typeof setInterval> | null,

  /** 片尾看门狗：每秒检查一次「缓冲到底但没触发 ended」 */
  _endWatchTimer: null as ReturnType<typeof setInterval> | null,

  /** 换源时延迟显示缓冲提示的定时器 */
  _bufferOverlayTimer: null as ReturnType<typeof setTimeout> | null,

  /** 预热槽位：上一首 / 下一首各一个 */
  _warm: { next: null, prev: null } as AppData['_warm'],

  /**
   * 某个方向是否已经「热」过了
   *
   * 必须有这个标志：预热媒体只拉 2 秒就 `stopWarmMedia()`，而 `_warm[dir]`（接口结果）
   * 还要留着给切歌用 —— 只看 `_warmSession/_warmTimer` 的话，心跳每秒都会认为
   * 「这个方向还没预热」，于是**每 3 秒重建一次 MediaSource 并重新拉流**，
   * 一首歌下来几十次（next/prev 各一份），白白吃带宽和 CPU。
   * 只在 `clearWarm`（切进那首 / 换歌单）里清掉。
   */
  _warmed: { next: false, prev: false },

  _warming: { next: false, prev: false },

  /**
   * 某个方向的预热**失败了几次**（用来实现「重试 3 次、间隔 3 秒」）
   *
   * 为什么需要它：心跳每秒都会调 `warmApi`，而搜不到视频时不能靠 `_warm[dir]`
   * 拦截（那个槽位是空的）—— 没有这个计数就会**每秒重试一次真网络请求**，
   * 一直不停（用户反馈「日志刷了几十行、界面卡住」就是这么来的）。
   *
   * 达到上限后设置 `_warmFailed[dir]`，切换预热目标时重置。
   */
  _warmTries: { next: 0, prev: 0 },

  /** 某个方向的预热结果是否已彻底失败（不再重试，等换歌清掉） */
  _warmFailed: { next: false, prev: false },

  /** 上次预热失败的时间戳（配合 `WARM_RETRY_DELAY_MS` 实现「间隔 3 秒」） */
  _warmRetryAt: { next: 0, prev: 0 },

  _warmEl: { next: null, prev: null } as AppData['_warmEl'],

  _warmSession: { next: null, prev: null } as AppData['_warmSession'],

  _warmTimer: { next: null, prev: null } as AppData['_warmTimer'],

  /** 播放位置最后一次前进的时间戳 */
  _lastProgressAt: 0,

  /** 最后一次记录到的播放位置（判断有没有前进） */
  _progressPos: 0,

  /** 本次源已经按「播完」处理过，避免看门狗重复触发 */
  _endStallHandled: false,

  /** 停滞看门狗的起始时间戳（0 = 当前没在停滞） */
  _stallSince: 0,

  /** 本次停滞已经恢复过几次（真的开始播了就清零） */
  _stallRecoveries: 0,

  /** 单曲歌单下反复停滞：已放弃这条流，不再周期性告警 */
  _stallGivenUp: false,

  /**
   * 本地文件这次停滞**已经原地重载过一次**
   *
   * 本地文件没有备用源可换，恢复手段只有"重新打开这个文件"。给一次机会就够了：
   * 重载后还卡，说明是真读不动，得说实话而不是无限重试。换条时复位。
   */
  _localStallReloaded: false,


  /** 卡顿恢复链：当前试到第几个备用源（0 = 主地址） */
  _stallUrlIndex: 0,

  /** 卡顿恢复链：已经降了几档清晰度（最多 3 档） */
  _stallQualityDrops: 0,
});

/** ===== getters ===== */
export interface PlaybackGetters {
  readonly playlistsStore: ReturnType<typeof usePlaylistStore>;
  readonly queueStore: ReturnType<typeof useQueueStore>;
  readonly sessionStore: ReturnType<typeof useSessionStore>;
  readonly settingStore: ReturnType<typeof useSettingStore>;
  readonly sleepStore: ReturnType<typeof useSleepStore>;
  readonly systemStore: ReturnType<typeof useSystemStore>;
  readonly uiStore: ReturnType<typeof useUiStore>;
  readonly videoListsStore: ReturnType<typeof useVideoListStore>;
  readonly windowStore: ReturnType<typeof useWindowStore>;
  readonly videoQualityDetail: string;
  readonly audioQualityDetail: string;
  readonly ringLength: number;
  readonly ringOffset: number;
  readonly bufferSubText: string;
  readonly currentVideoQn: number | null;
  readonly currentAudioId: number | null;
}

export type PlaybackGetterFns = { [K in keyof PlaybackGetters]: () => PlaybackGetters[K] };

export const playbackGetters: ThisType<PlaybackContext> = {
  playlistsStore: () => usePlaylistStore(),
  queueStore: () => useQueueStore(),
  sessionStore: () => useSessionStore(),
  settingStore: () => useSettingStore(),
  sleepStore: () => useSleepStore(),
  systemStore: () => useSystemStore(),
  uiStore: () => useUiStore(),
  videoListsStore: () => useVideoListStore(),
  windowStore: () => useWindowStore(),
  /** 清晰度角标的悬浮提示：完整描述 + 实际解码分辨率 */
  videoQualityDetail(): string {
    if (!this.videoQuality) return '';
    const head = this.videoQualityDesc || this.videoQuality;
    return this.videoQualityPixels ? `${head}（${this.videoQualityPixels}）` : head;
  },

  /** 音质角标的悬浮提示 */
  audioQualityDetail(): string {
    if (!this.audioQuality) return '';
    return this.audioQualityDesc || this.audioQuality;
  },

  /** 缓冲圆环的周长（r = 15.5，SVG viewBox 36x36） */
  ringLength(): number {
    return 2 * Math.PI * 15.5;
  },

  /** 缓冲圆环的绘制偏移：百分比越大画得越满 */
  ringOffset(): number {
    return this.ringLength * (1 - Math.min(100, Math.max(0, this.bufferPercent)) / 100);
  },

  /**
   * 缓冲提示的副标题
   *
   * 把三个阶段分开说清楚，否则「0% 不动」和「99% 卡住」都会让人以为出问题了：
   *  - 还没拿到数据 -> 正在取流
   *  - 数据够了但解码器还没就绪 -> 即将播放
   *  - 其余 -> 报已缓冲秒数
   */
  bufferSubText(): string {
    if (this.bufferSeconds <= 0.05) return '正在获取视频流…';
    if (this.bufferPercent >= 95) return '即将开始播放…';
    return `已缓冲 ${this.bufferSeconds.toFixed(1)} 秒`;
  },

  /** 当前实际在播的清晰度代码；durl 兜底时没有 dash 信息，返回 null */
  currentVideoQn(): number | null {
    return this.dashSource?.videoId ?? null;
  },

  /** 当前实际在播的音频流 id；durl 兜底时为 null */
  currentAudioId(): number | null {
    return this.dashSource?.audioId ?? null;
  }
};

/** ===== actions ===== */
export interface PlaybackActions extends AbLoopActions, BufferActions, WarmActions {
  videoEl(): VideoElement | null;
  stopDashSession(): void;
  videoControl(event: VideoControlAction): void;
  playControl(): void;
  changeTime(time: number): void;
  /** 相对跳转（长按快进 / 快退、媒体键），返回实际落点 */
  seekBy(delta: number): number;
  /** 长按预览：界面上的时间与进度条推到 target，但**不动视频** */
  previewSeek(target: number): void;
  /** 松手：真正跳到预览落点（没有预览就什么都不做） */
  commitSeekPreview(): void;
  /** 放弃预览：界面拉回真实播放位置 */
  cancelSeekPreview(): void;
  changeVolume(volume: number): void;
  toggleMute(): void;
  formatTime(s: number): string;
  videoError(): Promise<void>;
  repairLocalFile(): Promise<void>;
  removeLocalItemFromList(bvid: string): Promise<void>;
  onVideoLoaded(): void;
  onVideoPlayStateChange(): void;
  videoUpDate(): void;
  prefetchNextListPage(): void;
  syncVideoQuality(): void;
  videoEnded(): void;
  loadPlaybackSource(): Promise<{
    kind: 'ov' | 'mv';
    id: string;
    name: string;
    songs: PlayItem[];
    index: number;
    lastPosition: number;
    resumeBvid?: string;
  } | null>;
  tryResume(): Promise<boolean>;
  restoreSongVideo(index: number, seekTo?: number, resumeBvid?: string): Promise<boolean>;
  createEngine(): void;
  playAt(index: number, options?: LoadOptions): Promise<boolean>;
  switchVersion(bvid: string): Promise<void>;
  playCandidate(bvid: string, options?: LoadOptions): Promise<void>;
  stepIndex(direction: 1 | -1): number;
  onEngineSwitch(index: number, item: PlayItem): void;
  onEngineStream(stream: ResolvedStream): void;
  onEngineEmpty(item: PlayItem, filtered: boolean): void;
  onEngineError(item: PlayItem, err: unknown, stage?: 'candidate' | 'fallback'): void;
  pauseWithReason(reason: PauseReason, detail?: string): void;
  retryPlayback(): Promise<void>;
  cancelPendingEnd(): void;
  fillDuration(bvid: string, seconds: number): void;
  clearNowPlaying(): void;
  playCurrent(seekTo?: number, resumeBvid?: string): void;
  next(): void;
  prev(): void;
  toggleMode(): void;
  getRandomNext(): number;
  getRandomPrev(): number;
  resetRandomList(): void;
  switchQuality(kind: 'video' | 'audio', id: number): Promise<void>;
  rememberSeekPoint(): void;
  fallbackToDurl(): void;
  currentVideoCover(): string | null;
  currentCover(): string | null;
}

export type PlaybackContext = PlaybackState & PlaybackGetters & PlaybackActions;

export const playbackActions: PlaybackActions & ThisType<PlaybackContext> = {
  ...abLoopActions,
  ...bufferActions,
  ...warmActions,
  /**
   * 取 <video> 元素
   *
   * Vue 的 $refs 是无类型的，这里统一收口成一个小工具方法，
   * 避免每处都写 (this.$refs.video as HTMLVideoElement)。
   */
  videoEl(): VideoElement | null {
    return (this._videoHolder.el) ?? null;
  },

  /** 停掉当前的 dash（MSE）会话，不动界面状态 */
  stopDashSession(): void {
    this.engine?.stop();
  },

  videoControl(event: VideoControlAction): void {
    /*
     * ⚠️ 这里**不需要**再判 `netBusy`
     *
     * 「会发请求」的只有 `before` / `next` 两个动作，而它们最终都会走到
     * `prev()` / `next()` —— 那两个函数**内部**已经统一守住了 `netBusy`
     * （见 `next()` 的注释）。在这里再判一次是重复的，而且容易让人误以为
     * 「守卫只在这个入口有效」。
     *
     * 模板里的 `@click="busy ? null : ..."` 是**另一回事**：那儿只负责
     * 给用户「点不动」的视觉反馈（灰掉 + not-allowed），不承担拦截职责。
     */
    switch (event) {
      case 'queue':
      case 'versions':
        this.uiStore.showList(event);
        break;
      case 'before':
        this.prev();
        break;
      case 'next':
        this.next();
        break;
      case 'playControls':
        this.playControl();
        break;
      case 'playMode':
        this.toggleMode();
        break;
    }
  },

  pauseWithReason(reason: PauseReason, detail?: string): void {
    this.cancelPendingEnd();
    const v = this.videoEl();
    const pending = this.seekAfterLoadFor === this.queueStore.currentKey ? this.seekAfterLoad : 0;
    const at = pending || (this.currentBvid ? v?.currentTime ?? this.currentTime : 0);
    this.interruption = { reason, detail, at, open: true };
    this._stallGivenUp = true;
    this._recovering = false;
    this.paused = true;
    v?.pause();
    this.clearBufferOverlayTimer();
    this.stopBufferTicker();
    this.buffering = false;
    this.systemStore.syncTrayState();
    this.systemStore.updateMediaSession();
    console.warn('[player] 已暂停', reason, this._awaitingFrame ? '首帧前' : this.currentBvid ? '播放中' : '取址', Math.floor(at));
  },

  async retryPlayback(): Promise<void> {
    const issue = this.interruption;
    if (!issue) return;
    const resume = canContinue(issue.reason);
    if (!resume && this.uiStore.netBusy) return;
    this.interruption = null;
    this._stallGivenUp = false;
    this._stallSince = this._stallRecoveries = this._stallUrlIndex = this._stallQualityDrops = 0;
    this._videoErrorCount = 0;
    this._lastProgressAt = Date.now();
    if (resume && this.currentBvid && !this.videoEl()?.error) {
      this.playControl();
      return;
    }
    if (!this.currentBvid) {
      await this.playAt(this.queueStore.currentIndex, { seekTo: issue.at, resumeBvid: this._resumeBvid, skipCache: true });
      return;
    }
    this._recovering = true;
    this.paused = false;
    this.systemStore.syncTrayState();
    this.seekAfterLoad = issue.at;
    this.seekAfterLoadFor = this.queueStore.currentKey;
    await this.engine?.playCandidate(this.currentBvid, { skipCache: true });
  },

  playControl(): void {
    this.cancelPendingEnd();
    if (this.interruption) {
      void this.retryPlayback();
      return;
    }
    const v = this.videoEl();
    if (!v) return;
    this.paused = !this.paused;
    if (this.paused) v.pause();
    else this.engine?.resume();
    this.systemStore.syncTrayState();
  },

  changeTime(time: number): void {
    this.cancelPendingEnd();
    if (this.interruption && !canContinue(this.interruption.reason)) return;
    const v = this.videoEl();
    if (!v || !this.currentBvid) return;
    if (this.paused) {
      this.playControl();
    }
    v.currentTime = time;
    /**
     * 立刻写回界面状态，别等 `timeupdate`
     *
     * `timeupdate` 大约 4Hz，而长按快进是 100ms 一次 —— 等它回写的话，
     * 界面上那个时间会比手指慢半秒，连按看着像「没动」。
     * 真实值后面还会被 `videoUpDate` 校正，这里只是先把反馈跟上。
     *
     * 它同时是下一次长按的起算基准：seek 途中 `<video>` 的 `currentTime`
     * 会短暂不可靠，`seekStep` 读的就是这个值。
     */
    this.currentTime = time;
  },

  /**
   * 相对当前位置跳 `delta` 秒（负数是往回）
   *
   * ⚠️ 基准取 `<video>` 的**实时** `currentTime`，不是 store 里的 `currentTime`：
   * 后者只在 `timeupdate` 里更新（约 4Hz），长按 100ms 连跳时，两次 timeupdate
   * 之间算出来的目标都是同一个 —— 现象就是「长按着，时间一直停在同一个数上」。
   *
   * 这也是媒体键（快退 / 快进）那条路以前的老毛病：连按几下只跳一次。
   *
   * @returns 实际跳到的位置（已夹到 0 ~ duration），调用方直接拿去显示
   */
  seekBy(delta: number): number {
    const v = this.videoEl();
    const base = v && Number.isFinite(v.currentTime) ? v.currentTime : this.currentTime;
    const total = this.duration || (v && Number.isFinite(v.duration) ? v.duration : 0);
    const target = Math.max(0, total > 0 ? Math.min(total, base + delta) : base + delta);
    if (!v) {
      this.currentTime = target;
      return target;
    }
    this.changeTime(target);
    return target;
  },

  /**
   * 长按快进的预览：**只动界面，不动视频**
   *
   * 进度条和时间都读 `currentTime`，所以这里直接写它；`videoUpDate` 看到
   * `_seekPreview` 非空就暂停回写，否则 `timeupdate`（约 4Hz）会把进度条
   * 拽回真实位置 —— 表现就是「按住时进度条不动」。
   */
  previewSeek(target: number): void {
    this._seekPreview = target;
    this.currentTime = target;
  },

  commitSeekPreview(): void {
    const target = this._seekPreview;
    this._seekPreview = null;
    if (target === null) return;
    this.changeTime(target);
  },

  /**
   * 放弃预览：**只清标记**，位置交给下一次 `timeupdate` 自己校正
   *
   * 这里刻意不拿 `el.currentTime` 回写 —— seek 途中它可能是中间态（甚至 0），
   * 写进去会污染界面，还会被长按当成起算基准。
   */
  cancelSeekPreview(): void {
    this._seekPreview = null;
  },

  changeVolume(volume: number): void {
    // 记住最后一个非零音量，供「解除静音」恢复使用。
    // 不能用子组件的 draggingVolume —— 那个只在拖动时才更新，
    // 点击静音时还停在初始值 0，会把音量"恢复"成 0。
    if (volume > 0) this.lastNonZeroVolume = volume;
    this.isMuted = volume == 0;
    // <video> 的 volume/muted 统一由上面的 settingStore watcher 落地，
    // 这里不重复写，避免两处状态不同步
    this.currentVolume = volume;
    // 用户改动音量 -> 写回主进程持久化（音量与静音状态一起写，保证两者不矛盾）
    this.settingStore.update({
      'player.volume': volume,
      'player.isMute': this.isMuted,
    });
    // 托盘菜单里的音量条要跟着变（菜单开着时）
    this.systemStore.syncTrayState();
  },

  /**
   * 静音 / 解除静音
   *
   * 由本组件决定音量（因为音量状态的权威在这里），
   * 子组件只负责上报「用户点了静音」。
   */
  toggleMute(): void {
    if (this.isMuted) {
      // 恢复：优先用上次的非零音量；没有历史就用默认音量，
      // 避免"恢复成 0"导致音量再也回不来
      const fallback = defaultSetting['player.volume'];
      const restore = this.lastNonZeroVolume > 0 ? this.lastNonZeroVolume : fallback;
      this.changeVolume(restore);
      ElMessage.success(`音量: ${restore}`);
    } else {
      this.changeVolume(0);
      ElMessage.success('已静音');
    }
  },

  formatTime(s: number): string {
    s = Math.floor(s || 0);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const p = (n: number): string => (n < 10 ? '0' + n : String(n));
    return h > 0 ? `${p(h)}:${p(m)}:${p(sec)}` : `${p(m)}:${p(sec)}`;
  },

  /**
   * 视频加载失败
   *
   * 修复要点：原来是无条件 `playCandidate(..., skipCache)` 重试，没有计数上限，
   * 一旦解析始终失败就是死循环。这里加失败计数：
   *  - 先跳过缓存重试一次（原意图）
   *  - 仍失败则停在当前条目，显示原因和操作入口
   */
  async videoError(): Promise<void> {
    // 切条时会清空归属标记，旧媒体元素的报错不能触发新条目的重试。
    if (this.queueStore.videoListKeyword !== this.queueStore.currentKey || this.interruption || this._recovering) return;
    console.warn('[player] 媒体加载失败', this._awaitingFrame ? '首帧前' : '播放中', this.videoEl()?.error?.code ?? 0);

    /**
     * **什么都没在播**时的报错没有归属，直接丢掉
     *
     * `clearNowPlaying()` 会把 `currentBvid` / `videoUrl` / `dashSource` 全清掉，
     * 却不碰 `videoListKeyword` / `currentKey`（两个都是空串）—— 所以上面那道
     * 「切歌窗口」守卫在这里恰好失效。这时迟到一声 `<video>` 的 error，会一路
     * 走到最后那档「已跳过」并 `next()`，把下一首本来正常的歌跳掉。
     *
     * 判定用「三个播放态字段全空」：任一非空都说明确实有一条流该负责这次失败。
     */
    if (!this.currentBvid && !this.videoUrl && !this.dashSource) return;
  
    /**
     * dash（MSE）出错时先退回 durl，别直接判成「视频加载失败」。
     *
     * MSE 的失败面比单文件播放宽得多（编码不支持、某个分片拉取失败、
     * buffer quota 超限……），这些都不代表视频本身坏了。
     * 退回 720P 混流至少能正常看，比跳歌好得多。
     */
    if (this.dashSource) {
      this._videoErrorCount = 0;
      ElMessage.warning('高清流播放失败，正在尝试备用线路');
      this.fallbackToDurl();
      return;
    }
  
    /**
     * ★ 本地文件：只有两种失败，别混进某站那套重试 / 跳过
     *
     * 「跳过缓存重试一次」对本地文件是纯浪费（没有缓存、没有签名过期），
     * 「跳下一条」更糟：文件只是被挪走了，用户要的是**指回去**，不是绕过它。
     *
     * 所以先问一句文件还在不在，再分三种：
     *  - **不在了**（播放中途被删 / 移走 / 盘掉了）→ 弹重新定位；
     *  - **还在但读不动**（`MEDIA_ERR_NETWORK`）→ 提示读取失败，让用户查盘 / 换文件；
     *  - **还在但解不出**（`DECODE` / `SRC_NOT_SUPPORTED`）→ 提示编码不支持。
     * 三种都是「说清楚就停住」，不要一边报错一边往下跳。
     */
    if (this.currentBvidIsLocal && this.currentBvid) {
      const bvid = this.currentBvid;
      this._videoErrorCount = 0;
      const stream = this.engine?.stream;
      const state = await electronApi.localVideoExists(bvid).catch(() => null);
      if (this.engine?.stream !== stream || this.interruption) return;
      const code = this.videoEl()?.error?.code;
      if (state && !state.exists) this.pauseWithReason('LOCAL_MISSING');
      else this.pauseWithReason(code === 3 || code === 4 ? 'DECODE' : 'LOCAL_READ');
      return;
    }

    // 媒体加载失败不代表视频已被删除。先刷新一次地址，再停住并说明原因。
    if (++this._videoErrorCount === 1 && this.currentBvid) {
      this._recovering = true;
      await this.playCandidate(this.currentBvid, { skipCache: true });
      return;
    }
    this.pauseWithReason(this.videoEl()?.error?.code === 3 ? 'DECODE' : 'MEDIA');
  },

  /** 只有用户选择修复才打开文件操作。切走后，旧对话框不能改动新列表。 */
  async repairLocalFile(): Promise<void> {
    const issue = this.interruption;
    const item = this.queueStore.currentItem;
    if (issue?.reason !== 'LOCAL_MISSING' || !item || !isVideoItem(item)) return;
    const { bvid, localPath } = item;
    const listId = this.videoListsStore.activeId;
    const current = () => this.interruption === issue && this.videoListsStore.activeId === listId
      && this.queueStore.currentItem?.bvid === bvid;
    try {
      await ElMessageBox.confirm(
        '重新定位会保留列表位置、收藏和播放进度。也可以只从当前列表移除该条目。' +
          (localPath ? '\n原来的位置：' + localPath : ''),
        '处理丢失的本地文件',
        { confirmButtonText: '重新定位文件', cancelButtonText: '从列表移除',
          distinguishCancelAndClose: true, closeOnClickModal: false },
      );
    } catch (action) {
      if (action === 'cancel' && current()) await this.removeLocalItemFromList(bvid);
      return;
    }
    if (!current()) return;
    try {
      const picked = await electronApi.pickLocalVideo(localPath || undefined);
      if (!picked || !current()) return;
      const result = await electronApi.relocateLocalVideo(bvid, picked);
      if (!result.ok) {
        ElMessage.error('重新定位失败，请检查文件后重试');
        return;
      }
      await this.queueStore.refreshVideoQueue(listId);
      if (current()) await this.retryPlayback();
    } catch {
      ElMessage.error('无法打开或更新本地文件，请重试');
    }
  },

  /**
   * 把一条本地视频从**正在播的那个列表**里移除
   *
   * 只删列表关系，不动 `videos` 那一行（路线与「视频管理 → ×」一致）。
   * 不知道在哪个列表就不动 —— 猜错列表删掉别的东西，比不删糟得多。
   */
  async removeLocalItemFromList(bvid: string): Promise<void> {
    const listId = this.videoListsStore.activeId;
    if (!listId) {
      ElMessage.warning('不知道该从哪个列表移除，请到视频管理里删掉这一条');
      return;
    }
    try {
      const ok = await this.videoListsStore.removeItem(listId, bvid);
      if (!ok) {
        ElMessage.warning('这一条已经不在列表里了');
        return;
      }
      await this.queueStore.refreshVideoQueue(listId);
      ElMessage.success('已从列表移除');
    } catch (err) {
      ElMessage.error('移除失败：' + this.uiStore.errMsg(err));
    }
  },

  onVideoLoaded(): void {
    const v = this.videoEl();
    if (!this.currentBvid || this._recovering || v?.error ||
        (this.interruption && !canContinue(this.interruption.reason))) return;
    if (this._awaitingFrame) {
      console.log('[player] 首帧已加载');
      this._awaitingFrame = false;
      if (this._rememberOnLoad && this.queueStore.mode === 'mv') {
        this._rememberOnLoad = false;
        void electronApi.rememberSongVideo(this.queueStore.currentKey, this.currentBvid).catch(() => {
          console.warn('[player] 未能保存本次选择的视频版本');
        });
      }
    }
    if (v) {
      v.volume = this.currentVolume / 100;
      // 关键修复：原来只在 isMuted 为真时写 true，解除静音后不会写回 false，
      // 导致「图标显示有声、实际没声」。这里始终跟随当前状态赋值。
      v.muted = this.isMuted;
      /**
       * 续播 / 切清晰度后的定位
       *
       * `seekAfterLoad` 是**跨源共享**的字段，必须校验它是不是为「当前这首歌」设的：
       * 否则「在 140 秒处切清晰度 -> 流还没加载完就切了歌」会把新歌
       * 直接定位到 140 秒；新歌若比 140 秒短就越过 duration，
       * 表现成「画面不动 / 直接到底」。
       */
      if (this.seekAfterLoad > 0 && this.seekAfterLoadFor === this.queueStore.currentKey) {
        const target = this.seekAfterLoad;
        this.seekAfterLoad = 0;
        this.seekAfterLoadFor = '';
        /**
         * 目标点已经越过片尾就**别定位**：`currentTime` 在 duration 未知（MSE 早期是
         * 0 / Infinity）或上一次是坏源时可能很大，硬定位会「一进去就播完」甚至画面不动。
         */
        const dur = v.duration;
        if (Number.isFinite(dur) && dur > 0 && target >= dur - 1) {
          console.warn('[video] 记录的进度已超过片长，忽略定位:', target, dur);
        } else {
          try {
            v.currentTime = target;
          } catch {
            /* 某些格式不支持 seek，忽略 */
          }
        }
      } else {
        // 不是给这首歌设的，直接丢掉，别让它污染下一首
        this.seekAfterLoad = 0;
        this.seekAfterLoadFor = '';
      }
      // 新的源开始了：片尾看门狗与停滞看门狗的状态一起复位
      this._endStallHandled = false;
      this._stallSince = 0;
      this._stallRecoveries = 0;
      // 备用线路也会触发 loadeddata，不能仅凭首帧重置换线和降档计数。
      this.currentTime = this._progressPos = v.currentTime;
      this._lastProgressAt = Date.now();
      // 如果这次切进来的正是预热过的那首，对应槽位就作废了
      this.dropWarmIfCurrent();
      // 切换线路或版本时保留用户的暂停意图，点播放新条目才自动起播。
      if (!this.paused && v.paused) this.engine?.resume();
      // dash（MSE）成功出画：清掉失败计数
      if (this.dashSource) this.engine?.noteDashWorked();
      this.syncVideoQuality();
      this.systemStore.syncTrayState();
      // 记录当前播放信息，供下次续播
      this.systemStore.saveProgress();
      // 更新系统媒体控件（歌名/歌手/专辑/封面 + 播放状态）
      this.systemStore.updateMediaSession();
      this.systemStore.updateMediaPosition();
    }
  },

  /** 播放/暂停状态变化时同步给系统媒体控件 */
  onVideoPlayStateChange(): void {
    // this.paused 必须跟着 <video> 走：它原先只在切歌/清空那几处被赋值，
    // 播完一首或元素自己暂停时不会更新，于是图标和托盘仍显示「正在播放」，
    // 用户第一次点播放键只是把它翻成 true（pause 空操作），要点第二次才真的重播。
    const v = this.videoEl();
    if (v && !v.ended && this.currentBvid && !this._recovering) {
      if (v.paused && !this.paused && !v.error && !this._awaitingFrame && !this.interruption) {
        this.pauseWithReason('EXTERNAL');
      } else if (!v.paused && !this.interruption) {
        this.paused = false;
      }
    }
    /**
     * ★ 立刻同步定时器状态（不要等下一秒的 tick）
     *
     * 踩过：冻结判断只在每秒 tick 里做，于是**点暂停后倒计时还会多跑一秒**
     * —— 用户在 `xx:59.1` 暂停，下一次 tick 在 `xx:00.0` 才切成冻结，
     * 那一刻剩余时间已经从 59 掉到 58。
     * 在 `play` / `pause` 事件里直接同步，冻结就发生在事件那一刻。
     */
    this.sleepStore._sleepTimer?.syncNow();
    this.systemStore.syncTrayState();
    this.systemStore.updateMediaSession();
  },

  /**
   * 播到整分钟时，把「正在播的这个列表」的下一页拉下来
   *
   * ## 为什么用整分钟而不是「快播完了」
   *
   * 顺序播放可以看「离末尾还剩几条」，但**随机播放**根本不知道下一条是谁 ——
   * 也许是已加载区里的任意一条，也许正好是没加载的那几条之一。
   * 用播放时间当节拍就与播放顺序无关了：只要还在播、列表没加载完，
   * 每分钟补一页，随机也能覆盖到。
   *
   * ## 三个闸门
   *
   * 1. `列表id@第几分钟` —— 同一分钟只触发一次（`timeupdate` 一秒好几次）；
   * 2. 45 秒全局冷却 —— 换一条视频会从头计时，不然「1 分钟的短片」连播
   *    会每条都触发一次，十几秒内打三四个请求；
   * 3. 列表自己那条 `isLoadingMore` —— 界面滚动加载同时在拉时不重复发。
   *
   * 拉完把队列重载一次（`reloadCurrentPlaylistSongs` 只换数组、不打断播放），
   * 新条目就进入 songs，随机表也会跟着重建。
   */
  prefetchNextListPage(): void {
    if (this.queueStore.mode !== 'ov') return;
    const listId = this.videoListsStore.activeId;
    if (!listId) return;
    const list = this.videoListsStore.find(listId);
    if (!list || list.kind === 'local') return;
    /**
     * 到底了就不必再补
     *
     * 判据只能用接口给的 `hasMore`：远端总数包含被跳过的合集 / 番剧条目，
     * 拿 `itemCount <= songs.length` 比会得出「已经齐了」的错结论。
     */
    if (!list.hasMore) return;
    if (this.videoListsStore.isLoadingMore(listId)) return;

    const minute = Math.floor(this.currentTime / 60);
    if (minute < 1) return;
    const key = `${listId}@${minute}`;
    if (key === prefetchKey) return;
    if (Date.now() - prefetchAt < 45_000) return;

    prefetchKey = key;
    prefetchAt = Date.now();
    void this.videoListsStore
      .loadMore(listId)
      .then((result) => {
        if (result.added > 0) void this.queueStore.refreshVideoQueue(listId);
      })
      .catch((err) => console.warn('[videolist] 播放中自动加载下一页失败', err));
  },

  videoUpDate(): void {
    const v = this.videoEl();
    // pause() 和换源也会排入 timeupdate。不能把上一条的末尾写入新条目的续播位置。
    if (!v || !this.currentBvid || this._awaitingFrame || this._recovering) return;
    /**
     * 长按快进的预览期间**不回写位置**
     *
     * 界面上的时间与进度条都由 `previewSeek` 接管了，这里一写就被拽回真实位置，
     * 看着就是「按住时进度条不动」。其余逻辑（看门狗时间戳、预取、持久化）照跑，
     * 否则长按超过停滞阈值会被当成卡死并触发 `recover()`。
     */
    if (this._seekPreview === null) this.currentTime = v.currentTime;
    this.duration = v.duration;
    /**
     * 播放位置**变了**就算有进展 —— 前进和后退都算
     *
     * ⚠️ 这里踩过一个很隐蔽的坑：原来只判 `v.currentTime > _progressPos`（只认前进）。
     * 用户把进度拖回去（或长按快进到头再往回），`currentTime` 小于 `_progressPos`，
     * 之后不管播多久这个条件都不成立 → `_lastProgressAt` 再也不更新 →
     * 停滞看门狗 11 秒后判定「这条流卡死」，本地文件还会走「检查网络 + 主动暂停」。
     * 表现就是：播得好好的，突然弹「播放已暂停 / 检查网络」。
     *
     * 实测现场：`t=7.2` 而 `progress=343.0` —— 位置早就退回去了，时间戳却停在 343 那一刻。
     *
     * 用绝对差：位置真的动了（seek 回来也算）就刷新时间戳。
     * seek 期间 `v.seeking` 为真、看门狗自己会让路，这里放宽是安全的。
     */
    if (Math.abs(v.currentTime - this._progressPos) > 0.05) {
      this._progressPos = v.currentTime;
      this._lastProgressAt = Date.now();
    }
    // 少数源在 loadeddata 时尺寸还没就绪，这里补一次（拿到就不再重复算）
    if (!this.videoQuality) this.syncVideoQuality();
    /** 播到整分钟时顺手把列表下一页拉下来（随机播放也能覆盖，见方法注释） */
    this.prefetchNextListPage();
    // 节流记录播放进度，供下次续播
    this.systemStore.persistPlaybackStateThrottled();
    // 同步系统媒体控件的进度条
    this.systemStore.updateMediaPositionThrottled();
    /**
     * 托盘菜单开着时把进度推过去（菜单里那条进度条要动）
     *
     * 只在菜单开着时推：平时推是白费 IPC（`timeupdate` 一秒好几次）。
     */
    if (this.windowStore.trayMenuOpen && Date.now() - this.systemStore._lastTraySyncAt > 300) {
      this.systemStore._lastTraySyncAt = Date.now();
      this.systemStore.syncTrayState();
    }
  },

  /**
   * 记录 `<video>` 实际解码出来的分辨率
   *
   * 纯粹用来在悬浮提示里交叉印证 playurl 报的清晰度
   * （平台偶尔会出现「报 720P、实际给 1080P 帧」这种情况，
   * 摆在提示里总比藏着好）。
   * 顺带在 playurl 没给清晰度时，按分辨率兜底一个标签。
   */
  syncVideoQuality(): void {
    const v = this.videoEl();
    if (!v || !v.videoWidth || !v.videoHeight) return;
    this.videoQualityPixels = `${v.videoWidth}×${v.videoHeight}`;
    if (!this.videoQuality) {
      this.videoQuality = qualityLabelOf(v.videoWidth, v.videoHeight);
    }
  },

  videoEnded(): void {
    if (!this.currentBvid || this.interruption || this._awaitingFrame || this._recovering || this.paused) return;
    if (this.sleepStore._sleepTimer?.onBoundary()) return;
    if (this.queueStore.currentMode == this.queueStore.MODE.single) {
      /**
       * 回到哪儿：有 A/B 就回到 A，否则回到 0
       *
       * 正常情况走不到这里 —— B 点被 `abEndLimit()` 卡在片尾前 1 秒，
       * 50ms 的 `abTick` 会先一步把位置拉回 A。这里是**兜底**：
       * 切清晰度后 `duration` 会重算，旧 B 可能一时高于新的上限；
       * 那种情况下宁可回 A，也不能把「循环这一段」变成「从头开始」。
       */
      const resumeAt = this.abEnabled ? this.abA : 0;
      const v = this.videoEl();
      this.currentTime = resumeAt;
      if (v) {
        try {
          v.currentTime = resumeAt;
        } catch {
          /* 不支持 seek 就退化成重载 */
        }
        this.engine?.resume();
      }
      /**
       * 看门狗状态必须一起复位
       *
       * 单曲循环走的是「拨回 0 再 play」，不会重新触发 `loadeddata`，
       * 也就是 `onVideoLoaded` 里那次复位不会发生 —— 而 `checkEndOfStream` 第一行就是
       * `if (this._endStallHandled) return`。不复位的话，第二圈开始片尾看门狗永久失效，
       * 「播到最后一秒卡住」会原样重现。
       */
      this._endStallHandled = false;
      this._progressPos = resumeAt;
      this._lastProgressAt = Date.now();
      this._stallSince = 0;
      /**
       * 恢复链的两个计数器也复位：这一圈是**新的一次播放**，
       * 从主地址重新试起，降清晰度的额度也重新给满。
       * （跟 `onVideoLoaded` 里那处是同一个道理，只是单曲循环走不到那里。）
       */
      this._stallUrlIndex = 0;
      this._stallQualityDrops = 0;
      this.paused = false;
      this.systemStore.syncTrayState();
      this.systemStore.updateMediaSession();
    } else if (!this.uiStore.netBusy) {
      this.next();
    } else if (!this._cancelEnd) {
      const queue = this.queueStore;
      const request = queue._sourceRequest;
      const key = queue.currentKey;
      const mode = queue.currentMode;
      const list = queue.fromVideoList ? this.videoListsStore.activeId : this.playlistsStore.currentId;
      // 只等待本次片尾，不在每次手动点击 next 时重试。
      this._cancelEnd = watch(() => this.uiStore.netBusy, (busy) => {
        if (busy) return;
        this.cancelPendingEnd();
        const el = this.videoEl();
        if (!el || this.paused || this.interruption || queue._sourceRequest !== request ||
            queue.currentKey !== key || queue.currentMode !== mode ||
            list !== (queue.fromVideoList ? this.videoListsStore.activeId : this.playlistsStore.currentId)) return;
        if (el.ended || el.currentTime >= el.duration - 2) this.next();
      });
    }
  },

  cancelPendingEnd(): void {
    this._cancelEnd?.();
    this._cancelEnd = null;
  },

  /**
   * 取「当前播放源」的曲目
   *
   * 两个来源（某站视频列表 / 音乐歌单）在播放层长得一模一样，
   * 差别只有两点：`songs` 从哪来、`source_index` 指向哪个条目。
   * 这里一次抹平，续播和首启两条路就不用各写一遍分支。
   */
  /**
   * 读「上次在播哪条线的哪个列表」以及它的曲目与位置
   *
   * 三样东西全在 `playback_state` 那一行里：`source_kind` 哪条线、
   * `source_id` 哪个列表、`source_index` 第几条 —— 这里只是按 id 把曲目取出来。
   * 列表自己不再存位置，所以不存在「库里的位置和内存里的位置不一致」这种事。
   */
  async loadPlaybackSource(): Promise<{
    kind: 'ov' | 'mv';
    id: string;
    name: string;
    songs: PlayItem[];
    index: number;
    lastPosition: number;
    resumeBvid?: string;
  } | null> {
    const source = await electronApi.getPlaybackSource();
    // 读列表也是异步的。期间重排时重新按条目标识定位，绝不把位置交给顶替者。
    const locate = (items: PlayItem[]) => {
      const index = source.itemId && source.bvid
        ? items.findIndex(item => (isVideoItem(item) ? item.bvid : songId(item)) === source.itemId)
        : -1;
      return index >= 0
        ? { index, lastPosition: source.seconds, resumeBvid: source.bvid }
        : { index: source.index, lastPosition: 0 };
    };
    if (source.kind === 'ov' && source.id) {
      const record = this.videoListsStore.find(source.id);
      if (record) {
        const songs = await this.videoListsStore.items(source.id);
        return {
          kind: 'ov',
          id: record.id,
          name: record.name,
          songs,
          ...locate(songs),
        };
      }
    }
    if (source.kind === 'mv' && source.id) {
      const record = this.playlistsStore.playlists.find((p) => p.id === source.id);
      if (record) {
        return {
          kind: 'mv',
          id: record.id,
          name: record.name,
          songs: [...record.songs],
          ...locate(record.songs),
        };
      }
    }
    /**
     * 没有记录（首次启动 / 记录指向的列表已被删）→ 退回「当前歌单」
     *
     * 这条兜底让全新环境仍然能播东西，而不是一上来就提示「库是空的」。
     */
    const fallback = this.playlistsStore.current;
    if (!fallback) return null;
    return {
      kind: 'mv',
      id: fallback.id,
      name: fallback.name,
      songs: [...fallback.songs],
      /** 没有播放记录 = 从第一首开始，别拿一个别的列表的位置来凑 */
      index: 0,
      lastPosition: 0,
    };
  },

  /**
   * 续播：恢复上次的列表 / 那一条 / 播放进度
   *
   * `player.resumeOnStart` **只决定从第几秒开始，不决定播哪一首**：
   * 关掉 = 还是上次那首，但从 00:00 起；打开 = 回到上次的秒数。
   * （以前它挡在整个续播前面，关掉就完全跳过恢复，等于「列表也回到默认」。）
   *
   * @returns 是否成功恢复（false 表示调用方应走默认加载流程）
   */
  async tryResume(): Promise<boolean> {
    const source = await this.loadPlaybackSource();
    if (!source || source.songs.length === 0) return false;

    /**
     * 回到该列表上次播放的位置
     *
     * 下标是 `playback_state.source_index` 那一个数，主进程在同步 / 重排后
     * 已经按 bvid / songId 重算过；这里只夹进范围。
     */
    const index = Math.min(Math.max(0, source.index), source.songs.length - 1);
    this.queueStore.songs = source.songs;
    this.queueStore.listName = source.name;
    this.queueStore.currentIndex = index;
    /** 视频线的「正在播哪个列表」是 store 状态，恢复时一起设上（顺带写 playback_state） */
    if (source.kind === 'ov') await this.queueStore.setActiveVideoList(source.id);

    const songName = this.queueStore.getSongName(index);
    if (!songName) return false;

    const seekTo = this.settingStore.setting['player.resumeOnStart']
      ? source.lastPosition || 0
      : 0;

    this.resetRandomList();
    const ok = await this.restoreSongVideo(index, seekTo, source.resumeBvid);
    if (ok) ElMessage.success(`已恢复《${this.queueStore.listName}》第 ${this.queueStore.currentIndex + 1} 项`);
    // 已找到来源，失败或被更新的点播取代时都不能再次重放同一条。
    return true;
  },

  async restoreSongVideo(index: number, seekTo = 0, resumeBvid?: string): Promise<boolean> {
    return this.playAt(index, { seekTo, resumeBvid });
  },

  // #region 播放引擎 ↔ 界面
  /**
   * 建播放引擎（`created` 里调一次）
   *
   * 这条线把「界面」和「播放」分开：
   *  - 引擎（`player/engine.ts`）只做「把队列第 N 条变成 `<video>` 上的流」，
   *    它不认识 Element Plus、不认识歌单、不认识托盘；
   *  - 下面那几个回调是它**唯一**的输出口 —— 状态怎么写、提示怎么弹，
   *    全部留在这一层。
   *
   * 以前这些东西混在一个 5000 行的组件里，`changeSong` 和 `changeVideo`
   * 各自 200 行、互相调用，还共享一套 `songs` 字段，于是「视频是不是歌」
   * 只能靠 `bvid` 猜。现在分派在引擎里、状态在组件里，边界是硬的。
   */
  createEngine(): void {
    this.engine = markRaw(
      new PlaybackEngine({
        videoEl: () => this.videoEl(),
        queue: () => this.queueStore.songs,
        index: () => this.queueStore.currentIndex,
        stepIndex: (direction) => this.stepIndex(direction),
        withNet: (fn, signal) => this.uiStore.withNet(fn, signal),
        isPaused: () => this.paused,
        qualityOverride: () => ({ qn: this.selectedQn, audioId: this.selectedAudioId }),
        onSwitch: (index, item) => this.onEngineSwitch(index, item),
        onStream: (stream) => this.onEngineStream(stream),
        onEmpty: (item, filtered) => this.onEngineEmpty(item, filtered),
        onError: (item, err, stage) => this.onEngineError(item, err, stage),
        onFallback: () => {
          this._recovering = true;
          this.dashSource = null;
          this._awaitingFrame = false;
        },
        onStartFailed: () => this.pauseWithReason('START'),
        onDurationFilled: (bvid, seconds) => this.fillDuration(bvid, seconds),
        // 退 durl / 卡顿恢复前先把播放位置记下来（否则换源会从头开始）
        rememberSeek: () => this.rememberSeekPoint(),
      }),
    );
  },

  /** 播队列里的第 index 条（切歌 / 切视频的**唯一**入口） */
  async playAt(index: number, options?: LoadOptions): Promise<boolean> {
    if (!this.queueStore.songs[index]) return false;
    this.queueStore._ovSkipStreak = 0;
    this._resumeBvid = options?.resumeBvid ?? '';
    this.seekAfterLoad = options?.seekTo ?? 0;
    this.seekAfterLoadFor = this.seekAfterLoad ? keyOf(this.queueStore.songs[index]) : '';
    return (await this.engine?.playAt(index, options)) ?? false;
  },

  /** 只有 MV 的版本面板可以换 BV。成功挂载前保留原视频的进度和循环。 */
  async switchVersion(bvid: string): Promise<void> {
    const queue = this.queueStore;
    if (queue.mode !== 'mv' || !bvid || bvid === this.currentBvid) return;
    if (queue.videoListKeyword !== queue.currentKey || !queue.videoList.some((v) => v.bvid === bvid)) return;
    await this.engine?.playCandidate(bvid);
  },

  /** 同一视频的清晰度、音质和重试共享时间轴，续播则使用启动时读取的位置。 */
  async playCandidate(bvid: string, options?: LoadOptions): Promise<void> {
    if (!bvid) return;
    if (bvid === this.currentBvid) this.rememberSeekPoint();
    await this.engine?.playCandidate(bvid, options);
  },

  /** 下一条 / 上一条的下标（顺序循环，随机模式查那张打乱表） */
  stepIndex(direction: 1 | -1): number {
    const length = this.queueStore.songs.length;
    if (length === 0) return 0;
    if (this.queueStore.currentMode === this.queueStore.MODE.random) {
      return direction === 1 ? this.getRandomNext() : this.getRandomPrev();
    }
    return (this.queueStore.currentIndex + direction + length) % length;
  },

  /**
   * 引擎要换条了（在发请求**之前**调用）
   *
   * 这里做的是「把上一条的痕迹擦干净，并把指着新条目的东西先拨过去」——
   * 搜索要一两秒，这段时间界面显示的必须是新条目，而不是上一条的残影。
   *
   * ⚠️ `videoListKeyword` **不能**在这里就跟成新条目：`videoError` 靠
   * 「它是否等于 currentKey」判断这个错误是不是当前这条的，提前改掉会让
   * 「上一条的视频报错」被算到新条目头上。
   */
  onEngineSwitch(index: number, item: PlayItem): void {
    // 点播当前队列时，先前尚在读库的切列表请求也要失效。
    this.cancelPendingEnd();
    this.interruption = null;
    this._awaitingFrame = false;
    this._rememberOnLoad = false;
    this._recovering = false;
    this._stallGivenUp = false;
    this._videoErrorCount = 0;
    this.clearAllWarm();
    this.videoEl()?.pause();
    // 新点播默认播放。取址期间发生的手动暂停、定时暂停在挂源时仍然有效。
    this.paused = false;
    this.videoUrl = '';
    this.dashSource = null;
    this.currentBvidIsLocal = false;
    this.queueStore._sourceRequest++;
    this.queueStore.currentIndex = index;
    this.queueStore.currentKey = keyOf(item);
    /** 换条了：长按预览的落点作废，否则新的一条会一直显示旧的时间、还不回写真实位置 */
    this._seekPreview = null;
    /**
     * 换条了：A/B 区间也作废
     *
     * 秒数是**相对这一条的时间轴**而言的，换一条（哪怕只是同一首歌的另一个
     * 视频版本）之后，同样的 90 秒指向的是完全不同的画面。留着它等于
     * 悄悄给新视频套一段用户没设过的区间。
     */
    this.clearAb();
    /**
     * 换条了：旧的「已加载区间」也作废
     *
     * 不清的话，新视频起播那一瞬间进度条上还挂着上一条的暗色区间 ——
     * 看着像「这一段已经好了」，其实点过去照样要等。
     */
    this.bufferedRanges = [];
    /**
     * 换条 = 上一次「手动挑的清晰度 / 音质」作废
     *
     * 手动选择只针对当前这一条（README 里也是这么写的），不清的话上一首
     * 临时挑的 360P 会一直粘到后面每一条。清掉后交给主进程用设置里的默认上限。
     */
    this.selectedQn = null;
    this.selectedAudioId = null;
  
    /** 视频信息属于上一条，先清掉（模板会退回显示条目自己的标题） */
    this.currentBvid = '';
    this.systemStore.saveProgress();
    this.queueStore.videoList = [];
    this.queueStore.currentVideoIndex = -1;
    this.queueStore.videoListKeyword = '';
    this.uiStore.addVideoVisible = false;
    if (isVideoItem(item) && this.uiStore.listType === 'versions') this.uiStore.listType = 'none';
    this.queueStore.videoName = '';
    this.videoPic = '';
    this.videoQuality = '';
    this.videoQualityDesc = '';
    this.audioQuality = '';
    this.audioQualityDesc = '';
    this.qualityOptions = null;
    this.videoQualityPixels = '';
    /**
     * 上一条的看门狗状态在这里就作废
     *
     * `playAt` 之后有一段「搜索 + 解析」的空窗（网络往返可能好几秒），
     * 期间旧 `<video>` 还挂着旧源、1 秒心跳照样在跑：如果旧视频正好卡在
     * 最后 2 秒，片尾看门狗会在空窗里命中并 `videoEnded() → next()` ——
     * 用户点一次下一首实际跳过两条。
     */
    this._endStallHandled = true;
    this._lastProgressAt = Date.now();
    this._stallSince = 0;
    this._stallRecoveries = 0;
    /**
     * ★ 卡顿恢复链的两个计数器也必须归零（踩过）
     *
     * 它们是「当前这条流试到第几个备用源 / 降了几档清晰度」，而换条意味着
     * **换了一条全新的流** —— 旧计数对新的流没有意义。带着旧计数进入恢复链：
     *
     * ```
     * _stallUrlIndex=1     → 直接跳到第 3 个备用源，跳过本条自己的第 2 个候选
     * _stallQualityDrops=3 → 已到 MAX_QUALITY_DROPS，自动降清晰度对本条永不生效
     * ```
     */
    this._stallUrlIndex = 0;
    this._stallQualityDrops = 0;
    // 进度也属于上一条：不复位的话 playCurrent 会把上一条的秒数写进 resumeTime
    this.currentTime = 0;
    this.duration = 0;
    /**
     * 缓冲 UI 也属于上一条，换条立刻清
     *
     * 踩过：这里只清了视频信息，`buffering` / 百分比 / ticker 都留着 ——
     * 用户在上一首缓冲到 95% 时切歌，新条要"搜索 + 解析"好几秒才出画，
     * 这期间屏幕上一直挂着**上一条的 95%**，看起来就是"卡死了"。
     * 清掉之后由 `onEngineStream` 的 `scheduleBufferOverlay()` 重新计时，
     * 新条真要等也会从 0% 开始显示真实进度。
     */
    this.clearBufferOverlayTimer();
    this.stopBufferTicker();
    this.buffering = false;
    this.bufferPercent = 0;
    this.bufferSeconds = 0;
    this.systemStore.syncTrayState();
  },

  /**
   * 解析完成、引擎马上要挂源
   *
   * 这里做两件事：把解析结果写成界面状态，以及**挂源前的复位**。
   * 真正往 `<video>` 上挂 dash / durl 的动作在引擎里（`attach`）。
   */
  onEngineStream(stream: ResolvedStream): void {
    const changedVideo = this.currentBvid !== stream.bvid;
    this.cancelPendingEnd();
    this._recovering = false;
    this._awaitingFrame = true;
    if (this.interruption && !canContinue(this.interruption.reason)) {
      // 从不可播放的条目主动选了另一个版本，已成功取得新源。
      this.interruption = null;
      if (changedVideo) this.paused = false;
    }
    console.log('[player] 已取得地址，等待首帧', stream.isLocal ? 'local' : stream.dash ? 'DASH' : 'durl');
    const differentVersion = this._resumeBvid && this._resumeBvid !== stream.bvid;
    this._resumeBvid = '';
    if (differentVersion || (stream.temporary && changedVideo)) {
      this.seekAfterLoad = 0;
      this.seekAfterLoadFor = '';
    }
    if (this.currentBvid && changedVideo) {
      // 同曲换版后时间轴已经改变。只在新版本解析成功后清理。
      this.seekAfterLoad = 0;
      this.seekAfterLoadFor = '';
      this.currentTime = 0;
      this.duration = 0;
      this._seekPreview = null;
      this.bufferedRanges = [];
      this.clearAb();
    }
    this.currentBvid = stream.bvid;
    // 重新解析有新的地址集合。同档换线通过 retargetDash 走，不经过这里。
    this._stallUrlIndex = 0;
    if (changedVideo) {
      this._stallQualityDrops = 0;
      this._videoErrorCount = 0;
    }
    /** 记下这条的「本地」身份，供 `<video>` 报错时分开处理（见 `videoError`） */
    this.currentBvidIsLocal = stream.isLocal;
    this.dashSource = stream.dash;
    this.videoUrl = stream.videoUrl;
    this.queueStore.videoName = stream.title;
    this.videoPic = normalizeImageUrl(stream.pic || null) || '';
    this.videoQuality = stream.quality;
    this.videoQualityDesc = stream.qualityDesc;
    this.audioQuality = stream.audioQuality;
    this.audioQualityDesc = stream.audioQualityDesc;
    this.qualityOptions = stream.options;
  
    this.queueStore.videoListKeyword = stream.key;
    if (isVideoItem(stream.item)) {
      this.queueStore.videoList = [];
      this.queueStore.currentVideoIndex = -1;
    } else {
      if (stream.candidates) this.queueStore.videoList = stream.candidates;
      this.queueStore.includePlayingVersion();
      if (changedVideo) this._rememberOnLoad = !stream.temporary;
    }
  
    /**
     * 换源 = 看门狗与缓冲提示重新计时
     *
     * `currentSrc` 一设上就非空，而 `_lastProgressAt` 若还停在上一首最后一次
     * 推进的时间（可能很久以前），新源起播超过 12 秒就会被误判成「停滞」，
     * 弹提示并把**正在加载**的那个请求用 `recover()` 顶掉。
     */
    this._lastProgressAt = Date.now();
    this._stallSince = 0;
    // 换了源就重新给这条流机会（上一轮可能已经判定放弃过）
    this._stallGivenUp = false;
    /**
     * 本地文件的「原地重载」额度也给回来
     *
     * 注意只在这里复位：`recoverLocalStall` 走的是重设 `src` + `load()`
     * 那条路，**不会**回到 `onEngineStream`，所以它自己不会把额度刷回去 ——
     * 否则就成了无限重载。换条才该重新给。
     */
    this._localStallReloaded = false;
    /**
     * 换源时**不要立刻**亮缓冲提示：搜索 / 地址都有缓存时常常 200~400ms
     * 就出画了，提示亮一下再灭反而像闪屏。延迟 500ms，真慢还是会显示。
     */
    this.bufferPercent = 0;
    this.bufferSeconds = 0;
    this.stopBufferTicker();
    this.buffering = false;
    if (!this.interruption) this.scheduleBufferOverlay();
  },

  /** 没有可播的内容（搜索无结果 / 全被过滤规则挡掉） */
  onEngineEmpty(_item: PlayItem, filtered: boolean): void {
    this.queueStore.videoList = [];
    this.queueStore.currentVideoIndex = -1;
    this.clearNowPlaying();
    this.pauseWithReason(filtered ? 'FILTERED' : 'EMPTY');
  },

  onEngineError(item: PlayItem, err: unknown, stage?: 'candidate' | 'fallback'): void {
    const reason = failureReason(err);
    console.warn('[player] 取址失败', stage ?? 'item', reason);
    if (stage === 'candidate' && this.currentBvid && !this._recovering) {
      // 原流尚可用时，换版或切清晰度失败不打断播放。
      if (!this._awaitingFrame) {
        this.seekAfterLoad = 0;
        this.seekAfterLoadFor = '';
      }
      ElMessage.error(pauseReasons[reason][0]);
      return;
    }
    if (!stage && isVideoItem(item) && reason === 'UNAVAILABLE' && !this.paused) {
      const queue = this.queueStore;
      const limit = Math.min(OV_MAX_AUTO_SKIP, queue.songs.length);
      if (++queue._ovSkipStreak < limit) {
        ElMessage.warning('视频已不可用，已跳过并保留列表条目');
        this.seekAfterLoad = 0;
        this.seekAfterLoadFor = '';
        void this.engine?.playAt(this.stepIndex(1));
        return;
      }
      if (limit > 1) {
        this.pauseWithReason(reason, `连续 ${limit} 个视频不可用，已停止自动切换。列表中的条目均已保留。`);
        return;
      }
    }
    if (stage === 'fallback') {
      this.pauseWithReason(reason === 'RESOLVE_FAILED' ? 'FALLBACK' : reason,
        reason === 'RESOLVE_FAILED' ? undefined : '切换到备用线路时失败。' + pauseReasons[reason][1]);
      return;
    }
    this.pauseWithReason(reason);
  },

  /**
   * 主进程回传了更准的时长：更新列表那一行 + 回写库
   *
   * 某站搜索接口**有些结果压根不带 `duration`**，缓存里就存成 NULL，
   * 列表那一行显示空秒数。真正开始播放时一定拿得到（view 响应里有），
   * 所以补上并回写 —— 不然下次重开还是空的，每次都要再补一遍。
   */
  fillDuration(bvid: string, seconds: number): void {
    if (!bvid || !Number.isFinite(seconds) || seconds <= 0) return;
    const row = this.queueStore.videoList.find((item) => item.bvid === bvid);
    if (row) row.duration = seconds;
    // 队列里的视频条目也一起改（否则控制栏的时长/进度分母还是空的）
    for (const item of this.queueStore.songs) {
      if (isVideoItem(item) && item.bvid === bvid && !item.duration) item.duration = seconds;
    }
    // 空 cacheKey：视频条目没有「候选关系」，只写 `videos` 表那一行
    void electronApi.fillVideoDuration('', bvid, seconds).catch(() => {
      /* 补时长失败不影响播放 */
    });
  },

  // #endregion
  /**
   * 清掉「正在播放」的视频信息
   *
   * 切歌单 / 歌单被删光 / 从管理弹窗点播时都要清一遍。集中在一处，
   * 免得以后新增字段又忘了清（控制栏手动挑的 `selectedQn` / `selectedAudioId`
   * 就是这么漏掉过：换歌后还沿用上一首的档位）。
   */
  clearNowPlaying(): void {
    this.cancelPendingEnd();
    this.interruption = null;
    this._awaitingFrame = false;
    this._rememberOnLoad = false;
    this._recovering = false;
    this._stallGivenUp = false;
    this.stopDashSession();
    // 真把上一首停下来：只清字段的话 <video> 会继续播旧流，
    // 界面显示新歌名、耳朵里还是上一首
    const v = this.videoEl();
    if (v) {
      try {
        v.pause();
        v.removeAttribute('src');
        v.load();
      } catch {
        /* 忽略 */
      }
    }
    this.videoUrl = '';
    this.dashSource = null;
    this.currentBvid = '';
    this.queueStore.videoName = '';
    this.videoPic = '';
    this.videoQuality = '';
    this.videoQualityDesc = '';
    this.audioQuality = '';
    this.audioQualityDesc = '';
    this.qualityOptions = null;
    this.videoQualityPixels = '';
    this.selectedQn = null;
    this.selectedAudioId = null;
    this.currentTime = 0;
    this.duration = 0;
    this.paused = true;
    /** 没有在播的东西了：A/B 区间（连同判定定时器）一起收掉 */
    this.clearAb();
    // 失败计数属于上一首，留着会让新歌的第一次错误被当成第二次（直接跳歌）
    this._videoErrorCount = 0;
    // 任务栏进度也跟着清掉（没有在播的东西了）
    this.systemStore.updateTaskbarProgress();
    // 片尾/停滞看门狗的状态也属于上一首：换源时重新计时
    this._endStallHandled = false;
    this._stallSince = 0;
    this._stallRecoveries = 0;
    /** 恢复链的两个计数器同理：没有在播的流了，谈「试到第几个源」没有意义 */
    this._stallUrlIndex = 0;
    this._stallQualityDrops = 0;
    this._progressPos = 0;
    this._lastProgressAt = Date.now();
    /**
     * 缓冲 UI 也要一起清干净
     *
     * 踩过：这里只清视频元素，`buffering` / 百分比 / ticker 都留着 ——
     * 元素被 removeAttribute('src') + load() 之后 readyState = 0、buffered 为空，
     * `syncBufferState` 的「够播了」永远不成立，于是缓冲圈以 0% 永久挂在屏幕上，
     * 250ms 的 ticker 也一直空转。触发路径很常见：搜索失败、歌单删空、没搜到视频。
     */
    this.clearBufferOverlayTimer();
    this.stopBufferTicker();
    this.buffering = false;
    this.bufferPercent = 0;
    this.bufferSeconds = 0;
    // 预热结果（含隐藏的预热流）属于上一首的上下文，一起清掉
    this.clearAllWarm();
    this.systemStore.syncTrayState();
  },

  playCurrent(seekTo = 0, resumeBvid?: string): void {
    if (this.queueStore.songs.length === 0) return;
    // 续播时把起播点传给 changeSong，视频加载完成后会 seek 过去
    void this.playAt(this.queueStore.currentIndex, { seekTo, resumeBvid });
    this.resetRandomList();
    nextTick(() => {
      const v = this.videoEl();
      if (v) {
        v.volume = this.currentVolume / 100;
      }
    });
  },

  /*
   * `getSongName` / `getSongParts` / `getSong` 已经搬到 `base.ts`：
   * 它们只做「取第 index 条的标识 / 搜索词 / 结构化信息」，和播放流程无关。
   *
   * `matchScore` / `tagBonus` / `nameBonus` 三个打分函数已**移到主进程**：
   * 见 `@common/utils/videoRank`。它们现在由 `api:searchSong` 在写库前调用，
   * 好让 `videos.ord` 直接等于最终显示顺序。渲染层不再需要它们。
   */
  next(): void {
    if (!this.queueStore.songs || this.queueStore.songs.length === 0) return;
    /**
     * ★ **`netBusy` 时忽略切歌**（统一守卫，所有入口都受保护）
     *
     * 放在 `next()` / `prev()` **内部**而不是每个调用点：
     * 会调它们的有控制栏按钮、托盘菜单、系统媒体键、将来的快捷键 ——
     * 逐个补漏迟早会漏。放在这里，**任何**入口在请求在飞时都点不动。
     *
     * 为什么必须拦：切歌 = 重新搜索 + 解析地址（两个请求）。
     * 连点就是请求成倍叠加，某站直接 412 风控。
     */
    if (this.uiStore.netBusy) {
      this.uiStore.notifyNetBusy();
      return;
    }
    const index =
      this.queueStore.currentMode === this.queueStore.MODE.random
        ? this.getRandomNext()
        : (this.queueStore.currentIndex + 1) % this.queueStore.songs.length;
    void this.playAt(index);
  },

  prev(): void {
    if (!this.queueStore.songs || this.queueStore.songs.length === 0) return;
    /** ★ `netBusy` 时忽略切歌（统一守卫，理由见 `next()` 那段） */
    if (this.uiStore.netBusy) {
      this.uiStore.notifyNetBusy();
      return;
    }
    const index =
      this.queueStore.currentMode === this.queueStore.MODE.random
        ? this.getRandomPrev()
        : (this.queueStore.currentIndex - 1 + this.queueStore.songs.length) % this.queueStore.songs.length;
    void this.playAt(index);
  },

  toggleMode(): void {
    this.cancelPendingEnd();
    this.clearAllWarm();
    this.queueStore.currentMode = (this.queueStore.currentMode + 1) % 3;
    if (this.queueStore.currentMode === this.queueStore.MODE.random) this.resetRandomList();
    /**
     * A/B 只属于单曲循环：一离开就关掉
     *
     * 留着会变成「看不见却还开着」—— 用户切回单曲循环时突然发现只播一小段，
     * 而按钮是亮的、把手还在，却想不起来是谁开的。
     */
    if (this.queueStore.currentMode !== this.queueStore.MODE.single) this.clearAb();
    // 用户切模式 -> 写回主进程持久化
    this.settingStore.update({
      'player.loopMode': PLAY_LOOP_MODES[this.queueStore.currentMode] || 'listLoop',
    });
    this.systemStore.syncTrayState();
  },

  getRandomNext(): number {
    if (this.queueStore.randomList.length === 0) this.resetRandomList();
    let pos = this.queueStore.randomList.indexOf(this.queueStore.currentIndex);
    if (pos === -1) {
      this.queueStore.randomList.push(this.queueStore.currentIndex);
      pos = this.queueStore.randomList.length - 1;
    }
    return this.queueStore.randomList[(pos + 1) % this.queueStore.randomList.length];
  },

  getRandomPrev(): number {
    if (this.queueStore.randomList.length === 0) this.resetRandomList();
    let pos = this.queueStore.randomList.indexOf(this.queueStore.currentIndex);
    if (pos === -1) {
      this.queueStore.randomList.push(this.queueStore.currentIndex);
      pos = this.queueStore.randomList.length - 1;
    }
    return this.queueStore.randomList[
      (pos - 1 + this.queueStore.randomList.length) % this.queueStore.randomList.length
    ];
  },

  resetRandomList(): void {
    const indices = Array.from({ length: this.queueStore.songs.length }, (_, i) => i);
    for (let i = indices.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [indices[i], indices[j]] = [indices[j], indices[i]];
    }
    this.queueStore.randomList = indices;
    if (this.queueStore.songs.length > 0) {
      const pos = this.queueStore.randomList.indexOf(this.queueStore.currentIndex);
      if (pos === -1) this.queueStore.randomList.unshift(this.queueStore.currentIndex);
      else if (pos > 0) {
        this.queueStore.randomList.splice(pos, 1);
        this.queueStore.randomList.unshift(this.queueStore.currentIndex);
      }
    }
  },

  /** 同一视频切换清晰度或音质时保留当前位置。 */
  async switchQuality(kind: 'video' | 'audio', id: number): Promise<void> {
    if (kind === 'video') this.selectedQn = id;
    else this.selectedAudioId = id;
  
    const bvid = this.currentBvid;
    if (!bvid) return;
    /**
     * ★ 冷却 3 秒：刚改完清晰度/音质，两个下拉先禁用一会儿
     *
     * 放在**解析之前**（不是之后）：这样「解析期间 + 解析完成后 3 秒」
     * 连起来是禁用的，中间没有可连点的空窗。
     */
    this.uiStore.startQualityCooldown();
    await this.playCandidate(bvid);
  },

  /**
   * dash（MSE）失败后退回 durl
   *
   * 注意不能在本地把 `videoUrl` 拿来用 —— 走 dash 时主进程回的
   * `videoUrl` 是 null（它没有额外去要 durl），所以必须重新解析一次。
   * 连续失败两次就认为这台机器上 dash 不可用，本会话不再尝试，
   * 免得每切一首歌都白跑一次 dash。
   */
  rememberSeekPoint(): void {
    // 位置优先取元素上的（切源瞬间 this.currentTime 可能还是上一帧的旧值）
    const v = this.videoEl();
    // DASH 会话失败时可能已解除挂载，元素此时已归零。
    const at = v && Number.isFinite(v.currentTime) && (v.currentTime > 0 || v.currentSrc)
      ? v.currentTime : this.currentTime;
    if (at > 0) {
      this.seekAfterLoad = at;
      // 标明是给这首歌设的：中途切歌时 onVideoLoaded 会把不匹配的定位丢掉
      this.seekAfterLoadFor = this.queueStore.currentKey;
    }
  },

  fallbackToDurl(): void {
    /**
     * 降级决策全在引擎里（连续失败计数、本会话是否放弃 dash、记进度）
     *
     * store 这边只把界面上的清晰度信息清掉：引擎重新解析后会通过
     * `onStream` 把新档位写回来。
     */
    this.engine?.fallbackToDurl();
  },

  /**
   * 当前歌曲对应的视频封面（某站缩略图）
   *
   * 优先用正在播放的那个视频的缩略图，其次用候选列表里那一条的缩略图。
   *
   * 这里删掉了最后那级「歌单 videoCache 里记住的封面」兜底：那个字段已经不存在，
   * 而它记录的封面本来就来自 `videoList` 的同一项（`changeVideo` 写进去的就是
   * `video?.pic`），所以列表里没有的时候它也不会有新东西 —— 属于查不到还会
   * 多一次 IPC 的兜底，直接去掉。
   */
  currentVideoCover(): string | null {
    // 正在播的那个视频的缩略图：主进程随播放地址一起回传，最可靠
    const own = normalizeImageUrl(this.videoPic || null);
    if (own) return own;
    const v =
      this.queueStore.videoList[this.queueStore.currentVideoIndex] ??
      this.queueStore.videoList.find((item) => item.bvid && item.title === this.queueStore.videoName);
    const pic = normalizeImageUrl(v?.pic ?? null);
    if (pic) return pic;
    return null;
  },

  /** 当前歌曲的封面：优先平台专辑图，退回视频缩略图 */
  currentCover(): string | null {
    const song = this.queueStore.getSong(this.queueStore.currentIndex);
    const own = normalizeImageUrl(song?.cover ?? null);
    if (own) return own;
    return this.currentVideoCover();
  }
};

/**
 * 「整分钟自动加载下一页」的节流记录
 *
 * 放模块级而不是 state：它不是界面状态，不需要响应式，也不该进重置键表
 * （`ResetStateKey` 那一列）。`prefetchKey = 列表id@第几分钟`，同一分钟只触发一次。
 */
let prefetchKey = ''
let prefetchAt = 0

export const usePlaybackStore = defineStore<
  'playback',
  PlaybackState,
  PlaybackGetterFns,
  PlaybackActions
>('playback', {
  state: playbackState,
  getters: playbackGetters as never,
  actions: playbackActions,
});

/** 组件侧需要标注 store 类型时用它 */
export type PlaybackStore = ReturnType<typeof usePlaybackStore>;
