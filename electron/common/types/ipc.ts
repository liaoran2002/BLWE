/**
 * IPC 类型工具 —— 主 / 渲染进程共用
 *
 * 参考 LX Music 的 src/common/types/ipc_main.d.ts 与 ipc_renderer.d.ts
 *
 * 设计要点：
 * 1. 所有 invoke 统一走「单个 payload 对象」而不是多参数，
 *    这样主进程与渲染进程的类型签名能一一对应，避免参数顺序写错。
 * 2. 用一个 ChannelMap 集中描述「频道 -> (入参, 返回值)」，
 *    渲染进程侧的 api.updateSetting 就能自动拿到正确的参数与返回值类型，
 *    从而彻底消除手写 api 层的 any。
 */

// 方便调用方直接从本模块拿到配置类型
export type { AppSetting } from './app_setting'

/**
 * 「添加视频」解析出来的信息（主进程 -> 渲染层）
 *
 * 放在这里而不是 import biliApi 的类型：biliApi 是主进程模块，
 * 渲染层的类型链路不该把它拖进来。
 */
export interface ParsedVideoInfo {
  bvid: string
  title: string
  pic: string | null
  author: string | null
  /** 时长（秒） */
  duration: number | null
}

/**
 * dash 双轨（主进程 -> 渲染层）
 *
 * dash 的视频和音频是两条独立的流，只给一条会没有声音，
 * 渲染层用 MSE 把它们合成到同一个 `<video>` 上。
 */
export interface DashStreamsPayload {
  videoUrl: string
  audioUrl: string
  /**
   * ★ 视频轨的**全部候选地址**（主地址 + 所有 `backupUrl`，常规 CDN 优先）
   *
   * 第一个就是 `videoUrl`。卡顿时渲染层按它**换源**（同一清晰度换 CDN），
   * 而不是干等降清晰度 —— 见 `biliApi.ts` 的 `dashUrlsOf`。
   */
  videoUrls: string[]
  /** ★ 音频轨的全部候选地址（第一个就是 `audioUrl`） */
  audioUrls: string[]
  /** SourceBuffer 的 MIME，例如 `video/mp4; codecs="avc1.640032"` */
  videoMime: string
  audioMime: string
  /** dash 总时长（秒）；分片 MP4 的 mvhd 常为 0，MSE 需要它补 MediaSource.duration */
  duration: number | null
  /** 视频轨清晰度代码，便于排查 */
  videoId: number | null
  /** 音频流 id（例如 30280），便于展示 / 切换 */
  audioId: number | null
}

/** 可选档位（清晰度 / 音质），主进程 -> 渲染层 */
export interface QualityOptionPayload {
  id: number
  label: string
  description: string
}

/** 某个视频当前可选的清晰度 / 音质 */
export interface QualityOptionsPayload {
  video: QualityOptionPayload[]
  audio: QualityOptionPayload[]
}

/** IPC 频道契约：channel -> { params, result } */
export interface IpcChannelMap {
  // #region setting（主进程接管配置）
  'setting:get': { params: void; result: import('./app_setting').AppSetting }
  'setting:update': {
    params: Partial<import('./app_setting').AppSetting>
    result: import('./app_setting').AppSetting
  }
  'setting:reset': { params: void; result: import('./app_setting').AppSetting }
  // #endregion

  // #region window
  'win:minimize': { params: void; result: void }
  'win:maximize': { params: void; result: void }
  'win:close': { params: void; result: void }
  /**
   * ★ **真正退出应用**（不受「关闭到托盘」影响）
   *
   * 与 `win:close` 的区别：那个走窗口 `close` 事件，`common.closeToTray` 打开时
   * 会被拦成「隐藏到托盘」—— 用它做「定时关闭」会关不掉。这个直接 `app.quit()`。
   */
  'win:quit': { params: void; result: void }
  'win:isMaximized': { params: void; result: boolean }
  'win:toggleFullscreen': { params: void; result: boolean }
  'win:isFullscreen': { params: void; result: boolean }
  'win:startDrag': { params: void; result: DragOffset | null }
  'win:moveWindow': { params: { x: number; y: number }; result: void }
  'win:getScreenWorkArea': { params: void; result: Electron.Rectangle | null }
  // #endregion

  // #region auth
  'auth:startLogin': { params: void; result: void }
  'auth:setLoggedIn': { params: { loggedIn: boolean }; result: void }
  'auth:executeLogout': { params: void; result: void }
  // #endregion

