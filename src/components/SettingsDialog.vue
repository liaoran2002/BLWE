<template>
  <el-dialog
    v-model="visible"
    title="设置"
    width="900px"
    :show-close="false"
    align-center
  >
    <div class="st-body">
      <!--
        左侧目录 + 右侧一页到底
        ============================
        ⚠️ 左栏**不是 Tab（不是切换页面）**，是**目录**：
        右边始终是完整的一页（所有设置都在），点左栏只是**滚到对应位置**。

        为什么不做成 Tab 切换：
          - 切换会让人「找不到刚看过的那一项」——设置项之间经常要对照着调
            （比如「时长容差」和「降级阈值」），换页就把上下文切断了；
          - 用户的原话是「不要点一下就像换了个页面一样」。

        左栏的高亮跟着**滚动位置**走（scroll spy），而不是只记"最后点了谁"——
        否则用户自己滚到「搜索」时，左栏还停在「播放」，看着像坏了。
      -->
      <div class="st-nav">
        <div
          v-for="tab in TABS"
          :key="tab.key"
          class="st-nav-item"
          :class="{ 'is-active': activeTab === tab.key }"
          @click="scrollToSection(tab.key)"
        >
          {{ tab.label }}
        </div>
      </div>

      <div ref="content" class="st-content" @scroll="onContentScroll">
      <!-- 播放 -->
      <div :data-section="'player'" class="st-group">
        <div class="st-group-title">播放</div>
        <div class="st-row">
          <div class="st-name">最高视频清晰度</div>
          <el-select
            :model-value="setting['player.videoQuality']"
            size="small"
            style="width: 170px"
            @update:model-value="(v: number) => set('player.videoQuality', v)"
          >
            <el-option
              v-for="opt in VIDEO_QUALITY_OPTIONS"
              :key="opt.id"
              :label="opt.description"
              :value="opt.id"
            />
          </el-select>
        </div>
        <div class="st-row">
          <div class="st-name">最高音质</div>
          <el-select
            :model-value="setting['player.audioQuality']"
            size="small"
            style="width: 170px"
            @update:model-value="(v: number) => set('player.audioQuality', v)"
          >
            <el-option
              v-for="opt in AUDIO_QUALITY_OPTIONS"
              :key="opt.id"
              :label="opt.description"
              :value="opt.id"
            />
          </el-select>
        </div>
        <div class="st-row">
          <div class="st-name">记住播放进度</div>
          <el-switch
            :model-value="setting['player.resumeOnStart']"
            @update:model-value="(v: string | number | boolean) => setBool('player.resumeOnStart', v)"
          />
        </div>
        <div class="st-row">
          <div class="st-name">声音输出设备变化时暂停</div>
          <el-switch
            :model-value="setting['player.pauseOnDeviceChange']"
            @update:model-value="
              (v: string | number | boolean) => setBool('player.pauseOnDeviceChange', v)
            "
          />
        </div>
        <div class="st-row">
          <div class="st-name">全屏自动锁定</div>
          <el-switch
            :model-value="setting['player.lockOnFullscreen']"
            @update:model-value="
              (v: string | number | boolean) => setBool('player.lockOnFullscreen', v)
            "
          />
        </div>
        <!--
          卡顿自动降低清晰度

          ⚠️ 这个开关**只管「降清晰度」这一步**：
          卡顿时的「换备用源」和「降 durl」是无条件自动做的（那两步不损失清晰度体验）。
          关掉时不是什么都不做，而是「不自动降」+ 提示用户自己降。
        -->
        <div class="st-row">
          <div class="st-name">
            卡顿自动降低清晰度
          </div>
          <el-switch
            :model-value="setting['player.autoDowngradeOnStall']"
            @update:model-value="
              (v: string | number | boolean) => setBool('player.autoDowngradeOnStall', v)
            "
          />
        </div>
      </div>

      <AppearanceSettings />

      <!-- 通用 -->
      <div :data-section="'common'" class="st-group">
        <div class="st-group-title">通用</div>
        <div class="st-row">
          <div class="st-name">启动时进入桌面壁纸模式</div>
          <el-switch
            :model-value="setting['common.wallpaperMode']"
            @update:model-value="(v: string | number | boolean) => setBool('common.wallpaperMode', v)"
          />
        </div>
        <div class="st-row">
          <div class="st-name">
            壁纸被全屏遮挡或锁屏时暂停画面
            <span class="st-desc">包括全屏游戏。声音和定时器继续运行。</span>
          </div>
          <el-switch
            :model-value="setting['common.wallpaperPowerSave']"
            @update:model-value="(v: string | number | boolean) => setBool('common.wallpaperPowerSave', v)"
          />
        </div>
        <div class="st-row">
          <div class="st-name">
            使用电池时仅播放壁纸声音
            <span class="st-desc">桌面可见时也会暂停画面，接通电源后恢复。</span>
          </div>
          <el-switch
            :model-value="setting['common.wallpaperBatteryAudio']"
            @update:model-value="(v: string | number | boolean) => setBool('common.wallpaperBatteryAudio', v)"
          />
        </div>
        <!--
          开机自动启动

          写进系统启动项（Windows 注册表 Run 键），下次开机自动拉起。
          ⚠️ 便携版会注册**当前 exe 的完整路径** —— 之后挪动文件夹的话，
          启动项里还是旧路径，会静默失效（每次启动应用会重写一遍来纠正）。
        -->
        <div class="st-row">
          <div class="st-name">
            开机自动启动
            <span class="st-desc">移动程序位置后需要重新开一次</span>
          </div>
          <el-switch
            :model-value="setting['common.autoLaunch']"
            @update:model-value="(v: string | number | boolean) => setBool('common.autoLaunch', v)"
          />
        </div>
        <div class="st-row">
          <div class="st-name">关闭窗口时最小化到托盘</div>
          <el-switch
            :model-value="setting['common.closeToTray']"
            @update:model-value="(v: string | number | boolean) => setBool('common.closeToTray', v)"
          />
        </div>
        <div class="st-row">
          <div class="st-name">任务栏显示播放进度</div>
          <el-switch
            :model-value="setting['common.taskbarProgress']"
            @update:model-value="
              (v: string | number | boolean) => setBool('common.taskbarProgress', v)
            "
          />
        </div>
        <div class="st-row">
          <div class="st-name">搜索结果过期时间</div>
          <div class="st-actions">
            <!--
              单位是「天」，存的是毫秒，所以读写都要换算（见 expireDays / setExpireDays）。
              `el-input-number` 自带左右加减按钮，正好用来一档一档地点。

              「0 = 永久」用**旁边的说明文字**表达，没有用 formatter/parser：
              那对钩子会把输入框里的文本和 v-model 的数字来回转换，
              用户手输（尤其是清空、只留一个「0」）时的行为不容易验证，
              而这里要表达的只是「0 是什么意思」，一句话就够清楚了。
            -->
            <el-input-number
              :model-value="expireDays"
              size="small"
              style="width: 130px"
			  :max="CACHE_EXPIRE_DAYS_MAX"
              :min="CACHE_EXPIRE_DAYS_MIN"
              :step="CACHE_EXPIRE_DAYS_STEP"
              @update:model-value="(v: number | undefined) => setExpireDays(v)"
            />
            <span class="st-desc">{{ expireHint }}</span>
          </div>
        </div>
        <div class="st-row">
          <div class="st-name">播放地址缓存</div>
          <div class="st-actions">
            <span class="st-desc">{{ cacheText }}</span>
            <el-button size="small" :loading="cacheBusy" @click="pruneCache">清理过期</el-button>
            <el-button size="small" plain :disabled="cacheBusy" @click="clearCache">清空地址</el-button>
          </div>
        </div>
        <div class="st-row">
          <div class="st-name">恢复默认设置</div>
          <el-popconfirm
            title="确定恢复所有设置为默认值吗？"
            confirm-button-text="恢复"
            cancel-button-text="取消"
            width="230"
            @confirm="resetAll"
          >
            <template #reference>
              <el-button size="small" type="danger" plain>恢复默认</el-button>
            </template>
          </el-popconfirm>
        </div>
      </div>

      <SearchSettings />
      <!-- 数据 -->
      <div :data-section="'data'" class="st-group">
        <div class="st-group-title">数据</div>
        <!--
          配置文件位置

          ⚠️ 这不是 `setting.json` 里的一项：这条设置要回答「setting.json 在哪个目录」，
          存进 setting.json 就成了自指。它落在 `%APPDATA%/BLWE/data-dir.json`，
          由主进程在 `setupUserDataPath()` 里读（见 `main/portable.ts`）。

          改完必须重启才生效 —— 运行中换 userData 等于把开着的 SQLite 和已读进内存的
          配置一起搬家，那是另一件事。
        -->
        <div class="st-row st-row--stack">
          <div class="st-name">配置文件位置</div>
          <el-radio-group
            :model-value="dataDir?.mode ?? 'appdata'"
            :disabled="dataDirBusy"
            @update:model-value="(v) => onDataDirMode(v as DataDirMode)"
          >
            <el-radio value="appdata">APPDATA</el-radio>
            <el-radio value="portable">便携版</el-radio>
            <el-radio value="custom">自定义</el-radio>
          </el-radio-group>
          <div class="st-desc st-path">
            当前：{{ dataDir?.currentPath || '读取中…' }}
            <el-button
              v-if="dataDir?.mode === 'custom'"
              link
              type="primary"
              size="small"
              @click="pickCustomDir"
            >
              重新选择
            </el-button>
          </div>
          <div class="st-desc">
            改完需要重启生效；新位置是一份独立的数据，不会自动搬运已有的歌单和收藏。
          </div>
        </div>
      </div>
      </div>
    </div>

  </el-dialog>
