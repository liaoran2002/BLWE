<template>
  <!-- 壁纸模式 / 锁定时整条隐藏（class 而不是 v-if：v-if 拆掉再挂会丢拖动状态） -->
  <div id="VideoControls" :class="{ 'wm-hidden': window.wallpaperEnabled || window.locked }">
    <button
      v-if="playback.interruption && !playback.interruption.open"
      class="pause-info"
      type="button"
      aria-haspopup="dialog"
      @click="playback.interruption.open = true"
    >查看暂停原因</button>
    <NowPlaying />
    <PlaybackProgress />
    <div id="controls">
      <button
        v-if="mode === 'mv'"
        type="button"
        class="list-control"
        title="音乐列表"
        aria-label="音乐列表（播放队列）"
        aria-haspopup="dialog"
        :aria-expanded="listType === 'queue'"
        @click="playback.videoControl('queue')"
      >
        <i :class="['iconfont', listType === 'queue' ? 'icon-cuowu' : 'icon-bofangduilie']" aria-hidden="true"></i>
      </button>
      <button
        type="button"
        class="list-control"
        title="视频列表"
        :aria-label="videoListAction === 'versions' ? '视频列表（切换版本）' : '视频列表（播放队列）'"
        aria-haspopup="dialog"
        :aria-expanded="listType === videoListAction"
        @click="playback.videoControl(videoListAction)"
      >
        <i :class="['iconfont', listType === videoListAction ? 'icon-cuowu' : 'icon-bofangliebiao']" aria-hidden="true"></i>
      </button>
      <!--
        上一首 / 下一首：**会发请求**（重新搜索 + 解析地址），
        请求进行中禁用 —— 狂点只会让 某站 412 风控（`busy`）。

        `title` 说明**为什么点不动**：只灰掉而不给原因，用户会以为按钮坏了。
      -->
      <i
        :class="['iconfont', 'icon-1_music83', busy ? 'ctrl-disabled' : '']"
        :title="busy ? '正在加载中，请稍候……' : modeUi.prevTitle"
        @click="busy ? null : playback.videoControl('before')"
        id="before"
      ></i>
      <i
        :class="['iconfont', paused ? 'icon-play' : 'icon-pause']"
        @click="playback.videoControl('playControls')"
        id="playControls"
      ></i>
      <i
        :class="['iconfont', 'icon-1_music82', busy ? 'ctrl-disabled' : '']"
        :title="busy ? '正在加载中，请稍候……' : modeUi.nextTitle"
        @click="busy ? null : playback.videoControl('next')"
        id="next"
      ></i>
      <!--
        音量：悬停出条 + 可拖动

        滚轮也挂在这一块上（**不是**整个控制栏）：`.audio-control:hover` 正是
        「音量条显示着」的那个条件，所以鼠标停在这一块上才滚得动 —— 恰好是用户要的。
      -->
      <div class="audio-control" @wheel.prevent="onVolumeWheel">
        <i
          :class="['iconfont', isMuted ? 'icon-sound-off' : 'icon-sound-on']"
          @click="toggleMute"
          id="sound"
        ></i>
        <div
          :class="['volume-slider', isSoundDragging ? 'show' : '']"
          id="volume-slider"
        >
          <div
            class="volume-track"
            id="volume-track"
            @pointerdown.prevent="onVolumeDown"
            @pointermove="onPointerMove"
            @pointerup="onPointerUp"
            @pointercancel="onPointerUp"
            @lostpointercapture="onPointerUp"
          >
            <div
              class="volume-progress"
              id="volumeProgress"
              :style="{
                height:
                  (isSoundDragging ? draggingVolume : currentVolume) + '%',
              }"
            ></div>
            <div
              class="volume-thumb"
              id="volumeThumb"
              :style="{
                bottom:
                  (isSoundDragging ? draggingVolume : currentVolume) + '%',
              }"
            ></div>
          </div>
          <div class="volume-number" id="volume-number">
            {{ isSoundDragging ? draggingVolume : currentVolume }}
          </div>
        </div>
      </div>
      <!--
        循环模式：0 列表循环 / 1 单曲循环 / 2 随机播放
        （原来的 icon-ziyuanldpi 已经从字体里删掉了，换成 icon-suijibofang）

        A/B 的开关挂在这个图标**身上**（右下角的小徽章），不占 flex 槽位：
        控制栏那排只剩一次余量，多一个块就会把别的按钮挤窄。
      -->
      <div class="mode-wrap">
        <i
          :class="[
            'iconfont',
            currentMode
              ? currentMode == 1
                ? 'icon-danquxunhuan'
                : 'icon-suijibofang'
              : 'icon-liebiaoxunhuan',
          ]"
          @click="playback.videoControl('playMode')"
          id="playMode"
        ></i>
        <!--
          A/B 区间循环：**只在单曲循环下出现**

          单曲循环管「一直播这一条」，A/B 管「只播这一条里的某一段」，
          所以它是单曲循环的下一层 —— 列表循环 / 随机下没有「这一条」可循环，
          按钮不该出现。切走模式时 store 会自己清掉区间。
        -->
        <button
          v-if="currentMode == 1"
          :class="['ab-toggle', playback.abEnabled ? 'on' : '']"
          :title="abTitle"
          type="button"
          id="abToggle"
          @click="playback.toggleAb()"
        >
          A/B
        </button>
      </div>
    </div>
  </div>