  // #region app
  /** 用系统默认浏览器打开链接（只允许 http/https），返回是否真的打开了 */
  'app:openExternal': { params: { url: string }; result: boolean }
  /** 读「配置文件位置」这一项（当前目录 / 三种来源各自的路径 / 有没有手动选过） */
  'app:getDataDir': { params: void; result: import('./dataDir').DataDirInfo }
  /**
   * 写入「配置文件位置」的选择
   *
   * **下一次启动才生效**（运行中换 userData 等于搬着开着的库跑）。
   * 目录建不出来 / 不可写时直接回 `ok:false`，不写指针 —— 免得下次启动静默回退。
   */
  'app:setDataDir': {
    params: { mode: import('./dataDir').DataDirMode; customPath: string }
    result: { ok: boolean; error?: string }
  }
  /** 弹系统文件夹选择框；用户取消返回 null */
  'app:pickDataDir': { params: void; result: string | null }
  /** 重启应用（改完配置文件位置后用它生效） */
  'app:relaunch': { params: void; result: void }
  // #endregion

  // #region 检查更新
  /**
   * 手动检查更新（「关于」里那个按钮）
   *
   * 和自动检查走同一套逻辑，区别只有一处：**失败要说出来**。
   * 自动检查连不上 GitHub 时是完全静默的（国内网络常见），
   * 而用户主动点了按钮还什么都不显示，他会以为按钮坏了。
   */
  'update:check': { params: void; result: import('./update').UpdateCheckResult }
  /** 本机信息：版本号 + 构建指纹（「关于」里显示） */
  'update:info': { params: void; result: import('./update').UpdateInfo }
  /** 用户点了「以后再说」：同一份指纹不再主动弹（下次发新版才再提示） */
  'update:dismiss': { params: { sha256: string }; result: void }
  // #endregion

  // #region bilibili api
  'api:getUserInfo': { params: void; result: UserInfo }
  'api:searchSong': {
    params: {
      /** 歌名（**纯歌名**，不含歌手） */
      song: string
      /** 歌手（多个用「、」连接）；未知传空串。**与歌名分开传** */
      singer: string
      /** 视频列表的刷新按钮：绕过缓存真的重搜（同时会与旧条目合并，保住已解析的地址） */
      skipCache?: boolean
    }
    result: { data: unknown }
  }
  /** 「添加视频」：解析某站链接 / BV 号，取回标题、封面、UP 主 */
  'api:parseVideo': { params: { input: string }; result: ParsedVideoInfo }
  /**
   * 收藏 / 取消收藏某个视频
   *
   * 返回**收藏后的完整 bvid 列表**（而不是 void）：收藏会重排顺序，
   * 界面拿列表直接刷新就行，不用自己猜「它现在排第几」——
   * 顺序由主进程的 `videos.ord` 决定，只有它知道权威结果。
   */
  'api:setFavorite': {
    params: { cacheKey: string; bvid: string; favorite: boolean }
    result: { favorites: string[] }
  }
  /*
   * 没有 `api:getFavoriteBvids`（下面这条是另一件事，别混起来读）。
   *
   * 收藏状态**跟着搜索结果一起回来**（`favorites` 字段由主进程合并时标注），
   * 渲染层直接从 `videoList` 读就行；收藏 / 取消收藏后 `api:setFavorite`
   * 会返回最新的收藏列表。独立查收藏的通道从加进来就没被调用过，已删。
   */
  /**
   * ★ 补一条视频的**时长**（只改 `videos.duration`，不动顺序与其它字段）
   *
   * 为什么需要它：某站搜索接口有些结果**不带 `duration`**，缓存里就是 NULL，
   * 视频列表那一行显示空秒数。而这条视频一旦真的开始播放，时长一定能拿到
   * （view 响应 / `<video>` 元素上都有），顺手补进库，下次打开就正常了。
   *
   * 不用 `api:setFavorite` 代劳：那个是收藏语义（还会改 `ord` 把条目置顶）。
   */
  'api:fillVideoDuration': {
    params: { cacheKey: string; bvid: string; duration: number }
    result: void
  }
  /** 某首歌上次播的视频 bvid；没有记录返回 null（调用方回落到搜索结果第一条） */
  'api:getSelectedBvid': { params: { cacheKey: string }; result: string | null }
  'api:rememberSongVideo': { params: { cacheKey: string; bvid: string }; result: void }
  'api:resolveVideo': {
    params: {
      bvid: string
      keyword?: string
      skipCache?: boolean
      /** 强制不用 dash（dash 播放失败后兜底成 durl 720P） */
      noDash?: boolean
      /** 指定清晰度（qn）；不传则用设置里的默认值 */
      qn?: number
      /** 指定音质（dash 音频流 id）；不传则用设置里的默认值 */
      audioId?: number
    }
    result: {
      /** durl（渐进式 mp4）地址；走 dash 时为 null */
      videoUrl: string | null
      /** dash 双轨（音视频分开，需要 MSE 合成）；走 durl 时为 null */
      dash?: DashStreamsPayload | null
      /** 正在解析的这个视频的标题（权威值，渲染层不必再去列表里找） */
      title?: string | null
      /** 正在解析的这个视频的封面 */
      pic?: string | null
      /**
       * ★ 视频时长（秒）
       *
       * 搜索接口**有些结果不带 `duration`**，缓存里就存成 NULL，
       * 视频列表那一行会显示空秒数。解析播放地址时一定拿得到（view 响应里有），
       * 所以回传给渲染层，让它补上列表项并回写库。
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
      /** 这个视频当前可选的清晰度 / 音质（用于播放器上的切换菜单） */
      options?: QualityOptionsPayload | null
      /**
       * 正在解析的是**本地文件**（`lf_` 条目）
       *
       * 渲染层不自己看 bvid 前缀（那是主进程的命名细节）：它只需要知道
       * 「这条播不了的时候该不该弹『重新定位文件』」。本地文件的失败面
       * 和某站条目完全不同 —— 没有网络、没有风控、没有失效条目，只有
       * 「文件不在了」和「解不出来」两种。
       */
      isLocal?: boolean
      /**
       * 机器可读的错误码（给人看的那句话在 `error` 里）
       *
       * - `LOCAL_MISSING`：本地文件不存在（路径在 `detail` 里），值得弹修复入口；
       * - 只有 `UNAVAILABLE` 表示平台明确确认单条失效。
       */
      code?: ResolveFailureCode
      /** 错误细节（目前只有 `LOCAL_MISSING` 用：文件原本的绝对路径） */
      detail?: string
      error?: string
    }
  }
  // #endregion

