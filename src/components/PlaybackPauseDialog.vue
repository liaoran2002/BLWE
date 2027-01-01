<template>
  <el-dialog
    v-if="issue && !player.windowStore.wallpaperEnabled"
    v-model="issue.open"
    class="pause-dialog"
    modal-class="pause-overlay"
    :show-close="false"
    width="min(92vw, 460px)"
    align-center
    append-to-body
    aria-label="播放已暂停"
  >
    <template #header>
      <div class="pause-header">
        <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" fill="currentColor">
          <rect x="3" y="2" width="4" height="14" rx="1.5" />
          <rect x="11" y="2" width="4" height="14" rx="1.5" />
        </svg>
        播放已暂停
      </div>
    </template>
    <section role="alert" class="pause-body">
      <h2>{{ pauseReasons[issue.reason][0] }}</h2>
      <p>{{ issue.detail || pauseReasons[issue.reason][1] }}</p>
      <div v-if="title" class="pause-track" :title="title">
        <span>{{ title }}</span>
        <time>· {{ player.formatTime(issue.at) }}</time>
      </div>
    </section>
    <div class="pause-actions">
      <el-button @click="issue.open = false">保持暂停</el-button>
      <el-button
        v-if="player.queueStore.songs.length > 1 && !canContinue(issue.reason)"
        :disabled="player.uiStore.netBusy"
        @click="player.next()"
      >{{ player.queueStore.mode === 'mv' ? '下一首' : '下一条' }}</el-button>
      <el-button v-if="issue.reason === 'AUTH_FAILED'" type="primary" @click="player.sessionStore.startLogin()">
        重新登录
      </el-button>
      <el-button v-else-if="issue.reason === 'LOCAL_MISSING'" type="primary" @click="player.repairLocalFile()">
        处理文件
      </el-button>
      <el-button v-else type="primary" :disabled="!canContinue(issue.reason) && player.uiStore.netBusy" @click="player.retryPlayback()">
        {{ canContinue(issue.reason) ? '继续播放' : '重试' }}
      </el-button>
    </div>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { usePlaybackStore } from '../stores/playback'
import { pauseReasons, canContinue } from '../utils/playbackIssue'
import { titleOf } from '../types/playItem'
import { stripTags } from '../utils/title'

const player = usePlaybackStore()
const issue = computed(() => player.interruption)
const title = computed(() => stripTags(titleOf(player.queueStore.currentItem)))
</script>

<style scoped>
.pause-header, .pause-actions {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 9px;
}
.pause-header { font-size: calc(14px * var(--fs)); font-weight: 600; }
:global(.pause-dialog .el-dialog__header) { padding-right: 0; }
.pause-body { text-align: center; padding: 0 10px; }
.pause-body h2 { font-size: calc(20px * var(--fs)); line-height: 1.4; margin: 0 0 8px; }
.pause-body p { font-size: calc(14px * var(--fs)); line-height: 1.6; margin: 0; }
.pause-track {
  display: flex;
  justify-content: center;
  gap: 6px;
  margin-top: 12px;
  color: var(--panel-text-dim);
  white-space: nowrap;
}
.pause-track time { flex: none; }
.pause-track span {
  overflow: hidden;
  text-overflow: ellipsis;
}
.pause-actions { flex-wrap: wrap; margin: 22px 0 4px; }
.pause-actions .el-button { margin: 0; }
@media (max-height: 450px) {
  :global(.pause-overlay .el-overlay-dialog::after) { content: none; }
  :global(.pause-dialog.el-dialog) { max-height: 94vh; overflow-y: auto; padding: 12px; }
  :global(.pause-dialog .el-dialog__header) { padding: 0 0 8px; }
  .pause-body h2 { font-size: min(24px, calc(20px * var(--fs))); }
  .pause-actions { margin-top: 12px; }
}
</style>
