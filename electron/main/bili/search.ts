import { isRequestTimeout } from '@common/requestTimeout'
import { rankVideos, baseSongName, splitSongName } from '@common/utils/videoRank'
import { durationToSeconds } from '@common/utils/duration'
import {
  biliGet, checkPlaybackAccess, clearMixinKey, encWbi, getMixinKeyCached, isRateLimitError,
  oldGetW_rid, RateLimitError, VideoRequestError, type BiliResponse, type QueryParams,
} from './request'

const SEARCH_API = 'https://api.bilibili.com/x/web-interface/wbi/search/type'

const getQvId = (): string => {
  const chars = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
  let result = ''
  for (let i = 0; i < 32; i++) {
    result += chars[Math.floor(Math.random() * chars.length)]
  }
  return result
}

const buildSearchParams = (keyword: string, page = 1): QueryParams => ({
  __refresh__: 'true',
  _extra: '',
  ad_resource: '5654',
  category_id: '',
  context: '',
  from_source: '',
  from_spmid: '333.337',
  gaia_vtoken: '',
  highlight: '1',
  keyword,
  order: '',
  /** 页码（从 1 开始）—— 用户要求「结果太少就再查一页」 */
  page: String(page),
  page_size: '42',
  platform: 'pc',
  qv_id: getQvId(),
  search_type: 'video',
  single_column: '0',
  source_tag: '3',
  web_location: '1430654',
  wts: Math.floor(Date.now() / 1000).toString(),
})

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * ⚠️ **时长过滤已经搬到 `@common/utils/videoRank` 了**
 *
 * 原来这里有 `DURATION_TOLERANCE_SEC` / `filterByDuration` / `parseDurationToSeconds`
 * 三件套。新的排序方案把「硬过滤（含时长）→ 分层 → 排序」收在一个地方，
 * 于是时长判断也必须跟着走 —— 否则「过滤」和「排序」会用两套规则，
 * 出现「排序认为该留、过滤已经扔掉」这种自相矛盾。
 *
 * 这里只保留**搜索 + 翻页**（网络部分），过滤与打分的判据全部由 `videoRank` 决定。
 */

/**
 * 某站搜索分区代码（`tids`）
 *
 *  - `''` / `'0'`  → **全站**搜索（不限制分区，音乐视频可能发在任意区）
 *  - `'3'`        → **音乐**区
 *
 * 为什么两种都要试：音乐区里大多是"正经 MV / 官方投稿"，但**翻唱、饭制、
 * 动态歌词排版**这类常发在别的区（生活 / 鬼畜 / 影视）。只搜音乐区会漏掉它们，
 * 只搜全站又容易被无关视频淹没 —— 所以**各搜一轮，取并集**。
 */
const TIDS_ALL = ''
const TIDS_MUSIC = '3'

/**
 * 两次搜索请求之间**强制**的间隔（毫秒）
 *
 * ## 为什么必须有
 *
 * 一首歌要搜 4 轮（全站 / 音乐区 / MV / 括号内容），每次切歌就是 4 个请求；
 * 用户连点几首就是十几个请求打出去 —— 某站**很快就返回 412 风控**。
 *
 * 实测（用最朴素的裸请求验证过）：同一个 IP 前后两个请求，
 * 一个正常返回 200、下一个直接 412。**请求密度**就是触发条件。
 *
 * 500ms 是「用户几乎无感、但足以显著降低被拦概率」的折中：
 * 一整首歌 4 轮 ≈ 1.5 秒额外等待，而切歌本来就要等解析地址。
 */
const SEARCH_THROTTLE_MS = 500

/** 上一次真正发出搜索请求的时间戳（模块级，跨调用共享） */
let lastSearchAt = 0

/**
 * 遵守节流：距上次请求不足 `SEARCH_THROTTLE_MS` 就等够再走
 *
 * 放在**发请求之前**调用，所以「第一个请求」不需要等（`lastSearchAt` 初值 0）。
 */
const throttleSearch = async (): Promise<void> => {
  const wait = lastSearchAt + SEARCH_THROTTLE_MS - Date.now()
  if (wait > 0) await sleep(wait)
  lastSearchAt = Date.now()
}

/**
 * 搜 某站（**单次请求**，不含降级逻辑）
 *
 * ## ★ 没有重试（这是刻意的）
 *
 * 原来失败会递归重试 2 次（各等 1 秒）。那是**有害**的：
 *  - 风控 412 时重试只会加重封禁 —— 某站要的是「停下来」；
 *  - 真网络错误时，上层（渲染层）本来就会重搜，重试是重复劳动；
 *  - 一首歌 4 轮 × 每轮重试 2 次 = 最坏 12 个请求，正是被风控的元凶。
 *
 * 现在**单次尝试，失败就抛**（`RateLimitError` 单独标记 412），
 * 由上层决定「是提示用户别切太快，还是当作网络错误重搜」。
 *
 * ## ★ 也**不翻页**（`page` 参数保留但调用方只传 1）
 *
 * 翻页会成倍放大请求数。五轮降级本来就覆盖了「换词再找」的需求，
 * 再叠加翻页就太密了。
 *
 * @param keyword 搜索词
 * @param page 页码（**调用方只传 1**；保留参数是为了签名与可读性）
 * @param tids 分区代码；**缺省 = 全站**（`''` 时不会往请求里塞 `tids`）
 */