</template>

<script lang="ts">
import { defineComponent } from 'vue';
import NowPlaying from './controls/NowPlaying.vue';
import PlaybackProgress from './controls/PlaybackProgress.vue';
import { useWindowStore } from '../stores/window';
import { usePlaybackStore } from '../stores/playback';
import { useQueueStore } from '../stores/queue';
import { useUiStore } from '../stores/ui';

export default defineComponent({
  name: 'VideoControls',
  components: { NowPlaying, PlaybackProgress },
  data() {
    return {
      isSoundDragging: false,
      draggingVolume: 0,
      activeEl: null as HTMLElement | null,
    };
  },
  methods: {
    /**
     * 静音按钮
     *
     * 这里只负责转达「用户按了静音」，具体是静音还是恢复、恢复到多少音量，
     * 都由 store 决定 —— 音量状态的权威在 player 里。
     *
     * 之前这里用 draggingVolume 当「静音前的音量」暂存：
     * 但 draggingVolume 只在拖动音量条时才被赋值，点击静音时它还是初始值 0，
     * 于是「解除静音」恢复的音量是 0，音量永远回不来，静音状态也卡死。
     */
    toggleMute() {
      this.playback.toggleMute();
    },
    onVolumeDown(e: PointerEvent) {
      this.isSoundDragging = true;
      this.activeEl = e.currentTarget as HTMLElement;
      this.activeEl.setPointerCapture(e.pointerId);
      this.calcVolume(e);
    },
    /**
     * 音量按钮上的滚轮：**一次 5**，上滚加、下滚减
     *
     * 触发范围就是音量条显示的范围（`.audio-control:hover`），鼠标不在按钮/条子上时
     * 这里根本收不到事件 —— 不用再判断「条子有没有显示」，那和 hover 是同一件事。
     * 步长和键盘 ↑ / ↓、托盘菜单里的滚轮一致，三处手感相同。
     *
     * 拖动中不响应：那时 `draggingVolume` 和指针位置才是权威，滚轮一插手就打架。
     */
    onVolumeWheel(e: WheelEvent) {
      if (this.isSoundDragging) return;
      if (!e.deltaY) return; // 触控板横向滑动、deltaY 为 0 的情况不理
      const step = 5;
      const next = Math.min(
        100,
        Math.max(0, this.currentVolume + (e.deltaY < 0 ? step : -step)),
      );
      // 已经 0 / 100：照样 preventDefault（别让滚轮漏到页面去），但不白发一次事件
      if (next === this.currentVolume) return;
      this.playback.changeVolume(next);
    },
    onPointerMove(e: PointerEvent) {
      if (this.isSoundDragging) this.calcVolume(e);
    },
    onPointerUp(e: PointerEvent) {
      this.endDrag(e);
    },
    /** 释放或丢失指针捕获时结束音量拖动。 */
    endDrag(e?: PointerEvent) {
      if (e && this.activeEl) {
        try {
          this.activeEl.releasePointerCapture(e.pointerId);
        } catch {
          /* 指针可能已经释放，忽略 */
        }
      }
      this.activeEl = null;
      this.isSoundDragging = false;
    },
    calcVolume(e: PointerEvent) {
      const el = this.activeEl || document.getElementById('volume-track');
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const y = rect.bottom - e.clientY;
      const pct = Math.min(Math.max(0, y / rect.height), 1);
      this.draggingVolume = Math.round(pct * 100);
      this.playback.changeVolume(this.draggingVolume);
    },
  },
  computed: {
    window() {
      return useWindowStore();
    },
    playback() {
      return usePlaybackStore();
    },
    queue() {
      return useQueueStore();
    },
    ui() {
      return useUiStore();
    },
    /** 播放模式（顺序 / 随机 / 单曲） */
    currentMode(): number {
      return this.queue.currentMode;
    },
    currentVolume(): number {
      return this.playback.currentVolume;
    },
    isMuted(): boolean {
      return this.playback.isMuted;
    },
    paused(): boolean {
      return this.playback.paused;
    },
    listType(): string {
      return this.ui.listType;
    },
    mode(): 'mv' | 'ov' {
      return this.queue.mode;
    },
    /** 音乐模式列出同曲版本，视频模式列出在播队列。 */
    videoListAction(): 'versions' | 'queue' {
      return this.mode === 'mv' ? 'versions' : 'queue';
    },
    /**
     * 有网络请求在飞（搜索 / 解析地址）时为 true
     *
     * 用于禁用**会再发请求的控件**，防请求风暴（某站 412 风控）。
     * ⚠️ 只禁「会发请求的」——播放 / 暂停 / 音量 / 进度这些本地功能不禁。
     */
    busy(): boolean {
      return this.ui.netBusy;
    },
    /**
     * 按工作区切换的文案
     *
     * 只剩「上一个视频 / 上一首」这一类**纯文案**了：两个列表按钮各自的图标和
     * 名字现在都是固定的（见模板顶部），不再需要在这里按模式分叉。
     *
     * 这里保留一个对象而不是两个 computed，是为了让模板只写 `modeUi.prevTitle`，
     * 不至于哪天又有人往 `<i :title="mode === 'ov' ? …">` 那样散回去。
     */
    modeUi(): { prevTitle: string; nextTitle: string } {
      const ov = this.mode === 'ov';
      return {
        prevTitle: ov ? '上一个视频' : '上一首',
        nextTitle: ov ? '下一个视频' : '下一首',
      };
    },

    abTitle(): string {
      if (!this.playback.abEnabled) return 'A/B 区间循环（仅单曲循环可用）';
      return `A/B 循环中 ${this.playback.formatTime(this.playback.abA)} → ${this.playback.formatTime(
        this.playback.abB,
      )}，点击关闭`;
    },
  },
});
</script>

