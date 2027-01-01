<template>
  <div class="progressContainer">
    <div class="time" id="currentTime">
      {{ playback.formatTime(leftTime) }}
    </div>
    <div
      class="progressWrapper"
      id="progressContainer"
      @pointerdown.prevent="onTrackDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerUp"
      @lostpointercapture="onPointerUp"
    >
      <!--
        已加载区间（暗一点的那层）
        跳到这里不用等数据，所以也不会转圈。可能是多段 —— 前后各拖一次中间就有空洞。
      -->
      <div
        v-for="(bar, i) in bufferedBars"
        :key="i"
        class="bufferBar"
        :style="{ left: bar.left + '%', width: bar.width + '%' }"
      ></div>
      <div
        class="progressBar"
        :style="{ width: progress * 100 + '%' }"
        id="progressBar"
      >
        <div class="progressHandle" id="progressHandle"></div>
      </div>
      <!--
        A/B 区间：区间外压暗

        画「不播的部分」而不是「要播的部分」—— 开区间时一眼就知道整条都是区间
        （没有暗块），拖动时暗块跟着长出来，比在区间内加一条色带更直观，
        而且不用为了它再引一个颜色。
      -->
      <div
        v-for="zone in abZones"
        :key="zone.key"
        class="ab-dim"
        :style="{ left: zone.left + '%', width: zone.width + '%' }"
      ></div>
      <!--
        A/B 两个把手：**松手后左恒为 A、右恒为 B**

        拖动中允许互相穿过（不然想把区间整体往后挪，得先拖 B 再拖 A），
        松手时再由 store 按位置重排身份。位置用百分比，分母是 `duration`。
        `pointerdown` 必须 stop：不然这一下会冒泡到轨道，变成「点这儿跳过去」——
        拖把手时画面跟着跑就没法微调了。
      -->
      <div
        v-if="playback.abEnabled"
        class="ab-handle"
        :class="{ active: abDrag === 'a' }"
        :style="{ left: abAPercent + '%' }"
        title="拖动设置 A 点"
        @pointerdown.stop.prevent="onAbDown('a')"
      >
        <span class="ab-label">A</span>
        <span class="ab-time" :class="'side-' + abATimeSide">{{ playback.formatTime(playback.abA) }}</span>
      </div>
      <div
        v-if="playback.abEnabled"
        class="ab-handle"
        :class="{ active: abDrag === 'b' }"
        :style="{ left: abBPercent + '%' }"
        title="拖动设置 B 点"
        @pointerdown.stop.prevent="onAbDown('b')"
      >
        <span class="ab-label">B</span>
        <span class="ab-time" :class="'side-' + abBTimeSide">{{ playback.formatTime(playback.abB) }}</span>
      </div>
    </div>
    <div class="time" id="totalTime">{{ playback.formatTime(rightTime) }}</div>
  </div>
</template>

<script lang="ts">
import { defineComponent } from 'vue';
import { usePlaybackStore } from '../../stores/playback';