export async function searchSong(
  keyword: string,
  page = 1,
  tids: string = TIDS_ALL,
): Promise<BiliResponse> {
  /** 节流：与上一个请求至少隔 `SEARCH_THROTTLE_MS` */
  await throttleSearch()

  const mixinKey = await getMixinKeyCached()

  if (mixinKey) {
    const params = buildSearchParams(keyword, page)
    /**
     * `tids` 必须在**算签名之前**设好
     *
     * WBI 签名覆盖所有参数。先签名后改参数 → 请求串里带了 `tids` 但 `w_rid`
     * 没覆盖它 → 服务端重算对不上 → 风控拒绝（踩过：改了 tids 之后搜索全挂）。
     */
    if (tids) params.tids = tids
    const query = encWbi(params, mixinKey)
    const url = `${SEARCH_API}?${query}`
    try {
      return await biliGet(url)
    } catch (err) {
      /**
       * WBI 签名失效（mixin key 过期）时清掉缓存，让**下一次**调用重新拉 key
       *
       * ⚠️ 但**不在这里重试** —— 见上面「没有重试」那段。
       * 风控 412 直接往上抛，绝不能重发。
       */
      if (!isRateLimitError(err)) clearMixinKey()
      throw err
    }
  }

  const params = buildSearchParams(keyword, page)
  /** 同上：**先**设 tids 再算签名 */
  if (tids) params.tids = tids
  params.w_rid = oldGetW_rid(params)
  const queryString = Object.entries(params)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&')
  const url = `${SEARCH_API}?${queryString}`

  return biliGet(url)
}

/**
 * 搜索结果里的一个视频条目（**只声明用到的字段**）
 *
 * 刻意不引 `cache.ts` 里那个内部类型：`biliApi` 是「取数据」的层，
 * 不该依赖缓存层的形状。搜索结果本来就带一堆额外字段，
 * 用索引签名接住即可。
 */
export interface SearchVideoItem {
  bvid?: string
  title?: string
  pic?: string
  author?: string
  /**
   * 时长**秒数**（`extract` 里已经把某站的 `"4:03"` 转成秒）
   *
   * `null` / 缺省 = 时长未知（过滤时这种会被保留，不因缺数据而误杀）。
   */
  duration?: number | null
  [key: string]: unknown
}

/**
 * ★ **搜索降级流程**（用户定的五轮）
 *
 * | 轮 | 搜索词 | 分区（tids） |
 * | :--- | :--- | :--- |
 * | 1 | `歌名 歌曲 歌手` | **全站**（不给 / `0`）|
 * | 2 | `歌名 歌曲 歌手` | **音乐区**（`3`）|
 * | 3 | `歌名 歌曲 歌手 MV` | 音乐区 |
 * | 4 | `歌名 歌曲 歌手 <括号内容>`；没括号则 `歌名 歌曲 歌手 可视化` | 音乐区 |
 * | 5 | `歌名 歌曲`（**不带歌手**）| 音乐区 |
 *
 * ## 形态约定
 *
 * **不带引号、不带书名号**，纯空格分隔（用户明确要求）。
 * 用空格就是普通的「与」语义，几个词都要命中。
 *
 * ## ★ 歌名后加「歌曲」（用户要求，2026-10）
 *
 * 每一轮的歌名都拼成 `歌名 歌曲`，其中「歌曲」是**独立词**（前面带空格），
 * 不拼成一个词。作用是把查询从「这个词」推向「这首歌」——
 * 同名异物（饮料、短视频之类）在加了它之后排名明显靠后。见 `songForQuery`。
 *
 * ## ★ 歌手名里的括号换成空格（用户要求，2026-10）
 *
 * 见 `singerForQuery`。
 *
 * 为什么必须拆：某站对「歌名 + 一个它匹配不到的歌手名」**不会返回空**，
 * 而是整体退化成「只按歌手名给相关结果」—— 那批结果标题里连歌名都没有，
 * 于是硬过滤的第一条（标题必须含歌名）把它们全挡掉，最终「取回 N → 过滤 0」。
 * 括号拆成空格后，歌手名的每个词独立参与匹配，不会再拖着歌名一起被丢掉。
 *
 * ## ⚠️ 不要用 `-`
 *
 * 某站搜索把 `-` 当**排除语法**（"A -B" = 搜 A 并排除含 B 的结果）——
 * 写成 `歌名 - 歌手` 会变成「搜歌名、**排除**这个歌手」，正好和意图相反。
 *
 * ## 为什么前两轮搜同一句话、只换分区
 *
 * 音乐区（`tids=3`）里是"正经 MV / 官方投稿"，但**翻唱、饭制、
 * 动态歌词排版**这类常发在别的区。只搜音乐区会漏掉它们，
 * 只搜全站又容易被无关视频淹没 —— 所以**各搜一轮，取并集**。
 *
 * ## 为什么第 4 轮用「括号里的内容」
 *
 * 括号里往往是**副标题**或版本说明。拿它当独立关键词搜一次，
 * 能捞到标题里只写副标题、不写正名的视频。
 * 没有括号时退回 `可视化`（覆盖「动态歌词排版 / 可视化」这类标题）。
 *
 * ## 为什么第 5 轮去掉歌手名
 *
 * 前四轮都带歌手名。一旦某站上没有这个歌手的版本（翻唱 / 冷门版本很常见），
 * 查询就会退化成「歌手搜索」，候选池里一条歌名都不剩，前三轮等于白搜。
 * 这时候唯一还能捞到歌的办法就是退回**只按歌名搜**。
 *
 * 它排在最后：前面几轮过滤后够 `minResults` 就不会走到这里，
 * 所以对绝大多数歌**不产生额外请求**。
 */
