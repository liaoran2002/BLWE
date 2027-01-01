import { screen, type BrowserWindow } from 'electron'
import { parseAspectRatio } from '@common/constants'
import { getSetting } from './utils/setting'
import { restoreFromMaximized } from './winShowState'
import type { WallpaperMode } from './wallpaperMode'

/**
 * 当前应该锁定的宽高比数值（0 = 不限制）
 *
 * 从设置里读，**不要写死** —— 踩过的坑：原来这里是 `const FULLSCREEN_ASPECT = 16/9`，
 * 散落在「建窗口 / 退出全屏 / 退出壁纸」三处；一旦用户把比例改成 4:3，
 * 这几处会把它悄悄改回 16:9（退出全屏后比例莫名变回去）。
 * 现在统一走这个函数，改设置后行为一致。
 */
export const currentAspect = (): number => parseAspectRatio(getSetting()['common.windowAspectRatio'])

/** 进入全屏前的普通窗口状态，退出全屏时据此还原 */
interface FullScreenRestore {
  /** 普通窗口尺寸 */
  bounds: Electron.Rectangle
  maximized: boolean
}

/** 进入壁纸模式前的窗口状态，退出壁纸时据此还原 */
interface WallpaperRestore {
  /** 进入壁纸之前是否已经是全屏 */
  fullScreen: boolean
  /** 退出壁纸后（非全屏时）要还原的普通窗口尺寸 */
  bounds: Electron.Rectangle
  maximized: boolean
}

/**
 * 还原点里的尺寸是否已经不可信
 *
 * 「最大化前尺寸」存在窗口的 `rcNormalPosition` 里，而原生 `SetWindowPos` 会改写它 ——
 * 壁纸模式撑满桌面层就是一次（退出时已专门还原，见 `exitWallpaperGeometry`）。
 * 如果拿到的尺寸**等于或大于整块工作区**，它基本就是被撑满操作写坏的，
 * 直接当还原点用会让窗口「还原成满屏」。
 *
 * 这里按工作区 80% 给一个合理值；只有确实异常时才动手，正常窗口不受影响。
 */
const sanitizeRestoreBounds = (bounds: Electron.Rectangle): Electron.Rectangle => {
  const area = screen.getDisplayMatching(bounds).workArea
  if (bounds.width < area.width || bounds.height < area.height) return bounds
  console.warn(
    `[win] 还原尺寸异常（${bounds.width}x${bounds.height} >= 工作区 ${area.width}x${area.height}），改用工作区 80%`,
  )
  return {
    x: area.x + Math.round(area.width * 0.1),
    y: area.y + Math.round(area.height * 0.1),
    width: Math.round(area.width * 0.8),
    height: Math.round(area.height * 0.8),
  }
}

/**
 * 把一块矩形夹回「当前还存在的某个显示器」的工作区里
 *
 * 用途：拔掉一块屏 / 改分辨率之后，进入全屏或壁纸时记下的还原点可能落在
 * **已经不存在的坐标**上。退出全屏（或退出壁纸）时照它 `setBounds`，窗口就跑到屏幕外，
 * 用户点托盘也救不回来，只能手改配置文件。
 */
function clampBoundsToDisplay(bounds: Electron.Rectangle): Electron.Rectangle {
  const displays = screen.getAllDisplays()
  const stillVisible = displays.some((d) => {
    const a = d.workArea
    // 只要有足够面积还落在某块屏上就认为可见（允许部分越界，比如贴边）
    const overlapX = Math.max(0, Math.min(a.x + a.width, bounds.x + bounds.width) - Math.max(a.x, bounds.x))
    const overlapY = Math.max(0, Math.min(a.y + a.height, bounds.y + bounds.height) - Math.max(a.y, bounds.y))
    return overlapX * overlapY > 100 * 100
  })
  if (stillVisible) return bounds

  const area = (screen.getDisplayMatching(bounds) ?? screen.getPrimaryDisplay()).workArea
  const width = Math.min(bounds.width, area.width)
  const height = Math.min(bounds.height, area.height)
  const clamped = {
    x: Math.min(Math.max(bounds.x, area.x), area.x + area.width - width),
    y: Math.min(Math.max(bounds.y, area.y), area.y + area.height - height),
    width,
    height,
  }
  console.warn('[win] 还原点已不在任何屏幕上，夹回主屏:', JSON.stringify(bounds), '->', JSON.stringify(clamped))
  return clamped
}