export default defineComponent({
  name: 'PlaybackProgress',
  data() {
    return {
      isVideoDragging: false,
      draggingTime: 0,
      abSeekAt: 0,
      activeEl: null as HTMLElement | null,
      /**
       * 正在拖哪一个 A/B 把手（`null` = 没在拖）
       *
       * 只是为了「拖的时候把对应那一侧的时间换成 A/B 的时间」，
       * 真正的拖动状态在 store 的 `_abDragging` 里 —— 循环判定是 store 跑的，
       * 它得知道现在该不该让路。
       */
      abDrag: null as 'a' | 'b' | null,
      /**
       * 在区间**外面**拖进度条时，跟着一起走的那个端点（`null` = 不联动）
       *
       * 落在 A 左边就带 A、落在 B 右边就带 B —— 相当于「拖进度条顺便把这一头挪过去」，
       * 不用先松手再单独去拖把手。
       */
      abFollow: null as 'a' | 'b' | null,
    };
  },
  mounted() {
    /**
     * A/B 把手的按下判定挂在 `document` 的**捕获阶段**
     *
     * 这是绕过「元素命中」的最后一道保险。前几版都卡在同一件事上：
     * 圆点画在轨道下方十几像素处，而轨道盒子只有 5px 高 ——
     * 按下那一点的 `pointerdown` 落到了别的元素上，
     * `@pointerdown` / `.stop` / 伪元素扩命中区都没能稳定接住它。
     *
     * 捕获阶段从 document 一路往下走，**一定先经过这里**，
     * 于是「点在不在把手附近」只由坐标决定，与元素盒子无关。
     */
    document.addEventListener('pointerdown', this.onDocPointerDown, true);
  },
  beforeUnmount() {
    document.removeEventListener('pointerdown', this.onDocPointerDown, true);
    /** 万一控制栏被拆掉时还挂着拖拽：window 上的监听必须摘干净，不然就泄漏了 */
    this.endDrag();
    this.endAbDrag();
  },
  methods: {
    onProgressDown(e: PointerEvent) {
      this.isVideoDragging = true;
      this.activeEl = e.currentTarget as HTMLElement;
      this.activeEl.setPointerCapture(e.pointerId);
      this.calcProgress(e);
    },
    onPointerMove(e: PointerEvent) {
      if (this.isVideoDragging) this.calcProgress(e);
    },
    onPointerUp(e: PointerEvent) {
      this.endDrag(e);
    },
    /** 释放、被系统取消或丢失捕获时都需清除预览和 A/B 联动。 */
    endDrag(e?: PointerEvent) {
      if (e && this.activeEl) {
        try {
          this.activeEl.releasePointerCapture(e.pointerId);
        } catch {
          /* 指针可能已经释放，忽略 */
        }
      }
      this.activeEl = null;
      if (this.abFollow) {
        this.abFollow = null;
        /** 松手恢复循环判定：位置若落在区间外，下一 tick 会自己拉回 A */
        this.playback.setAbDragging(false);
      }
      if (this.isVideoDragging) {
        this.isVideoDragging = false;
      }
    },
    calcProgress(e: PointerEvent) {
      /**
       * ⚠️ 不能走 `this.$el.querySelector`：模板第一个节点是注释，
       * Vue 3 在 dev 下保留注释，组件就成了多根 Fragment，`$el` 是文本节点 ——
       * 每次调用都会抛 `this.$el.querySelector is not a function`，
       * 位置算不出来，表现就是「按下去有反应、拖却不动」。
       */
      const el = this.activeEl || document.getElementById('progressContainer');
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const pos = Math.min(Math.max(0, (e.clientX - rect.left) / rect.width), 1);
      this.draggingTime = pos * this.duration;
      this.playback.changeTime(this.draggingTime);
      /**
       * 在区间外拖进度条：对应的那一端跟着走到鼠标处
       *
       * A 左边只带 A、B 右边只带 B，另一端不动 —— 拖的就是「这一头的边界」。
       */
      if (this.abFollow && Number.isFinite(this.draggingTime)) {
        this.playback.setAbPoint(this.abFollow, this.draggingTime);
      }
    },
    // Vue 为每个实例绑定方法，拖动结束和卸载时用同一个引用摘除监听。
    onAbMove(e: PointerEvent) {
      this.moveAbTo(e.clientX);
    },
    bindAbListeners() {
      document.addEventListener('pointermove', this.onAbMove, true);
      document.addEventListener('pointerup', this.endAbDrag, true);
      document.addEventListener('pointercancel', this.endAbDrag, true);
      window.addEventListener('blur', this.endAbDrag);
    },

    /**
     * 捕获阶段的按下判定：落点在 A/B 把手附近就接管
     *
     * 纵向放过轨道上下各 20px（圆点画在轨道下方），横向按离 A / B 的像素距离
     * 取最近的那个；14px 以外完全不干预，照常走「点进度条跳转」。
     */
    onDocPointerDown(e: PointerEvent) {
      if (!this.playback.abEnabled) return;
      /** 上一轮要是没收尾（拖到窗口外松手），这里先清掉，免得状态卡死 */
      if (this.abDrag) this.endAbDrag();
      const el = document.getElementById('progressContainer');
      const total = this.duration;
      if (!el || !total || !Number.isFinite(total)) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      if (e.clientY < rect.top - 20 || e.clientY > rect.bottom + 20) return;
      if (e.clientX < rect.left - 20 || e.clientX > rect.right + 20) return;
      const x = e.clientX - rect.left;
      const aX = (this.playback.abA / total) * rect.width;
      const bX = (this.playback.abB / total) * rect.width;
      const dA = Math.abs(x - aX);
      const dB = Math.abs(x - bX);
      const HIT = 24;
      if (Math.min(dA, dB) > HIT) return;
      /**
       * 只 stop、**不 preventDefault**
       *
       * 在 `pointerdown` 上调 `preventDefault()` 会让 Chromium 不派发兼容的
       * `mousedown`，而 `mouseup` 属于同一套兼容序列 —— 于是「移动有、松手没有」，
       * 把手松手后一直黏着鼠标。改成监听 pointer 事件本身，就不再依赖那套序列。
       */
      e.stopPropagation();
      this.onAbDown(dA <= dB ? 'a' : 'b');
    },

    /**
     * 轨道上按下：先判「是不是要抓 A/B」，不是才当跳转
     *
     * ⚠️ 原来靠把手自己的 `pointerdown.stop` 来拦，但**实测拦不住**：
     * 把手贴在两端时有一半在框外、命中的其实是轨道，事件直接冒泡到
     * `onProgressDown` → 变成「点哪儿跳哪儿」，把手纹丝不动。
     *
     * 所以改成**按坐标判定**，不依赖元素边界：看落点离 A、B 的横向像素距离，
     * `HIT` 以内就抓最近的哪个。这样把手在 0% / 100%、或者被别的元素盖住，
     * 都照样抓得住。
     */
    onTrackDown(e: PointerEvent) {
      /** 上一轮联动没收尾（拖到窗口外松手）：先复位，免得循环判定一直让路 */
      if (this.abFollow) {
        this.abFollow = null;
        this.playback.setAbDragging(false);
      }
      if (this.playback.abEnabled) {
        const el = e.currentTarget as HTMLElement | null;
        const total = this.duration;
        const rect = el?.getBoundingClientRect();
        if (el && rect && rect.width > 0 && total > 0 && Number.isFinite(total)) {
          const x = e.clientX - rect.left;
          const aX = (this.playback.abA / total) * rect.width;
          const bX = (this.playback.abB / total) * rect.width;
          const dA = Math.abs(x - aX);
          const dB = Math.abs(x - bX);
          const HIT = 24;
          if (Math.min(dA, dB) <= HIT) {
            e.stopPropagation();
            this.onAbDown(dA <= dB ? 'a' : 'b');
            return;
          }
          /**
           * 落在区间**外面**（A 左边 / B 右边）：拖进度条时把那一端的端点一起带走
           *
           * 注意不是「整段平移」—— 拖的还是播放位置，只是顺手把 A（或 B）
           * 也移到鼠标所在处，省掉「先松手再拖把手」这一步。
           * 区间内部保持原样：纯跳转，不动端点。
           */
          if (x < aX - HIT || x > bX + HIT) {
            this.abFollow = x < aX ? 'a' : 'b';
            /** 拖动期间让循环判定让路，否则位置刚落在 A 前面就被拽回去 */
            this.playback.setAbDragging(true);
          }
        }
      }
      this.onProgressDown(e);
    },

    /**
     * 按住把手：后续的 move / up 改由 **window** 接
     *
     * ⚠️ 一开始是把 `pointermove` 绑在把手自己身上 + `setPointerCapture`，
     * 结果**拖不动**。这个盒子只有 16px 宽，指针一滑出去就离开元素；
     * 而捕获只要没成功（调用失败被 catch 吞了、或被系统打断），之后的 move
     * 全部派发给别的元素 —— 表现就是「按下去没反应」。
     * 挂在 window 上没有这个问题：按下之后指针在哪都跟得住。
     */
    onAbDown(which: 'a' | 'b') {
      // 已经在拖这一侧：别重复注册监听
      if (this.abDrag === which) return;
      this.endAbDrag();
      this.abDrag = which;
      this.playback.setAbDragging(true);
      /** 按下的那一帧立刻给画面，别等第一次移动（也不受 60ms 节流） */
      this.abSeekAt = 0;
      this.followAbSeek(which === 'a' ? this.playback.abA : this.playback.abB);
      /**
       * ⚠️ 不要用 `ev.buttons === 0` 判断「已经松手」：真实拖动时首帧也可能读到 0，
       * 一判就立刻收尾，表现成「又拖不动了」。松手的收尾交给 `mouseup` +
       * `window.blur`，另外每次新的 pointerdown 会先清掉上一轮的残留。
       */
      this.bindAbListeners();
    },

    /**
     * 把指针横坐标换算成端点位置
     *
     * 换算基准是 `#progressContainer`（就是那条轨道）的宽度，不是窗口 ——
     * 轨道左右还夹着两个时间数字，用窗口宽度算会整体偏移。
     */
    moveAbTo(clientX: number) {
      const which = this.abDrag;
      if (!which) return;
      const el = document.getElementById('progressContainer');
      const total = this.duration;
      if (!el || !total || !Number.isFinite(total)) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pos = Math.min(Math.max(0, (clientX - rect.left) / rect.width), 1);
      const seconds = pos * total;
      if (!Number.isFinite(seconds)) return;
      this.playback.setAbPoint(which, seconds);
      this.followAbSeek(seconds);
    },

    /**
     * 拖把手时让画面跟着端点走
     *
     * 目的很实际：只看着时间数字没法判断「这一句是从哪儿开始的」，必须看到画面。
     * 所以拖 A 就跳到 A、拖 B 就跳到 B，松手后位置若在区间外会被判定拉回 A。
     *
     * 两处不能走 `changeTime`：
     *  - 它里面有 `if (paused) play()` —— 暂停着找位置时一拖就自动播起来；
     *  - 它每次都会写 `paused` 状态，拖动中反复改会让播放/暂停图标乱闪。
     * 这里直接改 `<video>.currentTime`，不碰暂停状态（暂停时浏览器也会渲染目标帧）。
     *
     * 另外按 60ms 节流：`pointermove` 一次拖动能来几百个事件，每个都 seek 的话
     * 网络流（DASH）会被反复重建请求打爆，画面反而更卡。端点本身不节流，跟手优先。
     */
    followAbSeek(seconds: number) {
      const now = performance.now();
      if (now - this.abSeekAt < 60) return;
      this.abSeekAt = now;
      const v = this.playback.videoEl();
      if (!v) return;
      try {
        v.currentTime = seconds;
        this.playback.currentTime = seconds;
      } catch {
        /* 不支持 seek 就退化成只有端点移动 */
      }
    },

    /** 收尾：摘监听、清拖动标记、让循环判定恢复工作 */
    endAbDrag() {
      document.removeEventListener('pointermove', this.onAbMove, true);
      document.removeEventListener('pointerup', this.endAbDrag, true);
      document.removeEventListener('pointercancel', this.endAbDrag, true);
      window.removeEventListener('blur', this.endAbDrag);
      if (this.abDrag) {
        this.abDrag = null;
        this.playback.setAbDragging(false);
      }
    },

    /** 秒 → 进度条百分比（片长没就绪时退回 `fallback`，别算出 NaN 宽度） */
    abPercentOf(seconds: number, fallback = 0): number {
      const d = this.duration;
      if (!d || !Number.isFinite(d) || d <= 0) return fallback;
      const p = (seconds / d) * 100;
      return Math.min(100, Math.max(0, Number.isFinite(p) ? p : fallback));
    },
  },
  computed: {
    playback() {
      return usePlaybackStore();
    },
    currentTime(): number {
      return this.playback.currentTime;
    },
    duration(): number {
      return this.playback.duration;
    },
    progress(): number {
      /**
       * 必须收口到 0~1
       *
       * 切清晰度、重新解析期间 `duration` 会短暂为 0 或变小，此时 `currentTime > duration`，
       * 不收口就会算出 >100% 的宽度 —— 进度条和右侧滑块直接画到容器外面去。
       */
      const raw =
        (this.isVideoDragging ? this.draggingTime : this.currentTime) /
        (this.duration || 1);
      return Math.min(1, Math.max(0, Number.isFinite(raw) ? raw : 0));
    },

    /* ===== A/B 区间 ===== */

    /**
     * 左侧时间：拖 A 时显示 A 的落点，否则是当前播放位置
     *
     * 拖把手时把对应的那一侧数字换成端点的秒数 —— 比在把手上弹气泡省事，
     * 位置也正好是用户眼睛本来就在看的地方（左端时间 / 右端总时长）。
     */
    leftTime(): number {
      if (this.abDrag === 'a') return this.playback.abA;
      return this.isVideoDragging ? this.draggingTime : this.currentTime;
    },

    /** 右侧时间：拖 B 时显示 B 的落点，否则是总时长 */
    rightTime(): number {
      if (this.abDrag === 'b') return this.playback.abB;
      return this.duration;
    },

    abAPercent(): number {
      return this.abPercentOf(this.playback.abA);
    },

    abBPercent(): number {
      return this.abPercentOf(this.playback.abB, 100);
    },

    /** 区间外要压暗的两段（A 之前、B 之后）；贴边的那段不生成 */
    abZones(): { key: string; left: number; width: number }[] {
      if (!this.playback.abEnabled) return [];
      /**
       * 拖动过程中 A、B 允许交叉，所以要按 min/max 算压暗区
       *
       * 直接拿 a、b 算的话，交叉那一刻 `width: 100 - b` 会变成负值 / 两块互相重叠，
       * 画面上会出现一条乱闪的暗带。
       */
      const lo = Math.min(this.abAPercent, this.abBPercent);
      const hi = Math.max(this.abAPercent, this.abBPercent);
      const zones: { key: string; left: number; width: number }[] = [];
      if (lo > 0.05) zones.push({ key: 'before', left: 0, width: lo });
      if (hi < 99.95) zones.push({ key: 'after', left: hi, width: 100 - hi });
      return zones;
    },

    /**
     * 时间标签朝哪边：**朝区间外**，也就是背离另一个把手
     *
     * 不能按字母固定（A 恒朝左、B 恒朝右）：两个把手交叉时 A 会跑到右边，
     * 那时两个时间都朝内，正好撞在中间 —— 而交叉恰恰是最需要看清两个时间的时候。
     *
     * 贴边（距那一端不足 10%）时朝外没地方摆，翻到内侧。10% 是按进度条
     * 600px、时间文字约 55px 估的，留了余量。
     *
     * 但**内侧也得放得下**：两个把手挨得近时翻进去只会压在对方身上 ——
     * 实测 A 贴 0%、B 在 2% 时，A 的时间被 B 整个盖住，界面上只剩一个 `00:07`。
     * 所以再加一道 22% 的间距判断（约一个时间宽 + 间距），放不下就宁可朝外溢出。
     */
    abATimeSide(): 'left' | 'right' {
      const a = this.abAPercent;
      const b = this.abBPercent;
      /** A 在右（拖动中交叉）：默认朝右；贴右端且左边放得下才翻左 */
      if (a > b) return a <= 90 || a - b < 22 ? 'right' : 'left';
      /** A 在左：默认朝左；贴左端且右边放得下才翻右 */
      return a >= 10 || b - a < 22 ? 'left' : 'right';
    },

    abBTimeSide(): 'left' | 'right' {
      const a = this.abAPercent;
      const b = this.abBPercent;
      /** B 在左（交叉）：默认朝左；贴左端且右边放得下才翻右 */
      if (b < a) return b >= 10 || a - b < 22 ? 'left' : 'right';
      /** B 在右：默认朝右；贴右端且左边放得下才翻左 */
      return b <= 90 || b - a < 22 ? 'right' : 'left';
    },
    /**
     * 「已加载」区间换算成百分比
     *
     * `buffered` 天然可能是**多段**（往前拖一次、往后拖一次，中间就留空洞），
     * 所以这里返回数组、逐段画，而不是只画一条「到哪为止」。
     * `duration` 没就绪时返回空数组 —— 那时候算出来的百分比全是 Infinity。
     */
    bufferedBars(): { left: number; width: number }[] {
      const d = this.duration;
      if (!d || !Number.isFinite(d) || d <= 0) return [];
      /**
       * 本地文件：整条都算「已加载」
       *
       * 它不走网络，任何位置都是「读盘几毫秒」的事，压根没有「下载了多少」这个概念。
       * 照真实 `buffered` 画会留下一段段空洞 —— 那是解码器缓冲区按需取数据的结果，
       * 不代表「跳过去要等」，画出来只会让人以为那里缺东西。
       */
      if (this.playback.currentBvidIsLocal) return [{ left: 0, width: 100 }];
      const bars: { left: number; width: number }[] = [];
      for (const r of this.playback.bufferedRanges) {
        const left = Math.max(0, Math.min(100, (r.start / d) * 100));
        const right = Math.max(0, Math.min(100, (r.end / d) * 100));
        if (right - left <= 0) continue;
        bars.push({ left, width: right - left });
      }
      return bars;
    },
  },
});
</script>

