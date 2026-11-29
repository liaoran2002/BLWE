<template>
  <!-- 壁纸模式 / 锁定时整条隐藏（class 而不是 v-if：v-if 拆掉再挂会丢拖动状态） -->
  <div id="VideoControls" :class="{ 'wm-hidden': window.wallpaperEnabled || window.locked }">
    <div class="now-playing">
      <!-- 封面：优先歌曲专辑图，退回视频缩略图 -->
      <div class="np-cover">
        <img
          v-if="coverUrl && !coverFailed"
          :src="coverUrl"
          alt=""
          referrerpolicy="no-referrer"
          @error="coverFailed = true"
        />
        <div v-else class="np-cover-fallback">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
            <path
              d="M6 12V4l7-1.5V10"
              stroke="currentColor"
              stroke-width="1.2"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
            <circle cx="4.5" cy="12" r="1.8" stroke="currentColor" stroke-width="1.2" />
            <circle cx="11.5" cy="10" r="1.8" stroke="currentColor" stroke-width="1.2" />
          </svg>
        </div>
      </div>
      <div class="np-text">
        <div class="videoName-container">
          <div :class="['videoName-scroll', paused ? 'paused' : '']">
            <!-- 用净化过的 HTML：标题是第三方数据，不能直接 v-html（见 utils/title.ts） -->
            <span v-html="safeVideoName"></span>
            <span v-html="safeVideoName"></span>
          </div>
        </div>
        <div v-if="subtitle || quality || audioQuality" class="np-sub">
          <div class="np-subtitle" :title="subtitle">{{ subtitle }}</div>
          <!--
            清晰度 / 音质角标：贴在这一行最右边，点开可以切换
            可选档位由 store 从 playurl 响应里取（不同视频、不同账号能选的档位不一样）

            ⚠️ 切换清晰度**会重新解析播放地址**（发请求）—— 请求进行中禁用（`qualityBusy`），
            而且改完还有 3 秒冷却（防连点）。禁用时 `title` 说明原因。
          -->
          <el-dropdown
            v-if="quality"
            trigger="click"
            placement="top"
            :disabled="qualityBusy"
            @command="(id: number) => playback.switchQuality('video', id)"
          >
            <div class="np-quality" :title="qualityBusy ? '正在加载中，请稍候……' : qualityTitle">
              {{ quality }}<span v-if="videoChoices.length > 1" class="np-caret">▾</span>
            </div>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item
                  v-for="opt in videoChoices"
                  :key="opt.id"
                  :command="opt.id"
                  :disabled="opt.id === currentQn"
                >
                  画质 · {{ opt.description }}
                </el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
          <el-dropdown
            v-if="audioQuality"
            trigger="click"
            placement="top"
            :disabled="qualityBusy"
            @command="(id: number) => playback.switchQuality('audio', id)"
          >
            <div class="np-quality" :title="qualityBusy ? '正在加载中，请稍候……' : audioTitle">
              {{ audioQuality }}<span v-if="audioChoices.length > 1" class="np-caret">▾</span>
            </div>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item
                  v-for="opt in audioChoices"
                  :key="opt.id"
                  :command="opt.id"
                  :disabled="opt.id === currentAudioId"
                >
                  音质 · {{ opt.description }}
                </el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
        </div>
      </div>
    </div>
    <!-- 进度条放在按钮**上方**（用户要求） -->
    <div class="progressContainer">
      <div class="time" id="currentTime">
        {{ formatTime(leftTime) }}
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
          <span class="ab-time" :class="'side-' + abATimeSide">{{ formatTime(playback.abA) }}</span>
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
          <span class="ab-time" :class="'side-' + abBTimeSide">{{ formatTime(playback.abB) }}</span>
        </div>
      </div>
      <div class="time" id="totalTime">{{ formatTime(rightTime) }}</div>
    </div>
    <div id="controls">
      <!--
        歌曲列表（MV 的播放队列）

        **OV 下不渲染** —— 那边没有「歌」这一层，整个合集就是视频列表本身；
        留一个「歌曲列表」按钮只会让人以为还能按歌看。
      -->
      <i
        v-if="mode !== 'ov'"
        :class="['iconfont', listType == 'songList' ? 'icon-cuowu' : 'icon-bofangduilie']"
        title="歌曲列表"
        @click="playback.videoControl('songList')"
        id="songList"
      ></i>
      <!--
        视频列表

        MV：当前这首歌的某站搜索结果（一条一个视频版本，可以换）
        OV：当前这一列的全部条目（合集 / 收藏夹）

        两个工作区里它都表示「一堆视频」，所以图标和文案**不随模式变**。
        以前 OV 是把这个图标借给「歌曲列表」那个按钮、再把文案改成「视频列表」，
        于是一个按钮身上挂三种 `mode === 'ov' ? …`，改一处漏一处。
      -->
      <i
        :class="[
          'iconfont',
          listType == 'videoList' ? 'icon-cuowu' : 'icon-bofangliebiao',
        ]"
        title="视频列表"
        @click="playback.videoControl('videoList')"
        id="videoList"
      ></i>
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
import type { QualityOptionPayload, QualityOptionsPayload } from '@common/types/ipc';
import { normalizeImageUrl } from '../utils/image';
import { sanitizeTitleHtml } from '../utils/title';
import { useWindowStore } from '../stores/window';
import { usePlaybackStore } from '../stores/playback';
import { useQueueStore } from '../stores/queue';
import { useUiStore } from '../stores/ui';