  // #region某站视频列表（收藏夹 / 合集 / 系列）
  /**
   * 识别用户粘贴的链接是哪种列表
   *
   * 先识别、再去拉内容：识别失败时能直接告诉用户「这不是列表链接」，
   * 而不是拿空 id 去打接口换一个看不懂的错误。
   */
  'api:parseListInput': {
    params: { text: string }
    result: import('./playlist').ParsedListInput | null
  }
  /** 「我创建的收藏夹」（导入弹窗里的选集入口；需要登录） */
  'api:myFavFolders': {
    params: void
    /** `cover` 供界面的封面网格用（协议相对地址，渲染层补协议） */
    result: Array<{ id: string; title: string; count: number; cover: string | null }>
  }
  /**
   * 「订阅合集」（我**收藏的**别人做的合集；需要登录）
   *
   * 和「我创建的收藏夹」并列的另一类来源。数据来自 `x/v3/fav/folder/collected/list`，
   * 里面 `type = 21` 的才是合集；`mid` 是**作者**的 mid，拉合集内容必须带它。
   */
  'api:mySubLists': {
    params: void
    result: Array<{
      kind: 'season' | 'series'
      id: string
      mid: string
      title: string
      count: number
      cover: string | null
    }>
  }
  /**
   * 拖入窗口的内容是什么（音乐歌单 /某站列表 / 单条视频 / 没认出来）
   *
   * 纯识别、**不联网也不写库**：拖入时要先知道「该切到哪个工作区」，
   * 这一步必须快到用户松手就出结果。真正的导入由调用方接着调对应接口。
   */
  'api:classifyDrop': {
    params: { text: string }
    result: import('./playlist').DropInputTarget
  }
  /**
   * 导入一个音乐歌单（**已有就同步**）
   *
   * 解析在主进程（`resolvePlaylist`），落库也在主进程：按 `平台_歌单id`
   * 或原始链接找已有记录 —— 找到就只刷新曲目，**保留**名字 / 同步设置 / 播放位置；
   * 找不到才新建。渲染层拿到的 `existed` 只用来决定提示语「已导入」还是「已同步」。
   */
  'music:importPlaylist': {
    params: { url: string }
    result: { record: import('./playlist').PlaylistRecord; existed: boolean }
  }
  /**
   * 导入**单曲**：追加进默认歌单（已在里面就只定位过去）
   *
   * 落点永远是默认歌单 —— 拖进来一首歌的意图是「我想听这首」，
   * 不该因此建一个新歌单出来。默认歌单由主进程保证存在（没有就现建，且删不掉）。
   *
   * `added` 区分「新加进去的」和「本来就在里面的」，只影响提示语；
   * `index` 是它最终落在第几首（主进程顺手把播放位置写成它，
   * 渲染层拿这个 id 去 `onPlaylistSwitch` 就能从这一首起播）。
   */
  /**
   * 把一整张歌单 / 一首单曲并进**指定的本地歌单**
   *
   * 和 `music:importPlaylist`（导入成新歌单）不同：这条是「往已有歌单里加歌」，
   * 拖到右半边「当前歌单」时走的就是它。
   */
  'music:importIntoPlaylist': {
    params: { playlistId: string; url: string }
    result: { added: number; duplicated: number; name: string; kind: 'song' | 'playlist' }
  }
  'music:importSong': {
    /** `playlistId` 为空 = 默认歌单；拖动导入时会传「当前歌单」的 id */
    params: { url: string; playlistId?: string }
    result: {
      record: import('./playlist').PlaylistRecord
      index: number
      added: boolean
      /** 这首歌的歌名 —— 提示语要能说出「加的是哪首」，不能只说「已加入默认歌单」 */
      songName: string
    }
  }
  /** 全部视频列表（侧边栏 / 管理弹窗） */
  'videolists:list': {
    params: void
    result: import('./playlist').VideoListRecord[]
  }
  /**
   * 导入（内部拉取 + 落库，几百条会跑几秒）
   *
   * 同一个列表重复导入会**命中同一行**并走同步那套合并规则（收藏 / 手动添加的条目保留），
   * 所以「拖入一个已经存在的列表」等价于「先同步一下」。
   * `existed` 是给提示语用的（「已导入」还是「已同步」）。
   */
  'videolists:add': {
    params: {
      kind: import('./playlist').VideoListKind
      sourceId: string
      mid?: string
    }
    result: {
      record: import('./playlist').VideoListRecord
      skipped: number
      existed: boolean
    }
  }
  'videolists:remove': { params: { id: string }; result: boolean }
  /** 新建一个**本地列表**（没有远端来源，条目靠手动添加；名字为空则自动编号） */
  'videolists:createLocal': {
    params: { name?: string }
    result: import('./playlist').VideoListRecord
  }
  /** 给列表改名（**只有本地列表**能改：平台列表的名字是远端的投影） */
  'videolists:rename': { params: { id: string; name: string }; result: boolean }
  /**
   * 「添加视频」**第一步**：解析链接，返回预览数据（**不写库**）
   *
   * 单条视频返回视频详情；合集 / 收藏夹 / 系列链接返回「列表详情 + 每条视频」。
   * 界面拿它画确认框，用户点确定后再走 `videolists:addItem` / `videolists:addItems`。
   *
   * 为什么不让落库接口自己解析：合集要几十个分页请求、几秒钟，
   * 确认之后再拉一遍既慢又容易撞 412。
   */
  'videolists:previewImport': {
    params: { input: string }
    result: import('./playlist').VideoImportPreview
  }
  /**
   * 「添加视频」**第二步**（单条）：把确认过的那一条放进本地列表（置顶）
   *
   * 只对**本地列表**开放；平台列表的条目由远端决定。
   */
  'videolists:addItem': {
    params: { id: string; item: import('./playlist').VideoMetaInput }
    result: {
      listId: string
      listName: string
      added: number
      existed: number
    }
  }
  /**
   * 「添加视频」**第二步**（批量）：把确认过的一批追加到本地列表**末尾**
   *
   * 只增不删；已在列表里的按 bvid 跳过。
   */
  'videolists:addItems': {
    params: { id: string; items: import('./playlist').VideoMetaInput[] }
    result: {
      listId: string
      listName: string
      added: number
      existed: number
    }
  }
  /**
   * 平台列表 → 本地列表（**换 id**，不是复制）
   *
   * 转换后这个列表与远端断开：可改名、可增删条目，不再参与同步。
   */
  'videolists:convertToLocal': {
    params: { id: string }
    result: { id: string; name: string }
  }
  /**
   * 设置同步方式（与音乐歌单同一套语义）
   *
   * `off` 手动同步 / `startup` 每次启动时同步 / `interval` 定时自动同步。
   * `intervalMs` 只在 `interval` 时有用。
   */
  'videolists:setSyncMode': {
    params: { id: string; mode: import('./playlist').VideoListSyncMode; intervalMs?: number }
    result: boolean
  }
  /** 从列表里删掉一条（只删关系，不动 `videos` 的地址缓存） */
  'videolists:removeItem': { params: { id: string; bvid: string }; result: boolean }
  /**
   * 「拖入单条视频」的落点：加进**默认列表**并返回它
   *
   * 为什么不让渲染层先问「默认列表是哪个」再调 `addItem`：
   * 哪一个是默认列表、没有时要不要现建一个，都是**数据层的事**（设置项 + 建表），
   * 渲染层不该知道。这里一次调用搞定，返回 `listId` 供它去播放。
   */
  'videolists:addItemToDefault': {
    /** `listId` 为空 = 默认列表 */
    params: { input: string; listId?: string }
    result: {
      listId: string
      listName: string
      item: import('./playlist').VideoListItem
    }
  }
  /**
   * 「拖入本地视频文件」：登记 + 挂进默认列表（整批置顶）
   *
   * 和 `addItemToDefault` 是同一件事的另一种入参 —— 落点、置顶规则、
   * 续播全都一样，只有「地址从哪来」不同（那边是某站解析，这边是文件路径）。
   *
   * `url` 由主进程拼好（`blwe-media://local/<bvid>`）随条目一起给渲染层：
   * 渲染层拿它去**探针**（`<video preload="metadata">` 读时长、顺便实测能不能播），
   * 不该由它自己拼协议名 —— 协议名是主进程的实现细节。
   */
  'videolists:importLocal': {
    /** `listId` 为空 = 默认列表 */
    params: { paths: string[]; listId?: string }
    result: {
      listId: string
      listName: string
      items: Array<import('./playlist').VideoListItem & { url: string }>
      /** 没进列表的（不是视频 / 文件读不到），带原因给界面拼提示 */
      skipped: Array<{ path: string; reason: string }>
    }
  }
  /** 收藏 / 取消收藏某一条：收藏会**置顶**，取消收藏位置不动 */
  'videolists:setFavorite': {
    params: { id: string; bvid: string; favorite: boolean }
    result: void
  }
  /**
   * 加载下一页（懒加载）
   *
   * 平台列表只先拉第 1 页，剩下的靠这个一页一页补：界面上「还有 N 条未加载」、
   * 滚到底、播放快到头，都走它。本地列表没有远端，调用会报错。
   */
  'videolists:loadMore': {
    params: { id: string }
    result: import('./playlist').VideoListPageResult
  }
  /** 重新同步（重新拉列表；播放位置由主进程按 bvid 重定位） */
  'videolists:sync': {
    params: { id: string }
    result: import('./playlist').VideoListSyncResult
  }
  /** 左栏拖动排序（传完整顺序） */
  'videolists:reorder': { params: { ids: string[] }; result: boolean }
  /** 条目拖动排序（收藏条目由主进程锁在最前） */
  'videolists:reorderItems': { params: { id: string; bvids: string[] }; result: boolean }
  /**
   * 取某个列表的条目（**已在库里，不联网**）
   *
   * 但对**本地文件**条目会顺手 `stat` 一次，回填 `missing` —— 打开视频管理时
   * 就能看见哪几条文件已经不在，而不是等播到它才失败。某站条目一次 IO 都不做。
   */
  'videolists:getItems': {
    params: { id: string }
    result: import('./playlist').VideoListItem[]
  }
  /** 记录播到第几条 */
  // #endregion