</template>

<script lang="ts">
import { defineComponent } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import {
  AUDIO_QUALITY_OPTIONS,
  CACHE_EXPIRE_DAYS_MAX,
  CACHE_EXPIRE_DAYS_MIN,
  CACHE_EXPIRE_DAYS_STEP,
  MS_PER_DAY,
  VIDEO_QUALITY_OPTIONS,
} from '@common/constants';
import type { DataDirInfo, DataDirMode } from '@common/types/dataDir';
import api from '../api/electron';
import { useSettingFields } from './settings/useSettingFields';
import AppearanceSettings from './settings/AppearanceSettings.vue';
import SearchSettings from './settings/SearchSettings.vue';
import { usePlaybackStore } from '../stores/playback';
import { useUiStore } from '../stores/ui';

/** 字节 -> 可读体积 */
const formatBytes = (bytes: number): string => {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
};

/**
 * 左侧目录的分区
 *
 * ⚠️ 这些**不是 Tab**（不是切换页面），而是**锚点**：
 * 右边始终是完整的一页，点它只是滚到对应位置。
 * `key` 同时用作 `data-section` 的值，两边靠它对应。
 */
const TABS = [
  { key: 'player', label: '播放' },
  { key: 'ui', label: '界面' },
  { key: 'common', label: '通用' },
  { key: 'search', label: '搜索' },
  { key: 'data', label: '数据' },
] as const;