/** 最后一级在歌名**没有括号**时用的兜底后缀 */
const LAST_FALLBACK_SUFFIX = '可视化'

/**
 * 歌名后面缀的词（用户要求）
 *
 * 让查询落到「这首歌」而不是「这个词」。
 * 短歌名（一两个字、本身又是常用词）收益最大 —— 不带它时搜出来的
 * 一半是别的东西（同名异物）。
 */
const SONG_QUERY_SUFFIX = '歌曲'

/**
 * 歌手名里当分隔符的括号（全角/半角圆括号、方括号、方头、六角、花括号）
 *
 * 覆盖全角圆括号 `（）`、半角 `()`、方括号 `［］`/`[]`、方头 `【】`、
 * 六角 `〔〕`/`〖〗`、花括号 `｛｝`/`{}` ——
 * 音乐平台导出的歌手名并不统一，只认全角圆括号会漏掉一半。
 */
const SINGER_BRACKET_RE = /[（）()［］[\]【】〔〕〖〗｛｝{}]/g

/** 把连续空白压成一个（换完括号会留下成串空格） */
const squashSpaces = (s: string): string => s.replace(/\s+/g, ' ').trim()

/**
 * 歌名 → 搜索词里的歌名：`歌名` → `歌名 歌曲`
 *
 * ★ **「歌曲」是一个独立的词，前面带空格**（用户明确要求）——
 * 不是拼成一个词。带空格时某站按两个词分别匹配（歌名与「歌曲」
 * 各自出现即可命中）；拼成一个词则要求标题里连着出现「歌名歌曲」，
 * 命中率低得多。
 *
 * 已经以「歌曲」结尾的不再重复拼（`歌曲` / `XX歌曲` 这种歌名是存在的）。
 * 歌名里的空格保留原样 —— 多词歌名只是把「歌曲」缀在末尾。
 */
const songForQuery = (songName: string): string => {
  const s = squashSpaces(String(songName ?? ''))
  if (!s) return ''
  return s.endsWith(SONG_QUERY_SUFFIX) ? s : `${s} ${SONG_QUERY_SUFFIX}`
}

/**
 * 歌手名 → 搜索词里的歌手：**括号换成空格**
 *
 * ```
 * 歌手（别名）  →  歌手 别名
 * 歌手(组合)    →  歌手 组合
 * ```
 *
 * 拆开之后每个词独立参与匹配，某站不会因为「带括号的整体匹配不到」
 * 而退化成一堆无关视频（详见文件上方 `搜索降级流程` 那段）。
 *
 * ⚠️ **只影响搜索词**：写库、展示、收藏用的仍是原始歌手名
 * （缓存键 `歌名-歌手` 更不能动，否则老数据全部对不上）。
 */
const singerForQuery = (singer: string): string =>
  squashSpaces(String(singer ?? '').replace(SINGER_BRACKET_RE, ' '))

/**
 * 拼搜索词：`歌名 歌曲 歌手`
 *
 * ## 形态（用户定的）
 *
 *  - **不带引号、不带书名号**，纯空格分隔
 *  - **歌名后面缀「歌曲」**、**歌手名里的括号换成空格**（见上面两个函数）
 *  - 歌手拼在后面（空则不拼，只留歌名）
 *
 * ```
 * buildPrimaryKeyword('歌名', '歌手')        →  歌名 歌曲 歌手
 * buildPrimaryKeyword('歌名', '歌手（别名）')  →  歌名 歌曲 歌手 别名
 * buildPrimaryKeyword('歌名', '')            →  歌名 歌曲
 * ```
 *
 * @param songName 歌名（**已剥过括号**，调用方传 `baseSongName` 的产物）
 * @param singer   歌手名；空则不拼
 */
export const buildPrimaryKeyword = (songName: string, singer: string): string => {
  const parts = [songForQuery(songName)]
  const a = singerForQuery(singer)
  if (a) parts.push(a)
  return parts.filter(Boolean).join(' ').trim()
}

/**
 * 拼「降级轮」搜索词：`歌名歌曲 歌手 <后缀>`
 *
 * ⚠️ 与主搜索词的区别只有**末尾多的那个后缀** —— 歌手**要带上**
 * （早期版本刻意不带歌手，但实测带着更准：`歌名 MV` 会搜出一堆
 * 同名不同歌的合集，带上歌手能显著收窄）。
 */
export const buildFallbackKeyword = (
  songName: string,
  singer: string,
  suffix: string,
): string => {
  const parts = [songForQuery(songName)]
  const a = singerForQuery(singer)
  if (a) parts.push(a)
  parts.push(squashSpaces(String(suffix ?? '')))
  return parts.filter(Boolean).join(' ').trim()
}

/*
 * 这里**没有** `bracketContentOf`（已删）。
 *
 * 它原来只取「括号里的内容」，现在由 `@common/utils/videoRank` 的
 * `splitSongName().tail` 承担 —— 那个会取**括号及其之后的全部内容**
 * （例如 `溯(Reverse)feat.马吟吟` → `Reverse feat.马吟吟`），
 * 比只取括号内更完整。而且它和「歌名的提取」**在同一个函数里**，
 * 两者天然互补（名字 + 尾巴 = 原串的全部信息），不会各算各的。
 */