  // #region 播放状态（**不是设置**：它在库里，不在 setting.json）
  /** 读「上次在播哪条线的哪个列表的第几条」（三样都在 `playback_state` 那一行） */
  'playback:get': { params: void; result: import('./playback').PlaybackSource }
  /** 切源（只在切换播放源时用，播放过程中由 `playback:progress` 顺带写） */
  'playback:setSource': {
    params: { kind: import('./playback').PlaybackSourceKind | ''; id: string }
    result: void
  }
  /** 上报「切到哪一条」：写 `playback_state` 的 kind / id / index（只在切歌时调） */
  'playback:progress': { params: import('./playback').PlaybackProgress; result: void }
  /** 上报「播到第几秒」：只写 userData/last_position 小文件（每秒一次） */
  'playback:position': { params: import('./playback').PlaybackPosition; result: void }
  // #endregion

  // #region 本地视频文件（丢了之后怎么救）
  /**
   * 弹系统的「打开文件」对话框选一个视频文件
   *
   * 放主进程是因为渲染层拿不到 `dialog`；`currentPath` 只用来把对话框的
   * 起始目录定在文件原来所在的那个文件夹，省得用户从盘符开始点。
   * 用户取消返回空串（**不是错误**，调用方静默即可）。
   */
  'local:pickVideo': { params: { currentPath?: string }; result: string }
  /**
   * 重新定位：把某条本地视频指向新路径
   *
   * 只改 `videos.durl_url`，**bvid 不变** —— 列表顺序、收藏、续播位置全部原样保留
   * （理由见 `utils/localVideo.ts` 的 `relocateLocalVideo`）。
   */
  'local:relocate': {
    params: { bvid: string; newPath: string }
    result: {
      ok: boolean
      bvid: string
      title: string
      /** 新路径本身已经有一条别的记录（同一文件曾从新位置拖进来过） */
      duplicate: boolean
      error?: string
    }
  }
  /**
   * 这条本地视频的文件此刻还在不在
   *
   * 渲染层在 `<video>` 报错**之后**问这一句，用来分开两种失败：
   *  - 文件没了 → 弹「重新定位 / 移除」；
   *  - 文件还在 → 是解码不支持（HEVC / 10bit / mkv），说清原因就行，别误报成丢失。
   */
  'local:exists': {
    params: { bvid: string }
    result: { exists: boolean; filePath: string | null }
  }
  // #endregion