type TabKey = (typeof TABS)[number]['key']

export default defineComponent({
  name: 'SettingsDialog',
  components: { AppearanceSettings, SearchSettings },
  setup: useSettingFields,
  data() {
    return {
      /** 缓存占用统计 */
      cacheStats: { count: 0, bytes: 0 },
      cacheBusy: false,
      /** 完整档位表（设置页给的是「自动播放的上限」，所以铺全表而不是当前视频的可用档位） */
      VIDEO_QUALITY_OPTIONS,
      AUDIO_QUALITY_OPTIONS,
      /** 搜索结果过期时间：界面按「天」，范围与步进都从常量来 */
      CACHE_EXPIRE_DAYS_MIN,
      CACHE_EXPIRE_DAYS_MAX,
      CACHE_EXPIRE_DAYS_STEP,
      /** 左侧目录常量（模板里 v-for 用） */
      TABS,
      /**
       * 当前高亮的分区
       *
       * ⚠️ 它跟着**滚动位置**走（见 `onContentScroll`），不是"最后点了谁" ——
       * 否则用户自己滚到「搜索」时左栏还停在「播放」，看着像坏了。
       */
      activeTab: 'player' as TabKey,
      /**
       * 点击目录后正在「程序化滚动」的标记
       *
       * 平滑滚动期间会连续触发 `scroll` 事件，若不加标记，
       * scroll spy 会一路把高亮改成途经的分区（点「搜索」会看到高亮
       * 从播放→界面→通用→搜索 扫过去，很乱）。滚动结束后自动清掉。
       */
      scrollingTo: false as boolean,
      /** 「等滚动停下」的 rAF 句柄（见 watchScrollSettle） */
      _settleRaf: 0 as number,
      /** 「配置文件位置」：当前目录 / 三种来源的路径（主进程给的，界面不自己拼） */
      dataDir: null as DataDirInfo | null,
      /** 正在改这一项（解析路径 + 写指针 + 可能弹重启确认），期间禁掉 radio */
      dataDirBusy: false,
    };
  },
  computed: {
    /**
     * 这些 store（播放状态按域拆成了多个）
     *
     * 设置弹窗只有一个开关，没有业务输入 —— 直接读写 store，
     * 父组件那边连 v-model 都不用写。
     *
     * 播放相关的状态按业务域拆成了多个 store（原来全在一个 player store 里）：
     * 下面每个 computed 取一个（Pinia 返回同一个单例，调用没有开销），
     * 模板里就用 `playback.xxx` / `queue.xxx` / `ui.xxx` 直接读。
     */
    playback() {
      return usePlaybackStore();
    },
    ui() {
      return useUiStore();
    },
    visible: {
      get(): boolean {
        return this.ui.settingsVisible;
      },
      set(v: boolean) {
        this.ui.settingsVisible = v;
      },
    },
    cacheText(): string {
      const { count, bytes } = this.cacheStats;
      return `${count} 个视频 / ${formatBytes(bytes)}`;
    },
    /**
     * 搜索结果过期时间：界面上的「天」
     *
     * 存储是毫秒（`cache.searchResultExpireMs`），界面按天 —— 用户不会想输 259200000。
     * 换算在这里做一次，别的地方一律用毫秒。
     */
    expireDays(): number {
      return Math.round(this.setting['cache.searchResultExpireMs'] / MS_PER_DAY);
    },
    /**
     * 过期时间那一行的说明文字
     *
     * **0 必须被说出来**：它是有意义的选项（永久不清理播放直链），
     * 而不是「填了个很小的数」。光看一个「0」用户没法知道这是「马上过期」还是「不过期」，
     * 而这两种理解的后果完全相反。
     */
    expireHint(): string {
      return this.expireDays === 0 ? '永久（不清理播放地址）' : '天后重新解析播放地址';
    },
  },
  watch: {
    /**
     * 每次打开时刷新一次占用、重读「配置文件位置」
     *
     * ⚠️ 这里 watch 的是 `visible`（computed，背后是 `ui.settingsVisible`），
     * **不是 `modelValue`**：这个弹窗的开关早就改成走 store 了，
     * 组件根本没有 `modelValue` 这个 prop。以前这里写的是 `modelValue`，
     * 于是整段回调从来没触发过 —— 表现为「配置文件位置一直显示读取中、radio 点了没反应」，
     * 以及关弹窗时 rAF 循环没被收掉。
     */
    visible(visible: boolean) {
      if (visible) {
        void this.refreshCacheStats();
        void this.loadDataDir();
        return;
      }
      /**
       * 关弹窗时把「滚动停止检测」停掉
       *
       * ⚠️ 这个组件是**常驻挂载**的，所以关弹窗不会触发 `beforeUnmount` ——
       * 清理必须写在这里。
       *
       * `watchScrollSettle` 是个自我调度的 rAF 循环。用户点着左栏目录、
       * 滚动还没停就关掉弹窗时，循环里读的是已经隐藏的容器，
       * 虽然会自己跑到「连续 3 帧没变」而退出（不会真的泄漏），
       * 但 `scrollingTo` 会停在 `true` —— 下次打开时 scroll spy 被它挡住不工作。
       */
      if (this._settleRaf) window.cancelAnimationFrame(this._settleRaf);
      this._settleRaf = 0;
      this.scrollingTo = false;
    },
  },
  mounted() {
    /** 正常不会「挂载时就已经打开」，但组件一旦被别处提前渲染，这里也该跟上 */
    if (this.visible) {
      void this.refreshCacheStats();
      void this.loadDataDir();
    }
  },
  beforeUnmount() {
    /** 组件真被销毁时（App 卸载）也兜一次，别留着 rAF */
    if (this._settleRaf) window.cancelAnimationFrame(this._settleRaf);
    this._settleRaf = 0;
  },
  methods: {
    // #region 配置文件位置
    /**
     * 读「配置文件位置」的现状
     *
     * 每次打开设置都重读一次：这一项不归 `setting.json` 管，主进程才是权威
     * （用户可能上次改完没重启，也可能手动动过指针文件）。就一次 IPC。
     */
    async loadDataDir(): Promise<void> {
      try {
        this.dataDir = await api.getDataDir();
      } catch (err) {
        console.warn('[setting] 读取配置文件位置失败', err);
      }
    },

    /**
     * 换「配置文件位置」
     *
     * 选「自定义」时**先弹文件夹选择框**：点这个 radio 的意图就是挑目录，
     * 用户取消就什么都不做（radio 保持原样 —— 不能出现「选了自定义却没路径」的状态）。
     *
     * 写完只落指针文件，**不立刻生效**：`setupUserDataPath()` 只在启动时跑一次，
     * 所以这里固定提示重启。
     */
    async onDataDirMode(mode: DataDirMode): Promise<void> {
      if (this.dataDirBusy) return;
      /**
       * 还没读到现状就先补读一次
       *
       * 万一 `getDataDir` 那次失败（或弹窗刚打开、读盘还没回来），
       * 直接 return 会让这一项**永久点不动** —— 用户只能重启程序，
       * 而他并不知道要重启。这里多花一次 IPC，把状态救回来。
       */
      if (!this.dataDir) await this.loadDataDir();
      if (!this.dataDir) {
        ElMessage.error('读取配置文件位置失败，请重开设置或重启程序');
        return;
      }
      /** 已经在这个模式上（自定义除外，那一次点击本来就该重新挑目录） */
      if (this.dataDir.mode === mode && mode !== 'custom') return;
      await this.applyDataDir(mode);
    },

    /** 「重新选择」：已经是自定义时换一个文件夹 */
    async pickCustomDir(): Promise<void> {
      if (this.dataDirBusy) return;
      await this.applyDataDir('custom');
    },

    /** 真正落盘：可能要弹选择框、可能弹重启确认 */
    async applyDataDir(mode: DataDirMode): Promise<void> {
      if (!this.dataDir) return;
      let customPath = this.dataDir.customPath;
      if (mode === 'custom') {
        const picked = await api.pickDataDir();
        if (!picked) return;
        customPath = picked;
      }

      this.dataDirBusy = true;
      try {
        const result = await api.setDataDir({ mode, customPath });
        if (!result.ok) {
          ElMessage.error(result.error || '设置失败');
          return;
        }
        await this.loadDataDir();
        /**
         * 提示里要给**将来生效**的目录，不是「现在在用的」
         *
         * `dataDir.currentPath` 问的是主进程「本次运行读写的目录」，
         * 刚保存完它还没变（`setupUserDataPath()` 只在启动时跑一次），
         * 直接拿它显示会写成旧路径 —— 用户以为改到了别的地方。
         * 所以按模式自己选对应的那个路径。
         */
        const target =
          mode === 'custom'
            ? customPath
            : mode === 'portable'
              ? (this.dataDir?.portablePath ?? '')
              : (this.dataDir?.appdataPath ?? '');
        try {
          await ElMessageBox.confirm(
            `配置文件位置已改为：\n${target}\n\n` +
              `重启后生效；重启前仍在用：${this.dataDir?.currentPath ?? ''}\n` +
              '新位置是一份独立的数据，原来目录里的歌单和收藏不会自动搬过去。',
            '需要重启',
            { confirmButtonText: '立即重启', cancelButtonText: '稍后', type: 'warning' },
          );
        } catch {
          // 点了「稍后」：设置已经写好了，下次启动自然生效
          ElMessage.success('已保存，下次启动生效');
          return;
        }
        await api.relaunchApp();
      } catch (err) {
        ElMessage.error('设置失败：' + (err instanceof Error ? err.message : String(err)));
      } finally {
        this.dataDirBusy = false;
      }
    },
    // #endregion

    // #region 左侧目录（滚动定位 + scroll spy）
    /**
     * 点目录 → 平滑滚到对应分区
     *
     * ⚠️ 这里**刻意不用 `scrollIntoView`**，而是手算 `scrollTop`。
     * （这段 JSDoc 以前写反了，说"用 scrollIntoView 而不是手算" —— 代码一直
     * 都是手算，注释才是错的。）
     *
     * 为什么不用 `scrollIntoView`：它会把**所有可滚祖先**都滚一遍 ——
     * 包括弹窗外面那层，结果整个对话框也跟着动，看着像页面在跳。
     * 手算 `scrollTop` 只动这一个容器，行为可预期。
     *
     * 至于"分区高度会变、手算的偏移量会过期"那个顾虑：这里不是缓存偏移量，
     * 而是**每次点击时现算**（`el.offsetTop - box.offsetTop`），
     * 所以标签换行、输入框展开都不会让它失准。
     */
    scrollToSection(key: TabKey): void {
      const box = this.$refs.content as HTMLElement | undefined;
      if (!box) return;
      const el = box.querySelector<HTMLElement>(`[data-section="${key}"]`);
      if (!el) return;
      /** 立刻点亮（不等滚动结束）—— 用户点了就该马上有反馈 */
      this.activeTab = key;
      this.scrollingTo = true;
      /** 现算目标位置（不缓存）：分区高度会随标签换行 / 输入框展开而变 */
      const top = el.offsetTop - box.offsetTop;
      box.scrollTo({ top, behavior: 'smooth' });
      this.watchScrollSettle(box);
    },
    /**
     * 等「滚动真的停下来」再解除 `scrollingTo`
     *
     * ## ⚠️ 为什么不能用固定定时器（我第一版就是那么写的）
     *
     * 平滑滚动的**时长取决于距离**（滚 100px 和滚 2000px 差很多），
     * 用一个写死的毫秒数必然两头不对：
     *  - 定太短（如 420ms）→ 长距离还没滚完就解锁，
     *    此时 scroll spy 会把高亮改成"途经的"分区 —— 用户点「搜索」会看到
     *    高亮一路从 播放→界面→通用→搜索 扫过去；
     *  - 定太长 → 用户点完立刻自己滚，高亮却不响应，像卡住了。
     *
     * ## ⚠️ 也不能只看「连续几帧没变」（第二版踩的坑）
     *
     * 平滑滚动**起步前**有几帧 `scrollTop` 是不动的（浏览器还没开始动画），
     * 于是"连续 3 帧没变"会被**误判成已经停下** → 提前解锁 →
     * 剩下的滚动就交给 scroll spy 了（实测：点「界面」只滚了 24px 就解锁，
     * 高亮被改回「播放」）。
     *
     * 所以加一条前置条件：**必须先观察到"动过"**，或者等够一个保守帧数
     * （防止目标就是当前位置、压根不会动的情况）。
     */
    watchScrollSettle(box: HTMLElement): void {
      if (this._settleRaf) window.cancelAnimationFrame(this._settleRaf);
      const start = box.scrollTop;
      let last = start;
      let still = 0;
      let frames = 0;
      let moved = false;
      const tick = (): void => {
        frames++;
        const cur = box.scrollTop;
        if (cur !== start) moved = true;
        if (cur === last) {
          still++;
          /**
           * 停下的判据：连续 3 帧没变，**且**「已经动过 或 等够了 15 帧」。
           * 15 帧 ≈ 250ms，足够覆盖平滑滚动的起步延迟。
           */
          if (still >= 3 && (moved || frames >= 15)) {
            this.scrollingTo = false;
            this._settleRaf = 0;
            return;
          }
        } else {
          still = 0;
          last = cur;
        }
        this._settleRaf = window.requestAnimationFrame(tick);
      };
      this._settleRaf = window.requestAnimationFrame(tick);
    },
    /**
     * 内容区滚动 → 反向高亮左栏（scroll spy）
     *
     * 判据：**最后一个「顶部已经滚过内容区上沿」的分区**。
     * 用「上沿」而不是「中心」是因为分区高度差别很大（搜索那栏很长），
     * 按中心判会在长分区里长时间显示错的高亮。
     */
    onContentScroll(): void {
      /** 程序化滚动期间不抢高亮（见 `scrollingTo` 的说明） */
      if (this.scrollingTo) return;
      const box = this.$refs.content as HTMLElement | undefined;
      if (!box) return;
      /**
       * 留 8px 余量：分区标题刚好贴着上沿时也算「已经到这一区」，
       * 否则滚到标题处高亮还停在上一个分区，差一点点很别扭。
       */
      const y = box.scrollTop + 8;
      let current: TabKey = TABS[0].key;
      for (const tab of TABS) {
        const el = box.querySelector<HTMLElement>(`[data-section="${tab.key}"]`);
        if (!el) continue;
        if (el.offsetTop - box.offsetTop <= y) current = tab.key;
      }
      /**
       * 滚到底时**强制点亮最后一个分区**
       *
       * 因为最后一个分区可能不够高，永远滚不到它的上沿（内容已经到底了），
       * 于是高亮会卡在倒数第二个 —— 用户滚到底却看到高亮在上一栏，很怪。
       */
      const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 2;
      if (atBottom) current = TABS[TABS.length - 1].key;
      this.activeTab = current;
    },
    // #endregion

    /**
     * 开关类控件
     *
     * element-plus 的 el-switch 回调签名是 `string | number | boolean`（它支持自定义值），
     * 所以这里在方法里收窄成 boolean，避免模板里塞一堆断言。
     */
    setBool(
      key:
        | 'player.resumeOnStart'
        | 'player.pauseOnDeviceChange'
        | 'player.lockOnFullscreen'
        | 'player.autoDowngradeOnStall'
        | 'common.wallpaperMode'
        | 'common.wallpaperPowerSave'
        | 'common.wallpaperBatteryAudio'
        | 'common.autoLaunch'
        | 'common.closeToTray'
        | 'common.taskbarProgress',
      v: string | number | boolean,
    ): void {
      this.set(key, Boolean(v));
    },
    /**
     * 设置搜索结果过期时间（界面输入「天」，存储「毫秒」）
     *
     * 做了三件收敛：
     *  1. 输入框可能回 `undefined`（用户清空），按 0 处理 —— 0 就是「永久」，
     *     语义上比「保持上一次的值」更贴近用户的意图（他刚把内容删了）；
     *  2. 夹进 `[MIN, MAX]`：手输可以越过 `:min` / `:max`（Element Plus 只在
     *     步进/失焦时钳制），而超出上限的毫秒值没有意义；
     *  3. 取整：小数点后的「天」没有意义，还会让毫秒值变成小数。
     */
    setExpireDays(v: number | undefined): void {
      const days = Math.round(Number(v) || 0);
      const clamped = Math.min(CACHE_EXPIRE_DAYS_MAX, Math.max(CACHE_EXPIRE_DAYS_MIN, days));
      this.set('cache.searchResultExpireMs', clamped * MS_PER_DAY);
    },
    async clearCache() {
      if (this.cacheBusy) return;
      this.cacheBusy = true;
      try {
        await ElMessageBox.confirm(
          '下次播放时会重新获取在线地址。歌单、视频列表、收藏、手动添加的版本、已选版本和本地文件都会保留。',
          '清空所有在线播放地址？',
          { confirmButtonText: '清空地址', cancelButtonText: '取消' },
        );
        if (!await api.clearCache()) {
          ElMessage.error('清空播放地址失败，请稍后重试');
          return;
        }
        this.playback.clearAllWarm();
        await this.refreshCacheStats();
        ElMessage.success('已清空在线播放地址');
      } catch (err) {
        if (err !== 'cancel' && err !== 'close') ElMessage.error('清空播放地址失败，请稍后重试');
      } finally {
        this.cacheBusy = false;
      }
    },
    async pruneCache() {
      if (this.cacheBusy) return;
      this.cacheBusy = true;
      try {
        const stats = await api.pruneCache();
        this.cacheStats = stats;
        ElMessage.success(`清理完成，当前 ${stats.count} 个视频 / ${formatBytes(stats.bytes)}`);
      } catch (err) {
        ElMessage.error(err instanceof Error ? err.message : String(err));
      } finally {
        this.cacheBusy = false;
      }
    },
    async refreshCacheStats() {
      try {
        this.cacheStats = await api.getCacheStats();
      } catch {
        /* 拿不到统计不影响设置界面 */
      }
    },
    async resetAll() {
      try {
        await this.store.reset();
        ElMessage.success('已恢复默认设置');
      } catch (err) {
        ElMessage.error(err instanceof Error ? err.message : String(err));
      }
    },
  },
});
</script>