<style>
.time {
  font-size: 14px;
  min-width: 60px;
  text-align: center;
  text-shadow: var(--glass-shadow);
}
.progressContainer {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 5px;
  /* 现在是「标题 → 进度条 → 按钮」的顺序，所以上下都要留白 */
  margin: 15px 0;
  position: relative;
}
.progressWrapper {
  flex: 1;
  height: 5px;
  background-color: rgba(var(--text-rgb), 0.3);
  position: relative;
  touch-action: none;
  cursor: pointer;
}
/*
 * 看不见的命中区：轨道上下各扩 14px
 *
 * 轨道本身只有 5px 高，而 A/B 把手的圆点画在轨道**下方** 10 多像素处 ——
 * 按在圆点上时，`pointerdown` 的落点根本不在 `.progressWrapper` 的盒子里，
 * 事件到不了任何监听器，表现就是「把手看得见、按下去没反应」。
 *
 * 伪元素属于宿主元素，事件 target 仍然是 `.progressWrapper`，
 * 所以 `onTrackDown` 能正常收到坐标。顺带把「拖进度条」也变得好点了 ——
 * 之前必须精确压在 5px 的线上。
 *
 * 只扩 14px：再往下就伸进按钮行了，会抢按钮的点击。
 */
.progressWrapper::before {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  top: -14px;
  bottom: -14px;
}
/**
 * 已加载区间：比轨道亮、比已播放暗
 *
 * 位置由 `syncBufferState` 从 `<video>.buffered` 同步过来，是真实缓冲范围，
 * 不是「下载百分比」的估算 —— 所以它和「跳过去要不要等」是一回事。
 */
