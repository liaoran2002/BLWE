import { ElNotification } from 'element-plus';
import electronApi from '../../api/electron';
import { isVideoItem, keyOf } from '../../types/playItem';
import type { VideoElement, BiliVideo } from '../../types/app';
import { DashSession } from '../../utils/dashPlayer';
import { PREFETCH_AHEAD_S, WARM_MAX_TRIES, WARM_RETRY_DELAY_MS } from '../constants';
import type { PlaybackContext } from '../playback';

export interface WarmActions {
  maybeWarm(): void;
  indexForDir(dir: 'next' | 'prev'): number;
  warmApi(dir: 'next' | 'prev'): Promise<void>;
  warmMedia(dir: 'next' | 'prev'): void;
  warmElement(dir: 'next' | 'prev'): VideoElement | null;
  stopWarmMedia(dir: 'next' | 'prev'): void;
  clearWarm(dir: 'next' | 'prev'): void;
  clearAllWarm(): void;
  dropWarmIfCurrent(): void;
}

export const warmActions: WarmActions & ThisType<PlaybackContext> = {
  /**
   * 预热「上一首 / 下一首」
   *
   * 目的：**手动切歌也不要停滞感**。切歌那次卡顿来自两段：
   *   1. 搜索 + 播放地址解析（缓存未命中时 1~3 秒网络往返）
   *   2. MSE 起播（要拉到第一个分片才能出画）
   * 所以两个方向都提前做：
   *   - 歌一开始播就把两个方向的**接口结果**备好（很便宜，几 KB）；
   *   - 接口就绪后把它们的**开头几秒真的拉起来**（隐藏的 <video>，静音），
   *     这样切过去时同源媒体缓存里已有数据，出画几乎没有等待。
   *
   * 唯一要克制的是流量：预热的媒体流只拉 2.5 秒就停，而且**自己这边缓冲充足才做**
   * （`bufferSeconds >= 5`），网络紧张时优先保当前播放。
   */
  maybeWarm(): void {
    const v = this.videoEl();
    if (!v || this.interruption || !this.settingStore.setting['cache.enable']) return;
    const d = Number.isFinite(v.duration) ? v.duration : 0;
    if (v.currentTime > 2) void this.warmApi('next');
    // 再往后一点才做上一首，避免刚开播就两个请求一起打出去
    if (v.currentTime > 6) void this.warmApi('prev');
    // 接口备好了就把开头拉起来（近片尾时两个方向都要保证是热的）
    const nearEnd = d > 0 && d - v.currentTime <= PREFETCH_AHEAD_S;
    /**
     * OV 只**备地址**、不拉流
     *
     * 视频列表的「下一条」是确定的 bvid，预热只剩「提前解析一次地址」这一步；
     * 再额外起一个隐藏的 MSE 会话去拉分片，收益很小（省的是首帧那一两秒），
     * 代价却是同时对两条流占带宽 —— 而列表里大半条目用户不会看。
     * 用户明确要的就是这个折中：留着地址预热，别开流。
     */
    if (this.queueStore.fromVideoList) return;
    if (this.bufferSeconds >= 5 || nearEnd) {
      if (this._warm.next) this.warmMedia('next');
      if (this._warm.prev) this.warmMedia('prev');
    }
  },

  /** 预热用「下一首 / 上一首」下标：规则与 next()/prev() 完全一致 */
  indexForDir(dir: 'next' | 'prev'): number {
    const len = this.queueStore.songs.length;
    if (len === 0) return -1;
    if (this.queueStore.currentMode === this.queueStore.MODE.random) {
      if (this.queueStore.randomList.length === 0) this.resetRandomList();
      const pos = this.queueStore.randomList.indexOf(this.queueStore.currentIndex);
      if (pos === -1) return -1;
      return dir === 'next'
        ? this.queueStore.randomList[(pos + 1) % this.queueStore.randomList.length]
        : this.queueStore.randomList[(pos - 1 + this.queueStore.randomList.length) % this.queueStore.randomList.length];
    }
    return dir === 'next' ? (this.queueStore.currentIndex + 1) % len : (this.queueStore.currentIndex - 1 + len) % len;
  },

  /** OV 只预取地址，MV 同时准备候选。每次换条或改预热目标都作废旧请求。 */
  async warmApi(dir: 'next' | 'prev'): Promise<void> {
    if (this.uiStore.netBusy || this.interruption || !this.settingStore.setting['cache.enable']) return;
    const idx = this.indexForDir(dir);
    const item = this.queueStore.songs[idx];
    const song = keyOf(item);
    if (!item || !song || song === this.queueStore.currentKey || idx === this.queueStore.currentIndex) return;
    const ov = isVideoItem(item);
    if (ov && (item.localPath || item.missing || item.bvid.startsWith('lf_'))) return;
    if (dir === 'prev' && idx === this.indexForDir('next')) return;
    const cfg = this.settingStore.setting;
    const targetKey = () => {
      const settings = this.settingStore.setting;
      return JSON.stringify([song, ov, settings['player.videoQuality'], settings['player.audioQuality'],
        this.sessionStore.isLoggedIn, this.engine?.isDashDisabled]);
    };
    const target = targetKey();
    if (target !== this._warmTarget[dir]) {
      this.clearWarm(dir);
      this._warmTarget[dir] = target;
    }
    if (this._warming[dir] || this._warmFailed[dir] || this._warm[dir]) return;
    if (this._warmTries[dir] && Date.now() - this._warmRetryAt[dir] < WARM_RETRY_DELAY_MS) return;
    const request = ++this._warmRequest[dir];
    const stale = () => request !== this._warmRequest[dir] || !this.settingStore.setting['cache.enable'] ||
      targetKey() !== target || keyOf(this.queueStore.songs[this.indexForDir(dir)]) !== song;
    this._warming[dir] = true;
    try {
      let bvid = item.bvid;
      if (!ov) {
        const res = await electronApi.searchSong(item.name, item.singer ?? '');
        if (stale()) return;
        const data = res.data as { result?: BiliVideo[]; selectedBvid?: string } | null;
        bvid = await electronApi.getSelectedBvid(song) || data?.selectedBvid || data?.result?.[0]?.bvid;
        if (stale()) return;
        if (!bvid) {
          this._warmRetryAt[dir] = Date.now();
          this._warmFailed[dir] = ++this._warmTries[dir] >= WARM_MAX_TRIES;
          console.warn('[prefetch] 没有候选', dir, this._warmTries[dir]);
          if (this._warmFailed[dir] && !this.sessionStore.isLoggedIn) {
            ElNotification({ title: '有歌曲预热失败', message: '未找到候选视频，可以登录后重试。',
              type: 'warning', duration: 6000 });
          }
          return;
        }
      }
      if (!bvid || this.uiStore.netBusy) return;
      const url = await electronApi.resolveVideoUrl(bvid, ov ? '' : song, false,
        this.engine?.isDashDisabled ?? false, cfg['player.videoQuality'], cfg['player.audioQuality']);
      if (stale()) return;
      if (!url.videoUrl && !url.dash) {
        this._warmFailed[dir] = true;
        console.warn('[prefetch] 预热失败', dir, url.code ?? 'EMPTY_ADDRESS');
        return;
      }
      this._warm[dir] = { song, bvid, videoUrl: url.videoUrl ?? null, dash: url.dash ?? null };
      console.log('[prefetch] 已取得地址', dir, ov ? 'OV' : 'MV');
    } catch {
      if (stale()) return;
      this._warmFailed[dir] = true;
      console.warn('[prefetch] 预热请求失败', dir);
    } finally {
      if (request === this._warmRequest[dir]) this._warming[dir] = false;
    }
  },

  /**
   * 把某个方向的开头几秒真的拉起来
   *
   * 用隐藏的静音 `<video>` + 同一个 dash 会话实现：这样**连接（DNS/TLS/HTTP2）是热的**，
   * 能进 HTTP 缓存的分片也已经在本地，切过去时不用从零开始拉。
   *
   * 刻意**不调用 `play()`**：
   *  - 播放会占用系统媒体控件（SMTC 面板可能被这个隐藏元素顶掉）；
   *  - MSE 的分片是 JS 自己灌进去的，`start()` 本身就会拉数据，不需要真的播。
   * 拉 2 秒就停，元素留着复用。
   */
  warmMedia(dir: 'next' | 'prev'): void {
    if (this.queueStore.mode === 'ov') return;
    const info = this._warm[dir];
    if (!info || this._warmed[dir] || this._warmSession[dir] || this._warmTimer[dir]) return;
    const nearEnd = this.duration > 0 && this.duration - this.currentTime <= PREFETCH_AHEAD_S;
    // 自己这边都快不够播了就先不抢带宽（近片尾时例外：马上要切了）
    if (this.bufferSeconds < 5 && !nearEnd) return;
    const el = this.warmElement(dir);
    if (!el) return;
    try {
      if (info.dash && DashSession.isSupported(info.dash)) {
        const session = new DashSession(el);
        this._warmSession[dir] = session;
        session.start(info.dash).catch(() => this.stopWarmMedia(dir));
      } else if (info.videoUrl) {
        el.src = info.videoUrl;
      } else {
        return;
      }
    } catch (err) {
      console.warn(`[prefetch] 预热媒体${dir}失败（忽略）:`, err);
      this.stopWarmMedia(dir);
      return;
    }
    // 只要开头那一小段，别把整条片子下下来；拉过就标记「这个方向热了」，不再重复拉
    this._warmed[dir] = true;
    this._warmTimer[dir] = setTimeout(() => this.stopWarmMedia(dir), 2000);
  },

  /** 取（或创建）预热用的隐藏元素：移出可视区、静音，绝不参与界面 */
  warmElement(dir: 'next' | 'prev'): VideoElement | null {
    if (this._warmEl[dir]) return this._warmEl[dir];
    const el = document.createElement('video');
    el.muted = true;
    el.volume = 0;
    el.preload = 'auto';
    el.setAttribute('playsinline', '');
    el.style.cssText =
      'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;';
    document.body.appendChild(el);
    this._warmEl[dir] = el as unknown as VideoElement;
    return this._warmEl[dir];
  },

  /** 停掉某个方向的预热播放（元素留着下次复用） */
  stopWarmMedia(dir: 'next' | 'prev'): void {
    if (this._warmTimer[dir]) {
      clearTimeout(this._warmTimer[dir]);
      this._warmTimer[dir] = null;
    }
    const session = this._warmSession[dir];
    if (session) {
      this._warmSession[dir] = null;
      try {
        session.stop();
      } catch {
        /* 忽略 */
      }
    }
    const el = this._warmEl[dir];
    if (el) {
      try {
        el.pause();
        el.removeAttribute('src');
        el.load();
      } catch {
        /* 忽略 */
      }
    }
  },

  /** 丢掉某个方向的预热结果（切进那首歌了 / 歌单变了） */
  clearWarm(dir: 'next' | 'prev'): void {
    ++this._warmRequest[dir];
    this._warming[dir] = false;
    this.stopWarmMedia(dir);
    this._warm[dir] = null;
    // 结果作废 → 「热过了」的标记也一起清掉，下一首才有机会再预热
    this._warmed[dir] = false;
    /**
     * 失败计数与「已彻底失败」标记**一起清掉** —— 换了歌就该重新给机会。
     *
     * 不清的话：某一首歌搜不到导致该方向被永久封禁，
     * 后面所有歌的预热都不再发生（用户会感觉「切歌越来越慢」却找不到原因）。
     */
    this._warmTries[dir] = 0;
    this._warmFailed[dir] = false;
    this._warmRetryAt[dir] = 0;
  },

  /** 两个方向全部作废（换歌单 / 清空播放） */
  clearAllWarm(): void {
    this.clearWarm('next');
    this.clearWarm('prev');
  },

  /** 已经切进预热过的那首歌：对应槽位作废 */
  dropWarmIfCurrent(): void {
    if (this._warm.next?.song === this.queueStore.currentKey) this.clearWarm('next');
    if (this._warm.prev?.song === this.queueStore.currentKey) this.clearWarm('prev');
  },
};