<style scoped>
/*
 * 主体：左侧目录 + 右侧一页到底
 *
 * ## ⚠️ 为什么必须显式写 `overflow-x: hidden`（修掉横向滚动条）
 *
 * 只写 `overflow-y: auto` 是**不够**的：按 CSS 规范，当 `overflow-y` 是 `auto`
 * 而 `overflow-x` 还是默认的 `visible` 时，浏览器会把 `overflow-x` **计算成 `auto`**
 * （不能出现"一个方向滚动、另一个方向溢出到外面"的组合）。
 * 于是只要有任何一个子元素比容器宽（长标签、`white-space: nowrap` 的说明文字），
 * 底部就会冒出一条横向滚动条。
 *
 * ## ⚠️ 滚动条挂在 `.st-content` 上，不是 `.st-body`
 *
 * 因为左栏要**跟着内容滚**吗？不是 —— 左栏要**固定**（它是指南针）。
 * 所以滚动容器是右边那一栏，左栏在容器外，天然不跟着滚。
 * 这也顺带解决了一个问题：滚动条不会压在左栏旁边，视觉上"不分家"。
 */
.st-body {
  display: flex;
  /* 左栏和内容之间只留间距，**没有分隔线**（用户要的是"分栏不分家"） */
  gap: 6px;
  height: 62vh;
}
/* 左侧目录 */
.st-nav {
  flex: none;
  /* 字号放到最大（+50%）时，四个字的目录项也不会被挤成两行 */
  width: 96px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  /* 顶部留一点，和右边第一个分组标题对齐 */
  padding-top: 2px;
}
.st-nav-item {
  padding: 6px 8px;
  white-space: nowrap;
  border-radius: 6px;
  font-size: calc(13px * var(--fs));
  cursor: pointer;
  /* 未选中时淡一点，选中项才突出 */
  opacity: 0.6;
  transition: background-color 0.15s ease, opacity 0.15s ease;
  user-select: none;
}
.st-nav-item:hover {
  background: rgba(255, 255, 255, 0.08);
  opacity: 1;
}
.st-nav-item.is-active {
  background: rgba(255, 255, 255, 0.14);
  opacity: 1;
  font-weight: 500;
}
/*
 * 右侧内容：**滚动容器**
 *
 * `min-width: 0` 让它能被压缩（flex 子项默认 `min-width: auto` 会拒绝收缩，
 * 长内容就会顶宽整个弹窗，那是横向溢出的另一半原因）。
 */