.bufferBar {
  position: absolute;
  top: 0;
  height: 100%;
  background-color: rgba(var(--text-rgb), 0.5);
  pointer-events: none;
}
.progressBar {
  height: 100%;
  background-color: rgba(var(--text-rgb), 0.8);
  box-shadow: var(--glass-shadow);
  position: relative;
}
.progressHandle {
  position: absolute;
  right: -5px;
  top: 50%;
  transform: translateY(-50%);
  width: 15px;
  height: 15px;
  background-color: rgb(var(--text-rgb));
  border-radius: 50%;
  box-shadow: var(--glass-shadow);
  display: none;
}
#VideoControls:hover .progressHandle {
  display: block;
}

/* #region A/B 区间：压暗层 + 两个把手 */
/*
 * 压暗「不播的部分」而不是给「要播的部分」上色
 *
 * 好处有两个：刚点亮时（整条都是区间）不会突然多出一块重色，只是「没有暗块」，
 * 与普通单曲循环看起来一样，用户不会以为坏了；拖动时暗块跟着长，方向是对的。
 * 颜色用纯黑半透明，不引入新色，浅深两套主题下都成立（控制栏里的字本来就是白的）。
 */
.ab-dim {
  position: absolute;
  top: -2px;
  height: calc(100% + 4px);
  background: rgba(0, 0, 0, 0.45);
  pointer-events: none;
  z-index: 2;
}
/**
 * 把手：字母在上、竖线居中、圆点在下
 *
 * 三段结构是为了「一眼认出这是端点，并且抓得住」：
 *  - 字母是身份（A / B），放在轨道上方的空白里，不挡进度条；
 *  - 竖线穿过轨道，标出确切的秒数位置；
 *  - 圆点在轨道下方，是视觉锚点也是最好按的地方。
 *
 * 盒子 20×36，视觉只有一条 2px 的线 —— 轨道本身才 5px 高，
 * 按视觉宽度做命中区根本抓不住，也不能加粗线条（会在进度条上糊一条粗白条）。
 */
