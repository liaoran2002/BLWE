/**
 * preload 暴露给渲染进程的 api 契约（主 / 渲染共用）
 *
 * 为什么需要这个文件：
 *   preload 的 api 类型虽然可以直接从 electron/preload/index.ts 用
 *   `typeof api` 推导出来，但那个文件 import 了 'electron'，
 *   而渲染进程的 tsconfig 里没有（也不该有）electron 的类型。
 *   如果渲染进程直接引用它，就会因为找不到 electron 模块而推导失败，
 *   window.electronAPI 变成 any、TS 提示全部丢失。
 *
 * 所以这里把「契约」单独抽出来，它只依赖 common 里的纯类型：
 *   - preload 的实现用 `satisfies RendererAPI` 做一致性校验
 *   - 渲染进程用这个契约来扩展 window
 * 两边都指向同一份定义，任何一边漏实现/写错签名都会立刻报错。
 */
import type { AppSetting } from './app_setting'
import type {
  DragOffset,
  ResolveFailureCode,
  ParsedVideoInfo,
  RemoveListener,
  TrayMenuAction,
  TrayMenuState,
  TrayState,
  UserInfo,
} from './ipc'

/** 窗口可用区域（避免为了一个矩形把 electron 类型引进渲染进程） */
export interface ScreenWorkArea {
  x: number
  y: number
  width: number
  height: number
}

export interface RendererAPI {
  // #region 配置（主进程接管，渲染进程只拿副本）
  getSetting: () => Promise<AppSetting>
  updateSetting: (partial: Partial<AppSetting>) => Promise<AppSetting>
  resetSetting: () => Promise<AppSetting>
  onSettingUpdate: (cb: (setting: Partial<AppSetting>) => void) => RemoveListener
  // #endregion

  // #region 登录
  startLogin: () => Promise<void>
  setLoggedIn: (loggedIn: boolean) => Promise<void>
  executeLogout: () => Promise<void>
  onLogout: (cb: () => void) => RemoveListener
  onLoginSuccess: (cb: () => void) => RemoveListener
  // #endregion

  // #region 托盘
  trayUpdateState: (state: TrayState) => Promise<void>
  onTrayPlayControl: (cb: () => void) => RemoveListener
  onTrayPrev: (cb: () => void) => RemoveListener
  onTrayNext: (cb: () => void) => RemoveListener
  onTrayToggleMode: (cb: () => void) => RemoveListener
  /** 托盘菜单进度条：0~1 的比例 */
  onTraySeek: (cb: (ratio: number) => void) => RemoveListener
  /** 托盘菜单音量：0~100 */
  onTrayVolume: (cb: (volume: number) => void) => RemoveListener
  onTrayToggleMute: (cb: () => void) => RemoveListener
  onTrayShowPlaylist: (cb: () => void) => RemoveListener
  /** 托盘「定时」：回到窗口模式后打开定时面板 */
  onTrayShowSleepTimer: (cb: () => void) => RemoveListener
  onTrayShowLogoutConfirm: (cb: () => void) => RemoveListener
  /** 左键点了托盘图标：让界面解锁（没锁时无事发生） */
  onTrayUnlock: (cb: () => void) => RemoveListener
  // #endregion

  // #region 自绘托盘菜单（菜单窗口用它渲染与回报尺寸；主窗口用 visibility 吞掉合成点击）
  trayMenuGetState: () => Promise<TrayMenuState>
  /** value 用于进度（0~1）与音量（0~100） */
  trayMenuAction: (action: TrayMenuAction, value?: number) => Promise<void>
  trayMenuReady: (height: number) => Promise<void>
  trayMenuClose: () => Promise<void>
  onTrayMenuState: (cb: (state: TrayMenuState) => void) => RemoveListener
  onTrayMenuVisibility: (cb: (visible: boolean) => void) => RemoveListener
  // #endregion

