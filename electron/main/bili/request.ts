/** 登录状态、平台请求和共用错误类型。所有调用共用一份登录缓存。 */
import { HTTP_TIMEOUT_MS, withRequestTimeout } from '@common/requestTimeout'
import { net, session } from 'electron'
import crypto from 'node:crypto'
import type { UserInfo } from '@common/types/ipc'

export const NAV_API = 'https://api.bilibili.com/x/web-interface/nav'

export const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36'

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33,
  9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17,
  0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
]

/** 某站接口返回体的公共形状（字段很多，只声明用到的） */
export interface BiliResponse {
  code: number
  message?: string
  data?: BiliResponseData
}

interface BiliPlayUrlItem {
  url: string
}

interface BiliResponseData {
  isLogin?: boolean
  face?: string
  uname?: string
  wbi_img?: { img_url?: string; sub_url?: string }
  cid?: number
  durl?: BiliPlayUrlItem[]
  dash?: { video?: Array<{ baseUrl: string }> }
  result?: unknown[]
  [key: string]: unknown
}

/** 搜索接口用到的参数表（键值都会被拼进 query） */
export type QueryParams = Record<string, string | number>

let cachedMixinKey: string | null = null
let mixinKeyExpireAt = 0
let cachedUserInfo: UserInfo | null = null

/**
 * 登录态（来自 nav 接口的 `isLogin` 字段）
 *
 * `null` 表示「还不知道」——和 `false` 区分开：
 * 登录窗口刚登录完时，任何基于「已知未登录」的缓存判断都会做出错误结论，
 * 所以拿不准时必须去问一次接口，而不是沿用启动时那份过期的 nav 数据。
 */
let loginState: boolean | null = null
/** 上次成功拉到 nav 数据的时间，用于判断要不要重新确认登录态 */
let navFetchedAt = 0

/** nav 数据的保鲜期；超过就在需要判断登录态时重新拉一次 */
const NAV_TTL_MS = 60 * 1000

/** 上次 nav 请求失败的时间（失败退避用，避免风控期间每秒重试） */
let navFailedAt = 0
/** 失败后的退避窗口 */
const NAV_FAIL_BACKOFF_MS = 15 * 1000

async function getCookieString(): Promise<string> {
  try {
    const cookies = await session.defaultSession.cookies.get({})
    if (cookies.length === 0) return ''
    return cookies.map((c) => `${c.name}=${c.value}`).join('; ')
  } catch {
    return ''
  }
}

const md5 = (str: string): string => crypto.createHash('md5').update(str).digest('hex')

const getMixinKey = (imgKey: string, subKey: string): string => {
  const raw = imgKey + subKey
  let result = ''
  for (let i = 0; i < 32; i++) {
    result += raw[MIXIN_KEY_ENC_TAB[i]]
  }
  return result
}

async function refreshNavData(): Promise<string | null> {
  try {
    const json = await biliGet(NAV_API)
    const imgUrl = json.data?.wbi_img?.img_url ?? ''
    const subUrl = json.data?.wbi_img?.sub_url ?? ''
    if (imgUrl && subUrl) {
      const imgKey = imgUrl.split('/').pop()?.split('.')[0] ?? ''
      const subKey = subUrl.split('/').pop()?.split('.')[0] ?? ''
      cachedMixinKey = getMixinKey(imgKey, subKey)
      mixinKeyExpireAt = Date.now() + 6 * 3600 * 1000
    }
    /**
     * 先看响应码，再认 `isLogin` —— 这一步是必须的
     *
     * 踩过：只看 `json.data?.isLogin`，任何「HTTP 200 但被风控/拦截」的响应
     * （`code` 为 -352 / -412 这类，`data` 直接是 null）都会被判成「明确未登录」，
     * 于是界面与托盘整体切成未登录，`resolveVideo` 还会把 `loginState: false`
     * 写进缓存条目 —— 之后每次解析都判「未登录时取的，现已登录」而成片重解析。
     * 真正该表达的是「这次没问到」（`null`），而不是「没登录」。
     *
     * -101 是「账号未登录」，那是**有效的**否定结论，按 isLogin 落定即可。
     */
    if (json.code !== 0 && json.code !== -101) {
      console.warn('[auth] nav 返回异常码，登录态保持不变:', json.code, json.message ?? '')
      // 只更新 wbi mixin key（上面已经算好），登录态留空表示「未知」
      loginState = null
      cachedUserInfo = null
      navFetchedAt = Date.now()
      return cachedMixinKey
    }

    if (json.data?.isLogin) {
      cachedUserInfo = {
        face: json.data.face ?? '',
        name: json.data.uname ?? '',
      }
    } else {
      cachedUserInfo = null
    }
    // 以接口返回的 isLogin 为唯一权威（cookie 存在 != 登录有效，可能已过期）
    loginState = !!json.data?.isLogin
    navFetchedAt = Date.now()
    return cachedMixinKey
  } catch {
    // 拉取失败时**不改**登录态：宁可保留上一次的结论，也不要被网络抖动带偏
    return null
  }
}

