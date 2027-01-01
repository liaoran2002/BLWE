/** 平台接口的公共入口。视频解析和线路选择在此处理。 */
import { HTTP_TIMEOUT_MS, withRequestTimeout, isRequestTimeout } from '@common/requestTimeout'
import { net } from 'electron'
import {
  AUDIO_QUALITY_OPTIONS,
  DEFAULT_AUDIO_ID,
  DEFAULT_VIDEO_QN,
  VIDEO_QUALITY_OPTIONS,
  findQualityOption,
} from '@common/constants'
import type { QualityOption } from '@common/constants'
import {
  biliGet, checkVideoResponse, clearMixinKey, encWbi, getMixinKeyCached,
  isRateLimitError, oldGetW_rid, USER_AGENT, VideoRequestError,
  type BiliResponse, type QueryParams,
} from './bili/request'

export {
  clearNavData, ensureLoginState, getUserInfo, isLoggedIn, RATE_LIMIT_MESSAGE, RateLimitError,
  isRateLimitError, VideoRequestError, checkPlaybackAccess,
} from './bili/request'
export * from './bili/search'
export * from './bili/lists'

const VIEW_API = 'https://api.bilibili.com/x/web-interface/view'
const PLAYURL_API = 'https://api.bilibili.com/x/player/wbi/playurl'

/** 播放地址提前多少毫秒算「即将过期」（留出解析与起播的时间） */
const URL_EXPIRE_MARGIN_MS = 5 * 60 * 1000

/**
 * 从某站播放地址里解析出过期时间戳（毫秒）
 *
 * 某站的视频直链是带签名时效的，常见形态：
 *   ...?deadline=1789929926&...
 *   ...?e=ig8eux...&deadline=...      （部分 CDN 把参数塞进 e= 里）
 * 取不到时返回 null，表示无法判断（按「未知」处理，不当作过期）。
 */
const getUrlDeadline = (url: string | null | undefined): number | null => {
  if (!url || typeof url !== 'string') return null

  const readFrom = (search: string): number | null => {
    // deadline 是秒级时间戳
    const m = /(?:^|[?&])deadline=(\d+)/.exec(search)
    return m ? Number(m[1]) * 1000 : null
  }

  try {
    const parsed = new URL(url)
    const direct = readFrom(parsed.search)
    if (direct) return direct
    // 有些 CDN 把参数整体放在 e= 里面，需要再解一层
    const e = parsed.searchParams.get('e')
    if (e) {
      try {
        const inner = Buffer.from(decodeURIComponent(e), 'base64').toString('utf8')
        const nested = readFrom(`?${inner}`)
        if (nested) return nested
      } catch {
        /* 不是 base64 就算了 */
      }
    }
  } catch {
    /* URL 非法 */
  }
  return null
}

/**
 * 判断播放地址是否还有效
 *
 * @returns true 表示可以继续用；false 表示已过期/即将过期，需要重新解析
 */
export const isUrlUsable = (url: string | null | undefined): boolean => {
  if (!url) return false
  const deadline = getUrlDeadline(url)
  if (deadline === null) return true // 拿不到时效信息时保守地认为可用
  return deadline - Date.now() > URL_EXPIRE_MARGIN_MS
}

/**
 * 从 dash 的视频轨里挑一条
 *
 * 两条规则：
 *  1. 优先 H.264（`avc1`）—— MSE 兼容性最好，AV1 / HEVC 在部分机器上
 *     `MediaSource.isTypeSupported` 会返回 false；
 *  2. 挑「id 不超过期望档位里最高的那条」；若全都比期望高（比如只有 4K），
 *     挑最低的那条，别一上来就拉满。
 */
const pickDashVideo = (videos: DashItem[], preferred: number): DashItem => {
  const avc = videos.filter((v) => (v.codecs ?? '').startsWith('avc1'))
  const pool = avc.length > 0 ? avc : videos
  const withId = pool.filter((v) => typeof v.id === 'number')
  if (withId.length === 0) return pool[0]

  const notAbove = withId.filter((v) => (v.id as number) <= preferred)
  if (notAbove.length > 0) {
    return notAbove.reduce((a, b) => ((a.id as number) >= (b.id as number) ? a : b))
  }
  return withId.reduce((a, b) => ((a.id as number) <= (b.id as number) ? a : b))
}

/**
 * 从 dash 的音频轨里挑一条
 *
 * 优先 id 完全匹配；没有匹配就挑「带宽不超过期望档位、且最大」的那条，
 * 免得用户选了 64K 却因为响应里没有 30216 而悄悄拿到 192K。
 */