  // #region 任务栏进度（0~1，<0 清除；paused 用「已暂停」样式）
  setProgress: (progress: number, paused: boolean) => Promise<void>
  // #endregion

  // #region某站接口
  getUserInfo: () => Promise<UserInfo>
  /** skipCache=true 用于视频列表的刷新按钮（真的重搜，同时保住已解析的播放地址） */
  searchSong: (song: string, singer: string, skipCache?: boolean) => Promise<{ data: unknown }>
  /** 「添加视频」：解析某站链接 / BV 号 */
  parseVideo: (input: string) => Promise<ParsedVideoInfo>
  /**
   * 收藏 / 取消收藏；返回收藏后的完整 bvid 列表（顺序由主进程的 ord 决定）
   *
   * 收藏会把该条挪到第一位，取消收藏**位置不动**。
   */
  setFavorite: (
    cacheKey: string,
    bvid: string,
    favorite: boolean,
  ) => Promise<{ favorites: string[] }>
  /** 收藏状态跟着搜索结果一起回来，不需要单独查（见 `setFavorite` 的返回值） */
  /**
   * ★ 补一条视频的时长（只改 `videos.duration`）
   *
   * 搜索接口有些结果不带时长（缓存里是 NULL），等这条视频真的开始播了，
   * 时长一定拿得到，顺手写回库，下次打开列表就不会缺。
   */
  fillVideoDuration: (cacheKey: string, bvid: string, duration: number) => Promise<void>
  /** 某首歌上次播的视频 bvid；没有记录返回 null */
  getSelectedBvid: (cacheKey: string) => Promise<string | null>
  rememberSongVideo: (cacheKey: string, bvid: string) => Promise<void>
  resolveVideoUrl: (
    bvid: string,
    keyword?: string,
    skipCache?: boolean,
    noDash?: boolean,
    qn?: number,
    audioId?: number,
  ) => Promise<{
    /** durl（渐进式 mp4）地址；走 dash 时为 null */
    videoUrl: string | null
    /** dash 双轨（音视频分开，需要 MSE 合成）；走 durl 时为 null */
    dash?: import('./ipc').DashStreamsPayload | null
    /** 正在解析的这个视频的标题（权威值，渲染层不必再去列表里找） */
    title?: string | null
    /** 正在解析的这个视频的封面 */
    pic?: string | null
    /**
     * ★ 视频时长（秒）
     *
     * 搜索接口有些结果不带 `duration`（缓存里是 NULL，列表显示空）。
     * 解析播放地址时一定拿得到，渲染层用它把列表项补上并回写库。
     */
    duration?: number | null
    /** 正在解析的这个视频的清晰度短标签，例如 1080P / 4K */
    quality?: string | null
    /** 清晰度完整描述，例如 1080P 高清 / 1080P 60帧 */
    qualityDesc?: string | null
    /** 实际在播的音质短标签，例如 192K */
    audioQuality?: string | null
    /** 音质完整描述，例如 192K 高音质 */
    audioQualityDesc?: string | null
    /** 这个视频当前可选的清晰度 / 音质 */
    options?: import('./ipc').QualityOptionsPayload | null
    /** 这条是不是本地视频文件（渲染层据此决定失败时弹「重新定位」） */
    isLocal?: boolean
    /** 机器可读错误码（`LOCAL_MISSING` = 本地文件不存在），文案在 `error` 里 */
    code?: ResolveFailureCode
    /** 错误细节（本地文件丢失时是原本的绝对路径） */
    detail?: string
    error?: string
  }>
  /** 解析各大音乐平台的歌单分享链接（移植自 LX 的 musicSdk） */
  getPlaylistDetail: (
    params: import('./musicSdk').GetPlaylistDetailParams,
  ) => Promise<import('./ipc').IpcChannelMap['music:getPlaylistDetail']['result']>
  /** 拖入歌单链接：导入（已有则同步）并设为当前 —— 会写库 */
  importMusicPlaylist: (url: string) => Promise<import('./ipc').IpcChannelMap['music:importPlaylist']['result']>
  /**
   * 拖入单曲链接：追加进指定歌单（`playlistId` 为空 = 默认歌单）并把它设为当前
   *
   * 会写库。拖动导入时由调用方传「当前歌单」的 id。
   */
  importMusicSong: (
    url: string,
    playlistId?: string,
  ) => Promise<import('./ipc').IpcChannelMap['music:importSong']['result']>
  /** 把一整张歌单 / 一首单曲**并进**指定的本地歌单（不新建歌单） */
  importMusicIntoPlaylist: (
    playlistId: string,
    url: string,
  ) => Promise<import('./ipc').IpcChannelMap['music:importIntoPlaylist']['result']>
  // #endregion