  // #region 音乐平台歌单解析（移植自 LX 的 musicSdk）
  /**
   * 解析歌单
   *
   * 返回的是**主进程加工好的成品**，渲染层不需要自己拼任何东西：
   *
   *  - `songs` 是 **`PlaylistSong[]`**（与库里同一形态：`duration` 是秒、
   *    `album` 而非 `albumName`、**带 `platformId`**）；
   *  - `id` 是**拼好的歌单主键**（`平台_平台歌单id`，如 `tx_8153225605`）
   *    —— 渲染层直接拿它当 `PlaylistRecord.id` 用。
   *
   * 音源的 `listId` **不透出**（只用于主进程拼 `id`）。
   *  见 `main/ipc/music.ts`。
   */
  'music:getPlaylistDetail': {
    params: import('./musicSdk').GetPlaylistDetailParams
    result: Omit<import('./musicSdk').PlaylistDetail, 'songs' | 'listId'> & {
      songs: import('./playlist').PlaylistSong[]
      /**
       * 拼好的歌单主键；**音源没给 `listId` 时为 `null`**
       * （那时渲染层退化成随机 id —— 手动新建的歌单走那条路）
       */
      id: string | null
    }
  }
  // #endregion

  // #region playlist
  /** 读取歌单集合 */
  'playlists:get': { params: void; result: import('./playlist').PlaylistStoreData }
  /** 整体保存歌单集合（增删改后调用） */
  'playlists:save': {
    params: import('./playlist').PlaylistSaveParams
    result: import('./playlist').PlaylistStoreData
  }
  /** 同步指定歌单（重新解析曲目；重复歌曲由主进程固定去重） */
  'playlists:sync': {
    params: { ids: string[] }
    result: import('./playlist').SyncResult[]
  }
  /**
   * 把平台歌单转成本地歌单（不可逆）
   *
   * 会换一个新 id（`pl_<uuid>`），旧 id 在同一事务里废弃 ——
   * 主进程会顺带把 `currentId` 指到新 id，渲染层拿返回值更新本地副本。
   */
  'playlists:convertToLocal': {
    params: { id: string }
    result: import('./playlist').PlaylistRecord
  }
  // #endregion

