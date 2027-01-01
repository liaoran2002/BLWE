/**
 * 播放状态读写（**两种东西、两个去处**）
 *
 * | 是什么 | 放哪 | 谁写 | 频率 |
 * | :--- | :--- | :--- | :--- |
 * | 上次在播哪条线的哪个列表、第几条 | 库（`playback_state` 单行：kind + id + index） | `saveProgress` | 只在切歌 / 切源时 |
 * | 播到第几秒 | `userData/last_position` 一个小文件 | `saveLastPosition` | 每秒 |
 *
 * ## 为什么「谁 + 第几条」必须挤在一行里
 *
 * 它们是同一个事实的三段：哪条线、哪个列表、第几条。拆开放（曾经下标在
 * `playlists` / `videolists` 各自的 `last_index` 上）就会两头打架：
 * 歌单侧持久化是整份覆盖、值来自渲染层内存，而 `saveProgress` 只改库不改内存 ——
 * 刚写对的下标被下一次持久化带着旧值冲回去，续播时就灵时不灵。
 *
 * 收进这张只有一行的表之后，任何「覆盖列表」的路径都碰不到它。
 *
 * ## 为什么「谁」必须进库而不是散文件
 *
 * 它要跟列表的存在性绑定：删列表、转本地换 id 时得跟着改（`remapPlaybackSource`），
 * 而散文件做不到这一点。以前它是个设置项（`player.activeVideoListId`），
 * 于是出现「视频列表落盘、当前歌单只存内存」这种一半能续播的状态。
 */
import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import type { PlaybackPosition, PlaybackProgress, PlaybackSource, PlaybackSourceKind } from '@common/types/playback'
import { joinCacheKey } from '@common/types/playlist'
import { getDb } from './db'

interface StateRow {
  source_kind: PlaybackSourceKind | null
  source_id: string | null
  source_index: number
  updated_at: number
}

const EMPTY: PlaybackSource = { kind: '', id: '', index: 0, seconds: 0 }
const positionPath = (): string => path.join(app.getPath('userData'), 'last_position')

// updated_at 是该播放条目的写入批次。切换条目时严格递增，即使毫秒相同或系统时间回拨。
// 重排、同一列表转本地保留批次。无需修改库结构，也不必在切换时同步清除旧文件。
type StoredPosition = PlaybackPosition & { revision: number }
let active: StoredPosition | null = null

function readState(): StateRow | undefined {
  return getDb().prepare('SELECT * FROM playback_state WHERE id = 1').get() as StateRow | undefined
}

function readPosition(row: StateRow): StoredPosition | null {
  try {
    const value = JSON.parse(fs.readFileSync(positionPath(), 'utf8')) as StoredPosition
    // 旧版只有一个数字，无法确认它属于哪个条目。保留库里的下标，下次有效上报自动升级。
    if (!value || value.revision !== row.updated_at || value.kind !== row.source_kind ||
        value.id !== row.source_id || !value.itemId || !value.bvid ||
        !Number.isSafeInteger(value.seconds) || value.seconds < 0) return null
    return value
  } catch {
    return null
  }
}

function writePosition(position: StoredPosition): void {
  try {
    const file = positionPath()
    const tmp = file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(position), 'utf8')
    fs.renameSync(tmp, file)
  } catch {
    console.warn('[playback] 记录播放秒数失败')
  }
}

/** 每秒只写文件。仅接受已成功写库、且版本已经确认的那一条。 */
export const saveLastPosition = (position: PlaybackPosition): void => {
  if (!active || !position.bvid || active.kind !== position.kind || active.id !== position.id ||
      active.itemId !== position.itemId || active.bvid !== position.bvid) return
  active.seconds = Number.isFinite(position.seconds) ? Math.max(0, Math.floor(position.seconds)) : 0
  writePosition(active)
}