  // #region 歌单 / 缓存
  /** 读取歌单集合（多歌单） */
  getPlaylists: () => Promise<import('./playlist').PlaylistStoreData>
  /** 整体保存歌单集合（增删改后调用） */
  savePlaylists: (
    params: import('./playlist').PlaylistSaveParams,
  ) => Promise<import('./playlist').PlaylistStoreData>
  /** 同步指定歌单，返回每个歌单的结果 */
  syncPlaylists: (ids: string[]) => Promise<import('./playlist').SyncResult[]>
  /**
   * 把平台歌单转成本地歌单（不可逆）
   *
   * 返回的记录 **id 已经变了**（`pl_<uuid>`），调用方要用它替换本地那份，
   * 并把 `currentId` 一起重映射。
   */
  convertPlaylistToLocal: (id: string) => Promise<import('./playlist').PlaylistRecord>
  clearCache: () => Promise<boolean>
  /** 缓存统计（视频条数 / 近似占用字节） */
  getCacheStats: () => Promise<import('./cache_stats').CacheStats>
  /** 手动触发一次过期清理（只清播放地址，不删行） */
  pruneCache: () => Promise<import('./cache_stats').CacheStats>
  // #endregion

  // #region某站视频列表（收藏夹 / 合集 / 系列）
  /** 识别用户粘贴的链接是哪种列表（失败返回 null） */
  parseListInput: (text: string) => Promise<import('./playlist').ParsedListInput | null>
  /** 拖入识别：音乐歌单 /某站列表 / 单条视频 / 没认出来（不联网、不写库） */
  classifyDrop: (text: string) => Promise<import('./playlist').DropInputTarget>
  /** 「我创建的收藏夹」——导入弹窗里的选集入口（需要登录；`cover` 给封面网格用） */
  fetchMyFavFolders: () => Promise<
    Array<{ id: string; title: string; count: number; cover: string | null }>
  >
  /** 「订阅合集」（我收藏的别人做的合集；需要登录） */
  fetchMySubLists: () => Promise<
    Array<{
      kind: 'season' | 'series'
      id: string
      mid: string
      title: string
      count: number
      cover: string | null
    }>
  >
  /** 全部视频列表 */
  getVideoLists: () => Promise<import('./playlist').VideoListRecord[]>
  /** 导入一个列表（内部拉取 + 落库，几百条会跑几秒） */
  addVideoList: (input: {
    kind: import('./playlist').VideoListKind
    sourceId: string
    mid?: string
  }) => Promise<{
    record: import('./playlist').VideoListRecord
    skipped: number
    /** 库里原来就有这个列表（这次走的其实是同步） */
    existed: boolean
  }>
  removeVideoList: (id: string) => Promise<boolean>
  /** 新建本地列表（名字为空时自动叫「本地列表」「本地列表2」…） */
  createLocalVideoList: (name?: string) => Promise<import('./playlist').VideoListRecord>
  /** 给列表改名（**只有本地列表**能改：平台列表的名字是远端的投影） */
  renameVideoList: (id: string, name: string) => Promise<boolean>
  /**
   * 「添加视频」第一步：解析成预览数据（**不写库**）
   *
   * 单条返回视频详情；合集 / 收藏夹 / 系列返回「列表详情 + 每条视频」。
   */
  previewVideoImport: (input: string) => Promise<import('./playlist').VideoImportPreview>
  /** 第二步（单条）：把确认过的那一条放进本地列表（置顶） */
  addVideoListItem: (
    id: string,
    item: import('./playlist').VideoMetaInput,
  ) => Promise<import('./ipc').IpcChannelMap['videolists:addItem']['result']>
  /** 第二步（批量）：把确认过的一批追加到本地列表末尾 */
  addVideoListItems: (
    id: string,
    items: import('./playlist').VideoMetaInput[],
  ) => Promise<import('./ipc').IpcChannelMap['videolists:addItems']['result']>
  /** 平台列表 → 本地列表（换 id，不是复制） */
  convertVideoListToLocal: (
    id: string,
  ) => Promise<import('./ipc').IpcChannelMap['videolists:convertToLocal']['result']>
  /** 设置同步方式（`manual` = 参与「全部同步」，`off` = 只能手动点） */
  /** 设置同步方式：`off` 手动 / `startup` 启动时 / `interval` 定时（带间隔） */
  setVideoListSyncMode: (
    id: string,
    mode: import('./playlist').VideoListSyncMode,
    intervalMs?: number,
  ) => Promise<boolean>
  /** 拖入单条视频：放进指定列表（`listId` 为空 = 默认列表），返回落点供播放 */
  addVideoItemToDefault: (
    input: string,
    listId?: string,
  ) => Promise<import('./ipc').IpcChannelMap['videolists:addItemToDefault']['result']>
  /** 拖入本地视频文件：登记 + 挂进指定列表（`listId` 为空 = 默认列表） */
  importLocalVideoFiles: (
    paths: string[],
    listId?: string,
  ) => Promise<import('./ipc').IpcChannelMap['videolists:importLocal']['result']>
  /** 左栏（列表本身）拖动排序：传完整顺序 */
  reorderVideoLists: (ids: string[]) => Promise<boolean>
  /** 条目拖动排序：收藏条目由主进程锁在最前 */
  reorderVideoListItems: (id: string, bvids: string[]) => Promise<boolean>
  /**
   * 拖进来的 `File` → 真实磁盘路径（Electron 32 起 `File.path` 已移除）
   *
   * **同步**、无 IPC：preload 内部查一下拖拽数据里的系统路径。
   * 拿不到返回空串，调用方当「没认出」处理。
   */
  getPathForFile: (file: File) => string
  /** 从列表里删掉一条 */
  removeVideoListItem: (id: string, bvid: string) => Promise<boolean>
  /** 收藏 / 取消收藏（收藏 = 置顶；取消收藏位置不动） */
  setVideoListItemFavorite: (id: string, bvid: string, favorite: boolean) => Promise<void>
  /** 加载下一页（懒加载） */
  loadMoreVideoListPage: (
    id: string,
  ) => Promise<import('./playlist').VideoListPageResult>
  syncVideoList: (id: string) => Promise<import('./playlist').VideoListSyncResult>
  /** 取列表条目（已在库里，不联网） */
  getVideoListItems: (id: string) => Promise<import('./playlist').VideoListItem[]>
  // #endregion