.ab-handle {
  position: absolute;
  top: 50%;
  width: 20px;
  height: 36px;
  transform: translate(-50%, -50%);
  cursor: ew-resize;
  touch-action: none;
  /* 整个把手要压在轨道线、压暗层之上 —— 圆点不能被线切掉一半 */
  z-index: 12;
}
.ab-handle.active {
  /* 正在拖的那个压在另一个上面：交叉时能看出谁跟着手走 */
  z-index: 13;
}
/* 竖线：从圆点底下穿过轨道，探到轨道下方一点 */
.ab-handle::after {
  content: '';
  position: absolute;
  left: 50%;
  top: 12px;
  bottom: 8px;
  width: 2px;
  margin-left: -1px;
  border-radius: 1px;
  background: rgb(var(--text-rgb));
  /* 白线压在亮画面上会看不清，给它一圈暗描边 */
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.45);
  z-index: 1;
}
/*
 * 圆点：在轨道**下方**，而且层级压在轨道线之上
 *
 * 位置和最初一样（盒子底部），用的是 `z-index` 把它抬到线上面 ——
 * 这样它不会被「已播放」的亮条切掉半块，也不会和竖线交叉处出现豁口。
 */
.ab-handle::before {
  content: '';
  position: absolute;
  left: 50%;
  bottom: 0;
  width: 10px;
  height: 10px;
  margin-left: -5px;
  border-radius: 50%;
  background: rgb(var(--text-rgb));
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.45);
  transition: transform 0.12s ease;
  /* 圆点在竖线之上：两条线交会的地方，圆点必须是完整的一个 */
  z-index: 2;
}
.ab-handle.active::after {
  width: 3px;
  margin-left: -1.5px;
}
/* 按住时：圆点放大、字母也放大一点，明确「抓住了」 */
.ab-handle.active::before {
  transform: scale(1.35);
}
.ab-handle.active .ab-label {
  transform: translateX(-50%) scale(1.25);
}
/* 字母：顶端，不垫底色 —— 加暗阴影就够压住亮画面 */
.ab-label {
  position: absolute;
  left: 50%;
  top: 0;
  transform: translateX(-50%);
  font-size: 0.26em;
  line-height: 1;
  color: rgb(var(--text-rgb));
  text-shadow: 0 1px 3px rgba(0, 0, 0, 0.85);
  white-space: nowrap;
  pointer-events: none;
  transition: transform 0.12s ease;
}
/*
 * 圆点旁边那一小串时间
 *
 * 朝向**不按字母、按位置**：左边的把手朝左、右边的把手朝右，也就是各自伸向区间外。
 * 一开始写成「A 恒朝左、B 恒朝右」，结果两个把手交叉之后，两个时间都朝里，
 * 正好撞在一起 —— 交叉态恰恰是最需要看清两个时间的时候。
 *
 * 贴边时朝外没地方摆（A 在 0%、B 在 100%），这时翻到内侧，
 * 具体哪一侧由 `abATimeSide` / `abBTimeSide` 算好，这里只负责画。
 */