<style>
#VideoControls {
  /* 配色/圆角/模糊全部走主题令牌，和歌单面板、弹窗保持同一套风格 */
  color: var(--glass-text);
  position: fixed;
  bottom: 5%;
  left: 50%;
  user-select: none;
  background: var(--glass-bg);
  backdrop-filter: blur(var(--glass-blur));
  -webkit-backdrop-filter: blur(var(--glass-blur));
  border: 1px solid var(--glass-border);
  border-radius: var(--glass-radius);
  padding: 20px;
  min-width: 10vw;
  max-width: 50vw;
  transform: translate(-50%, 0%);
  /* 未悬停时的不透明度由固定的 --ui-idle-opacity 决定（鼠标移上去变 1） */
  opacity: var(--ui-idle-opacity);
  transition: all 0.5s ease-in-out;
  font-size: 5vh;
  /* 白字 + 黑阴影（深色主题换成白阴影），压在亮/暗视频上都看得清 */
  text-shadow: var(--glass-shadow);
}
/* Tab 选中列表按钮时也能看清图标。鼠标关掉弹窗后仍可正常淡出。 */
#VideoControls:hover,
#VideoControls:has(button:focus-visible) {
  opacity: 1;
  box-shadow: var(--glass-shadow);
}
#controls {
  display: flex;
  align-items: center;
  justify-content: space-evenly;
}
.pause-info {
  display: block;
  margin: 0 auto 8px;
  padding: 4px 12px;
  border-radius: 16px;
  background: var(--panel-active);
  border: 1px solid var(--glass-border);
  color: inherit;
  text-shadow: inherit;
  cursor: pointer;
}
.list-control {
  display: inline-flex;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  text-shadow: inherit;
  cursor: pointer;
}
.list-control:hover, .list-control:focus-visible {
  color: var(--accent, currentColor);
}
#controls i {
  /*
   * 只缩字形，不动按钮高度。
   *
   * 这里必须显式 `height` + `inline-flex`：`sound` 那个图标在 `.audio-control`
   * （inline-block）里面，行内元素的 `height` 不生效、盒子高度会跟着字号一起缩，
   * 于是它的点击区域会比别的按钮小一圈。统一成 10vh 的 inline-flex 就不会了。
   */
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 7vh;
  height: 10vh;
  line-height: 1;
}
/*
 * 请求进行中被禁用的控件（切歌按钮 / 清晰度、音质下拉）
 *
 * 只做视觉弱化 + `cursor: not-allowed`，**点击已经在模板里拦住了**
 * （`@click="busy ? null : ..."`）—— 样式只是给用户一个「现在点了没用」的反馈，
 * 不承担拦截职责（免得有人以为改样式就能解禁）。
 */