  // #region cache
  /** 清空全部缓存（videos + song_meta：收藏与播放地址一起清） */
  'cache:clearAll': { params: void; result: boolean }
  /** 缓存统计（视频条数 / 近似占用字节） */
  'cache:getStats': {
    params: void
    result: import('./cache_stats').CacheStats
  }
  /** 手动触发一次过期清理（**只清播放地址，不删行**） */
  'cache:prune': {
    params: void
    result: import('./cache_stats').CacheStats
  }
  // #endregion

  // #region wallpaper / tray
  'wallpaper:toggle': { params: void; result: boolean }
  'wallpaper:isEnabled': { params: void; result: boolean }
  'tray:updateState': { params: TrayState; result: void }
  /** 自绘托盘菜单：取一次当前状态（播放 / 循环 / 登录 / 壁纸） */
  'trayMenu:getState': { params: void; result: TrayMenuState }
  /** 自绘托盘菜单：执行一个动作；value 用于进度（0~1）与音量（0~100） */
  'trayMenu:action': { params: { action: TrayMenuAction; value?: number }; result: void }
  /** 自绘托盘菜单：页面量好自己的高度后回报，主进程据此定位并显示 */
  'trayMenu:ready': { params: { height: number }; result: void }
  /** 自绘托盘菜单：收起 */
  'trayMenu:close': { params: void; result: void }
  /**
   * 任务栏播放进度
   *
   * progress 0~1；小于 0 表示清除进度条。paused 为真时 Windows 会画成「已暂停」样式。
   */
  'window:setProgress': { params: { progress: number; paused: boolean }; result: void }
  // #endregion
}