const pickDashAudio = (audios: DashItem[], preferred: number): DashItem => {
  const exact = audios.find((a) => a.id === preferred)
  if (exact) return exact
  const target = findQualityOption(AUDIO_QUALITY_OPTIONS, preferred)
  const others = audios.filter((a) => typeof a.bandwidth === 'number')
  if (!target || others.length === 0) return audios[0]
  // 用内置档位的 id（30280 之类）换算成大致带宽做上界
  const ceiling = target.id === 30280 ? 200000 : target.id === 30232 ? 140000 : 70000
  const notAbove = others.filter((a) => (a.bandwidth as number) <= ceiling)
  if (notAbove.length > 0) {
    return notAbove.reduce((a, b) => ((a.bandwidth as number) >= (b.bandwidth as number) ? a : b))
  }
  return others.reduce((a, b) => ((a.bandwidth as number) <= (b.bandwidth as number) ? a : b))
}

/** dash 里的一条流（字段名两套，下划线/驼峰都可能出现） */
interface DashItem {
  id?: number
  baseUrl?: string
  base_url?: string
  backupUrl?: string[]
  backup_url?: string[]
  mimeType?: string
  mime_type?: string
  codecs?: string
  width?: number
  height?: number
  bandwidth?: number
}

/**
 * dash 双轨信息
 *
 * **dash 的视频和音频是两条独立的流**，只给一条就会没有声音，
 * 所以必须两条一起给出，缺一条就当 dash 不可用。
 */
export interface DashStreams {
  videoUrl: string
  audioUrl: string
  /**
   * ★ **视频轨的全部候选地址**（主地址 + 所有 `backupUrl`，常规 CDN 优先）
   *
   * 第一个就是 `videoUrl`。卡顿时渲染层按这个列表**换源**（同一清晰度换 CDN），
   * 而不是干等降清晰度 —— 见 `dashUrlsOf`。
   */
  videoUrls: string[]
  /** ★ 音频轨的全部候选地址（第一个就是 `audioUrl`） */
  audioUrls: string[]
  /** SourceBuffer 用的 MIME，例如 `video/mp4; codecs="avc1.640032"` */
  videoMime: string
  audioMime: string
  /** dash 总时长（秒）：分片 MP4 的 mvhd 往往是 0，MSE 需要它来补 MediaSource.duration */
  duration: number | null
  /** 视频轨清晰度代码，便于排查 */
  videoId: number | null
  /** 音频流 id（例如 30280），便于展示 / 切换 */
  audioId: number | null
}

export interface ResolveVideoResult {
  /** 渐进式 mp4（durl）地址；走 dash 时为 null */
  videoUrl: string | null
  /** dash 双轨；只有 durl 可用时为 null */
  dash: DashStreams | null
  viewData: BiliResponse
  playData: BiliResponse
  /**
   * 视频的 `cid`
   *
   * 它**本来就要取**（拿 playurl 必须用）。顺手带出来是为了让调用方
   * 以后要用时不必再发一次 view 请求。
   *
   * ⚠️ 当前**没有任何消费方** —— 它曾经是给「取 AI 字幕做歌词对齐」用的，
   * 而歌词功能已经整体移除（`api:resolveVideo` 把解析结果拆成
   * `videoUrl/dash/viewData/playData`，**丢掉了 `cid`**）。
   *
   * 留着它而不是删掉：字段是免费的（cid 已经在手里），
   * 删了以后要加回来又得改一处签名。
   */
  cid: number
}

/**
 * 常规 CDN 域
 *
 * 某站的 playurl 会给每条流一个 `baseUrl` + 若干 `backupUrl`。其中 `baseUrl`
 * 有时是 **P2P / 边缘节点**（实测见过 `*.mountaintoys.cn`、`*.szbdyd.com`），
 * 那种地址只对官方客户端有效，普通 HTTP 请求会被 **403** 拒掉 ——
 * 用户看到的现象就是「别的视频都能放，只有这一个怎么也放不出来」，而且不报任何错。
 */
const NORMAL_CDN_SUFFIXES = [
  '.bilivideo.com',
  '.bilivideo.cn',
  '.bilibili.com',
  '.hdslb.com',
  '.akamaized.net',
]

export const isNormalCdn = (url: string): boolean => {
  try {
    const host = new URL(url).hostname.toLowerCase()
    return NORMAL_CDN_SUFFIXES.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix))
  } catch {
    return false
  }
}

/**
 * 从「主地址 + 备用地址」里挑一个可用的
 *
 * 优先常规 CDN 域；都不常规（或解析不出主机）就退回第一个 —— 有总比没有强。
 */