export const clearNavData = (): void => {
  cachedMixinKey = null
  mixinKeyExpireAt = 0
  cachedUserInfo = null
  loginState = null
  navFetchedAt = 0
}

/**
 * 确认当前登录态（必要时重新拉 nav）
 *
 * 判断「缓存里的播放地址还能不能用」之前必须过这一道：
 * 登录窗口刚登录完时 nav 缓存还是「未登录」，用旧状态判断会把
 * 「该重新解析成更高清晰度」误判成「缓存可用」。
 *
 * 返回值三种情况，**别把它当纯 boolean 用**：
 *  - `true`  / `false`：nav 明确给的结论；
 *  - `null`：这次没问到（网络抖动 / 风控 / 超时）—— 结论未知。
 *
 * 为什么要区分 `null`：以前这里返回 `loginState === true`，也就是「没问到 = 未登录」。
 * 启动时第一次解析如果正好赶上 nav 没问到，就会把 `loginState: false` 写进缓存，
 * 之后每次解析都判定「缓存是未登录时取的，现已登录」→ 无谓地重新解析一遍
 * （用户看到的就是「我明明没退出登录，怎么老在重新解析」）。
 */
export const ensureLoginState = async (): Promise<boolean | null> => {
  if (loginState !== null && Date.now() - navFetchedAt < NAV_TTL_MS) {
    return loginState
  }
  /**
   * 失败退避
   *
   * 登录窗口在轮询、每次解析也要问一次登录态；nav 一旦因为风控/断网失败，
   * 没有退避就是每秒一次的请求风暴（越打越像异常流量）。
   */
  if (navFailedAt && Date.now() - navFailedAt < NAV_FAIL_BACKOFF_MS) {
    return loginState
  }
  const before = navFetchedAt
  await refreshNavData()
  /**
   * 没更新 `navFetchedAt` 就说明**这次没问到**（refreshNavData 失败时不动状态）。
   * 这时候要返回 `null`（未知），而不是把上一次的结论当权威 ——
   * 「陈旧 true」会被写进缓存条目的登录态快照，「陈旧 false」会让界面无端变未登录。
   */
  if (navFetchedAt === before) {
    navFailedAt = Date.now()
    return null
  }
  navFailedAt = 0
  return loginState
}

export const clearMixinKey = (): void => {
  cachedMixinKey = null
  mixinKeyExpireAt = 0
}

export const getMixinKeyCached = async (): Promise<string | null> => {
  if (cachedMixinKey && Date.now() < mixinKeyExpireAt) return cachedMixinKey
  return refreshNavData()
}

/**
 * 取当前用户信息
 *
 * 失败分两种情况，**必须让调用方区分**（踩坑）：
 *  - nav 明确回了 `isLogin: false` → 真的没登录（`未登录`）；
 *  - nav 请求本身失败（网络抖动 / 风控 / 超时）→ 结论未知（`NAV_FAILED`）。
 *
 * 以前两种情况都抛「未登录」，渲染层就一律把界面切成未登录：托盘菜单显示「登录」、
 * 解析视频时按未登录档位取流并写进缓存，于是每次都要「重新解析」，
 * 明明登录着却像掉线一样。
 */
export const getUserInfo = async (): Promise<UserInfo> => {
  /**
   * `cachedUserInfo` 也要看 TTL
   *
   * 踩过：这里只判「有没有缓存」，于是 nav 数据可能是几天前的 —— 用户早就掉登录了，
   * 界面还拿着旧头像旧名字；反过来 nav 拿不到时又会被下面当成「未登录」。
   */
  if (cachedUserInfo && Date.now() - navFetchedAt < NAV_TTL_MS) return cachedUserInfo
  const state = await ensureLoginState()
  // 刷新失败但手里还有旧信息：继续用旧的，别误报未登录
  if (cachedUserInfo) return cachedUserInfo
  if (state === false) throw new Error('未登录')
  throw new Error('NAV_FAILED')
}