  // #region 播放状态（**不是设置**：它存数据库，不存 setting.json）
  /** 读「上次在播哪条线的哪个列表」 */
  getPlaybackSource: () => Promise<import('./playback').PlaybackSource>
  /** 切源（不带进度；播放过程中由 `savePlaybackProgress` 顺带写） */
  setPlaybackSource: (
    kind: import('./playback').PlaybackSourceKind | '',
    id: string,
  ) => Promise<void>
  /** 上报「切到哪一条」（视频列表 / 歌单共用的唯一写入口，只在切歌时调） */
  savePlaybackProgress: (progress: import('./playback').PlaybackProgress) => Promise<void>
  /** 上报「播到第几秒」（每秒一次，只写一个小文件，不进库） */
  savePlaybackPosition: (position: import('./playback').PlaybackPosition) => Promise<void>
  // #endregion

  // #region 本地视频文件（丢了之后怎么救）
  /** 弹系统对话框选一个视频文件；用户取消返回空串（不是错误） */
  pickLocalVideo: (currentPath?: string) => Promise<string>
  /**
   * 重新定位某条本地视频
   *
   * 只改路径、**bvid 不变**：列表顺序、收藏、续播位置都原样保留。
   */
  relocateLocalVideo: (
    bvid: string,
    newPath: string,
  ) => Promise<import('./ipc').IpcChannelMap['local:relocate']['result']>
  /** 文件此刻还在不在（用于区分「文件丢了」和「解码不支持」） */
  localVideoExists: (bvid: string) => Promise<{ exists: boolean; filePath: string | null }>
  // #endregion

