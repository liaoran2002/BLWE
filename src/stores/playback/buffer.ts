import { ElMessage } from 'element-plus';
import { VIDEO_QUALITY_OPTIONS, findQualityOption } from '@common/constants';
import { START_BUFFER_S, LEAD_S, STALL_MS, MAX_QUALITY_DROPS } from '../constants';
import type { PlaybackContext } from '../playback';

export interface BufferActions {
  onVideoBuffering(ev?: string): void;
  onVideoPlaying(): void;
  lastBufferedEnd(): number;
  checkEndOfStream(): void;
  startEndWatch(): void;
  checkPlaybackStall(): void;
  recoverFromStall(): void;
  /** 本地文件停滞时原地重读一次，再失败就提示检查文件和磁盘。 */
  recoverLocalStall(): void;
  switchDashUrl(videoUrl: string): void;
  currentQualityLabel(): string;
  nextLowerQuality(): { id: number; label: string } | null;
  bufferedAhead(): number;
  syncBufferState(): void;
  startBufferTicker(): void;
  stopBufferTicker(): void;
  scheduleBufferOverlay(): void;
  clearBufferOverlayTimer(): void;
}

export const bufferActions: BufferActions & ThisType<PlaybackContext> = {
  /**
   * 缓冲提示
   *
   * 显示时机只由 `<video>` 自己的信号决定（waiting / stalled / seeking / 换源），
   * 不用 `readyState` 主动显示 —— 否则正常播放时也会闪一下。
   * 隐藏则由「够播了」来判定（见 syncBufferState）。
   */
  onVideoBuffering(ev?: string): void {
    /**
     * 本地文件**任何**缓冲信号都不亮圈
     *
     * 读盘是毫秒级：`seeking` 只是拖动时的必然事件，`waiting` 也往往只是
     * 「硬解 seek 之后重建解码管线」的一瞬。亮圈反而让它看起来像卡住了。
     *
     * 故障识别不靠这个圈 —— 文件没了 / 解不出 / 读取失败都走 `error` 事件
     * （见 `videoError`），卡住不动由停滞看门狗兜底（见 `recoverLocalStall`）。
     */
    if (this.currentBvidIsLocal || !this.currentBvid || this.interruption) return;
    /**
     * 网络流：落点已经在缓冲区内就说明不用等
     *
     * `seeking` 只说明「位置变了」，不代表「要等数据」。目标点落在 `buffered`
     * 里，解码器直接跳过去就行，这时候亮圈是纯噪音（拖一下闪一下）。
     * 留 0.3 秒余量：贴着缓冲末尾跳过去必然还要等一点，那种该亮。
     */
    if (ev === 'seeking') {
      const el = this.videoEl();
      if (el) {
        const t = el.currentTime;
        for (let i = 0; i < el.buffered.length; i += 1) {
          if (t >= el.buffered.start(i) && t <= el.buffered.end(i) - 0.3) return;
        }
      }
    }
    this.buffering = true;
    this.syncBufferState();
    this.startBufferTicker();
    /**
     * 真卡了就先松开预热的流。
     *
     * 预热是「为了更顺」，绝不能反过来把当前播放挤卡 ——
     * 一旦出现 waiting/stalled，立刻停掉两个方向的预热下载。
     */
    this.stopWarmMedia('next');
    this.stopWarmMedia('prev');
  },

  onVideoPlaying(): void {
    this.buffering = false;
    this.bufferPercent = 100;
    this.stopBufferTicker();
    // 已经出画：撤掉还没到点的换源提示
    this.clearBufferOverlayTimer();
    // 有一条真的播起来了 = 失效条目不是连成片的，跳过计数归零
    this.queueStore._ovSkipStreak = 0;
  },

  /** 已经缓冲到第几秒（取**包含当前播放点**的那一段的末尾） */
  lastBufferedEnd(): number {
    const el = this.videoEl();
    if (!el || !el.buffered.length) return 0;
    const t = el.currentTime;
    /**
     * 为什么要挑「包含播放点」的那一段
     *
     * 往前拖到未缓冲区域后，`buffered` 会出现第二段区间（比如 [0,10] 和 [60,90]）。
     * 直接取最后一段的末尾（90）会把「已缓冲 80 秒」这种虚高的数字报给界面，
     * 于是「够播了」可能提前成立、缓冲提示被撤掉；预热那边「自己缓冲是否充足」的
     * 带宽闸门也会被骗着在真缺数据时去抢带宽。
     */
    for (let i = 0; i < el.buffered.length; i += 1) {
      if (t >= el.buffered.start(i) && t <= el.buffered.end(i)) return el.buffered.end(i);
    }
    /**
     * 播放点不在任何缓冲段里（刚开始加载 / 正在拖动）：沿用「最后一段末尾」的老行为。
     * 这里刻意保守 —— 换成返回 0 会让起播瞬间的 `bufferSeconds` 变成 0，
     * 「够播了」不成立，缓冲提示反而不该亮的时候亮着。
     */
    return el.buffered.end(el.buffered.length - 1);
  },

  /**
   * 片尾看门狗
   *
   * dash（MSE）偶尔会「缓冲已经到底、画面也播到最后一秒，但 `ended` 就是不触发」，
   * 于是自动下一首永远不会发生，界面上只留一个不动的缓冲圈 —— 用户看到的就是
   * 「播到还剩一秒卡住，弹个 98% 不动」。
   *
   * 判定条件卡得很死，避免把「尾巴还在下载」误判成播完：
   *  - 已经进入最后 2 秒，且**缓冲末尾真的到了片尾**（尾巴没下完就不会满足）
   *  - 没有暂停 / 没有在 seek（否则不动是正常的）
   *  - 位置连续 3 秒没有前进
   * 命中就按「播完了」处理（单曲循环重播，其余模式下一首）。
   */
  checkEndOfStream(): void {
    const v = this.videoEl();
    if (!v || this._endStallHandled) return;
    const d = v.duration;
    if (!Number.isFinite(d) || d <= 0) return;
    if (v.paused || v.seeking) return;
    if (v.currentTime < d - 2) return;
    /**
     * 缓冲末尾的判定要留足余量。
     *
     * 实测的卡死现场：`155.1 / 156.0`、`readyState = 2`（有当前帧、没有后续数据），
     * 缓冲末尾就停在 155.1 —— 比总时长差 0.9 秒。原来要求 `>= duration - 0.5`，
     * 正好差一点点不满足，于是**看着它卡在那里什么都不做**（这就是用户报的那个 bug）。
     * 放宽到 2.5 秒：片尾这几秒本来就短，差这么多只可能是「拿不到剩下的了」。
     */
    if (this.lastBufferedEnd() < d - 2.5) return;
    /**
     * 等多久算真卡住：`readyState >= 3` 说明还有后手数据，等 3 秒；
     * `readyState <= 2`（等着数据但没来）多给一点时间，避免尾巴下载慢时误判成播完。
     */
    const wait = v.readyState >= 3 ? 3000 : 5000;
    if (Date.now() - this._lastProgressAt < wait) return;
    this._endStallHandled = true;
    console.warn('[video] 片尾卡住（缓冲到底但没触发 ended），按播完处理');
    this.videoEnded();
  },

  startEndWatch(): void {
    if (this._endWatchTimer) return;
    this._endWatchTimer = setInterval(() => {
      this.checkEndOfStream();
      // 片尾看门狗之外，再管「中途/刚开播就不动了」的情况
      this.checkPlaybackStall();
      this.maybeWarm();
    }, 1000);
  },

  /**
   * 播放停滞看门狗（不只是片尾）
   *
   * 用户反馈：偶尔一打开就显示「99% 缓冲」卡住，点一下下一首就好了。
   * 那种情况是「有数据但不继续来」：`syncBufferState` 的隐藏条件是
   * `readyState >= 3` 且余量够 1 秒，数据不来就永远不满足；而百分比被夹在 99
   * （分母是「播放点 + 余量」，没下完就不会到 100），于是圈一直挂着。
   *
   * 判据（1 秒心跳里看，都要满足）：
   *  - 没暂停 / 没拖动 / 已经拿到时长（真的在放一条片子）
   *  - 不在最后 2 秒（片尾另有 `checkEndOfStream`）
   *  - 播放位置连续 `STALL_MS` 没前进（`_lastProgressAt` 由 timeupdate 维护）
   * 命中后按 recoverFromStall 的顺序切换线路，耗尽后暂停并提供重试。
   */
  checkPlaybackStall(): void {
    const v = this.videoEl();
    // 已经判定这条流救不回来（单曲歌单 + 反复停滞）：别再周期性告警
    if (this._stallGivenUp || this._recovering || this.paused || !this.currentBvid) return;
    /**
     * `paused` 不能一概当成「用户暂停了」
     *
     * 踩过：起播的 `play()` 原来只在 `onVideoLoaded`（`@loadeddata`）里调用，
     * 而 dash（MSE）会话卡住时 `loadeddata` **永远不来** —— 元素一直 `paused === true`，
     * 这里第一道判断就把自己排除掉了，于是「时长有了、画面一个字节都没有」会**永久卡住**，
     * 连重解析兜底都进不去（用户报的就是这个）。
     * 判据：`readyState === 0` 且位置还是 0 = 一个字节都没到，算停滞，照样走兜底。
     */
    const neverStarted = v ? v.readyState === 0 && v.currentTime === 0 : false;
    if (!v || v.seeking || (v.paused && !neverStarted)) {
      // 暂停/拖动时不动是正常的：计时和「已恢复几次」都清掉，
      // 否则用户暂停过一次，本曲第一次真停滞会直接走「已跳过」而省掉重解析
      this._stallSince = 0;
      this._stallRecoveries = 0;
      return;
    }
    /**
     * 还没给过源就不管：起播前本来就该等。
     * 判据用 `currentSrc`（MSE 下是 blob: 地址，普通播放是直链），它空着说明连源都没设。
     */
    if (!v.currentSrc) {
      this._stallSince = 0;
      return;
    }
    const d = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
    /**
     * **`duration` 为 0 正是用户报的那个场景**，不能提前 return。
     *
     * 现场是：时长那里显示 `0:00`、缓冲圈停在 99%。原因是 MSE 已经有分片进来了
     * （所以 `buffered.end()` 有值、百分比能算到 99），但整条的 duration 一直没确定、
     * `readyState` 也上不去 —— 于是 `syncBufferState` 的隐藏条件永远不满足，圈就挂着。
     * 原来这里写了「没拿到时长就直接返回」，等于把这个场景排除在保护之外。
     */
    const noDuration = d === 0;
    if (!noDuration && v.currentTime >= d - 2) {
      // 片尾交给 checkEndOfStream，别两边同时动手
      this._stallSince = 0;
      return;
    }
    // 2 秒内有前进就算正常（timeupdate 约 250ms 一次，留足余量）
    if (Date.now() - this._lastProgressAt < 2000) {
      this._stallSince = 0;
      this._stallRecoveries = 0;
      return;
    }
    if (!this._stallSince) {
      this._stallSince = Date.now();
      return;
    }
    if (Date.now() - this._stallSince < STALL_MS) return;

    // 记一次恢复尝试，并把计时重置为「再看一个 STALL_MS」
    this._stallSince = Date.now();
    this._stallRecoveries += 1;
    console.warn(
      `[video] 播放停滞 ${STALL_MS}ms（t=${v.currentTime.toFixed(1)} duration=${d} readyState=${v.readyState} 第 ${this._stallRecoveries} 次恢复，源 ${this._stallUrlIndex + 1}，已降 ${this._stallQualityDrops} 档）`,
    );

    this.recoverFromStall();
  },

  /**
   * ★ 卡顿恢复链（分级推进，每命中一次 `STALL_MS` 走一步）
   *
   * ```
   * ① 换同一清晰度的**备用源**（backupUrl）        ← 无条件自动
   * ② 备用源试完还卡 → 降一档清晰度（回到 ①）      ← ★ 只看「自动降清晰度」开关
   * ③ 降了 3 档还卡 → 降 durl                      ← 无条件自动
   * ④ durl 还卡 → 居中通知暂停原因和重试入口
   * ```
   *
   * ## 开关只影响第 ② 步
   *
   * 「换源」和「降 durl」不损失清晰度体验（还是同一档画面 / 只是换封装），
   * 所以**无条件做**；只有「降清晰度」是画面变糊，才让用户决定：
   *  - **开**：自动降 + `message` 告知「已自动降低清晰度为 XXX」
   *  - **关**：不降，`message` 提示「建议降到 XXX」让用户自己点
   *
   * ## 关掉自动降时**不一级级降**
   *
   * 用户明确要求：关的时候换完备用源还卡就**直接降 durl**（不是一级级降下来）。
   * 因为"不自动降"意味着用户想保住当前清晰度，那就别拿一串中间档位烦他。
   */
  /**
   * 本地文件卡住之后的处理（**和网络流完全分开**）
   *
   * 网络那套想的是「换一条能走的流」：备用源 → 降清晰度 → 降 durl。
   * 本地文件只有一个文件、一条路径，这三步一步都做不了 —— 原样落到第 ④ 步
   * 就是「暂停 + 提示检查网络」，对本地文件纯属误导。
   *
   * 所以这里：
   *  - **不提网络**：「检查网络」跟本地文件没关系
   *  - 第一次：原地重载（重新打开文件，再 seek 回原处）—— 句柄失效、读盘抖动都靠它恢复
   *  - 第二次：说实话，这一段读不出来，停在这儿等用户处理
   */
  recoverLocalStall(): void {
    const v = this.videoEl();
    if (!v) return;

    if (this._localStallReloaded) {
      /**
       * 已经重载过一次还卡：别再来第三遍
       *
       * `_stallGivenUp` 一置，看门狗就不再周期性告警 —— 否则每 8 秒弹一条
       * 一模一样的错误，比不提示更烦。换条时它会复位（见 `onEngineSwitch`）。
       */
      this.pauseWithReason('LOCAL_READ');
      return;
    }

    this._localStallReloaded = true;
    ElMessage.warning('这一段读取有点慢，正在重新读取文件…');

    /**
     * 记住位置：重设 `src` 会把播放位置清零
     *
     * 交给 `seekAfterLoad` 走现成那条路 —— `onVideoLoaded` 里会用当前 key
     * 校验它是不是为这一条设的，所以换条后不会串到新的一条上。
     */
    const at = v.currentTime;
    if (Number.isFinite(at) && at > 0) {
      this.seekAfterLoad = at;
      this.seekAfterLoadFor = this.queueStore.currentKey;
    }
    /**
     * 重载必须**重新设 src**：只 `load()` 在部分版本上不会真的重开文件，
     * 而这里要修的恰恰是「文件句柄 / 读取状态」。
     */
    const src = v.currentSrc;
    if (src) {
      this._awaitingFrame = true;
      v.src = src;
      v.load();
      this.engine?.resume();
    }
  },

  recoverFromStall(): void {
    /**
     * ★ 本地文件走**另一条路**，和下面这条网络恢复链完全无关
     *
     * 那套链想的是「换一条能走的流」：备用源 → 降清晰度 → 降 durl。
     * 本地文件只有一个文件、一条路径，这三步一步都做不了 ——
     * 原样落到第 ④ 步就是「暂停 + 提示检查网络」，纯属误导。
     */
    if (this.currentBvidIsLocal) {
      this.recoverLocalStall();
      return;
    }
    /** 换源要保留播放位置（换 src 会清零） */
    this.rememberSeekPoint();

    const dash = this.dashSource;
    /**
     * ① 还有没用过的备用源 → 换下一个
     *
     * `_stallUrlIndex` 记着「当前试到第几个」；换源时递增。
     */
    if (dash && this._stallUrlIndex + 1 < dash.videoUrls.length) {
      this._stallUrlIndex += 1;
      const nextUrl = dash.videoUrls[this._stallUrlIndex];
      ElMessage.warning(
        `网络不稳定，正在切换备用源（${this._stallUrlIndex + 1}/${dash.videoUrls.length}）`,
      );
      this.switchDashUrl(nextUrl);
      return;
    }

    /**
     * ② 备用源试完了
     *
     * - 自动降清晰度**开** → 降一档（最多 3 档）
     * - **关** → 跳过这一步，直接进 ③ 降 durl
     */
    if (dash && this.settingStore.setting['player.autoDowngradeOnStall']) {
      if (this._stallQualityDrops < MAX_QUALITY_DROPS) {
        const lower = this.nextLowerQuality();
        if (lower) {
          this._stallQualityDrops += 1;
          ElMessage.warning(`网络不稳定，正在尝试 ${lower.label}`);
          void this.switchQuality('video', lower.id);
          return;
        }
      }
    }

    /**
     * ③ 降 durl（混流 720P）
     *
     * 只有 dash 才需要这一步（已经在 durl 上就没什么可降的了）。
     */
    if (dash) {
      /**
       * ⚠️ 提示文案不要出现「已切换到 720P 混流，可以切换到 720P 试试」这种废话
       * （用户明确吐槽过）。分两种情况：
       *  - 当前清晰度**不是** 720P → 告知降到了 720P，并建议他试试**下一级**
       *  - 当前**就是** 720P（甚至更低）→ 只说「已切换到混流」，不提清晰度
       */
      const curLabel = this.currentQualityLabel();
      const lower = this.nextLowerQuality();
      if (lower && lower.label !== curLabel) {
        ElMessage.warning(
          `网络不稳定，正在尝试备用线路，也可以试试 ${lower.label}`,
        );
      } else {
        ElMessage.warning('网络不稳定，正在尝试备用线路');
      }
      this.fallbackToDurl();
      return;
    }

    this.pauseWithReason('STALL');
  },

  /**
   * 换到**同一个清晰度**的另一个源（不重新解析，只换 URL）
   *
   * 为什么值得做：卡顿往往是某个 CDN 节点的问题，某站每条流都给了
   * `baseUrl` + 多个 `backupUrl`（不同 CDN）。换一个通常立刻就好，
   * 比降清晰度 / 重新解析都快。
   */
  switchDashUrl(videoUrl: string): void {
    const dash = this.dashSource;
    if (!dash) return;
    const el = this.videoEl();
    if (!el) return;
    /**
     * 只换视频轨的地址，音频轨保持不变 —— 卡顿通常是视频带宽吃紧
     * （音频只有几十 KB/s，很少成为瓶颈），换音频源收益小、风险大。
     */
    this.dashSource = { ...dash, videoUrl };
    this._awaitingFrame = true;
    this.engine?.retargetDash(videoUrl);
  },

  /** 当前清晰度的可读名（`1080P60` 这种） */
  currentQualityLabel(): string {
    const qn = this.currentVideoQn;
    if (qn == null) return '720P';
    return findQualityOption(VIDEO_QUALITY_OPTIONS, qn)?.label ?? String(qn);
  },

  /**
   * 比当前低一档的清晰度
   *
   * 按 `VIDEO_QUALITY_OPTIONS` 的顺序（从高到低）找当前档位的**下一个**。
   * 找不到（已经在最低档）返回 `null`。
   */
  nextLowerQuality(): { id: number; label: string } | null {
    const qn = this.currentVideoQn;
    if (qn == null) return null;
    const list = VIDEO_QUALITY_OPTIONS;
    const idx = list.findIndex((o) => o.id === qn);
    if (idx < 0) return null;
    const next = list[idx + 1];
    return next ? { id: next.id, label: next.label } : null;
  },

  /**
   * 刷新缓冲百分比
   *
   * 量的是「离能播还差多少」，而不是「整条视频下载了多少」——
   * 后者在限流之后会长时间停在很小的数字上，看着更像卡死。
   *
   * 关键：切歌/续播时播放点常常落在**已缓冲区间之外**（比如定位到 12.7 秒、
   * 但只下到 5 秒），这时进度应该按「下载到播放点」算：
   * 所以分子取「最后一段缓冲的末尾」，分母取「播放点 + 余量」。
   */
  /**
   * 播放点往后**连续可用**多少秒
   *
   * 播放点不在任何缓冲段里就返回 0 —— 这正是「时长有了、一个字节都没解码」那种卡住的判据。
   * 不能用 `lastBufferedEnd()` 代替：它取的是「包含播放点那段的末尾，否则最后一段的末尾」，
   * 当播放点在第一个缓冲段**之前**（MSE 刚 append、还没起播）时会给出一个很大的数，
   * 于是缓冲提示被误判成「早就够播了」而**不显示**（用户报的「加载条也不显示就卡在那里」）。
   */
  bufferedAhead(): number {
    const el = this.videoEl();
    if (!el || !el.buffered.length) return 0;
    const t = el.currentTime;
    for (let i = 0; i < el.buffered.length; i += 1) {
      if (t >= el.buffered.start(i) && t <= el.buffered.end(i)) {
        return Math.max(0, el.buffered.end(i) - t);
      }
    }
    return 0;
  },

  syncBufferState(): void {
    const el = this.videoEl();
    if (!el) return;
    /**
     * 同步「已加载」区间（进度条上那条暗一点的底色）
     *
     * 放在这里是因为 `syncBufferState` 正好挂在 `progress` / `seeked` /
     * `canplaythrough` 上 —— 那三个事件就是 `buffered` 会变的时机，
     * 再单独挂一个监听是重复的。
     *
     * 端点没变就不赋值：`progress` 一秒能来好几次，每次都换新数组会让整条
     * 进度条白重渲染。
     */
    {
      const next: { start: number; end: number }[] = [];
      for (let i = 0; i < el.buffered.length; i += 1) {
        next.push({ start: el.buffered.start(i), end: el.buffered.end(i) });
      }
      const prev = this.bufferedRanges;
      let same = prev.length === next.length;
      if (same) {
        for (let i = 0; i < next.length; i += 1) {
          if (
            Math.abs(prev[i].start - next[i].start) > 0.05 ||
            Math.abs(prev[i].end - next[i].end) > 0.05
          ) {
            same = false;
            break;
          }
        }
      }
      if (!same) this.bufferedRanges = next;
    }
    const ahead = this.bufferedAhead();
    this.bufferSeconds = ahead;
    const duration = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
    /** 从播放点往后连续可用到哪一秒（有空洞时就是播放点本身） */
    const end = el.currentTime + ahead;
    /**
     * 分母不能超过片子总长。
     *
     * 原来分母是 `max(播放点 + 3, 5)`，越接近片尾这个数越大，而缓冲末尾最多只能到
     * `duration`（播放器不可能缓冲到片子后面）—— 于是进度永远差一点点，
     * 表现就是「播到还剩一秒，弹个 98% 的圈不动」。夹到 duration 之后，
     * 片尾那几秒的百分比就是真实的「下载到哪了」。
     */
    const target = Math.max(el.currentTime + LEAD_S, START_BUFFER_S);
    const need = duration > 0 ? Math.min(duration, target) : target;
    const ratio = end <= 0 || need <= 0 ? 0 : Math.min(1, end / need);
    this.bufferPercent = Math.max(0, Math.min(99, Math.floor(ratio * 100)));

    /**
     * 够播了就撤掉提示。
     *
     * 正常播放中要求留 ≥1 秒余量；但**已经缓冲到片尾**时不存在「余量」这回事
     * （最后那零点几秒就是全部了），所以这时只要解码器就绪、还剩一点数据就撤，
     * 否则就会一直挂着一个 98% / 99% 的圈。
     */
    const atStreamEnd = duration > 0 && end >= duration - 0.5;
    const enough = el.readyState >= 3 && this.bufferSeconds >= (atStreamEnd ? 0.05 : 1);
    if (enough) {
      this.bufferPercent = 100;
      this.buffering = false;
      this.stopBufferTicker();
    }
  },

  /** 缓冲期间每 250ms 刷新一次数字（`progress` 事件在 MSE 下不一定会持续触发） */
  startBufferTicker(): void {
    if (this._bufferTimer) return;
    this._bufferTimer = setInterval(() => this.syncBufferState(), 250);
  },

  stopBufferTicker(): void {
    if (this._bufferTimer) {
      clearInterval(this._bufferTimer);
      this._bufferTimer = null;
    }
  },

  /**
   * 延迟显示换源缓冲提示
   *
   * 500ms 内已经能播（`readyState >= 3`）就完全不显示；
   * 否则亮出来，用户知道是在拉流而不是卡死。
   */
  scheduleBufferOverlay(): void {
    this.clearBufferOverlayTimer();
    this._bufferOverlayTimer = setTimeout(() => {
      this._bufferOverlayTimer = null;
      const el = this.videoEl();
      if (!el || el.readyState >= 3) return;
      /**
       * 已经缓冲出足够数据（≥1 秒）也别亮提示。
       *
       * 实测：预热过的切歌里有 200ms 左右「数据其实早就够了、只是解码器还没出画」的空窗，
       * 这时亮一个 99% 的圈纯粹是干扰 —— 够播了就该直接出画。
       */
      if (this.bufferedAhead() >= 1) return;
      this.buffering = true;
      this.syncBufferState();
      this.startBufferTicker();
    }, 500);
  },

  clearBufferOverlayTimer(): void {
    if (this._bufferOverlayTimer) {
      clearTimeout(this._bufferOverlayTimer);
      this._bufferOverlayTimer = null;
    }
  },
};
