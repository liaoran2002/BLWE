/**
 * boot —— 启动与收摊（**不是 store**）
 *
 * 它只做编排：按顺序把各个 store 叫起来，自己不留任何状态。
 * 之所以独立成对象而不是继续挂在 store 上，是因为 store 是「状态 + 属于该状态的
 * 动作」，而启动顺序、卸载清理属于应用生命周期，不属于任何域。
 *
 * 对应的生命周期挂在 App.vue 的 onMounted / onBeforeUnmount 上，
 * 那里只调 `boot.attachVideo()` / `boot.bootstrap()` / `boot.teardown()`。
 *
 * ## 为什么方法体开头先取 store 实例
 *
 * 这里没有 `this`（不是 Pinia store），所以不能写 `this.xxx`。
 * 每个方法按自己用到的东西取一次实例，剩下的逻辑和原来一模一样 ——
 * Pinia 的 `useXxxStore()` 拿的是同一个单例，重复调用没有开销。
 */
import { useDropStore } from './drop';
import { usePlaybackStore } from './playback';
import { usePlaylistStore } from './playlists';
import { useQueueStore } from './queue';
import { useSessionStore } from './session';
import { useSettingStore } from './setting';
import { useSleepStore } from './sleep';
import { useSystemStore } from './system';
import { useUiStore } from './ui';
import { useVideoListStore } from './videoLists';
import { useWindowStore } from './window';
import { watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import defaultSetting from '@common/defaultSetting';
import electronApi from '../api/electron';
import { watchWallpaperAudio } from '../utils/wallpaperAudio';

export const boot = {
  async init(): Promise<void> {
    const playback = usePlaybackStore();
    const setting = useSettingStore();
    const queue = useQueueStore();
    const windowStore = useWindowStore();
    const session = useSessionStore();
    const system = useSystemStore();
    const playlists = usePlaylistStore();
    const ui = useUiStore();
    const videoLists = useVideoListStore();
    /**
     * 先建播放引擎
     *
     * `bootstrap()` 里第一件事就是调它 —— 引擎要在任何一次 `playAt()` 之前存在，
     * 否则 `playback.engine?.playAt()` 会静默什么都不做（可选链吞掉）。
     */
    playback.createEngine();
    // 用主进程下发（Pinia 中）的配置初始化本地播放状态
    const cfg = setting.setting;
    playback.currentVolume = cfg['player.volume'];
    playback.isMuted = cfg['player.isMute'];
    // 记录初始非零音量，保证「静音 -> 解除」能恢复到本次会话的实际音量
    playback.lastNonZeroVolume = cfg['player.volume'] > 0 ? cfg['player.volume'] : defaultSetting['player.volume'];
    queue.currentMode = queue.loopModeToIndex(cfg['player.loopMode']);
  
    windowStore.isMaximized = await electronApi.winIsMaximized();
    windowStore.isFullscreen = await electronApi.winIsFullscreen();
    session.loadUserInfo();
    system.syncTrayState();
    // 接上 Windows 系统媒体控件（SMTC）：媒体键 + 系统音量弹窗里的媒体信息
    system.setupMediaSessionActions();
    system.updateMediaSession();
  
    // 加载歌单集合（旧版单歌单文件已由主进程迁移进集合）
    try {
      await playlists.load();
    } catch (err) {
      ElMessage.error('加载歌单失败：' + ui.errMsg(err));
    }
  
    /**
     * 加载某站视频列表（纯读库，不联网）
     *
     * 同时恢复「上次在播的是哪个视频列表」：没有这一步，用户今天导入的收藏夹
     * 明天开机又会回到音乐歌单，等于每次都要重新点一遍。
     *
     * 来源是库里的 `playback_state`（不是设置项）。指向的列表已经被删掉时
     * **不需要在这里清什么** —— 主进程删列表时会顺手把那条记录改掉
     * （`remapPlaybackSource`），这里只管它还在不在。
     */
    try {
      await videoLists.load();
      const source = await electronApi.getPlaybackSource();
      if (source.kind === 'ov' && source.id && videoLists.find(source.id)) {
        videoLists.setActive(source.id);
      }
    } catch (err) {
      console.warn('[videolist] 加载视频列表失败', err);
    }
  
    // 后台做启动同步，不阻塞续播
    void system.runStartupSync();
  
    // 优先续播；没有可续播内容时退回「当前歌单的第一首」
    const resumed = await playback.tryResume();
    if (!resumed) await queue.loadPlaylist();
  },

  /** 仅在确认音频输出变化后调用。 */
  onAudioDeviceChange(): void {
    const setting = useSettingStore();
    const playback = usePlaybackStore();
    if (!setting.setting['player.pauseOnDeviceChange']) return;
    if (playback.paused) return;
    if (!playback.currentBvid || playback.videoEl()?.paused) return;
    playback.pauseWithReason('DEVICE');
  },

  setupAudioDeviceWatch(md = navigator.mediaDevices): () => void {
    if (!md?.addEventListener || !md.enumerateDevices) return () => {};
    let baseline: string | undefined;
    let request = 0;
    const refresh = async () => {
      const sequence = ++request;
      const playback = usePlaybackStore();
      const stream = playback.engine?.stream;
      const enabled = useSettingStore().setting['player.pauseOnDeviceChange'] && !playback.paused;
      try {
        const devices = await md.enumerateDevices();
        if (sequence !== request) return;
        // 列表排序可能变化。默认输出的 deviceId 固定，需额外比较对应的物理设备。
        const outputs = devices.filter(d => d.kind === 'audiooutput').map(d =>
          JSON.stringify([d.deviceId, d.deviceId === 'default' ? d.groupId || d.label : '']),
        ).sort();
        const current = JSON.stringify(outputs);
        const changed = baseline !== undefined && baseline !== current;
        baseline = current;
        if (changed && enabled && stream === playback.engine?.stream) boot.onAudioDeviceChange();
      } catch {
        // 无法枚举时不猜测原因。下次成功只重建基线。
        if (sequence === request) baseline = undefined;
      }
    };
    md.addEventListener('devicechange', refresh);
    void refresh();
    return () => {
      ++request;
      md.removeEventListener('devicechange', refresh);
    };
  },

  /**
   * 关闭窗口前记录播放信息
   *
   * beforeunload 里不能等异步，所以这里直接发一次 fire-and-forget 的 IPC；
   * 主进程侧有 300ms 防抖并在 before-quit 里 flush，能保证落盘。
   */
  onBeforeUnload(): void {
    const system = useSystemStore();
    /**
     * 退出前最后落一次进度
     *
     * 两个都要：秒数进小文件（`last_position`），「第几条」进库。
     * 都是 fire-and-forget 的 IPC —— 主进程收到就是一次写文件 / 两行 UPDATE，
     * 不再是以前那样往 setting 里写全局秒数（那条路要防抖 + flush 才敢说落盘了）。
     */
    system.saveProgress();
    system.savePosition();
    /**
     * 退出时**不需要**再写 `selectedBvid`
     *
     * 非临时版本在首帧加载时保存（见 `onVideoLoaded` → `api:rememberSongVideo`），
     * 这里再写一次是重复的。而且 `beforeunload` 是同步的、Electron 不会等 promise，
     * 真要写还得依赖 `ipcRenderer.invoke` 的同步投递，属于把正确性押在一个
     * 不好验证的行为上 —— 没必要，那条数据早就是最新的了。
     */
  },

  /**
   * 自绘托盘菜单打开期间吞掉窗口内的鼠标点击（捕获阶段）
   *
   * 壁纸模式的鼠标转发会把「点菜单项」这一下同时合成到壁纸窗口上，
   * 不拦的话可能顺手把控制栏的按钮也点了一次。
   */
  onTrayMenuGuard(e: MouseEvent): void {
    const windowStore = useWindowStore();
    if (!windowStore.trayMenuOpen) return;
    e.stopPropagation();
    e.preventDefault();
  },

  async initWallpaperState(): Promise<void> {
    const windowStore = useWindowStore();
    windowStore.wallpaperEnabled = await electronApi.wallpaperIsEnabled();
  },

  /** 把 `<video>` 元素交给 store（组件 onMounted 时调，onBeforeUnmount 时传 null） */
  attachVideo(el: HTMLVideoElement | null): void {
    const playback = usePlaybackStore();
    playback._videoHolder.el = el;
    if (el) playback._stopWatchers.push(watchWallpaperAudio(el, electronApi.onWallpaperAudioOnly));
  },

  watchSyncTimer(): () => void {
    const playlists = usePlaylistStore();
    const videos = useVideoListStore();
    const system = useSystemStore();
    return watch(
      [() => playlists.minSyncInterval, () => videos.minSyncInterval],
      () => system.setupSyncTimer(),
      { immediate: true },
    );
  },

  /** 壁纸上无法操作弹窗。只收起面板，保留定时任务和暂停原因。 */
  watchWallpaper(): () => void {
    const windowStore = useWindowStore();
    const ui = useUiStore();
    const sleep = useSleepStore();
    return watch(
      () => windowStore.wallpaperEnabled,
      (enabled) => {
        if (!enabled) return;
        ui.listType = 'none';
        ui.closeManagers();
        sleep.sleepPanelVisible = false;
        ui.settingsVisible = false;
        ui.aboutVisible = false;
        ui.addVideoVisible = false;
      },
      { immediate: true },
    );
  },

  bootstrap(): void {
    const drop = useDropStore();
    const session = useSessionStore();
    const system = useSystemStore();
    const playback = usePlaybackStore();
    const ui = useUiStore();
    const sleep = useSleepStore();
    const windowStore = useWindowStore();
    const setting = useSettingStore();
    playback._stopWatchers.push(boot.watchSyncTimer());
    // 配置在 src/main.ts 里已经拉取完成，这里直接初始化播放状态
    void boot.init();
    /**
     * 拖入导入（某站视频 / 合集 / 收藏夹 / 音乐歌单）
     *
     * 挂在 document 上而不是某个元素上：拖进窗口的任何位置都算，
     * 包括标题栏、控制栏、视频画面。`dragover` 里必须 preventDefault，
     * 否则 Electron 会把拖进来的链接当成「导航到这个地址」——窗口直接白屏。
     */
    document.addEventListener('dragenter', drop.onDocDragEnter);
    document.addEventListener('dragover', drop.onDocDragOver);
    document.addEventListener('dragleave', drop.onDocDragLeave);
    document.addEventListener('drop', drop.onDocDrop);
    session.removeLoginListener = electronApi.onLoginSuccess(() => {
      void session.onLoggedIn();
    });
    session.removeLogoutListener = electronApi.onLogout(() => {
      session.isLoggedIn = false;
      session.userFace = '';
      session.userName = '';
    });
    system.removeTrayPlayControl = electronApi.onTrayPlayControl(() => {
      playback.playControl();
    });
    system.removeTrayPrev = electronApi.onTrayPrev(() => {
      /**
       * ★ 托盘切歌也要守 `netBusy`（用户要求「托盘控制栏能 ban 一起 ban」）
       *
       * 托盘菜单是个迷你控制台，连点它和连点控制栏的「上一首」是**同一件事**：
       * 每次都会重新搜索 + 解析地址。请求在飞的时候直接忽略，
       * 免得和屏幕上的控制栏一样把请求叠加起来。
       *
       * ⚠️ 只拦**会发请求**的（上一首 / 下一首）。播放暂停、音量、进度、
       * 静音这些**本地操作照常** —— 用户不该因为后台在搜歌就不能暂停。
       */
      if (ui.netBusy) return;
      playback.prev();
    });
    system.removeTrayNext = electronApi.onTrayNext(() => {
      /** 同上：切歌会发请求，`netBusy` 时忽略 */
      if (ui.netBusy) return;
      playback.next();
    });
    system.removeTrayToggleMode = electronApi.onTrayToggleMode(() => {
      playback.toggleMode();
    });
    // 托盘菜单上的进度条 / 音量（菜单是个迷你控制台）
    system.removeTraySeek = electronApi.onTraySeek((ratio) => {
      const total = playback.duration || 0;
      if (total > 0) playback.changeTime(Math.min(total, Math.max(0, ratio * total)));
    });
    system.removeTrayVolume = electronApi.onTrayVolume((volume) => {
      playback.changeVolume(volume);
    });
    system.removeTrayToggleMute = electronApi.onTrayToggleMute(() => {
      playback.toggleMute();
    });
    system.removeTrayShowPlaylist = electronApi.onTrayShowPlaylist(() => {
      /**
       * 托盘「歌单管理 / 视频管理」-> 打开当前工作区对应的管理弹窗
       *
       * 不传页签：文案由主进程按渲染层推上去的工作区决定，
       * 这里只负责「打开当前那一页」——和弹窗左下角的切换按钮同一条路径。
       */
      void ui.openManager();
    });
    system.removeTrayShowSleepTimer = electronApi.onTrayShowSleepTimer(() => {
      /**
       * 托盘「定时」-> 打开定时面板
       *
       * 和「歌单管理 / 视频管理」同一条路径：主进程已经先把窗口从壁纸层/托盘里叫回来了，
       * 这里只负责把面板弹出来。
       */
      sleep.sleepPanelVisible = true;
    });
    system.removeTrayShowLogoutConfirm = electronApi.onTrayShowLogoutConfirm(
      () => {
        session.handleLogoutConfirm();
      },
    );
    /**
     * 左键点托盘图标 = 回到窗口 + 解锁
     *
     * 窗口模式 + 锁定状态下，界面只剩左下右下两个角按钮，用户自然会去点托盘；
     * 这里用 `toggleLock(false)`（幂等）：没锁就什么都不做，也不会多弹一条提示。
     */
    system.removeTrayUnlock = electronApi.onTrayUnlock(() => {
      windowStore.toggleLock(false);
    });
    windowStore.removeWallpaperState = electronApi.onWallpaperState((enabled) => {
      windowStore.wallpaperEnabled = enabled;
    });
    /**
     * 壁纸模式不可用：把原因告诉用户
     *
     * 以前这种情况是**完全静默**的（主进程用空 catch 吞掉了原生模块加载失败），
     * 用户点了按钮什么都不发生，无从判断是环境不支持还是程序坏了。
     *
     * ⚠️ 主进程给的 `reason` 是**技术原因**（`找不到桌面壁纸层（WorkerW）`、
     * `SetParent 抛错: ...` 之类），**不能直接显示给用户** ——
     * 他看不懂，而且没必要把内部实现写在界面上。
     * 所以界面统一说一句人话，技术原因只进控制台日志（排查用）。
     */
    windowStore.removeWallpaperUnavailable = electronApi.onWallpaperUnavailable(
      (reason) => {
        console.warn('[wallpaper] 不可用（技术原因）：', reason);
        ElMessage.warning(
          '暂时无法使用桌面壁纸，已回到播放器。请稍后重试。',
        );
      },
    );
    boot.initWallpaperState();

    /**
     * 主进程自动检查到新版本（构建指纹和发布页上的不一样）
     *
     * 只提示、不自动下载：国内连 GitHub 下载经常半截失败，自动更新反而更容易出事。
     * 主进程只在**界面看得见**时广播这个事件，壁纸模式 / 关到托盘那边走系统通知，
     * 所以这里不用再判断窗口可见性。
     *
     * 「以后再说」要把指纹记下来（`update.dismissedSha`），否则每次启动都弹同一个版本。
     */
    system.removeUpdateAvailable = electronApi.onUpdateAvailable((info) => {
      void ElMessageBox.confirm(
        '发布页上的构建和当前这份不一样，说明有新版本。\n去下载后需要手动安装。',
        '发现新版本',
        { confirmButtonText: '去下载', cancelButtonText: '以后再说', type: 'info' },
      )
        .then(() => electronApi.openExternal(info.url))
        .catch(() => electronApi.dismissUpdate(info.remote));
    });
    windowStore.removeMaximizedListener = electronApi.onMaximized((val) => {
      windowStore.isMaximized = val;
    });
    windowStore.removeFullscreenListener = electronApi.onFullscreen((val) => {
      windowStore.isFullscreen = val;
    });
    // 声音输出设备变化时暂停（插拔耳机 / 切默认设备）
    playback._stopWatchers.push(boot.setupAudioDeviceWatch());
    // 片尾看门狗：常驻一个 1 秒的心跳（内部条件很严，平时几乎不做任何事）
    playback.startEndWatch();
    /**
     * 定时暂停：创建实例并订阅状态
     *
     * 放在这里（而不是 `created`）是因为它的 `readVideo` 回调要读 `<video>`，
     * 而那个元素要等模板挂载完才拿得到。定时器本身只有 `start()` 之后才
     * 开始 tick，所以在这里创建完全够用。
     */
    sleep.setupSleepTimer();
    /**
     * 自绘托盘菜单打开期间，把窗口内的点击吞掉。
     *
     * 原因：壁纸模式开着鼠标转发，用户点菜单项时壁纸窗口**同时**会收到一次同坐标的
     * 合成点击，可能误触控制栏。用捕获阶段拦下来，菜单一关就恢复。
     */
    system.removeTrayMenuListener = electronApi.onTrayMenuVisibility((visible) => {
      windowStore.trayMenuOpen = visible;
      /**
       * 刚弹出时先推一份最新状态
       *
       * 主进程手里那份是**上一次推送的快照**：暂停很久之后再右键托盘，
       * 定时倒计时会先用旧值显示一小会儿，等下一秒的推送才跳到正确值。
       * 菜单一出现就推一次，省掉这一下跳变（进度条也同理）。
       */
      if (visible) system.syncTrayState();
    });
    /**
     * 这里原来有三个捕获阶段的监听，用来在托盘菜单打开时吞掉窗口内的点击 ——
     * 那是为了挡住「壁纸模式的鼠标转发把点菜单这一下同时合成到壁纸窗口」的副作用。
     * 现在壁纸模式已经 `forwardMouseInput: false`（界面也全隐藏了），不会再有合成点击，
     * 所以按计划注释掉。`trayMenuOpen` 本身还留着：菜单开着时要把进度推给菜单里的进度条。
     */
    // document.addEventListener('mousedown', boot.onTrayMenuGuard, true);
    // document.addEventListener('mouseup', boot.onTrayMenuGuard, true);
    // document.addEventListener('click', boot.onTrayMenuGuard, true);
    document.addEventListener('keydown', windowStore.handleKeydown);
    document.addEventListener('keyup', windowStore.handleKeyup);
    /**
     * 长按快进时按 Alt+Tab 切走 / 点别的窗口 -> `keyup` 不会再来，
     * 定时器会一直跳下去。失焦时兜一次底。
     */
    window.addEventListener('blur', windowStore.stopSeekHold);
    document.addEventListener('mousemove', windowStore.onDocMouseMove);
    document.addEventListener('mouseup', windowStore.onDocMouseUp);
    // 关闭窗口前记录一次播放信息（用户要求「关闭时」也记录）
    window.addEventListener('beforeunload', boot.onBeforeUnload);
  
    // #region  watchers（原来是组件的 watch 块）
    playback._stopWatchers.push(boot.watchWallpaper());
    /**
     * 全屏 -> 自动锁定（设置里开关，默认关）
     *
     * 只动「因全屏而锁」的那次：用户自己按 S 锁的，退出全屏不该替他解开。
     */
    playback._stopWatchers.push(
      watch(
        () => windowStore.isFullscreen,
        (full) => {
          if (full) {
            if (setting.setting['player.lockOnFullscreen'] && !windowStore.locked) {
              windowStore._lockedByFullscreen = true;
              windowStore.toggleLock(true);
            }
            return;
          }
          if (windowStore._lockedByFullscreen) {
            windowStore._lockedByFullscreen = false;
            if (windowStore.locked) windowStore.toggleLock(false);
          }
        },
      ),
    );
    /**
     * 配置可能在别处被改动（多窗口同步、托盘、恢复默认），
     * 把 Pinia 里的音量/静音同步回本地播放状态，并作用到 <video> 上。
     * 用 !== 判断避免与「用户改音量 -> 写回主进程 -> 广播回来」形成回环。
     */
    playback._stopWatchers.push(
      watch(
        () => setting.setting,
        () => {
          const cfg = setting.setting;
          if (cfg['player.volume'] !== playback.currentVolume) {
            playback.currentVolume = cfg['player.volume'];
          }
          if (cfg['player.isMute'] !== playback.isMuted) {
            playback.isMuted = cfg['player.isMute'];
          }
          const v = playback.videoEl();
          if (v) {
            v.volume = playback.currentVolume / 100;
            v.muted = playback.isMuted;
          }
          system.updateTaskbarProgress();
        },
        { deep: true },
      ),
    );
    // #endregion
  
  },

  teardown(): void {
    const playback = usePlaybackStore();
    const sleep = useSleepStore();
    const system = useSystemStore();
    const session = useSessionStore();
    const windowStore = useWindowStore();
    const drop = useDropStore();
    for (const stop of playback._stopWatchers) stop();
    playback._stopWatchers = [];
    playback.cancelPendingEnd();
    playback.stopDashSession();
    playback.stopBufferTicker();
    // 定时暂停：停掉 ticker 并退订（否则组件没了 interval 还在跑）
    sleep._sleepUnsub?.();
    sleep._sleepUnsub = null;
    sleep._sleepTimer?.dispose();
    sleep._sleepTimer = null;
    // 自绘托盘菜单的守卫与其他监听一起摘掉
    // （守卫本身已经注释掉，这里同样注释，留着对照）
    // document.removeEventListener('mousedown', boot.onTrayMenuGuard, true);
    // document.removeEventListener('mouseup', boot.onTrayMenuGuard, true);
    // document.removeEventListener('click', boot.onTrayMenuGuard, true);
    if (system.removeTrayMenuListener) system.removeTrayMenuListener();
    // 预热的隐藏流 / 元素也要收掉
    playback.clearAllWarm();
    for (const dir of ['next', 'prev'] as const) {
      const el = playback._warmEl[dir];
      if (el) {
        try {
          (el as unknown as HTMLVideoElement).remove();
        } catch {
          /* 忽略 */
        }
        playback._warmEl[dir] = null;
      }
    }
    if (playback._endWatchTimer) {
      clearInterval(playback._endWatchTimer);
      playback._endWatchTimer = null;
    }
    if (session.removeLoginListener) session.removeLoginListener();
    if (session.removeLogoutListener) session.removeLogoutListener();
    if (system.removeTrayPlayControl) system.removeTrayPlayControl();
    if (system.removeTrayPrev) system.removeTrayPrev();
    if (system.removeTrayNext) system.removeTrayNext();
    if (system.removeTrayToggleMode) system.removeTrayToggleMode();
    if (system.removeTraySeek) system.removeTraySeek();
    if (system.removeTrayVolume) system.removeTrayVolume();
    if (system.removeTrayToggleMute) system.removeTrayToggleMute();
    if (system.removeTrayShowPlaylist) system.removeTrayShowPlaylist();
    if (system.removeTrayShowSleepTimer) system.removeTrayShowSleepTimer();
    if (system.removeTrayShowLogoutConfirm) system.removeTrayShowLogoutConfirm();
    if (system.removeTrayUnlock) system.removeTrayUnlock();
    if (system.removeUpdateAvailable) system.removeUpdateAvailable();
    if (windowStore.removeWallpaperState) windowStore.removeWallpaperState();
    if (windowStore.removeWallpaperUnavailable) windowStore.removeWallpaperUnavailable();
    if (windowStore.removeMaximizedListener) windowStore.removeMaximizedListener();
    if (windowStore.removeFullscreenListener) windowStore.removeFullscreenListener();
    document.removeEventListener('dragenter', drop.onDocDragEnter);
    document.removeEventListener('dragover', drop.onDocDragOver);
    document.removeEventListener('dragleave', drop.onDocDragLeave);
    document.removeEventListener('drop', drop.onDocDrop);
    document.removeEventListener('keydown', windowStore.handleKeydown);
    document.removeEventListener('keyup', windowStore.handleKeyup);
    window.removeEventListener('blur', windowStore.stopSeekHold);
    windowStore.stopSeekHold();
    document.removeEventListener('mousemove', windowStore.onDocMouseMove);
    document.removeEventListener('mouseup', windowStore.onDocMouseUp);
    window.removeEventListener('beforeunload', boot.onBeforeUnload);
    system.clearSyncTimer();
  }
};