export const pickNormalCdnUrl = (
  primary: string | null | undefined,
  backups?: Array<string | null | undefined> | null,
): string | null => {
  const all = [primary, ...(backups ?? [])].filter(
    (u): u is string => typeof u === 'string' && u.length > 0,
  )
  if (all.length === 0) return null
  return all.find((u) => isNormalCdn(u)) ?? all[0]
}

/**
 * ★ 取**全部**可用地址（主地址 + 所有备用），常规 CDN 排前面
 *
 * 为什么要它：卡顿时要能「换同一个清晰度的备用源」。
 * 只挑一个地址的话，备用源全丢了，卡顿只能干等降 durl。
 *
 * 返回顺序：常规 CDN 域优先，其余兜底；**去重**（某站有时同一地址
 * 既放 `baseUrl` 又放 `backupUrl`）。
 */
export const dashUrlsOf = (item: DashItem | undefined): string[] => {
  if (!item) return []
  const primary = item.baseUrl || item.base_url
  const backups = item.backupUrl ?? item.backup_url ?? []
  const all = [primary, ...backups].filter(
    (u): u is string => typeof u === 'string' && u.length > 0,
  )
  const unique = [...new Set(all)]
  return [...unique.filter((u) => isNormalCdn(u)), ...unique.filter((u) => !isNormalCdn(u))]
}

const dashMimeOf = (item: DashItem): string | null => {
  const type = item.mimeType || item.mime_type
  if (!type) return null
  return item.codecs ? `${type}; codecs="${item.codecs}"` : type
}

/**
 * 从 playurl 响应里取出 dash 双轨
 *
 * @param qn      期望视频清晰度（挑不超过它的最高档）
 * @param audioId 期望音频流 id（挑完全匹配，否则挑不超过它带宽里最高的）
 */
export const extractDashStreams = (
  playData: unknown,
  qn: number = DEFAULT_VIDEO_QN,
  audioId: number = DEFAULT_AUDIO_ID,
): DashStreams | null => {
  const data = (playData as { data?: Record<string, unknown> } | null | undefined)?.data
  const dash = data?.dash as
    | { duration?: number; video?: DashItem[]; audio?: DashItem[] }
    | undefined
  const videos = dash?.video
  const audios = dash?.audio
  if (!Array.isArray(videos) || videos.length === 0) return null
  if (!Array.isArray(audios) || audios.length === 0) return null

  const video = pickDashVideo(videos, qn)
  const audio = pickDashAudio(audios, audioId)

  /** ★ 取**全部**候选地址（不止一个）—— 卡顿时渲染层要靠它换源 */
  const videoUrls = dashUrlsOf(video)
  const audioUrls = dashUrlsOf(audio)
  const videoUrl = videoUrls[0] ?? null
  const audioUrl = audioUrls[0] ?? null
  const videoMime = dashMimeOf(video)
  const audioMime = dashMimeOf(audio)
  if (!videoUrl || !audioUrl || !videoMime || !audioMime) return null

  return {
    videoUrl,
    audioUrl,
    videoUrls,
    audioUrls,
    videoMime,
    audioMime,
    duration: typeof dash?.duration === 'number' ? dash.duration : null,
    videoId: typeof video?.id === 'number' ? video.id : null,
    audioId: typeof audio?.id === 'number' ? audio.id : null,
  }
}

/** 音频轨的展示名：优先查内置档位表，查不到就按带宽凑一个 */
const audioLabelOf = (item: DashItem): string => {
  const known = typeof item.id === 'number' ? findQualityOption(AUDIO_QUALITY_OPTIONS, item.id) : undefined
  if (known) return known.label
  if (typeof item.bandwidth === 'number' && item.bandwidth > 0) {
    return `${Math.round(item.bandwidth / 1000)}K`
  }
  return typeof item.id === 'number' ? String(item.id) : '未知'
}

/**
 * 读出「这个视频当前可选的清晰度 / 音质」
 *
 * **只列响应里真正能拿到的档位**，不铺静态全表：
 *  - 有 dash 时以 `dash.video[]` 为准 —— 那才是实际能播的流。
 *    **按 id 分 URL，没有 URL 就放不出来**，所以它比 `accept_quality`
 *    （只说明账号有权限，durl 通道可能给不了，实测列出 1080P 却只回 720P）权威得多；
 *  - 音质来自 `dash.audio[]`。
 *  - 展示名一律走 `@common/constants` 的内置档位表（覆盖全部 12 档）。
 *    **不再读响应里的 `support_formats`** —— schema v4 认为那是静态映射、
 *    每行存一份纯属冗余，所以库里也不再有它。
 *
 * 因此**没有 dash 时这个列表就是空的**（那是 durl 兜底通道，只有一条流、
 * 没什么可切）—— 这是刻意的：宁可菜单空着，也不要列出切不过去的档位。
 *
 * 注意：这里**不按设置里的上限裁剪**。
 * 设置页那个上限管的是「自动播放时最高选到哪一档」，
 * 而这个菜单是用户手动临时切换用的，得能看到全部可用档位。
 */