  // #region 窗口
  winMinimize: () => Promise<void>
  winMaximize: () => Promise<void>
  winClose: () => Promise<void>
  /** ★ 真正退出应用（不受「关闭到托盘」影响）—— 定时关闭用它 */
  winQuit: () => Promise<void>
  winIsMaximized: () => Promise<boolean>
  winToggleFullscreen: () => Promise<boolean>
  winIsFullscreen: () => Promise<boolean>
  winStartDrag: () => Promise<DragOffset | null>
  winMoveWindow: (x: number, y: number) => Promise<void>
  winGetScreenWorkArea: () => Promise<ScreenWorkArea | null>
  onMaximized: (cb: (val: boolean) => void) => RemoveListener
  onFullscreen: (cb: (val: boolean) => void) => RemoveListener
  // #endregion

  // #region 应用
  /** 用系统默认浏览器打开链接（只允许 http/https） */
  openExternal: (url: string) => Promise<boolean>
  /** 「配置文件位置」：当前生效的目录 + 三种来源各自的路径 */
  getDataDir: () => Promise<import('./dataDir').DataDirInfo>
  /** 改「配置文件位置」（**下一次启动生效**）；目录不可写时返回 `ok:false` */
  setDataDir: (choice: {
    mode: import('./dataDir').DataDirMode
    customPath: string
  }) => Promise<{ ok: boolean; error?: string }>
  /** 弹系统文件夹选择框；取消返回 null */
  pickDataDir: () => Promise<string | null>
  /** 重启应用 */
  relaunchApp: () => Promise<void>
  // #endregion

  // #region 壁纸
  wallpaperToggle: () => Promise<boolean>
  wallpaperIsEnabled: () => Promise<boolean>
  onWallpaperAudioOnly: (cb: (enabled: boolean) => void) => RemoveListener
  onWallpaperState: (cb: (enabled: boolean) => void) => RemoveListener
  /** 壁纸模式不可用时收到原因（原生层加载失败 / 找不到桌面壁纸层等），用于给用户提示 */
  onWallpaperUnavailable: (cb: (reason: string) => void) => RemoveListener
  // #endregion

  // #region 检查更新
  /**
   * 手动检查更新（「关于」里的按钮）
   *
   * 比的是**构建指纹**（`app.asar` 的 sha256），不是版本号 —— 见 `types/update.ts`。
   * 失败时 `error` 有值（自动检查则完全静默，不会弹任何东西）。
   */
  checkUpdate: () => Promise<import('./update').UpdateCheckResult>
  /** 本机信息：版本号 + 构建指纹前 12 位 */
  getUpdateInfo: () => Promise<import('./update').UpdateInfo>
  /** 「以后再说」：同一份指纹不再主动弹 */
  dismissUpdate: (sha256: string) => Promise<void>
  /** 主进程自动检查到新版本时通知界面 */
  onUpdateAvailable: (
    cb: (info: import('./update').UpdateAvailablePayload) => void,
  ) => RemoveListener
  // #endregion
}