.st-content {
  flex: 1;
  min-width: 0;
  overflow-x: hidden;
  overflow-y: auto;
  /* 给滚动条留一点空隙，免得贴着文字 */
  padding-right: 4px;
}
.st-group {
  margin-bottom: 18px;
}
/* 分区组件共用行、标题和说明的样式，限定在设置内容区。 */
.st-content :deep(.st-group-title) {
  font-size: calc(12px * var(--fs));
  font-weight: 600;
  opacity: 0.55;
  margin-bottom: 6px;
  padding-left: 2px;
}
.st-content :deep(.st-row) {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 9px 2px;
  /*
   * 普通设置项之间的线**加粗**
   *
   * 比「关键词加权」下面那条（`--panel-divider-fine`）更明显，
   * 形成「设置项之间 > 子块内部」的层级。
   */
  border-bottom: 2px solid var(--panel-divider);
}
/*
 * 滑块行（透明度 / 闲置透明度 / 模糊 / 阴影）的线**要更细**
 *
 * 这几行是**同一类参数的连续小项**，行高又矮，2px 的线在它们之间会显得很重。
 * 用 `--panel-divider-fine` 让它们看起来是"一组"，而不是四个独立设置。
 */
.st-content :deep(.st-row--slider) {
  border-bottom-width: 1px;
  border-bottom-color: var(--panel-divider-fine);
}
/* 标签行要**顶对齐**：标签可能换行，居中会让左标题浮在中间很怪 */
.st-content :deep(.st-row--tags) {
  align-items: flex-start;
}
/*
 * 「配置文件位置」这种**上下排**的行
 *
 * radio 三个选项加上路径可能很宽，横排会把 `.st-name` 挤成两行、路径还会溢出。
 * 改成上下：标题一行，控件一行，说明文字各自换行。
 */
.st-content :deep(.st-row--stack) {
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
}
/* 路径可能很长，允许在任意位置折行（不然会顶出弹窗） */
.st-path {
  word-break: break-all;
}
.st-content :deep(.st-row:last-child) {
  border-bottom: none;
}
.st-content :deep(.st-name) {
  font-size: calc(13px * var(--fs));
  /* 标签永远单行：字号滑块拉到 +50% 时也不许折成两行 */
  flex: none;
  white-space: nowrap;
}
/*
 * 说明文字
 *
 * 去掉 `white-space: nowrap`：那是横向溢出的主要来源之一
 * （「秒（MV / Live 自动放宽）」这类文字一长就把行顶宽）。
 */
.st-content :deep(.st-desc) {
  font-size: calc(11px * var(--fs));
  opacity: 0.55;
}
.st-content :deep(.st-actions) {
  display: flex;
  align-items: center;
  gap: 6px;
  /* 允许收缩：否则输入框 + 说明文字的固定宽度会把行撑破 */
  flex: 1;
  min-width: 0;
  justify-content: flex-end;
}
</style>