/** 可从 ChannelMap 推导出的合法频道名 */
export type IpcChannel = keyof IpcChannelMap

/** 取某频道的入参类型 */
export type IpcParams<C extends IpcChannel> = IpcChannelMap[C]['params']
/** 取某频道的返回值类型 */
export type IpcResult<C extends IpcChannel> = IpcChannelMap[C]['result']

/**
 * 主进程 -> 渲染进程的广播频道契约
 */
export interface IpcEventMap {
  /** 配置更新广播（多窗口同步的核心） */
  'setting:update': Partial<import('./app_setting').AppSetting>
  'auth:logout': void
  'auth:loginSuccess': void
  'tray:playControl': void
  'tray:prev': void
  'tray:next': void
  'tray:toggleMode': void
  'tray:showPlaylist': void
  /** 托盘「定时」：回到窗口模式后打开定时面板 */
  'tray:showSleepTimer': void
  'tray:showLogoutConfirm': void
  /**
   * 左键点了托盘图标：让界面解锁
   *
   * 锁定状态只在渲染层，主进程不知道也不该去猜，所以这里只是「通知一下」，
   * 渲染层没锁就什么都不做（`toggleLock(false)` 本身是幂等的）。
   */
  'tray:unlock': void
  /** 托盘菜单拖动进度条：payload 是 0~1 的比例 */
  'tray:seek': number
  /** 托盘菜单调音量：payload 是 0~100 */
  'tray:volume': number
  /** 托盘菜单点音量图标：静音开关 */
  'tray:toggleMute': void
  'wallpaper:state': boolean
  'wallpaper:audioOnly': boolean
  /**
   * 壁纸模式不可用（原生层加载失败 / 找不到 WorkerW 等）
   *
   * 以前这种情况是完全静默的：点了按钮没反应、也没有任何日志，
   * 用户根本不知道是「环境不支持」还是「程序坏了」。现在把原因报给渲染层弹提示。
   */
  'wallpaper:unavailable': string
  'window:maximized': boolean
  'window:fullscreen': boolean
  /**
   * 自绘托盘菜单弹出状态
   *
   * 为什么要广播：壁纸模式开着鼠标转发，用户点菜单项时壁纸窗口**同时**会收到
   * 一次同坐标的合成点击。菜单打开期间主窗口要靠这个标志把点击吞掉，
   * 免得误触到控制栏。
   */
  'trayMenu:visibility': boolean
  /** 主进程把最新状态推给托盘菜单窗口 */
  'trayMenu:state': TrayMenuState
  /**
   * 发现新版本（只在窗口看得见时广播；壁纸模式/收到托盘里改用系统通知）
   *
   * 判据是**构建指纹不同**（app.asar 的 sha256），不是版本号 —— 见 `types/update.ts`。
   */
  'update:available': import('./update').UpdateAvailablePayload
}

export type IpcEvent = keyof IpcEventMap
export type IpcEventPayload<E extends IpcEvent> = IpcEventMap[E]

/** 取消监听函数 */
export type RemoveListener = () => void

export interface DragOffset {
  offsetX: number
  offsetY: number
}

export interface UserInfo {
  face: string
  name: string
}