#controls i.ctrl-disabled {
  opacity: 0.35;
  cursor: not-allowed;
  pointer-events: none;
}
.audio-control {
  position: relative;
  display: inline-block;
  cursor: pointer;
}
.audio-control .volume-slider {
  position: absolute;
  bottom: 100%;
  left: 50%;
  transform: translateX(-50%);
  width: 30px;
  height: 120px;
  background: rgba(var(--text-rgb), 0.8);
  border-radius: 4px;
  padding: 8px 5px;
  opacity: 0;
  visibility: hidden;
  transition:
    opacity 0.2s,
    visibility 0.2s;
  display: flex;
  flex-direction: column;
  align-items: center;
  margin-bottom: 8px;
}
.audio-control:hover .volume-slider {
  opacity: 1;
  visibility: visible;
}
.show {
  opacity: 1 !important;
  visibility: visible !important;
}
.volume-track {
  width: 4px;
  height: 100%;
  background: rgba(var(--text-rgb), 0.3);
  box-shadow: var(--glass-shadow);
  border-radius: 2px;
  position: relative;
  touch-action: none;
}
.volume-progress {
  position: absolute;
  bottom: 0;
  left: 0;
  width: 100%;
  height: 70%;
  background: rgb(var(--text-rgb));
  border-radius: 2px;
  transition: height 0.1s ease;
}
.volume-thumb {
  position: absolute;
  left: 50%;
  bottom: 70%;
  transform: translate(-50%, 50%);
  width: 12px;
  height: 12px;
  background: rgb(var(--text-rgb));
  border-radius: 50%;
  cursor: pointer;
  box-shadow: var(--glass-shadow);
  transition: bottom 0.1s ease;
}
.volume-number {
  font-size: 2vh;
}
/* #region A/B 开关（只在单曲循环下渲染） */
/*
 * 挂循环图标**身上**的小徽章，不占 flex 槽位
 *
 * 之前它是并排的第 8 个块：space-evenly 会把整排重新分配，于是它离循环按钮远、
 * 还占掉控制栏最后一点余量（窗口 1280 宽时 50vw 只有 640px）。
 * 改成 absolute 定位在图标右下角，一排还是 7 个块，其他按钮一个都不会被挤窄。
 */
.mode-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 10vh;
}
.ab-toggle {
  position: absolute;
  right: -1.9em;
  bottom: 1.15em;
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  gap: 0.1em;
  padding: 0.08em 0.24em 0.16em;
  font-family: inherit;
  /* 比图标小一大截：它是徽章，不是第 8 个播放键 */
  font-size: 1.9vh;
  line-height: 1.15;
  color: var(--glass-text);
  text-shadow: var(--glass-shadow);
  background: rgba(0, 0, 0, 0.3);
  border: 1px solid rgba(var(--text-rgb), 0.35);
  border-radius: 0.35em;
  cursor: pointer;
  opacity: 0.55;
  transition:
    opacity 0.18s,
    background 0.18s,
    border-color 0.18s;
}
.ab-toggle:hover {
  opacity: 0.9;
}
/*
 * 点亮：只加亮边框和底色，**不改文字颜色**
 *
 * 不能用「反白」（浅底深字）：`--text-rgb` 在深浅两套主题下指向的是不同的值，
 * 写死 `color: #111` 会在深色主题里变成深底深字。加亮同色系的边框最安全。
 */
.ab-toggle.on {
  opacity: 1;
  border-color: rgba(var(--text-rgb), 0.9);
  background: rgba(var(--text-rgb), 0.28);
}
/* #endregion */
</style>