/**
 * 搜索流程里**一轮**的原始结果（dev dump / 排查用）
 *
 * 「一轮」= 用一个搜索词 + 一个分区搜一次（含它内部的翻页）。
 * 降级是**多轮**：`歌名 歌曲 歌手`（全站）→ 同词换音乐区 → 加 `MV` → 加括号部分。
 */
export interface SearchRoundDetail {
  /** 这一轮发给某站的完整搜索词 */
  keyword: string
  /** 这一轮用的分区代码（`''` = 全站，`'3'` = 音乐区） */
  tids: string
  /** 降级后缀；主搜索词那轮是 `null` */
  suffix: string | null
  /** 这一轮是否放宽了时长上限（降级轮是 `true`） */
  relaxed: boolean
  /** 这一轮采了几页 */
  pages: number
  /** ★ 这一轮**原样**的结果（还没跟别的轮次去重） */
  items: SearchVideoItem[]
  /** 是不是降级轮（`false` = 主搜索词） */
  isFallback: boolean
}

/**
 * 搜索 + **降级重搜**
 *
 * ## 流程（五轮，见下面 `plan` 处的详细表格）
 *
 *  1. `歌名 歌曲 歌手`，**全站**（不给 tids）→ 第 1 页，不够再查第 2 页；
 *  2. `歌名 歌曲 歌手`，**音乐区**（`tids=3`）→ 同样「一页不够就两页」；
 *  3. `歌名 歌曲 歌手 MV` → 同上；
 *  4. `歌名 歌曲 歌手 <括号内容>`（没括号则 `可视化`）→ 同上；
 *  5. `歌名 歌曲`（**去掉歌手名**）→ 同上，救「某站没有这个歌手的版本」的情况。
 *
 * 每轮结果**累加**（按 bvid 去重），不是替换。
 * 每轮之前都会判「过滤后够不够 `minResults`」，够了就不再往下走。
 *
 * ## ⚠️ 这里的过滤判据与调用方**完全一致**
 *
 * 「够不够」用的是 `rankVideos` 那一套（歌名 + 屏蔽词 + 时长），
 * 不是只做时长 —— 否则数字虚高，降级永远不触发（踩过）。
 * 它需要 `filterKeywords` / `tagBonus`，所以由调用方从设置里读好传进来
 * （这个函数是纯网络层，不依赖 setting 模块）。
 *
 * @param song 歌名（**纯歌名**，不含歌手）
 * @param singer 歌手（空串 = 未知）；与歌名**分开传**，不再拼成 `歌名-歌手` 再拆
 * @param songDurationSec 歌曲时长（秒）；**未知则不做时长过滤**
 * @param minResults 过滤后少于它就开始补齐/降级；`0` = 不补齐、不降级
 * @param toleranceSec 时长容差（秒）
 * @param filterKeywords 命中即丢的关键词（设置项 `player.filterKeywords`）
 *        —— **必须传**，否则「够不够」会按一个虚高的数字判断（见下）
 * @param tagBonus 关键词加权表（设置项 `player.tagBonus`）；只影响排序，不影响条数
 */
