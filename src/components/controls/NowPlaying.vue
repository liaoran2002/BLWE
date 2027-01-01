<template>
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
        <div :class="['videoName-scroll', playback.paused ? 'paused' : '']">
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

          ⚠️ 切换清晰度**会重新解析播放地址**（发请求）—— 请求进行中禁用（`ui.qualityBusy`），
          而且改完还有 3 秒冷却（防连点）。禁用时 `title` 说明原因。
        -->
        <el-dropdown
          v-if="quality"
          trigger="click"
          placement="top"
          :disabled="ui.qualityBusy"
          @command="(id: number) => playback.switchQuality('video', id)"
        >
          <div class="np-quality" :title="ui.qualityBusy ? '正在加载中，请稍候……' : qualityTitle">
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
          :disabled="ui.qualityBusy"
          @command="(id: number) => playback.switchQuality('audio', id)"
        >
          <div class="np-quality" :title="ui.qualityBusy ? '正在加载中，请稍候……' : audioTitle">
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
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { normalizeImageUrl } from '../../utils/image';
import { sanitizeTitleHtml } from '../../utils/title';
import { usePlaybackStore } from '../../stores/playback';
import { useQueueStore } from '../../stores/queue';
import { useUiStore } from '../../stores/ui';

const playback = usePlaybackStore();
const queue = useQueueStore();
const ui = useUiStore();

const coverUrl = computed(() => normalizeImageUrl(playback.currentCover() || '') ?? '');
const coverFailed = ref(false);
watch(coverUrl, () => { coverFailed.value = false; });
const safeVideoName = computed(() => sanitizeTitleHtml(queue.videoName || queue.songDisplayName));
const subtitle = computed(() => queue.controlsSubtitle);

const quality = computed(() => playback.videoQuality);
const audioQuality = computed(() => playback.audioQuality);
const videoChoices = computed(() => playback.qualityOptions?.video ?? []);
const audioChoices = computed(() => playback.qualityOptions?.audio ?? []);
// 混流没有 DASH 轨道编号，按当前标签找到需要置灰的选项。
const currentQn = computed(() => playback.currentVideoQn ??
  videoChoices.value.find(o => o.label === quality.value)?.id ?? null);
const currentAudioId = computed(() => playback.currentAudioId ??
  audioChoices.value.find(o => o.label === audioQuality.value)?.id ?? null);
const qualityTitle = computed(() =>
  '视频清晰度：' + (playback.videoQualityDetail || quality.value) + (videoChoices.value.length > 1 ? '（点击切换）' : ''));
const audioTitle = computed(() =>
  '音质：' + (playback.audioQualityDetail || audioQuality.value) + (audioChoices.value.length > 1 ? '（点击切换）' : ''));
</script>

<style>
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