export interface TrayState {
  paused?: boolean
  /** 自动暂停原因。手动暂停和恢复播放都传 null。 */
  pauseReason?: import('../playbackPause').PauseReason | null
  /** 当前循环模式（字符串枚举，见 PLAY_LOOP_MODES） */
  loopMode?: string
  /** 当前在播什么（`歌曲名 - 歌手名`），托盘提示与菜单顶部都用它 */
  title?: string
  /** 当前播放位置（秒）——托盘菜单里的进度条要 */
  position?: number
  /** 视频总时长（秒） */
  duration?: number
  /**
   * A/B 区间（秒）—— 托盘菜单只画线，不提供拖动
   *
   * 三项一起带上，缺任意一项主进程就没法算出区间线的位置。
   */
  abEnabled?: boolean
  abA?: number
  abB?: number
  /** 当前音量（0~100） */
  volume?: number
  muted?: boolean
  /**
   * 定时是否在倒计时 + 剩余秒数
   *
   * 托盘菜单里那一项要显示倒计时（到 `0` 变红），而计时器本身在渲染层
   * （它要读 `<video>` 的播放位置，主进程看不到），所以这两项由渲染层一起带上。
   */
  sleepActive?: boolean
  sleepRemainSec?: number
  /**
   * 渲染层认定的登录态
   *
   * 一起带上是防漂移：主进程那份 `isLoggedIn` 只由 `auth:setLoggedIn` 改，
   * 万一哪次没同步到，托盘菜单就会把「退出登录」显示成「登录」。
   */
  isLoggedIn?: boolean
  /**
   * 渲染层算出来的工作区（在播视频列表 = `ov`，在播歌单 = `mv`）
   *
   * 和登录态同一类「防漂移」字段：工作区是**播放源的投影**，只有渲染层算得准
   * （它同时知道 `activeId` 和当前这条是不是视频）。主进程不再自己读设置项，
   * 只拿这个值换菜单文案。
   */
  mode?: 'ov' | 'mv'
}

/**
 * 自绘托盘菜单能执行的动作
 *
 * 菜单是一个迷你控制台：进度条 / 音量 / 上一首 / 播放暂停 / 下一首 / 循环模式，
 * 再加歌单管理/视频管理、壁纸模式、退出登录、退出程序。
 */
export type TrayMenuAction =
  | 'playControl'
  | 'prev'
  | 'next'
  | 'toggleMode'
  | 'showPlaylist'
  /** 定时：回到窗口模式并打开定时面板（和 `showPlaylist` 同一套跳转路径） */
  | 'showSleepTimer'
  | 'toggleWallpaper'
  /** 窗口被收到托盘里时用它把窗口叫回来（菜单里那一项会变成「恢复窗口」） */
  | 'restoreWindow'
  /** 进度条：value = 0~1 的比例 */
  | 'seek'
  /** 音量：value = 0~100 */
  | 'volume'
  /** 静音开关 */
  | 'toggleMute'
  | 'login'
  | 'logout'
  | 'quit'

/** 自绘托盘菜单渲染时要的状态 */
export interface TrayMenuState {
  paused: boolean
  /** 当前循环模式下标（与 PLAY_LOOP_MODES 对应） */
  loopModeIndex: number
  /** 当前循环模式的展示名 */
  loopModeName: string
  isLoggedIn: boolean
  wallpaperEnabled: boolean
  /** 脱离桌面未确认，保留重试入口。 */
  wallpaperRestoreFailed: boolean
  /** 主窗口是不是被藏起来了（关闭到托盘）——菜单那一项要显示「恢复窗口」 */
  windowHidden: boolean
  /** 当前在播什么（`歌曲名 - 歌手名`）；空表示没在播 */
  title: string
  /** 当前播放位置（秒） */
  position: number
  /** 视频总时长（秒） */
  duration: number
  /**
   * A/B 区间循环是否点亮（只有单曲循环下才可能为真）
   *
   * 托盘里**只画不拖**：菜单那条进度条可用宽度不到 150px，一首 3 分钟的歌
   * 约 1.2 秒/像素，拖端点根本拖不准（主界面是 0.3 秒/像素）。
   * 它的用途是「壁纸模式下也能看出正在循环哪一段」—— 那时控制栏和键盘都不可达。
   */
  abEnabled: boolean
  /** A/B 区间起点（秒）；`abEnabled` 为假时无意义 */
  abA: number
  /** A/B 区间终点（秒）；`abEnabled` 为假时无意义 */
  abB: number
  /** 当前音量（0~100） */
  volume: number
  muted: boolean
  /**
   * 当前工作区（渲染层推上来的，= 正在播哪一边）
   *
   * 菜单里那一项「歌单管理 / 视频管理」据此换文案 —— 点开的就是当前工作区的
   * 那个管理弹窗，文案必须和它一致，否则用户会以为点错了。
   */
  mode: 'ov' | 'mv'
  /**
   * 有没有在倒计时（含「已归零、在等视频播完」那段）
   *
   * 菜单里那一项据此决定显示「定时」还是倒计时。
   */
  sleepActive: boolean
  /** 定时剩余秒数；`0` 表示没设定时，或者已经归零（界面用红色 `00:00` 表示后者） */
  sleepRemainSec: number
}

export type ResolveFailureCode = 'LOCAL_MISSING' | 'AUTH_FAILED' | 'RATE_LIMIT' | 'UNAVAILABLE' | 'NETWORK' | 'TIMEOUT' | 'RESOLVE_FAILED'