export const searchSongFiltered = async (
  song: string,
  singer: string,
  songDurationSec: number | null | undefined,
  minResults: number,
  toleranceSec: number,
  filterKeywords: string[],
  tagBonus: Record<string, string[]>,
  /**
   * **已经取到的第 1 页响应**（可选）
   *
   * 调用方（`api:searchSong`）为了「搜索失败要能抛错」先调了一次
   * `searchSong(主搜索词)`，那个响应的 `result` 就是第 1 页。
   * 传进来就能**省掉一次网络往返**（一次完整的 WBI 签名 + 请求）。
   *
   * ⚠️ 复用它的前提是**调用方用的搜索词与本函数的第一级搜索词一致** ——
   * 两边都走 `buildPrimaryKeyword`，所以是一致的。
   *
   * 不传则自己搜第 1 页（保持这个函数能独立使用）。
   */
  firstPage?: BiliResponse,
): Promise<{
  items: SearchVideoItem[]
  /** 采了几页 */
  pages: number
  /** 走了几轮（1 = 没降级） */
  rounds: number
  /**
   * ★ 这份结果是否**按放宽后的时长上限**取的
   *
   * 降级轮次会放宽（`容差 × 1.7`）。调用方做**精确过滤**（`rankVideos`）时
   * 必须传同样的 `relaxUpperBound`，否则会出现
   * 「按放宽的规则数出 40 条、按严格规则只剩 5 条」—— 白降级一场。
   */
  relaxed: boolean
  /**
   * ★ 本次**实际用过的搜索词**（主搜索词 + 降级词，按使用顺序）
   *
   * 调用方打日志 / 写 dev dump 时要它：`歌名-歌手` 是缓存键，
   * 看不出"到底搜了什么"（歌名带括号时真正发出去的是剥过括号的版本）。
   */
  keywords: string[]
  /**
   * ★ **每一轮的原始结果**（主搜索词一轮 + 每个降级词各一轮）
   *
   * 与 `items` 的区别：`items` 是**去重合并后**的结果池（能用的候选），
   * 而这一个记的是「每一轮**各自**网到了什么」—— 排查搜索问题时要看的是后者：
   * 「哪个降级词多搜到了东西」「哪些条目在合并时被去重掉了」。
   */
  roundsDetail: SearchRoundDetail[]
}> => {
  /** 从响应里取出视频条目（`result` 里可能混着番剧/专栏，只要 `type === 'video'`） */
  /**
   * 从响应里取出视频条目（`result` 里可能混着番剧/专栏，只要 `type === 'video'`）
   *
   * ## ★ `duration` 在这里**一次性转成秒**
   *
   * 某站搜索接口给的是 `"4:03"` 这种**时分秒字符串**，而下游（过滤、排序、
   * 写库、渲染）全都按**秒数**工作。所以在**进入我们代码的第一道门**就转好，
   * 之后**永远不再解析**。
   *
   * 原来下游到处调 `durationToSeconds`（`videoRank.passHardFilter`、
   * `cache.save`、渲染层 `durationText` 各一份），等于把同一个字符串
   * 反复解析好几遍；而且任何一处忘了转，就会拿字符串跟秒数比大小（静默出错）。
   *
   * 转不了的（空串 / 脏数据）存 `null` = 「时长未知」，
   * 过滤时那种条目会被**保留**（不因缺数据而误杀）。
   *
   * ## `...item` 是**必须**的（别改成只挑几个字段）
   *
   * 这里靠 `...item` 把 某站原始条目**整个**接住，只覆盖 `duration` 一个字段。
   *
   * 踩过：曾经改成「只挑 `bvid`/`title`/`pic`/`author`/`duration`」，
   * 结果把 `type` 也丢了 —— 而 `api:searchSong` 里**还有一处**
   * `filter(item => item.type === 'video')`（它拿到的是本函数的产物），
   * 于是那个过滤**恒为空**，日志一路喊「搜索结果为空」、缓存永远写不进去。
   *
   * 保留全部原始字段就没这个问题：`type` 还在，下游那处过滤照常有效。
   * 代价只是多存了几个用不到的字段（内存里的临时对象，不写库）。
   */
  const extract = (res: BiliResponse): SearchVideoItem[] => {
    const list = res.data?.result
    if (!Array.isArray(list)) return []
    return (list as SearchVideoItem[])
      .filter((item) => (item as { type?: string }).type === 'video')
      .map((item) => ({
        ...item,
        /** ★ 秒数（不再是 `"4:03"`）；`null` = 时长未知 */
        duration: durationToSeconds(item.duration),
      }))
  }

  /**
   * 「够不够」的计数：跑**完整的**过滤规则（不是只做时长）
   *
   * ## ⚠️ 这里曾经只做时长过滤，那是个 bug
   *
   * 原实现是：
   *
   * ```ts
   * items.filter(v => passHardFilter(v, '', [], songDurationSec, toleranceSec, relax))
   * //                              ↑ 歌名传空  ↑ 过滤词传空
   * ```
   *
   * 歌名与过滤词都传空 → 那两条规则**直接跳过**，于是这个计数**只反映时长过滤**
   * 的结果。而它被用来判断「够不够 `minResults` 条、要不要降级」——
   * 于是出现：
   *
   * ```
   * 粗过滤 80 条 → 80 >= 30 → 判定「够了，不降级」
   * 精过滤 25 条 → 用户实际只拿到 25 条，本该降级
   * ```
   *
   * **降级机制等于永远不生效** —— 而它存在的唯一理由就是
   * 「过滤之后不够条数时去多搜一点」。用一个虚高的数字判断，
   * 这个功能就白写了。
   *
   * 现在直接把**同一套规则**（歌名 + 屏蔽词 + 时长）用上：
   * `rankVideos` 也是这套，所以「这里数的」和「用户看到的」是同一个数。
   * 唯一差别是不做排序（只取 `.length`，排序对条数没影响）。
   *
   * ## ⚠️⚠️ 但**必须先把 某站自己的 `favorites` 字段清掉**（第二次踩）
   *
   * 某站搜索接口返回的每条里**本来就有个 `favorites`** —— 它是
   * 「这条视频被多少人收藏了」（一个数字，几乎总是 truthy），
   * 而 `rankVideos` 用 `v.favorites` 判断「**是不是用户在我们这儿收藏的**」，
   * 并**豁免收藏项不参与过滤**。
   *
   * 于是不清掉的话：
   *
   * ```
   * 39 条搜索结果 → 38 条被当成"收藏" → 全部豁免过滤 → countPassing = 39
   * 判定「39 >= 30 够了」→ 不补第 2 页、不降级
   * 而 mergeWithFavorites 之后 favorites 被规范成 false → 真过滤 → 只剩 24 条
   * ```
   *
   * 表现就是日志里那两个数字对不上：
   * 「取回 39 条（1 页）」但「过滤后 24 条」—— 而且降级永远不触发。
   *
   * 所以这里显式把 `favorites` 置为 `false`（搜索结果**一律不是**收藏，
   * 「收藏」是 `mergeWithFavorites` 之后才有的概念）。
   *
   * ---
   *
   * ★ 搜索用的歌名：**去掉所有括号及其内容**
   *
   * 必须和硬过滤用**同一套规则**（`rankVideos` 内部也走 `baseSongName`）：
   * 搜索用「九重楼 (不敢独上九重楼)」、过滤却要求标题含「九重楼」时，
   * 两边不一致会出现「搜到了但一条都不通过」（踩过：140 条全灭）。
   *
   * 剥完为空时 `baseSongName` 会退化成「只去括号留内容」，不会变成空搜索词。
   */
  const searchSongName = baseSongName(song)
  const primaryKeyword = buildPrimaryKeyword(searchSongName, singer)

  const countPassing = (items: SearchVideoItem[], relax: boolean): number =>
    rankVideos(
      items.map((v) => ({ ...v, favorites: false })),
      {
        song,
        singer,
        songDurationSec,
        tagBonus,
        filterKeywords,
        durationToleranceSec: toleranceSec,
        relaxUpperBound: relax,
      },
    ).length

  /**
   * 搜一轮：**只搜第 1 页**
   *
   * ## ★ 不再翻页（用户明确要求，也是风控的主要来源）
   *
   * 原来「第 1 页过滤后不够 `minResults` 就再翻第 2 页」。
   * 但一首歌要跑 4 轮，每轮再翻页 = 最多 8 个请求 ——
   * 而渲染层在搜索为空时还会重搜，实际密度远超 某站能接受的范围。
   *
   * 五轮降级本来就覆盖了「换词再找」的需求，**翻页的边际收益不值得**。
   * 所以现在每轮**只取第 1 页**（某站一页 42 条，够用）。
   *
   * 正因为不翻页，原来那个「这一轮够不够、要不要翻第二页」的判断
   * （以及它需要的 `relax` 参数）也一并没有了 —— 函数变简单了。
   */
  const searchRounds = async (
    kw: string,
    /**
     * 这一轮的第 1 页响应（复用调用方已取到的那份）
     *
     * 只在**第一轮**会传 —— 降级轮换了关键词，必须自己搜。
     */
    reusedFirstPage?: BiliResponse,
    /** 分区代码（`''` = 全站，`'3'` = 音乐区）；不给则用默认（全站） */
    tids?: string,
  ): Promise<{ items: SearchVideoItem[]; pages: number }> => {
    /**
     * 复用已有响应，避免把第 1 页搜两遍
     *
     * ⚠️ `api:searchSong` 为了「失败要能抛错」先调了一次 `searchSong(keyword)`，
     * 而这里原本又搜了一次第 1 页 —— 每次缓存未命中都白打一次
     * 完整的 WBI 签名 + 网络往返。
     */
    const first = reusedFirstPage ?? (await searchSong(kw, 1, tids))
    /**
     * 某站返回非 0 时**不要把它自己的 message 透传给用户**
     *
     * `first.message` 是 某站原文（可能是 `-352`、风控说明之类的技术文案）。
     * 它经 IPC 抛到渲染层就会被 `$message.error` 显示出来 —— 用户看不懂，
     * 而且把接口的内部说法写在了界面上。所以**统一换成中性文案**，
     * 原始 message 只打日志（排查用）。
     */
    if (first.code !== 0) {
      checkPlaybackAccess(first.code)
      console.warn(`[search] 搜索接口返回非 0（code=${first.code}）：${first.message ?? ''}`)
      throw new Error('搜索失败，请稍后再试')
    }
    return { items: extract(first), pages: 1 }
  }

  /** 第一轮：主搜索词（**全站**，复用调用方已取到的那份响应） */
  const first = await searchRounds(primaryKeyword, firstPage)

  /**
   * ★ **第一轮返回 0 条 = 被风控**，不要再往下跑（用户明确要求）
   *
   * 判断依据很硬：**某站搜索不会对一首正常存在的歌返回「0 条」**。
   * 只要搜索词里有歌名，它总能搜到点东西（哪怕不相关）。
   * 所以「第 1 轮就是 0 条」几乎只有一种解释：**请求被风控拦了** ——
   * 要么返回了 412（那会更早抛 `RateLimitError`），
   * 要么风控给了个「成功但空」的响应。
   *
   * ## 为什么必须在这里停手
   *
   * 原来的行为是「不够就继续跑第 2、3、4 轮」—— 在风控状态下
   * **每一轮都会被打回**，等于对着风控连打 3 次，只会让封禁更久。
   * 用户的原话：「被风控就不要再发请求出去了，直接提醒用户切歌太快太频繁」。
   *
   * 抛 `RateLimitError` 让上层能给出**准确的提示**（而不是「搜不到这首歌」）。
   *
   * ⚠️ 抛的是**默认 message**（`RATE_LIMIT_MESSAGE`，中性措辞）——
   * 这里不自己传字符串，免得再写出一句带技术细节的文案。
   */
  if (first.items.length === 0) {
    throw new RateLimitError()
  }

  /**
   * ★ **每一步的原始结果**（dev dump 用）
   *
   * 记的是「每个搜索词**各自**搜回来什么」，**不去重、不合并** ——
   * 排查时要看的是「这一轮到底网到了哪些东西」，而不是合并后的池子。
   *
   * 每一项：
   *  - `keyword`   ：这一轮用的搜索词
   *  - `suffix`    ：降级后缀（主词那轮是 `null`）
   *  - `relaxed`   ：这一轮是否放宽了时长上限
   *  - `pages`     ：采了几页
   *  - `items`     ：**该轮的原样结果**（还没跟别的轮次去重）
   *  - `isFallback`：是不是降级轮
   */
  const roundsDetail: SearchRoundDetail[] = [
    {
      keyword: primaryKeyword,
      tids: TIDS_ALL,
      suffix: null,
      relaxed: false,
      pages: first.pages,
      items: first.items,
      isFallback: false,
    },
  ]
  /**
   * ★ **累加合并**的结果池（降级是「补充」，不是「替换」）
   *
   * 用户的原话：「降级的意思是降级搜索，**不是要把之前的结果不要啊**」——
   * 完全正确。原来的实现是「哪一轮过滤后更多就用哪一轮」，
   * 于是第 1 轮的 10 条会被降级轮的 36 条**整个顶掉**：
   *
   * ```
   * 第1轮: 10 条  ┐
   *               ├─ 旧实现：比大小 → 用 36 条 → 最终 36 条（第1轮的 10 条丢了）
   * 降级轮: 36 条 ┘
   *
   * 正确：10 + 36 去重合并 = 46 条（降级是为了**多搜一些补进来**）
   * ```
   *
   * 降级词搜出来的往往是**另一批**视频，两批的重合度并不高，
   * 合起来才是「能挑的候选」。
   */
  const merged: SearchVideoItem[] = [...first.items]
  const seenBvid = new Set(merged.map((x) => String(x.bvid ?? '')))
  /** 用过的搜索词（第一轮 + 降级轮），只用于日志 */
  const usedKeywords: string[] = [primaryKeyword]
  /**
   * 已搜过的**「搜索词 + 分区」组合**（判重用）
   *
   * 为什么不用 `usedKeywords` 判重：第 1、2 轮搜索词相同、只有分区不同，
   * 只比搜索词会把第 2 轮当成重复跳过。
   */
  const usedKeys = new Set<string>([`${primaryKeyword}@${TIDS_ALL}`])
  let pages = first.pages
  let rounds = 1
  /**
   * 是否走过降级轮（走过就要放宽时长上限）
   *
   * 初值 `false` = 只有第一轮的结果，按严格上限。
   */
  let relaxed = false

  /**
   * ★ **五轮降级流程**（用户定的）
   *
   * | 轮 | 搜索词 | 分区（tids） |
   * | :--- | :--- | :--- |
   * | 1 | `歌名 歌曲 歌手` | **全站**（不给 / `0`）|
   * | 2 | `歌名 歌曲 歌手` | **音乐区**（`3`）|
   * | 3 | `歌名 歌曲 歌手 MV` | 音乐区 |
   * | 4 | `歌名 歌曲 歌手 <括号内容>`；没括号则 `歌名 歌曲 歌手 可视化` | 音乐区 |
   * | 5 | `歌名 歌曲`（**不带歌手**）| 音乐区 |
   *
   * 拼法统一走 `buildPrimaryKeyword` / `buildFallbackKeyword`
   * （歌名缀「歌曲」、歌手名里的括号换成空格，见那两个函数的说明）。
   *
   * ## 为什么第 1、2 轮搜同一个词、只换分区
   *
   * 音乐区（`tids=3`）里是"正经 MV / 官方投稿"，但**翻唱、饭制、
   * 动态歌词排版**这类常发在别的区。只搜音乐区会漏，只搜全站又容易被
   * 无关视频淹没 —— 所以**同一句话各搜一轮，取并集**。
   * 全站那轮排在前面（相关性更宽，先拿到基础候选）。
   *
   * ## 每一轮都是「一页不够就两页」
   *
   * 由 `searchRounds` 内部统一处理，这里不为某一轮加特例。
   *
   * ## 「够不够」判的是**过滤之后**的条数
   *
   * 用户设的 `minResults`（默认 30）是「**过滤完**还剩几条才算够」。
   * 用过滤前的条数判断的话，搜出来 80 条就一定「够」，
   * 哪怕过滤完只剩 25 条也不会降级 —— 那这个设置项就等于没有。
   *
   * ⚠️ 这里踩过：原实现用的 `roughFilter` 把歌名和过滤词都传空，
   * 实际只做了时长过滤，于是判断数字虚高、降级**永远不触发**。
   * 现在用 `countPassing`，跑的是与 `rankVideos` 完全相同的规则。
   */
  if (minResults > 0) {
    /**
     * 第 4 轮的词：**歌名以外的那部分**（括号内容 + 括号后面的文字）
     *
     * ## 为什么不再只取「括号里的内容」
     *
     * 用户点出的典型歌名：`溯(Reverse)feat.马吟吟`
     *
     * ```
     * 歌名（第 1~3 轮用）：溯          ← `baseSongName`，第一个括号之前
     * 第 4 轮用：Reverse feat.马吟吟  ← `splitSongName().tail`，括号及其后的全部
     * ```
     *
     * 两者**互补**：一个负责正名，一个负责「括号 + 后面那串说明」。
     * 只取括号内容的话 `feat.马吟吟` 那段就永远搜不到；
     * 而把它留在歌名里又会让第 1~3 轮的搜索词变成
     * `溯feat.马吟吟 马吟吟`（还和歌手名撞了）。
     *
     * 没有括号时 `tail` 是空串，退回 `可视化` 兜底（行为与以前一致）。
     */
    const tailText = splitSongName(song).tail
    const lastSuffix = tailText || LAST_FALLBACK_SUFFIX

    /**
     * 五轮的参数：搜索词 + 分区
     *
     * 第 1 轮已经在上面搜过了（`first`），这里从第 2 轮开始列。
     */
    const plan: Array<{ kw: string; tids?: string; suffix: string | null; label: string }> = [
      /** 第 2 轮：同一句话，换成音乐区 */
      { kw: primaryKeyword, tids: TIDS_MUSIC, suffix: null, label: '音乐区' },
      /** 第 3 轮：加 MV */
      {
        kw: buildFallbackKeyword(searchSongName, singer, 'MV'),
        tids: TIDS_MUSIC,
        suffix: 'MV',
        label: 'MV',
      },
      /** 第 4 轮：括号及其后的内容（没有则用 `可视化` 兜底） */
      {
        kw: buildFallbackKeyword(searchSongName, singer, lastSuffix),
        tids: TIDS_MUSIC,
        suffix: lastSuffix,
        label: tailText ? '括号部分' : '可视化',
      },
      /**
       * 第 5 轮：**纯歌名，不带歌手名**
       *
       * 前四轮全带歌手名。某站上没有这个歌手的版本时（翻唱 / 冷门版本很常见），
       * 「歌名 + 该歌手」这个组合匹配不到，某站**不会返回空**，而是整体退化成
       * 「只按歌手名给相关结果」—— 那批结果的标题里连歌名都没有，
       * 被硬过滤的第一条（标题必须含歌名）全部挡掉，前四轮等于白搜。
       *
       * 去掉歌手名退回「只按歌名搜」，是这种歌唯一还能捞到结果的路径。
       * 不传 `suffix`（`null`）—— 它不是「加后缀」而是「减一个词」，
       * 与第 2~4 轮性质不同，日志里靠 `label` 区分。
       */
      {
        kw: buildPrimaryKeyword(searchSongName, ''),
        tids: TIDS_MUSIC,
        suffix: null,
        label: '去掉歌手名',
      },
    ]

    for (const step of plan) {
      /** 够了吗？够了就不再加了（`countPassing` 跑的是完整规则） */
      if (countPassing(merged, relaxed) >= minResults) break
      /**
       * ⚠️ 判重必须用**搜索词 + 分区**的组合键，不能只看搜索词
       *
       * 第 1、2 轮**搜索词完全相同**（`歌名 歌曲 歌手`），只有分区不同。
       * 只比搜索词的话第 2 轮会被当成"重复"直接跳过 ——
       * 那整个"全站 + 音乐区各搜一轮"的设计就白做了。
       */
      const stepTids = step.tids ?? TIDS_ALL
      const stepKey = `${step.kw}@${stepTids}`
      if (!step.kw || usedKeys.has(stepKey)) continue
      usedKeys.add(stepKey)

      try {
        /**
         * ★ 降级轮**放宽时长上限**（`relax = true` → `容差 × 1.7`）
         *
         * 降级时搜出来的结果更杂（大量合集 / 全场 / 串烧），
         * 用第一轮那套上限会把本来能找到的砍掉。
         *
         * ⚠️ 这里以前传的是写死的 `false` —— `relaxUpperBound` 这个参数
         * **声明了、注释了，却从来没有被传成 `true`**，等于那条规则根本没生效。
         * 是代码审查时靠全仓 grep 才发现的：它是个**永远走不到的分支**。
         */
        const round = await searchRounds(step.kw, undefined, stepTids)
        rounds++
        usedKeywords.push(step.kw)

        /** ★ 记下这一轮的**原样结果**（去重合并之前的） */
        roundsDetail.push({
          keyword: step.kw,
          tids: stepTids,
          suffix: step.suffix,
          relaxed: true,
          pages: round.pages,
          items: round.items,
          isFallback: true,
        })

        /**
         * ★ 按 bvid 去重后**追加**到结果池
         *
         * 去重是必须的：降级词与主搜索词的结果**一定会重合**。
         * 同一 bvid 只留第一次出现的 —— 那批是更靠前那轮的结果，
         * 元数据（带 `<em>` 高亮的标题）更贴合。
         */
        let added = 0
        for (const item of round.items) {
          const bvid = String(item.bvid ?? '')
          if (!bvid || seenBvid.has(bvid)) continue
          seenBvid.add(bvid)
          merged.push(item)
          added++
        }
        pages = Math.max(pages, round.pages)
        /**
         * 走过降级轮就置 `relaxed`：调用方做**精确过滤**（`rankVideos`）时
         * 要跟着放宽上限，否则降级轮补进来的那些会因为「时长超了严格上限」
         * 又被挡回去 —— 白降级一场。
         */
        relaxed = true

        console.log(
          `[search] ${song}-${singer} 降级「${step.kw}」（${step.label}` +
            `${stepTids === TIDS_ALL ? '，全站' : ''}）+${added}（累计 ${merged.length}）`,
        )
      } catch (err) {
        /**
         * ★ **被风控（412）时立刻整个中止，绝不继续下一轮**（用户明确要求）
         *
         * 风控状态下「继续试下一个降级词」是最坏的做法：每一轮都会被拦，
         * 等于对着风控连打三次，只会让封禁更久。所以这里**重新抛出去**，
         * 由 IPC 层转成给用户的提示（「切歌太快了」）。
         *
         * 其它错误（网络抖动、接口抽风）才当作「这一轮没成」继续往下 ——
         * 已经有结果的话还能用。
         */
        if (isRequestTimeout(err) || isRateLimitError(err) || err instanceof VideoRequestError) throw err
        console.warn(
          `[search] ${song}-${singer} 降级搜索「${step.kw}」失败（继续用已有结果）:`,
          err,
        )
      }
    }
  }

  return {
    items: merged,
    pages,
    rounds,
    /** ★ 本次结果是否按放宽后的时长上限取的（调用方排序时要跟着放宽） */
    relaxed,
    /** ★ 实际用过的搜索词（主词 + 降级词，按顺序） */
    keywords: usedKeywords,
    /** ★ 每一轮的原始结果（dev dump 用） */
    roundsDetail,
  }
}