export const readQualityOptions = (
  playData: unknown,
): { video: QualityOption[]; audio: QualityOption[] } | null => {
  const data = (playData as { data?: Record<string, unknown> } | null | undefined)?.data
  if (!data) return null

  const dash = data.dash as { video?: DashItem[]; audio?: DashItem[] } | undefined
  const dashVideoIds = Array.isArray(dash?.video)
    ? dash.video.map((v) => v.id).filter((id): id is number => typeof id === 'number')
    : []

  const video: QualityOption[] = dashVideoIds
    .map((id) => {
      const known = findQualityOption(VIDEO_QUALITY_OPTIONS, id)
      const label = known?.label || String(id)
      return { id, label, description: known?.description || label }
    })
    // 去重后按档位从高到低
    .filter((o, i, arr) => arr.findIndex((x) => x.id === o.id) === i)
    .sort((a, b) => b.id - a.id)

  const audio: QualityOption[] = Array.isArray(dash?.audio)
    ? dash.audio
        .filter((a) => typeof a.id === 'number')
        .map((a) => {
          const known = findQualityOption(AUDIO_QUALITY_OPTIONS, a.id as number)
          const label = audioLabelOf(a)
          return {
            id: a.id as number,
            label,
            description: known?.description ?? `${label} 音质`,
          }
        })
        .sort((a, b) => b.id - a.id)
    : []

  if (video.length === 0 && audio.length === 0) return null
  return { video, audio }
}

/**
 * 请求 playurl：先用 wbi 签名接口，失败再退回老接口
 *
 * @returns code 为 0 的响应；两个接口都没给出数据时返回 null
 * @throws Error('AUTH_FAILED') 未登录 / 权限不足（调用方需要提示重新登录）
 */
const requestPlayUrl = async (
  bvid: string,
  cid: number,
  mixinKey: string | null,
  extra: QueryParams,
): Promise<BiliResponse | null> => {
  const params: QueryParams = { bvid, cid, fnver: 0, fourk: 1, ...extra }

  if (mixinKey) {
    try {
      const query = encWbi({ ...params }, mixinKey)
      const res = await biliGet(`${PLAYURL_API}?${query}`)
      if (res.code === 0) return res
      checkVideoResponse(res.code)
    } catch (err) {
      if (isRequestTimeout(err) || isRateLimitError(err) || err instanceof VideoRequestError) throw err
      // 签名失效：清掉 mixin key，让下次重新拉
      clearMixinKey()
    }
  }

  const legacy: QueryParams = { ...params }
  legacy.w_rid = oldGetW_rid(legacy)
  const qs = Object.entries(legacy)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&')
  const res2 = await biliGet(`https://api.bilibili.com/x/player/playurl?${qs}`)
  if (res2.code !== 0) {
    checkVideoResponse(res2.code)
    return null
  }
  return res2
}

/**
 * 从响应里取第一条 durl 地址
 *
 * 同样优先常规 CDN 域：`url` 可能是 P2P 节点（403），而 `backup_url` 是正常 CDN。
 */
const firstDurl = (res: BiliResponse | null): string | null => {
  const durl = (
    res?.data as
      | { durl?: Array<{ url?: string; backup_url?: string[]; backupUrl?: string[] }> }
      | undefined
  )?.durl
  const first = durl?.[0]
  if (!first) return null
  return pickNormalCdnUrl(first.url, first.backup_url ?? first.backupUrl)
}

/**
 * 从一段文本里抠出 BV 号
 *
 * 用户可能直接粘 BV 号，也可能粘整段分享文案（含标题、短链、?p=2 之类），
 * 所以先找 BV 号；找不到再把文本当链接去跟随跳转（b23.tv 短链）。
 */
export const BV_PATTERN = /BV[0-9A-Za-z]{10}/

/**
 * 跟随短链拿到最终 URL（b23.tv -> www.bilibili.com/video/BVxxx）
 *
 * `net.fetch` 默认跟 302，这里只关心最终地址里的 BV 号，所以拿到 response.url 就够，
 * 不必读 body（省流量，也避免大页面解析）。
 */