.ab-time {
  position: absolute;
  bottom: -1px;
  /*
   * 定位锚点定在把手**中心**，左右用 `translateX` 翻边
   *
   * 不能用 `left: 20px` / `right: 20px` 切换：`left: auto` 和长度之间无法过渡，
   * 翻边会瞬间跳过去。两个状态都用 transform，才能「滑」到另一侧。
   *
   * 数值是按盒子宽 20px 换算的：原来 `right: 20px` 等价于文字右边缘在中心左侧
   * 10px，所以朝左是 `-100% - 10px`、朝右是 `+10px`。
   */
  left: 50%;
  transform: translateX(calc(-100% - 10px));
  padding: 0 0.18em;
  font-size: 0.21em;
  line-height: 1.25;
  color: rgb(var(--text-rgb));
  /* 压在亮画面上纯靠阴影压不住，给一层暗底衬着 */
  background: rgba(0, 0, 0, 0.62);
  border-radius: 0.15em;
  text-shadow: 0 1px 3px rgba(0, 0, 0, 0.85);
  white-space: nowrap;
  pointer-events: none;
  transition: transform 0.24s cubic-bezier(0.16, 1, 0.3, 1);
}
.ab-time.side-right {
  transform: translateX(10px);
}
/* #endregion */
</style>