/** ord 可能有空号，必须按列表显示顺序取第 index 项。 */
function itemAt(kind: PlaybackSourceKind, id: string, index: number) {
  const db = getDb()
  if (kind === 'ov') {
    const item = db.prepare(
      'SELECT bvid FROM videolist_items WHERE list_id = ? ORDER BY ord LIMIT 1 OFFSET ?',
    ).get(id, index) as { bvid: string } | undefined
    return item && { itemId: item.bvid, bvid: item.bvid }
  }
  const song = db.prepare(
    `SELECT s.id, s.name, s.singer FROM playlist_songs p JOIN songs s ON s.id = p.song_id
      WHERE p.playlist_id = ? ORDER BY p.ord LIMIT 1 OFFSET ?`,
  ).get(id, index) as { id: string; name: string; singer: string } | undefined
  if (!song) return
  const meta = db.prepare('SELECT selected_bvid FROM song_meta WHERE search_key = ?')
    .get(joinCacheKey(song.name, song.singer)) as { selected_bvid: string | null } | undefined
  return { itemId: song.id, bvid: meta?.selected_bvid }
}

export const getPlaybackSource = (): PlaybackSource => {
  try {
    const row = readState()
    if (!row?.source_kind || !row.source_id) return { ...EMPTY }
    const kind = row.source_kind
    const id = row.source_id
    const index = Math.max(0, Math.floor(row.source_index) || 0)
    const source = { kind, id, index, seconds: 0 }
    const position = readPosition(row)
    if (!position) return source
    const item = itemAt(kind, id, index)
    if (!item || item.itemId !== position.itemId || (item.bvid && item.bvid !== position.bvid)) return source
    return { ...source, seconds: position.seconds, itemId: item.itemId, bvid: position.bvid }
  } catch {
    console.warn('[playback] 读取播放状态失败')
    return { ...EMPTY }
  }
}

function writeState(kind: PlaybackSource['kind'], id: string, index: number, revision: number) {
  getDb().prepare(
    `INSERT INTO playback_state (id, source_kind, source_id, source_index, updated_at)
      VALUES (1, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET source_kind = excluded.source_kind,
        source_id = excluded.source_id, source_index = excluded.source_index,
        updated_at = excluded.updated_at`,
  ).run(kind || null, id || null, index, revision)
}

const nextRevision = (row?: StateRow) => Math.max(Date.now(), (row?.updated_at ?? 0) + 1)

export const setPlaybackSource = (kind: PlaybackSource['kind'], id: string): void => {
  const row = readState()
  if (id && row?.source_kind === kind && row.source_id === id) return
  writeState(kind, id, 0, nextRevision(row))
  active = null
}

export const saveProgress = (progress: PlaybackProgress): void => {
  const { kind, id, itemId, bvid, index } = progress
  if (!id || !itemId || !Number.isSafeInteger(index) || index < 0) return
  if (itemAt(kind, id, index)?.itemId !== itemId) {
    // 列表已经删除或重排，等渲染层重载队列后再写。失败不能被当成已保存。
    throw new Error('播放队列已变化')
  }
  const row = readState()
  const previous = row && readPosition(row)
  const same = previous && previous.kind === kind && previous.id === id &&
    previous.itemId === itemId && (!bvid || previous.bvid === bvid)
  const revision = same ? previous.revision : nextRevision(row)
  writeState(kind, id, index, revision)
  active = { kind, id, itemId, bvid, seconds: 0, revision }
}

/** 同步只更新下标。即使旧条目已被删除，读取时也会再次核对实际成员。 */
export const relocatePlaybackIndex = (kind: PlaybackSourceKind, id: string, index: number): void => {
  getDb().prepare(
    'UPDATE playback_state SET source_index = ? WHERE id = 1 AND source_kind = ? AND source_id = ?',
  ).run(Math.max(0, Math.floor(index) || 0), kind, id)
}

export const remapPlaybackSource = (
  kind: PlaybackSource['kind'],
  oldId: string,
  newId: string,
): void => {
  const row = readState()
  if (!row || row.source_kind !== kind || row.source_id !== oldId) return
  if (!newId) return clearPlaybackSource()
  const position = readPosition(row)
  writeState(kind, newId, row.source_index, row.updated_at)
  if (position) writePosition({ ...position, id: newId })
  if (active) active.id = newId
}

export const clearPlaybackSource = (): void => setPlaybackSource('', '')