const followShortLink = async (input: string): Promise<string | null> => {
  const url = input.match(/https?:\/\/\S+/)?.[0]
  if (!url) return null
  try {
    const res = await withRequestTimeout(signal => net.fetch(url, {
      headers: { Referer: 'https://www.bilibili.com/', 'User-Agent': USER_AGENT }, signal,
    }), HTTP_TIMEOUT_MS)
    return res.url || null
  } catch {
    return null
  }
}

/** 解析出来的一条视频信息（「添加视频」弹窗预览用；类型定义在 common/types/ipc） */
import type { ParsedVideoInfo } from '@common/types/ipc'
export type { ParsedVideoInfo }

/**
 * 解析用户输入的「某站视频链接 / BV 号」，取回标题、封面、UP 主
 *
 * 只在「添加视频」里用：先尽量从文本里抠 BV 号，抠不到就跟随短链，
 * 再拿 view 接口把展示需要的信息取齐。
 */
export const parseVideoInput = async (input: string): Promise<ParsedVideoInfo> => {
  const text = String(input ?? '').trim()
  if (!text) throw new Error('请先粘贴视频链接或 BV 号')

  let bvid = text.match(BV_PATTERN)?.[0] ?? ''
  if (!bvid) {
    const finalUrl = await followShortLink(text)
    bvid = finalUrl?.match(BV_PATTERN)?.[0] ?? ''
  }
  if (!bvid) throw new Error('没有识别出 BV 号，请粘贴某站视频链接或 BV 号')

  const view = await biliGet(`${VIEW_API}?bvid=${bvid}`)
  /** 同上：不透传接口原文（用户看不懂），原文只打日志 */
  if (view.code !== 0) {
    console.warn(`[parseVideo] view 接口返回非 0（code=${view.code}）：${view.message ?? ''}`)
    throw new Error('获取视频信息失败，请确认链接是否正确')
  }
  const data = view.data as
    | { title?: string; pic?: string; owner?: { name?: string }; duration?: number }
    | undefined
  return {
    bvid,
    title: typeof data?.title === 'string' ? data.title : '',
    pic: typeof data?.pic === 'string' ? data.pic : null,
    author: typeof data?.owner?.name === 'string' ? data.owner.name : null,
    duration: typeof data?.duration === 'number' ? data.duration : null,
  }
}

export async function resolveVideoUrl(
  bvid: string,
  options: { noDash?: boolean; qn?: number; audioId?: number } = {},
): Promise<ResolveVideoResult> {
  const qn = options.qn ?? DEFAULT_VIDEO_QN
  const audioId = options.audioId ?? DEFAULT_AUDIO_ID
  const viewData = await biliGet(`${VIEW_API}?bvid=${bvid}`)
  /** 同上：不透传接口原文 */
  if (viewData.code !== 0) {
    checkVideoResponse(viewData.code)
    console.warn(`[resolveVideo] view 接口返回 code=${viewData.code}`)
    throw new Error('获取视频信息失败')
  }
  const cid = viewData.data?.cid
  if (!cid) {
    /** `cid` 是接口术语，用户看不懂 —— 只说「这个视频暂时放不了」 */
    throw new Error('这个视频暂时无法播放')
  }

  const mixinKey = await getMixinKeyCached()

  /**
   * 优先 dash。
   *
   * 实测 `fnval: 1`（渐进式 mp4 / durl）**这条通道封顶 720P** ——
   * 请求 qn 填 80 / 116 / 120 都一样，`quality` 恒定回 64。
   * 1080P / 4K 只存在于 dash 里（视频轨 `id: 80` = 1920x1080），
   * 而 dash 的音视频是分开的，需要渲染层用 MSE 合成。
   */
  if (!options.noDash) {
    const dashData = await requestPlayUrl(bvid, cid, mixinKey, {
      qn,
      fnval: 16,
    }).catch((err) => {
      // dash 这一路失败不致命，交给下面的 durl 兜底；只有鉴权问题才向上抛
      if (isRequestTimeout(err) || isRateLimitError(err) || err instanceof VideoRequestError) throw err
      console.warn('[video] dash 请求失败，退回 durl')
      return null
    })
    const dash = extractDashStreams(dashData, qn, audioId)
    if (dash && dashData) {
      return { videoUrl: null, dash, viewData, playData: dashData, cid }
    }
  }

  // durl 兜底（720P，音视频混流，拖动进度最省事）
  const durlData = await requestPlayUrl(bvid, cid, mixinKey, {
    qn: 80,
    fnval: 1,
    platform: 'html5',
    high_quality: 1,
  })
  const durl = firstDurl(durlData)
  if (durl && durlData) {
    return { videoUrl: durl, dash: null, viewData, playData: durlData, cid }
  }

  throw new Error('无法获取视频地址')
}
