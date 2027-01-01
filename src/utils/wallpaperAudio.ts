// Chromium 的 AudioVideoTracks 接口不在 TypeScript 默认 DOM 声明中。
type Picture = { selected: boolean }
type Media = HTMLVideoElement & {
  videoTracks?: ArrayLike<Picture>
  audioTracks?: ArrayLike<{ enabled: boolean }>
}

/** 只开关本模块停用的视频轨。保留同一个元素和媒体时钟，不调用 play、pause 或 seek。 */
export function watchWallpaperAudio(
  video: Media,
  subscribe: (listener: (audioOnly: boolean) => void) => () => void,
): () => void {
  let audioOnly = false
  let suspended: Picture | undefined
  const reset = () => { suspended = undefined }
  const apply = () => {
    try {
      const pictures = Array.from(video.videoTracks ?? [])
      if (suspended && !pictures.includes(suspended)) reset()
      if (!audioOnly) {
        if (suspended) suspended.selected = true
        reset()
        return
      }
      // 无音轨、尚无首帧或不支持轨道控制时，保留正常画面。
      if (video.readyState < 2 || !Array.from(video.audioTracks ?? []).some(track => track.enabled)) return
      const current = pictures.find(track => track.selected)
      if (current) {
        current.selected = false
        suspended = current
      }
    } catch {
      // 切源、清空 MSE 期间轨道可能已失效。
      reset()
    }
  }
  const remove = subscribe(enabled => {
    audioOnly = enabled
    apply()
  })
  video.addEventListener('emptied', reset)
  video.addEventListener('loadeddata', apply)
  video.addEventListener('playing', apply)
  return () => {
    remove()
    video.removeEventListener('emptied', reset)
    video.removeEventListener('loadeddata', apply)
    video.removeEventListener('playing', apply)
    audioOnly = false
    apply()
  }
}
