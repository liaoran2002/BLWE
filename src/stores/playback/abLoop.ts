import { ElMessage } from 'element-plus';
import type { PlaybackContext } from '../playback';

export interface AbLoopActions {
  /* ===== A/B 区间循环（单曲循环下的下一层） ===== */
  /** 点亮 / 关闭 A/B 区间循环 */
  toggleAb(): void;
  /** 设置区间端点（拖把手时调用），内部保证 A < B 且 B 不贴上片尾 */
  setAbPoint(which: 'a' | 'b', seconds: number): void;
  /** B 点的时间上限：片长减 1 秒（避免撞上 `ended`） */
  abEndLimit(total?: number): number;
  /** 清空 A/B（换条 / 离开单曲循环时调用） */
  clearAb(): void;
  /** 拖动把手的起止：拖动期间循环判定让路 */
  setAbDragging(on: boolean): void;
  startAbTicker(): void;
  stopAbTicker(): void;
  abTick(): void;
}

export const abLoopActions: AbLoopActions & ThisType<PlaybackContext> = {
  /* ===== A/B 区间循环 ===== */

  /**
   * 点亮 / 关闭 A/B
   *
   * 点亮时区间取**整段**（A = 0、B = 片长）：效果与原来的单曲循环完全一致，
   * 用户再拖两端缩窄。不拿当前位置当端点 —— 那只会在随手点一下时悄悄砍掉
   * 半段，而用户以为自己只是开了个开关。
   *
   * 片长没就绪（`duration` 还是 0）时拒绝点亮：两个把手的位置全靠百分比算，
   * 分母没有就是一堆 NaN。
   */
  toggleAb(): void {
    if (this.abEnabled) {
      this.clearAb();
      ElMessage.success('A/B 循环已关闭');
      return;
    }
    const total = this.duration || (this.videoEl()?.duration ?? 0);
    if (!Number.isFinite(total) || total <= 2) {
      ElMessage.warning('时长还没加载好，稍等一下再开 A/B');
      return;
    }
    this.abEnabled = true;
    this.abA = 0;
    this.abB = this.abEndLimit(total);
    this.startAbTicker();
    ElMessage.success('A/B 循环已开：拖动进度条两端的 A、B 选区间');
  },

  /**
   * B 点的上限：**永远留 1 秒，碰不到片尾**
   *
   * 这是「不让 B 和能触发 `ended` 的位置重合」那道约束的唯一实现处。
   *
   * 为什么是 1 秒而不是 0.2：这条流的缓冲末尾实测比 `duration` **早约 0.9 秒**
   * （见 `checkEndOfStream` 的注释：缓冲停在 155.1，总时长 156.0），
   * 也就是说「片子真正结束」比 `duration` 报的早。余量给小了，
   * 播放会先撞上流末尾、`ended` 照样触发，用户设的「循环到结尾」就变成了
   * 「跳下一首」或「回到 0」。
   */
  abEndLimit(total?: number): number {
    const d = total && Number.isFinite(total) && total > 0 ? total : this.duration;
    if (!d || !Number.isFinite(d) || d <= 0) return 0;
    return Math.max(0.5, d - 1);
  },

  /**
   * 拖动把手时设端点
   *
   * 这里**不做先后约束**：拖动中 A 可以拖到 B 右边、B 也可以拖到 A 左边，
   * 松手时由 `setAbDragging(false)` 统一按位置重排身份（左恒为 A、右恒为 B）。
   *
   * 只做两件事：挡掉非有限值、把值夹进 `[0, abEndLimit()]`。
   */
  setAbPoint(which: 'a' | 'b', seconds: number): void {
    if (!this.abEnabled) return;
    /**
     * 非有限值直接丢弃
     *
     * `abA` 一旦变成 `NaN`，把手定位的 `%` 会失效（浏览器忽略该内联样式，
     * 把手退回左端），而且 `abTick` 里 `abB > abA + 0.2` 恒为 false ——
     * 表现就是「按下有反应、拖却纹丝不动」，且没有任何报错。
     */
    if (!Number.isFinite(seconds)) return;
    /**
     * 拖动时**不设先后限制**，A 可以拖到 B 右边、B 也可以拖到 A 左边
     *
     * 之前用「最小间隔 0.5 秒 + 顶住就停」保证了 A < B，但代价是把手像被墙挡住：
     * 想把区间整体往后挪，必须先拖 B 再拖 A，两次操作。背书是一小段一小段往前推，
     * 这个限制每次都多一步。所以改成交叉时先允许，松手再排序（见 `setAbDragging`）。
     */
    const v = Math.max(0, Math.min(seconds, this.abEndLimit()));
    if (which === 'a') this.abA = v;
    else this.abB = v;
  },

  clearAb(): void {
    this.stopAbTicker();
    this.abEnabled = false;
    this.abA = 0;
    this.abB = 0;
    this._abDragging = false;
  },

  setAbDragging(on: boolean): void {
    if (on) {
      this._abDragging = true;
      return;
    }
    this._abDragging = false;
    if (!this.abEnabled) return;
    /**
     * 松手：按实际位置重新排身份，**左边恒为 A、右边恒为 B**
     *
     * 拖动过程中允许交叉（否则把手像被墙挡着，想把区间往后挪得先拖 B 再拖 A），
     * 但交叉的瞬间不交换 —— 手还按着的时候换字母，会让人以为抓错了把手。
     * 松手这一下统一排序，两个把手会一起滑到互换后的位置，看得见发生了什么。
     */
    if (this.abA > this.abB) {
      const t = this.abA;
      this.abA = this.abB;
      this.abB = t;
    }
    /**
     * 两个点叠到一起时补一个最小间隔
     *
     * 两层原因：
     *  1. `abTick` 的判据是 `abB > abA + 0.2`，叠在一起等于「开了但不循环」——
     *     看着亮着却什么都不做，比直接不生效更难查；
     *  2. 时间是四舍五入显示到**秒**的，相差不足 0.5 秒时两端会显示成同一个
     *     `01:44`，看着像「区间宽度是 0」。给 0.5 秒才能保证显示上至少差一秒。
     */
    const upper = this.abEndLimit();
    if (this.abB - this.abA < 0.5) this.abB = Math.min(upper, this.abA + 0.5);
  },

  startAbTicker(): void {
    if (this._abTimer) return;
    this._abTimer = setInterval(() => this.abTick(), 50);
  },

  stopAbTicker(): void {
    if (this._abTimer) {
      clearInterval(this._abTimer);
      this._abTimer = null;
    }
  },

  /**
   * 循环判定：位置一离开区间就拉回 A
   *
   * 两个方向都判（`>= B` 与 `< A`）是有意的：
   *  - `>= B` 是一圈正常走完；
   *  - `< A` 是「用户手动跳到了 A 前面」—— 不拉回来的话，画面会从那儿一路
   *    播到 B，等于区间外也在放，和「只重复这一段」自相矛盾。
   *    拖动把手松手后也走这条路径，所以「松手后只在区间外才跳回 A」
   *    不需要额外写一遍，是这个判定自然给出的结果。
   *
   * 拖动期间直接 return：把 B 往回拖、刚拖过当前播放位置的那一瞬，
   * 判定会把画面拽回 A —— 手还在拖，画面已经跑了。
   */
  abTick(): void {
    if (!this.abEnabled || this._abDragging) return;
    /** 只属于单曲循环；别的模式下把手都不显示，这里再守一道 */
    if (this.queueStore.currentMode !== this.queueStore.MODE.single) return;
    const v = this.videoEl();
    /**
     * 暂停判断读**元素自己**的 `paused`，不读 store 里那个
     *
     * store 的 `paused` 由 `play` / `pause` 事件回写，理论上同步，但这里要防的是
     * 「刚好在暂停的那一帧」—— 判错的代价是 `changeTime` 里那句
     * `if (paused) play()` 把用户刚按下的暂停又顶了回去。
     */
    if (!v || v.paused) return;
    const { abA, abB } = this;
    if (!(abB > abA + 0.2)) return;
    const t = v.currentTime;
    if (!Number.isFinite(t)) return;
    if (t >= abB && this.sleepStore._sleepTimer?.onBoundary(true)) return;
    if (t >= abB || t < abA - 0.3) this.changeTime(abA);
  },
};