export const encWbi = (params: QueryParams, mixinKey: string): string => {
  params.wts = Math.floor(Date.now() / 1000)
  const sorted = Object.keys(params)
    .sort()
    .reduce<QueryParams>((acc, key) => {
      acc[key] = params[key]
      return acc
    }, {})
  const query = Object.entries(sorted)
    .map(([k, v]) => {
      const val = String(v).replace(/[!'()*]/g, '')
      return `${encodeURIComponent(k)}=${encodeURIComponent(val)}`
    })
    .join('&')
  const w_rid = md5(query + mixinKey)
  return `${query}&w_rid=${w_rid}`
}

export const oldGetW_rid = (params: QueryParams): string => {
  const paramStr = Object.entries(params)
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
  return md5(paramStr + 'ea1db124af3c7062474693fa704f4ff8')
}

async function biliHeaders(): Promise<Record<string, string>> {
  return {
    Cookie: await getCookieString(),
    'User-Agent': USER_AGENT,
    Referer: 'https://www.bilibili.com/',
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  }
}

/**
 * ★ **被风控**时抛出的专用错误
 *
 * 某站的风控返回的是 **HTTP 412**（「请求被拦截」，响应体是一整页 HTML
 * 而不是 JSON）。它和「网络断了 / 接口抽风」是**完全不同**的性质：
 *
 *  - 网络错误：等一下重试是合理的；
 *  - **风控 412**：再发请求只会让封禁时间更长 —— 必须**立刻停手**，
 *    并且让用户知道「暂时搜不到，等一下」，而不是傻等着重试。
 *
 * 所以单独定义这个错误类型，让上层能一眼分辨。
 *
 * ## ⚠️ `message` 用**中性措辞**（`RATE_LIMIT_MESSAGE`）
 *
 * 这个 message 可能经 `errMsg(err)` 漏到界面上（用户能截图）——
 * 里面**不能**出现「风控」「限流」「412」这类词。
 * 所以它只表达「现象 + 怎么办」，识别靠**类型**（`instanceof`）而不是靠文案。
 */
export const RATE_LIMIT_MESSAGE =
  '暂时搜不到结果，通常是操作太频繁导致的，请稍等一会儿再试'

export class RateLimitError extends Error {
  constructor(message = RATE_LIMIT_MESSAGE) {
    super(message)
    this.name = 'RateLimitError'
  }
}

/**
 * 判断一个错误是不是「被风控」
 *
 * ⚠️ 只认**类型**（`instanceof`）+ 主进程自己写的那个 message，
 * 不要在这里匹配「风控 / 412」之类的词 —— 那些词不会出现在 message 里了。
 */
export const isRateLimitError = (err: unknown): boolean =>
  err instanceof RateLimitError ||
  (err instanceof Error && err.message === RATE_LIMIT_MESSAGE)

export class VideoRequestError extends Error {
  constructor(readonly code: 'AUTH_FAILED' | 'UNAVAILABLE') {
    super(code)
  }
}

/** 搜索与取址共用账号和限流判断。只有视频接口能判定单条视频失效。 */
export function checkPlaybackAccess(code: number): void {
  if (code === -101 || code === -403) throw new VideoRequestError('AUTH_FAILED')
  if (code === -412 || code === -352 || code === -509) throw new RateLimitError()
}

export function checkVideoResponse(code: number): void {
  checkPlaybackAccess(code)
  if (code === -404) throw new VideoRequestError('UNAVAILABLE')
}

export async function biliGet(url: string): Promise<BiliResponse> {
  return withRequestTimeout(async signal => {
    const headers = await biliHeaders()
    signal.throwIfAborted()
    try {
      const response = await net.fetch(url, { method: 'GET', headers, signal })
      if (response.status === 412 || response.status === 429) throw new RateLimitError()
      if (!response.ok) throw new Error('网络请求失败')
      return await response.json() as BiliResponse
    } catch (err) {
      if (isRateLimitError(err)) throw err
      throw new Error('网络请求失败，请稍后再试')
    }
  }, HTTP_TIMEOUT_MS)
}

/**
 * 当前是否已登录（**走缓存**，不额外打接口）
 *
 * `ensureLoginState` 自己会缓存登录态（`loginState` 变量），
 * 所以这里只是给它一个更直白的名字给业务代码用。
 */
export const isLoggedIn = async (): Promise<boolean> => (await ensureLoginState()) === true