/**
 * A/B 拖动期间挂在 `document` 上的两个监听器
 *
 * ⚠️ 必须放**模块级**，不能塞进 `data()`：`data()` 返回的对象会被 Vue 变成
 * 响应式代理，存进去的函数读回来未必是同一个引用，
 * `removeEventListener` 用另一个引用就摘不掉 —— 表现是「松手之后把手黏着鼠标走」。
 */
let abMoveHandler: ((e: PointerEvent) => void) | null = null;
/** 拖把手时「画面跟随」的节流时间戳（60ms 一次，见 `followAbSeek`） */
let abSeekAt = 0;
let abUpHandler: (() => void) | null = null;

export default defineComponent({
  name: 'VideoControls',
  data() {
    return {
      isVideoDragging: false,
      isSoundDragging: false,
      draggingTime: 0,
      draggingVolume: 0,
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
      /**
       * 当前封面是否加载失败
       *
       * 必须用响应式状态而不是 `img.style.display = 'none'`：
       * 直接改内联样式后，切歌时 Vue 只会 patch `src`（模板里没有 style 绑定），
       * 那个 display:none 永远不会被清掉 —— 一次加载失败，封面就再也出不来了。
       */
      coverFailed: false,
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
    this.endAbDrag();
  },
  methods: {
    formatTime(s: number): string {
      s = Math.floor(s || 0);
      const h = Math.floor(s / 3600);
      const m = Math.floor((s % 3600) / 60);
      const sec = s % 60;
      const p = (n: number): string => (n < 10 ? '0' + n : String(n));
      return h > 0 ? `${p(h)}:${p(m)}:${p(sec)}` : `${p(m)}:${p(sec)}`;
    },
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
    onProgressDown(e: PointerEvent) {
      this.isVideoDragging = true;
      this.activeEl = e.currentTarget as HTMLElement;
      this.activeEl.setPointerCapture(e.pointerId);
      this.calcProgress(e);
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
      if (this.isVideoDragging) this.calcProgress(e);
      else if (this.isSoundDragging) this.calcVolume(e);
    },
    onPointerUp(e: PointerEvent) {
      this.endDrag(e);
    },
    /**
     * 拖拽收尾：`pointerup` / `pointercancel` / `lostpointercapture` 都走这里
     *
     * 只挂 `pointerup` 是不够的：指针被系统取消（触控被打断、拖动中锁屏 / Alt+Tab、
     * 窗口失焦）时不会再有 `pointerup`，`isVideoDragging` / `isSoundDragging` 会永久为真 ——
     * 进度显示被冻在 `draggingTime`、真实播放进度再也不更新，音量条也被钉在展开态。
     */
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
      if (this.isSoundDragging) {
        this.isSoundDragging = false;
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
    calcVolume(e: PointerEvent) {
      const el = this.activeEl || document.getElementById('volume-track');
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const y = rect.bottom - e.clientY;
      const pct = Math.min(Math.max(0, y / rect.height), 1);
      this.draggingVolume = Math.round(pct * 100);
      this.playback.changeVolume(this.draggingVolume);
    },

    /* ===== A/B 区间把手 ===== */

    /**
     * 挂上拖动期间的 document 监听（把手拖动与整段平移共用）
     *
     * 用 `pointermove` / `pointerup` 自己配对，**不要换成 mousemove**：
     * 轨道的 `pointerdown` 上带了 `preventDefault()`，Chromium 因此不派发兼容的
     * `mousedown`，而 `mouseup` 属于同一套序列 —— 换成鼠标事件会「移动有、松手没有」，
     * 把手松手后一直黏着鼠标。
     *
     * 监听器存在**模块级变量**里，不能进 `data()`：那层响应式包装会让读回来的函数
     * 引用对不上，`removeEventListener` 摘不掉。
     */
    bindAbListeners() {
      const move = (ev: PointerEvent) => this.moveAbTo(ev.clientX);
      const up = () => this.endAbDrag();
      abMoveHandler = move;
      abUpHandler = up;
      document.addEventListener('pointermove', move, true);
      document.addEventListener('pointerup', up, true);
      document.addEventListener('pointercancel', up, true);
      /** 拖到窗口外松手时 `mouseup` 收不到，失焦这一下同样收尾 */
      window.addEventListener('blur', up);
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
      abSeekAt = 0;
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
      if (now - abSeekAt < 60) return;
      abSeekAt = now;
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
      if (abMoveHandler) {
        document.removeEventListener('pointermove', abMoveHandler, true);
        abMoveHandler = null;
      }
      if (abUpHandler) {
        document.removeEventListener('pointerup', abUpHandler, true);
        document.removeEventListener('pointercancel', abUpHandler, true);
        window.removeEventListener('blur', abUpHandler);
        abUpHandler = null;
      }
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
    /**
     * 这些 store（播放状态按域拆成了多个）
     *
     * 控制栏显示的一切（标题 / 封面 / 清晰度 / 进度 / 音量）都是播放状态，
     * 以前由 App.vue 逐个 props 传进来、操作再 emit 回去 —— 那层搬运没有信息量。
     * 现在直接读写 store：下面这些同名 computed 就是原来那些 props 的同义替换，
     * 模板一行都不用改。
     *
     * 播放相关的状态按业务域拆成了多个 store（原来全在一个 player store 里）：
     * 下面每个 computed 取一个（Pinia 返回同一个单例，调用没有开销），
     * 模板里就用 `playback.xxx` / `queue.xxx` / `ui.xxx` 直接读。
     */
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
    /** 标题：视频标题优先，没有就用「歌名 - 歌手」 */
    videoName(): string {
      return this.queue.videoName || this.queue.songDisplayName;
    },
    /** 当前封面（歌曲专辑图或视频缩略图） */
    cover(): string {
      return this.playback.currentCover() || '';
    },
    /** 副标题：歌手 · 专辑 / UP 主 · 列表名 */
    subtitle(): string {
      return this.queue.controlsSubtitle;
    },
    /** 正在播的视频清晰度标签（例如 1080P），为空则不显示 */
    quality(): string {
      return this.playback.videoQuality;
    },
    /** 清晰度 + 分辨率，用于悬浮提示 */
    qualityDetail(): string {
      return this.playback.videoQualityDetail;
    },
    /** 正在播的音频流音质（例如 192K） */
    audioQuality(): string {
      return this.playback.audioQuality;
    },
    audioQualityDetail(): string {
      return this.playback.audioQualityDetail;
    },
    /** 这个视频当前可选的清晰度 / 音质 */
    qualityOptions(): QualityOptionsPayload | null {
      return this.playback.qualityOptions;
    },
    /** 当前实际在播的清晰度代码（qn）；durl 时为空 */
    videoQn(): number | null {
      return this.playback.currentVideoQn;
    },
    /** 当前实际在播的音频流 id；durl 时为空 */
    audioId(): number | null {
      return this.playback.currentAudioId;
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
    currentTime(): number {
      return this.playback.currentTime;
    },
    duration(): number {
      return this.playback.duration;
    },
    paused(): boolean {
      return this.playback.paused;
    },
    listType(): string {
      return this.ui.listType;
    },
    /**
     * 当前工作区：`ov` / `mv`
     *
     * 只影响**文案与图标取舍**，不影响播放。所有派生项都收在 `modeUi` 里：
     * **模板不要再直接判 `mode === 'ov'`**，要加一项就加在那里。
     */
    mode(): string {
      return this.queue.mode;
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
     * 清晰度 / 音质下拉是否该禁用
     *
     * 比 `busy` 多一个来源：刚改过清晰度/音质的 3 秒冷却。
     * 不用 `busy` 是因为切歌按钮没必要因为「刚改过清晰度」被禁 3 秒。
     */
    qualityBusy(): boolean {
      return this.ui.qualityBusy;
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
    /**
     * 跑马灯标题（净化过的 HTML）
     *
     * 保留某站搜索结果的 `<em>` 关键词高亮，其余标签一律转义 —— 标题是第三方数据，
     * 直接 `v-html="videoName"` 是可以注入的（`<img src=x onerror=…>`）。
     */
    safeVideoName(): string {
      return sanitizeTitleHtml(this.videoName);
    },
    /** 封面地址（规整成绝对 https，避免协议相对 URL 在 file:// 下坏掉） */
    coverUrl(): string {
      return normalizeImageUrl(this.cover) ?? '';
    },
    /** 可选清晰度列表 */
    videoChoices(): QualityOptionPayload[] {
      return this.qualityOptions?.video ?? [];
    },
    /** 可选音质列表 */
    audioChoices(): QualityOptionPayload[] {
      return this.qualityOptions?.audio ?? [];
    },
    /**
     * 当前在播的清晰度代码
     *
     * 优先用主进程给的 `videoQn`；durl 兜底时没有 dash 信息，
     * 就按展示名反查（菜单里用来把当前项置灰）。
     */
    currentQn(): number | null {
      if (typeof this.videoQn === 'number') return this.videoQn;
      return this.videoChoices.find((o) => o.label === this.quality)?.id ?? null;
    },
    /** 当前在播的音频流 id（同 currentQn，durl 时回退按标签反查） */
    currentAudioId(): number | null {
      if (typeof this.audioId === 'number') return this.audioId;
      return this.audioChoices.find((o) => o.label === this.audioQuality)?.id ?? null;
    },
    qualityTitle(): string {
      const base = `视频清晰度：${this.qualityDetail || this.quality}`;
      return this.videoChoices.length > 1 ? `${base}（点击切换）` : base;
    },
    audioTitle(): string {
      const base = `音质：${this.audioQualityDetail || this.audioQuality}`;
      return this.audioChoices.length > 1 ? `${base}（点击切换）` : base;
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

    abTitle(): string {
      if (!this.playback.abEnabled) return 'A/B 区间循环（仅单曲循环可用）';
      return `A/B 循环中 ${this.formatTime(this.playback.abA)} → ${this.formatTime(
        this.playback.abB,
      )}，点击关闭`;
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
  watch: {
    /** 换封面就把失败标记清掉，给新地址一次机会 */
    coverUrl(): void {
      this.coverFailed = false;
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
#VideoControls:hover {
  opacity: 1;
  box-shadow: var(--glass-shadow);
}
.videoName-container {
  overflow: hidden;
  white-space: nowrap;
  position: relative;
  width: 100%;
}
.videoName-scroll {
  display: inline-flex;
  gap: 5em;
  text-shadow: var(--glass-shadow);
  animation: scroll-left 10s linear infinite;
}
.videoName-scroll.paused {
  animation-play-state: paused;
}
.videoName-container:hover .videoName-scroll {
  animation-play-state: paused;
}
.videoName-scroll span {
  white-space: nowrap;
}
@keyframes scroll-left {
  0% {
    transform: translateX(0);
  }
  100% {
    transform: translateX(calc(-50% - 1.5em));
  }
}
#controls {
  display: flex;
  align-items: center;
  justify-content: space-evenly;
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

/* #region 当前播放（封面 + 标题 + 副标题） */
.now-playing {
  display: flex;
  align-items: center;
  gap: 0.28em;
  /* 关键：给 flex 行明确上限 + min-width:0，
     否则里面的封面会被标题行拉伸（实测曾被撑到 800x65，整条控件栏高达 349px） */
  width: 100%;
  max-width: 100%;
  min-width: 0;
}
.np-cover {
  flex: 0 0 auto;
  /* 只管高度，宽度按原图比例自适应；左右留白、图片居中 */
  height: 1.3em;
  min-height: 34px;
  max-height: 58px;
  min-width: 1.3em;
  padding: 0 0.12em;
  border-radius: 0.16em;
  overflow: hidden;
  background: rgba(0, 0, 0, 0.3);
  border: 1px solid var(--glass-border);
  display: flex;
  align-items: center;
  justify-content: center;
}
.np-cover img {
  height: 100%;
  width: auto;
  max-width: 4em;
  object-fit: contain;
  display: block;
}
.np-cover-fallback {
  color: var(--glass-text-dim);
  display: flex;
  align-items: center;
  justify-content: center;
}
.np-text {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
}
.np-sub {
  display: flex;
  align-items: center;
  gap: 0.4em;
  min-width: 0;
  margin-top: 0.04em;
  font-size: 0.4em;
  line-height: 1.3;
}
/* el-dropdown 的包裹元素默认 inline-block，这里让它不参与收缩 */
.np-sub :deep(.el-dropdown) {
  flex: 0 0 auto;
}
.np-subtitle {
  flex: 1 1 auto;
  min-width: 0;
  /* 副标题（歌曲名 - 歌手 · 专辑）也要跟「字体颜色」设置走 */
  color: var(--glass-text-dim);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-shadow: var(--glass-shadow);
}
/* 清晰度 / 音质小标签：不参与收缩，永远贴在最右边；点开是切换菜单 */
.np-quality {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 0.18em;
  font-size: 0.92em;
  line-height: 1;
  padding: 0.24em 0.5em;
  border-radius: 0.35em;
  color: var(--glass-text);
  letter-spacing: 0.02em;
  white-space: nowrap;
  cursor: pointer;
  background: rgba(var(--text-rgb), 0.22);
  border: 1px solid rgba(var(--text-rgb), 0.4);
  text-shadow: var(--glass-shadow);
}
.np-quality:hover {
  background: rgba(var(--text-rgb), 0.34);
}
.np-caret {
  font-size: 0.8em;
  opacity: 0.8;
  transform: translateY(-0.05em);
}
/* #endregion */
</style>