/** 每个主窗口独立保存全屏和桌面挂载前的还原点。 */
export function createWindowGeometry(
  mainWindow: BrowserWindow,
  getWallpaper: () => WallpaperMode | null,
  onFullScreen: (full: boolean) => void,
) {
  /**
   * 是否处于「全屏」
   *
   * 关键：这是**应用层自己维护**的状态，绝对不要读 `mainWindow.isFullScreen()`。
   *
   * 当初引入应用层模拟的原因：主窗口是 `transparent: true`，而 Windows 上透明窗口的
   * 原生全屏是失效的 —— `setFullScreen(true)` 只会把窗口撑到屏幕大小，
   * `isFullScreen()` 依旧返回 false（electron/electron#27286）。于是老代码里出现了一连串问题：
   *   - 状态被原生值回写，全屏标志永远为 false；
   *   - 退出壁纸模式时「还原」逻辑反而把窗口撑成整屏，且因为没有状态可翻转，
   *     再点全屏只会一路往「进入全屏」走，永远退不出去。
   *
   * 注意：主窗口现在**已经不透明**了（见 `createMainWindow` 里关于壁纸模式的说明），
   * 所以「透明导致原生全屏失效」这个前提不再成立。但**应用层模拟继续保留**：
   * 它已经过大量验证、并且 `fullScreenRestore` 那套还原逻辑完全建立在它之上，
   * 没有理由为了「用回原生 API」去冒回归风险。
   *
   * 所以全屏仍是应用层模拟：解除 16:9 约束 + setBounds 铺满主屏 + 置顶盖住任务栏。
   */
  let isFullScreen = false

  let fullScreenRestore: FullScreenRestore | null = null
  let wallpaperRestore: WallpaperRestore | null = null

  /**
   * 把用户设置的宽高比应用到主窗口（幂等）
   *
   * 注意全屏 / 壁纸模式下**不要**调用它 —— 那两种情况要铺满屏幕，
   * 由 `applyFullScreenGeometry()` 里的 `setAspectRatio(0)` 解除约束。
   */
  const applyAspectRatio = (): void => {
    if (mainWindow.isDestroyed()) return
    mainWindow.setAspectRatio(currentAspect())
  }

  /**
   * 取当前窗口作为「普通窗口」时的尺寸与最大化状态
   *
   * 只在窗口不是全屏时调用：全屏是我们自己用 setBounds 撑出来的，
   * `getBounds()` / `getNormalBounds()` 都会返回整屏尺寸，不能拿来当还原点。
   */
  const readNormalWindowState = (): FullScreenRestore => {
    if (mainWindow.isDestroyed()) {
      return { bounds: { x: 160, y: 70, width: 1600, height: 900 }, maximized: false }
    }
    const maximized = mainWindow.isMaximized()
    return {
      // 最大化时 getBounds 是工作区大小，要取 normalBounds 才是还原用的尺寸。
      // 只有这条路径需要体检：非最大化时 getBounds 是窗口真实尺寸，本来就可信
      // （普通窗口允许跨屏、允许比工作区大，不能按工作区去卡它）。
      bounds: maximized
        ? sanitizeRestoreBounds(mainWindow.getNormalBounds())
        : mainWindow.getBounds(),
      maximized,
    }
  }

  /** 把窗口撑满它当前所在的那块屏（全屏的几何部分） */
  const applyFullScreenGeometry = (): void => {
    if (mainWindow.isDestroyed()) return
    // 16:9 的宽高比约束会把 setBounds 的结果改写掉，全屏时必须先解除，
    // 否则在非 16:9 的显示器上窗口撑不满，看起来就「没全屏」
    mainWindow.setAspectRatio(0)
    /**
     * ★ **全屏几何有三条硬性顺序，全都实测踩过**
     *
     * ## ① 最大化要先还原
     *
     * Windows 不允许移动 / 缩放最大化窗口，`setBounds` 只会改写还原尺寸、不动几何。
     * 不还原的话「全屏」实际停在**最大化**的尺寸（工作区，比如 `1920x1040`），
     * 任务栏那一条仍露在外面 —— 这也是「全屏没盖住屏幕」的一种形态。
     * 还原点已经在 `captureFullScreenRestore` 里记过了（含 `maximized` 与普通尺寸），
     * 退出时 `exitFullScreen` 会按它恢复成最大化，所以这里还原不丢状态。
     *
     * ## ② 必须先开缩放 → `setBounds()` → 再关缩放
     *
     * 同一个 `setBounds(w, h)` 在两种状态下语义不一样（实测 dpi=96）：
     *
     * ```
     * 可缩放   setBounds(0,0,1920,1080) → 客户区 1920x1080   ← 按客户区解释，正好铺满
     * 不可缩放 setBounds(0,0,1920,1080) → 客户区 1904x1072   ← 按外框解释，被 8px 边框吃一圈
     * ```
     *
     * 先关缩放再 setBounds 的话，右边和下边各留 8px 缝（外框右缘停在 `x=1912`，
     * 屏幕是 `1920`），看起来就是「全屏右边没盖住」。所以刻意先打开缩放，
     * 让 `setBounds` 走「客户区」语义，铺满之后再关 —— 关缩放本身不改动几何。
     *
     * ## ③ 关缩放是为了禁掉边缘热区
     *
     * 窗口是 `frame: false`，但仍带 `WS_THICKFRAME`，那圈**不可见**的 8px 边框就是
     * 缩放热区。不关的话能在全屏下把窗口拖小，而 `isFullScreen` 仍是 true，
     * 状态和几何脱节（按 F「退出全屏」会跳回一个莫名其妙的位置）。
     * 这同时也解释了「全屏下只有顶边能拖、侧边拖不动」：外框铺满屏幕后，
     * 左右/下的那圈边框被推到屏幕外，只有顶边还在屏内。
     * 退出全屏时 `exitFullScreen` / `exitWallpaperGeometry` 会恢复成可缩放。
     *
     * 整段对同一块屏重算，重复调用幂等（`display-metrics-changed` 会再走一遍）。
     */
    if (mainWindow.isMaximized()) mainWindow.unmaximize()
    mainWindow.setResizable(true)
    // 必须按「窗口现在在哪块屏」算，写死 getPrimaryDisplay() 会把副屏上的窗口拽回主屏
    mainWindow.setBounds(screen.getDisplayMatching(mainWindow.getBounds()).bounds)
    mainWindow.setResizable(false)
    // 不置顶的话任务栏会压在窗口上面，看起来也不像全屏
    mainWindow.setAlwaysOnTop(true)
  }

  /** 记录「进入全屏前」的普通窗口状态（已有记录则保留，避免被全屏几何污染） */
  const captureFullScreenRestore = (): void => {
    if (fullScreenRestore) return
    fullScreenRestore = readNormalWindowState()
    console.log('[win] 记录全屏还原点:', JSON.stringify(fullScreenRestore))
  }

  /** 进入全屏：记还原点 + 撑满主屏 */
  const enterFullScreen = (): void => {
    if (mainWindow.isDestroyed()) return
    captureFullScreenRestore()
    isFullScreen = true
    applyFullScreenGeometry()
  }

  /** 退出全屏：回到普通窗口（最大化则恢复最大化） */
  const exitFullScreen = (): void => {
    if (mainWindow.isDestroyed()) return
    isFullScreen = false
    mainWindow.setAlwaysOnTop(false)
    // 全屏时被 `applyFullScreenGeometry` 关掉的缩放要先恢复：
    // 不可缩放的窗口没有 `WS_MAXIMIZEBOX`，下面那句 `maximize()` 会失效
    mainWindow.setResizable(true)
    // 退出全屏 / 壁纸后，按用户设置的比例恢复约束（'free' = 不限制）
    applyAspectRatio()

    const point = fullScreenRestore
    fullScreenRestore = null
    if (!point) {
      // 没有记录（异常情况）：给一个合理的默认窗口尺寸，别把用户困在全屏
      mainWindow.setSize(1600, 900)
      mainWindow.center()
      return
    }
    /**
     * 原来这里是 `if (point.maximized) maximize()` —— 直接最大化、不写回尺寸。
     *
     * 那样会依赖 Windows 记着的还原尺寸（`rcNormalPosition`），而**进入全屏时那次
     * `setBounds(整屏)` 已经把它写成整屏了**：退出全屏后「拖离最大化」或点「向下还原」，
     * 窗口会还原成整屏大小（看起来像还原失效、也像拖不动）。
     * 所以这里先 `setBounds(还原点)` 把正确的尺寸写回去，再 `maximize()`。
     */
    if (point.maximized) {
      mainWindow.setBounds(point.bounds)
      mainWindow.maximize()
    } else {
      mainWindow.setBounds(point.bounds)
    }
  }

  /** 退出壁纸模式：按壁纸还原点回到全屏 / 最大化 / 普通窗口 */
  const exitWallpaperGeometry = (): void => {
    if (mainWindow.isDestroyed()) return
    const point = wallpaperRestore

    if (point?.fullScreen) {
      // 进入壁纸之前本来就是全屏，退出后回到全屏
      // （fullScreenRestore 仍然有效，用户还能再按 F 退出全屏）
      isFullScreen = true
      applyFullScreenGeometry()
      return
    }

    isFullScreen = false
    mainWindow.setAlwaysOnTop(false)
    // 全屏（含壁纸模式里那次模拟全屏）关掉的缩放要恢复，否则回到窗口模式后拖不了边
    mainWindow.setResizable(true)
    // 退出全屏 / 壁纸后，按用户设置的比例恢复约束（'free' = 不限制）
    applyAspectRatio()
    if (!point) {
      // 没有记录（异常情况）：给一个合理的默认窗口尺寸，别把用户困在全屏
      mainWindow.setSize(1600, 900)
      mainWindow.center()
      return
    }
    if (point.maximized) {
      /**
       * ★ **先把「最大化前的尺寸」写回去，再最大化**
       *
       * 壁纸模式里窗口是用原生 `SetWindowPos` 撑满桌面层的，而 Windows 会把
       * 那次改动的结果记进窗口的**还原尺寸**（`rcNormalPosition`）—— 也就是说，
       * 从壁纸出来之后，窗口的「最大化前尺寸」已经悄悄变成了整屏大小。
       *
       * 后果全在用户体验上，且看起来像两个不相干的 bug：
       *  - 拖离最大化解锁 / 点还原按钮，窗口变回**整屏大小**（等于没还原）；
       *  - 于是拖动时窗口一直是满屏，"拖不动"的观感就是这么来的。
       *
       * `setBounds` 对最大化窗口只会改还原尺寸、不改变视觉，但这里先
       * `unmaximize()` 再写，纯粹是为了让语义确定（此时窗口是隐藏的，没有视觉影响）。
       */
      if (mainWindow.isMaximized()) mainWindow.unmaximize()
    }
    mainWindow.setBounds(point.bounds)
    if (point.maximized) mainWindow.maximize()
  }

  /** 全屏状态变化后通知渲染进程 */
  const syncFullScreenState = (): void => {
    onFullScreen(isFullScreen)
  }

  function toggleFullScreen(): void {
    // 壁纸模式下窗口几何由壁纸层接管，不允许用户再切全屏
    if (mainWindow.isDestroyed() || getWallpaper()?.enabled) return
    setFullScreenState(!isFullScreen)
  }

  /**
   * 把全屏状态设为指定值（幂等）
   *
   * 老实现是「翻转」语义（isFullScreen = !isFullScreen）叠加原生 setFullScreen：
   * 原生调用在透明窗口上无效，于是状态和窗口真实几何彻底脱节，
   * 出现「退出壁纸后又变成退不掉的全屏」。现在显式设定目标状态，
   * 并且全屏完全由应用层模拟（原因见 isFullScreen 的注释）。
   */
  function setFullScreenState(target: boolean): void {
    if (mainWindow.isDestroyed()) return
    if (target === isFullScreen) {
      syncFullScreenState()
      return
    }

    if (target) {
      enterFullScreen()
    } else {
      exitFullScreen()
    }

    syncFullScreenState()
  }

  /** 记录「进入壁纸模式前」的窗口状态（已有记录则保留） */
  const captureWallpaperRestore = (): void => {
    if (wallpaperRestore || mainWindow.isDestroyed()) return
    wallpaperRestore = isFullScreen
      ? {
          fullScreen: true,
          // 全屏时窗口尺寸就是整屏，普通尺寸要问全屏还原点
          bounds: fullScreenRestore?.bounds ?? mainWindow.getBounds(),
          maximized: fullScreenRestore?.maximized ?? false,
        }
      : { fullScreen: false, ...readNormalWindowState() }
    console.log('[wallpaper] 记录还原点:', JSON.stringify(wallpaperRestore))
  }

  /**
   * 拖动窗口：最大化状态下先还原再跟手移动
   *
   * @returns 鼠标相对窗口左上角的偏移；`null` = 这次拖动不该发生
   */
  function startWindowDrag(): { offsetX: number; offsetY: number } | null {
    if (mainWindow.isDestroyed()) return null
    const cursor = screen.getCursorScreenPoint()

    /**
     * ★ **全屏时不允许拖动**（用户要求：和原生全屏一致）
     *
     * 老实现是「全屏时拖动 = 退出全屏 + 把窗口摆到鼠标下」。但全屏下标题栏
     * 是可见的（除非开了「全屏自动锁定」），顺手拖一下就退出全屏，
     * 既容易误触，也和系统全屏的行为不一致 —— 现在退出全屏只走 F / Esc / 按钮。
     *
     * 返回 `null` 而不是偏移量：渲染层拿到 `null` 就不会开始移动窗口。
     */
    if (isFullScreen) return null

    if (mainWindow.isMaximized()) {
      const fullBounds = mainWindow.getBounds()
      /**
       * 兜底：还原尺寸不可信时给一个合理值
       *
       * 「最大化前尺寸」存在窗口的 `rcNormalPosition` 里，任何一次原生 `SetWindowPos`
       * 都会改写它（壁纸模式撑满屏幕就是典型场景，退出时已专门还原，见
       * `exitWallpaperGeometry`）。万一它还是等于或大于整块工作区，按它还原就等于
       * 还原成满屏 —— 用户看到的是窗口没变小、接着拖也看不出位移，即「拖不动」。
       * 这里退回到工作区的 80%，保证「拖离最大化」这个动作永远有可感知的结果。
       */
      const workArea = screen.getDisplayMatching(fullBounds).workArea
      let normalBounds = mainWindow.getNormalBounds()
      if (normalBounds.width >= workArea.width && normalBounds.height >= workArea.height) {
        console.warn(
          '[win] 最大化前尺寸异常（' +
            `${normalBounds.width}x${normalBounds.height} >= 工作区 ` +
            `${workArea.width}x${workArea.height}），按工作区 80% 还原`,
        )
        normalBounds = {
          x: workArea.x + Math.round(workArea.width * 0.1),
          y: workArea.y + Math.round(workArea.height * 0.1),
          width: Math.round(workArea.width * 0.8),
          height: Math.round(workArea.height * 0.8),
        }
      }
      const ratioX =
        fullBounds.width > 0 ? (cursor.x - fullBounds.x) / fullBounds.width : 0.5
      const ratioY =
        fullBounds.height > 0 ? (cursor.y - fullBounds.y) / fullBounds.height : 0.5

      /**
       * ★ **必须用原生还原，不能用 `unmaximize()`**
       *
       * 这个函数是在**鼠标左键按着**的时候调的（渲染层判定拖动超过 5px 才发 IPC），
       * 而 `win.unmaximize()` 恰好在这种状态下是**空操作**：返回成功、`isMaximized()`
       * 仍为 true，松手也不补。窗口留在最大化状态后，下面和后续每一帧的
       * `setBounds / setPosition` 都会被 Windows 忽略 —— 用户看到的就是
       * 「最大化之后窗口拖不动」（实测对照见 `winShowState.ts` 顶部）。
       */
      const restore = restoreFromMaximized(mainWindow)
      if (!restore.restored) {
        console.warn(
          `[win] 拖离最大化失败（via=${restore.via}）:`,
          restore.reason ?? '原因未知',
        )
        return null
      }

      mainWindow.setBounds({
        x: Math.round(cursor.x - ratioX * normalBounds.width),
        y: Math.round(cursor.y - ratioY * normalBounds.height),
        width: normalBounds.width,
        height: normalBounds.height,
      })
      const newBounds = mainWindow.getBounds()
      return { offsetX: cursor.x - newBounds.x, offsetY: cursor.y - newBounds.y }
    }

    const bounds = mainWindow.getBounds()
    return { offsetX: cursor.x - bounds.x, offsetY: cursor.y - bounds.y }
  }

  function getScreenWorkArea(): Electron.Rectangle | null {
    if (mainWindow.isDestroyed()) return null
    const bounds = mainWindow.getBounds()
    return screen.getDisplayMatching(bounds).workArea
  }

  /**
   * 显示器变化（拔屏 / 改分辨率 / 改缩放）后，全屏与壁纸的几何是按进入时的屏幕算的，
   * 不重算就会停在旧 bounds 上（甚至落在已经拔掉的显示器坐标里）。
   * 这里只处理「正在全屏 / 壁纸」的情况：普通窗口交给 Windows 自己钳制，别乱动用户摆好的位置。
   */
  const handleDisplayChange = (): void => {
    if (mainWindow.isDestroyed()) return
    // 还原点先夹一遍：这和当前是否全屏无关，留着坏的还原点迟早会用到
    if (fullScreenRestore) {
      fullScreenRestore.bounds = clampBoundsToDisplay(fullScreenRestore.bounds)
    }
    if (wallpaperRestore) {
      wallpaperRestore.bounds = clampBoundsToDisplay(wallpaperRestore.bounds)
    }
    if (!isFullScreen && !getWallpaper()?.enabled) return
    try {
      /**
       * 壁纸模式下**不能**走 `applyFullScreenGeometry`：它用的是 `setBounds`（屏幕坐标），
       * 而挂到桌面层的窗口坐标是**父客户区** —— 两套坐标系混用正是「改完分辨率就一圈白边」
       * 的来源。壁纸模式统一交给原生贴合逻辑（顺带把父窗口被重建的情况也一并处理）。
       */
      if (getWallpaper()?.enabled) {
        getWallpaper()?.refit()
        return
      }
      // 全屏是应用层模拟的：窗口还是顶层窗口，用屏幕坐标重算就对了
      applyFullScreenGeometry()
    } catch (err) {
      console.warn('[win] 显示器变化后重算几何失败:', err)
    }
  }

  return {
    get fullScreen() { return isFullScreen },
    applyAspectRatio,
    toggleFullScreen,
    startWindowDrag,
    getScreenWorkArea,
    captureWallpaperRestore,
    exitWallpaperGeometry,
    handleDisplayChange,
    wallpaperChanged(enabled: boolean) {
      // 成功脱离并还原几何后才能清除还原点，失败时保留托盘重试所需状态。
      if (enabled) isFullScreen = true
      else wallpaperRestore = null
      syncFullScreenState()
    },
  }
}
