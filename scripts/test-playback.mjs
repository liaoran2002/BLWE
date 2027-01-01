import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
import { createPinia, setActivePinia } from 'pinia'
import { createSSRApp, h, nextTick } from 'vue'
import { renderToString } from 'vue/server-renderer'

// 用实际 Vue 组件、Pinia 和 PlaybackEngine。只替代 Electron、消息提示和媒体元素。
const path = (name) => fileURLToPath(new URL(name, import.meta.url))
const server = await createServer({
  root: path('../'), configFile: false, envFile: false,
  server: { middlewareMode: true, hmr: false, watch: null },
  ssr: { noExternal: ['element-plus', 'electron'] },
  optimizeDeps: { noDiscovery: true },
  resolve: { alias: { '@common': path('../electron/common'), '@': path('../src') } },
  plugins: [vue(), {
    name: 'test-notifications', enforce: 'pre',
    // 主进程在模块初始化时用 CommonJS 加载 OpenCC。只为这个模块补上 require，
    // 避免 Vite 先缓存未启用简繁转换的版本，或让渲染层测试也能访问全局 require。
    transform(code, id) {
      if (id.endsWith('/electron/common/utils/videoRank.ts')) {
        return `import { createRequire } from 'node:module'
          const require = createRequire(import.meta.url)
          ${code}`
      }
    },
    resolveId(id, importer) {
      if (importer?.split('?')[0].endsWith('/utils/playback.ts') && id === './db') return '\0cache-fixtures'
      if (id === 'electron') return '\0electron-fixtures'
      if (importer?.endsWith('/ipc/biliApiHandlers.ts')) {
        if (id === '../biliApi') return '\0bili-fixtures'
        if (['../utils/setting', '../utils/localVideo', '../utils/playlist'].includes(id)) {
          return '\0handler-fixtures'
        }
      }
      if (importer?.endsWith('/utils/cache.ts') && id.startsWith('.')) return '\0cache-fixtures'
      if (id === 'element-plus') return '\0messages'
      if (importer?.endsWith('/utils/videolist.ts') && id.startsWith('.')) return '\0video-fixtures'
    },
    load(id) {
      if (id === '\0electron-fixtures') return `
        export const app = { getPath: () => globalThis.testData }
        export const net = {fetch: (...args) => globalThis.testFetch(...args)}
        export const session = {defaultSession: {cookies: {get: async () => []}}}
        export const ipcMain = { handle: (name, fn) => { globalThis.handlers[name] = value => fn({}, value) } }
        export const webContents = {}
        export class Notification {
          static isSupported() { return true }
          constructor(options) { this.options = options }
          on(event, fn) { this[event] = fn }
          show() { globalThis.systemNotices.push(this) }
          close() { this.closed = true }
        }
      `
      if (id === '\0bili-fixtures') return `
        export * from '/electron/main/biliApi.ts'
        export const ensureLoginState = async () => globalThis.loggedIn
        export const resolveVideoUrl = (...args) => globalThis.freshAddress(...args)
      `
      if (id === '\0handler-fixtures') return `
        export const getSetting = () => ({'cache.enable':true,'player.videoQuality':80,'player.audioQuality':30280})
        export const isLocalBvid = () => false, getLocalVideo = () => null, localMediaUrl = () => ''
        export const findSongDuration = () => null
      `
      if (id === '\0cache-fixtures') return `
        export const getDb = () => globalThis.videoDB
        export const tx = fn => {
          const db=getDb()
          db.exec('BEGIN')
          try { const result=fn(); db.exec('COMMIT'); return result }
          catch (err) { db.exec('ROLLBACK'); throw err }
        }
        export const gcOrphanVideos = () => getDb().exec(globalThis.gcSql)
        export const getSetting = () => ({'cache.searchResultExpireMs': 60000})
        export const LOCAL_BVID_PREFIX = 'lf_', pickNormalCdnUrl = value => value
      `
      if (id === '\0video-fixtures') return `
        export const getDb = () => globalThis.videoDB, tx = fn => fn()
        export const getSetting = () => ({}), isLocalBvid = () => false
        export const listPageSize = () => 40, fetchBiliListPage = async () => globalThis.page
        export const getPlaybackSource = () => globalThis.playing
        export const relocatePlaybackIndex = (kind, id, index) => {
          if (kind === playing.kind && id === playing.id) playing.index = index
        }
      `
      if (id === '\0messages') return `
        export const ElMessage = new Proxy({}, {get: (_,level) => text => globalThis.messages.push([level,text])})
        export const ElMessageBox = {confirm: (...args) => globalThis.confirmDialog(...args)}
        export const ElNotification = options => {
          globalThis.notices.push(options)
          return {close: () => options.onClose?.()}
        }
      `
    },
  }],
})
after(() => server.close())
const api = {}
globalThis.window = { electronAPI: api }
const { useQueueStore } = await server.ssrLoadModule('/src/stores/queue.ts')
const { default: Controls } = await server.ssrLoadModule('/src/components/VideoControls.vue')
const { default: Panel } = await server.ssrLoadModule('/src/components/SongVideoListDialog.vue')
const songs = (ids) => [...ids].map(platformId => ({ name: 'track', singer: 'artist', source: 'tx', platformId }))
const videos = (ids) => [...ids].map(bvid => ({ bvid, title: 'video-' + bvid }))
function setup() {
  globalThis.messages = []
  globalThis.notices = []
  const pinia = createPinia()
  setActivePinia(pinia)
  const q = useQueueStore()
  const ui = q.uiStore
  const p = q.playbackStore
  const el = {
    currentTime: 0, duration: 240, paused: true, plays: 0, buffered: { length: 0 }, ended: false,
    set src(value) { this.address = value; this.currentTime = 0; this.paused = true },
    async play() { this.paused = false; this.plays++ },
    pause() { this.paused = true },
    load() {}, removeAttribute() {},
  }
  const saved = []
  Object.assign(api, {
    searchSong: async () => ({ data: { result: videos('AB') } }),
    rememberSongVideo: async () => {},
    getSelectedBvid: async () => null,
    resolveVideoUrl: async bvid => ({ videoUrl: 'mock-' + bvid, title: 'video-' + bvid }),
    getVideoListItems: async () => videos('ABC'),
    setPlaybackSource: async () => {},
    savePlaybackPosition: async () => {},
    savePlaybackProgress: async value => saved.push(value),
    setFavorite: async (_, bvid) => ({ favorites: [bvid] }),
  })
  for (const name of ['syncTrayState', 'updateMediaSession', 'updateTaskbarProgress', 'updateMediaPosition']) {
    q.systemStore[name] = () => {}
  }
  ui.startQualityCooldown = () => {}
  p.scheduleBufferOverlay = () => {}
  p._videoHolder.el = el
  p.createEngine()
  const render = component => {
    const app = createSSRApp(component).use(pinia)
    for (const name of ['ElDropdown', 'ElDropdownMenu', 'ElDropdownItem', 'ElDialog', 'ElInput', 'ElSlider', 'ElButton']) {
      app.component(name, { render() { return h('div', [this.$slots.header?.(), this.$slots.default?.()]) } })
    }
    return renderToString(app)
  }
  return { q, p, ui, el, saved, render }
}

test('platform entry supports search, simplified and traditional titles, list parsing and shared errors', async () => {
  const platform = await server.ssrLoadModule('/electron/main/biliApi.ts')
  const request = await server.ssrLoadModule('/electron/main/bili/request.ts')
  assert.equal(platform.VideoRequestError, request.VideoRequestError)
  assert.equal(platform.ensureLoginState, request.ensureLoginState)
  assert.equal(platform.buildPrimaryKeyword('  示例  ', '甲（乙）'), '示例 歌曲 甲 乙')
  assert.equal(platform.buildFallbackKeyword('示例 歌曲', '甲', 'MV'), '示例 歌曲 甲 MV')
  const { passHardFilter } = await server.ssrLoadModule('/electron/common/utils/videoRank.ts')
  assert.ok(passHardFilter({ title: '舊錄音' }, '旧录音', [], null, 90))
  assert.deepEqual(platform.parseListInput('space.bilibili.com/12/lists/34?type=series'),
    { kind: 'series', mid: '12', id: '34' })
  assert.equal(platform.parseListInput(''), null)
})

test('appearance and search sections send validated changes through the shared settings store', async t => {
  const { p, render } = setup()
  const changes = []
  t.mock.method(p.settingStore, 'update', async change => { changes.push(change) })
  const section = async name => {
    const { default: component } = await server.ssrLoadModule('/src/components/settings/' + name + '.vue')
    let vm
    await render({ ...component, created() { vm = this }, ssrRender() {} })
    assert.equal(vm.store, p.settingStore)
    return vm
  }
  const appearance = await section('AppearanceSettings')
  appearance.setColor('common.themeColor', 'invalid')
  appearance.setColor('common.themeColor', ' #A1B2C3 ')
  appearance.setTransparency([53])
  const search = await section('SearchSettings')
  search.setNumber('player.durationToleranceSec', 1)
  search.setNumber('player.minSearchResults', -20)
  search.setting['player.filterKeywords'] = ['a b']
  search.newFilterKeyword = ' AB '
  search.addFilterKeyword()
  search.newFilterKeyword = '  测试  '
  search.addFilterKeyword()
  assert.deepEqual(changes, [
    { 'common.themeColor': '#a1b2c3' }, { 'common.glassTransparency': 55 },
    { 'player.durationToleranceSec': 10 }, { 'player.minSearchResults': 0 },
    { 'player.filterKeywords': ['a b', '测试'] },
  ])
})

test('quality menus reflect both tracks and the cooldown without blocking pause', async () => {
  const { p, ui, render } = setup()
  p.paused = true
  p.videoQuality = '1080P'
  p.audioQuality = '192K'
  p.qualityOptions = { video: [{ id: 80, label: '1080P' }, { id: 64, label: '720P' }],
    audio: [{ id: 30280, label: '192K' }] }
  const html = await render(Controls)
  assert.match(html, /视频清晰度：[^"]*1080P[^"]*点击切换/)
  assert.match(html, /音质：[^"]*192K/)
  assert.match(html, /videoName-scroll paused/)
  ui._qualityCooldownUntil = Date.now() + 3000
  const blocked = await render(Controls)
  assert.equal((blocked.match(/class="np-quality" title="正在加载中/g) ?? []).length, 2)
  assert.match(blocked, /id="playControls"/)
})

test('progress capture releases on cancel and keeps a paused A/B drag paused when endpoints cross', async t => {
  const { p, el } = setup()
  const component = Controls.components.PlaybackProgress
  const vm = { ...component.data(), playback: p, duration: 100 }
  for (const [name, fn] of Object.entries(component.methods)) vm[name] = fn.bind(vm)
  const doc = new EventTarget()
  const track = { getBoundingClientRect: () => ({ left: 0, width: 500, right: 500, top: 10, bottom: 15 }) }
  doc.getElementById = () => track
  const previous = globalThis.document
  globalThis.document = doc
  const events = new EventTarget()
  Object.assign(window, { addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events) })
  t.after(() => {
    component.beforeUnmount.call(vm)
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
    delete window.addEventListener
    delete window.removeEventListener
  })
  Object.assign(p, { abEnabled: true, abA: 20, abB: 60, duration: 100, paused: true })
  component.mounted.call(vm)
  const pointer = (type, x) => doc.dispatchEvent(Object.assign(new Event(type), { clientX: x, clientY: 12 }))
  pointer('pointerdown', 100)
  pointer('pointermove', 400)
  assert.equal(p._abDragging, true)
  pointer('pointercancel', 400)
  assert.deepEqual([p.abA, p.abB, p._abDragging, el.paused, el.plays], [60, 80, false, true, 0])
  pointer('pointerdown', 300)
  events.dispatchEvent(new Event('blur'))
  pointer('pointermove', 100)
  assert.deepEqual([p.abA, p.abB, p._abDragging], [60, 80, false])
})

test('list controls are icon-only and match the content in each mode', async () => {
  const { q, p, render } = setup()
  async function buttons() {
    const html = await render(Controls)
    return [...html.matchAll(/<button\b([^>]*class="list-control"[^>]*)>([\s\S]*?)<\/button>/g)].map(([, attrs, body]) => {
      assert.equal(body.replace(/<[^>]*>/g, '').trim(), '')
      assert.match(attrs, /aria-haspopup="dialog"/)
      assert.match(body, /aria-hidden="true"/)
      const title = attrs.match(/title="([^"]+)"/)[1]
      const action = attrs.match(/aria-label="([^"]+)"/)[1]
      const icon = body.match(/iconfont (icon-[\w-]+)/)[1]
      const expanded = attrs.match(/aria-expanded="(true|false)"/)[1]
      return [title, action, icon, expanded === 'true']
    })
  }
  const music = ['音乐列表', '音乐列表（播放队列）', 'icon-bofangduilie', false]
  const versions = ['视频列表', '视频列表（切换版本）', 'icon-bofangliebiao', false]
  const video = ['视频列表', '视频列表（播放队列）', 'icon-bofangliebiao', false]
  const opened = ([title, action]) => [title, action, 'icon-cuowu', true]
  assert.deepEqual(await buttons(), [video])
  q.songs = songs('12')
  assert.deepEqual(await buttons(), [music, versions])
  p.videoControl('queue')
  assert.deepEqual(await buttons(), [opened(music), versions])
  p.videoControl('versions')
  assert.deepEqual(await buttons(), [music, opened(versions)])
  q.songs = videos('AB')
  await p.playAt(0)
  assert.deepEqual(await buttons(), [video])
  p.videoControl('queue')
  assert.deepEqual(await buttons(), [opened(video)])
  p.videoControl('queue')
  assert.deepEqual(await buttons(), [video])
})

test('OV controls follow the active queue while the manager browses another list', async () => {
  const { q, p, ui, render, saved } = setup()
  q.videoListsStore.lists = [{ id: 'active', kind: 'local', name: 'Playing' }, { id: 'other', name: 'Other' }]
  q.videoListsStore.setActive('active')
  q.listName = 'Playing'
  q.songs = videos('ABC')
  await p.playAt(1)
  await ui.openManager('ov')
  ui.browseVideoListId = 'other'
  ui.closeManagers()
  p.videoControl('queue')
  assert.equal(ui.panelTitle, 'Playing')
  assert.equal(ui.panelIndex, 1)
  assert.equal(ui.panelList[1].bvid, 'B')
  const html = await render(Controls)
  assert.match(html, /播放队列/)
  assert.doesNotMatch(html, /切换版本/)
  assert.match(await render(Panel), /video-B/)
  assert.equal(p.currentBvid, 'B')
  let favorite
  q.videoListsStore.setFavorite = async (...args) => { favorite = args }
  api.getVideoListItems = async () => videos('CAB')
  await q.onToggleFavorite('C')
  assert.deepEqual(favorite, ['active', 'C', true])
  assert.equal(ui.panelIndex, 2)
  assert.equal(ui.browseVideoListId, 'other')
  assert.deepEqual(saved.at(-1), { kind: 'ov', id: 'active', index: 2, itemId: 'B', bvid: 'B' })
  assert.equal(q.songs[p.stepIndex(1)].bvid, 'C')
})

test('MV version changes reset the timeline. Quality switches keep time, loop and pause', async () => {
  const { q, p, ui, el, render } = setup()
  q.songs = songs('123')
  q.listName = 'Playlist'
  await p.playAt(1)
  p.onVideoLoaded()
  const html = await render(Controls)
  assert.match(html, /播放队列/)
  assert.match(html, /切换版本/)
  p.videoControl('queue')
  assert.equal(ui.panelIndex, 1)
  assert.equal(ui.panelList.length, 3)
  p.videoControl('versions')
  assert.equal(ui.panelList.length, 2)
  assert.match(await render(Panel), /video-B/)
  el.currentTime = p.currentTime = 95
  p.playControl()
  const plays = el.plays
  Object.assign(p, { abEnabled: true, abA: 90, abB: 100 })
  await p.switchQuality('video', 80)
  p.onVideoLoaded()
  assert.deepEqual([el.currentTime, p.abEnabled, p.abA, p.abB], [95, true, 90, 100])
  assert.equal(el.paused, true)
  await p.switchVersion('B')
  p.onVideoLoaded()
  assert.deepEqual([q.currentIndex, p.currentBvid, ui.panelIndex], [1, 'B', 1])
  assert.deepEqual([el.currentTime, p.abEnabled, p.abA, p.abB], [0, false, 0, 0])
  assert.equal(p.paused, true)
  assert.equal(el.plays, plays)
  await p.playAt(2)
  assert.equal(el.paused, false)
  assert.equal(q.currentIndex, 2)
})

test('refresh, manual add, favorite and reload preserve the latest MV candidates', async () => {
  const { q, p, ui } = setup()
  q.songs = songs('1')
  await p.playAt(0)
  ui.showList('versions')
  api.searchSong = async () => ({ data: { result: videos('CD') } })
  await q.onListRefresh()
  assert.equal(ui.panelList[ui.panelIndex].bvid, 'A')
  await p.switchVersion('C')
  await ui.onAddVideo(videos('E')[0])
  await p.switchVersion('E')
  await q.onToggleFavorite('D')
  await p.switchQuality('audio', 30280)
  assert.equal(ui.panelList[ui.panelIndex].bvid, 'E')
  assert.equal(ui.panelList[0].bvid, 'D')
  assert.equal(ui.panelList[0].favorites, true)
  assert.deepEqual(ui.panelList.map(v => v.bvid).sort(), ['A', 'C', 'D', 'E'])
})

test('MV queue updates use track IDs even if title and artist match', async () => {
  const { q, p, saved, ui } = setup()
  q.songs = songs('123')
  q.playlistsStore.currentId = 'music'
  q.playlistsStore.playlists = [{ id: 'music', name: 'Favorites', songs: songs('0123') }]
  await p.playAt(1)
  p.onVideoLoaded()
  p.playControl()
  p.currentTime = 73
  await q.reloadCurrentPlaylistSongs()
  ui.showList('queue')
  assert.equal(ui.panelIndex, 2)
  assert.equal(q.currentItem.platformId, '2')
  assert.equal(q.songs[p.stepIndex(1)].platformId, '3')
  assert.deepEqual(saved.at(-1), { kind: 'mv', id: 'music', index: 2, itemId: 'tx_2', bvid: 'A' })
  assert.equal(p.paused, true)
  assert.equal(p.currentTime, 73)
  assert.deepEqual([...q.randomList].sort(), [0, 1, 2, 3])
})

test('late empty MV search cannot interrupt a newer OV stream', async () => {
  const { q, p, ui, el } = setup()
  const delayed = Promise.withResolvers()
  api.searchSong = () => delayed.promise
  q.songs = songs('1')
  ui.showList('versions')
  const first = p.playAt(0)
  q.songs = videos('X')
  await p.playAt(0)
  delayed.resolve({ data: { result: [], filtered: true } })
  await first
  assert.equal(ui.listType, 'none')
  assert.equal(p.currentBvid, 'X')
  assert.equal(el.address, 'mock-X')
  assert.equal(el.paused, false)
})

test('login leaves a paused local file alone', async () => {
  const { q, p, el } = setup()
  api.resolveVideoUrl = async () => ({ videoUrl: 'mock-local', isLocal: true })
  q.songs = videos('L')
  await p.playAt(0)
  p.playControl()
  el.currentTime = 55
  p.sessionStore.loadUserInfo = async () => {}
  await p.sessionStore.onLoggedIn()
  assert.equal(el.currentTime, 55)
  assert.equal(el.paused, true)
})

test('only the winning version updates the remembered choice, not a background request', async () => {
  const { q, p } = setup()
  q.songs = [{ name: 'song1' }, { name: 'song2' }]
  const remembered = []
  api.rememberSongVideo = async (key, bvid) => remembered.push([key, bvid])
  await p.playAt(0)
  assert.equal(remembered.length,0)
  p.onVideoLoaded()
  await p.warmApi('next')
  await p.switchQuality('audio', 30280)
  const pending = Promise.withResolvers()
  q.videoList.push(videos('C')[0])
  api.resolveVideoUrl = async id => id === 'B' ? pending.promise : { videoUrl: 'mock-' + id }
  const slow = p.switchVersion('B')
  await p.switchVersion('C')
  pending.resolve({ videoUrl: 'mock-B' })
  await slow
  p.onVideoLoaded()
  assert.deepEqual(remembered, [['song1', 'A'], ['song1', 'C']])
  assert.equal(p.currentBvid, 'C')
  api.resolveVideoUrl = async () => ({ error: 'unavailable' })
  await p.switchVersion('B')
  assert.equal(p.currentBvid, 'C')
  assert.equal(remembered.length, 2)
})

test('a new empty playlist can be edited without taking over the active queue', async () => {
  const { q, p } = setup()
  q.songs = songs('123')
  q.playlistsStore.currentId = 'music'
  q.playlistsStore.playlists = [{ id: 'music', name: 'Favorites', songs: q.songs }]
  await p.playAt(1)
  api.savePlaylists = async data => data
  await q.playlistsStore.addPlaylist({ id: 'empty', name: 'Empty', songs: [] })
  assert.equal(q.playlistsStore.currentId, 'music')
  assert.equal(q.currentItem.platformId, '2')
  assert.equal(p.currentBvid, 'A')
})

test('pinning, sync and re-import preserve the actual OV position across sparse ord values', async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const { readFileSync } = await import('node:fs')
  const db = globalThis.videoDB = new DatabaseSync(':memory:')
  t.after(() => {
    db.close()
    delete globalThis.videoDB
    delete globalThis.page
    delete globalThis.playing
  })
  const schema = readFileSync(path('../electron/main/utils/db.ts'), 'utf8')
  for (const table of ['videos', 'videolists', 'videolist_items']) {
    const start = schema.indexOf('CREATE TABLE IF NOT EXISTS ' + table + ' (')
    assert.ok(start >= 0)
    db.exec(schema.slice(start, schema.indexOf(');', start) + 2))
  }
  const lists = await server.ssrLoadModule('/electron/main/utils/videolist.ts')
  const page = globalThis.page = { name: 'test', items: videos('ABCDE'), hasMore: false, total: 5, skipped: 0, cover: null }
  const playing = globalThis.playing = { kind: 'ov', id: '', index: 0 }
  const { record } = await lists.addVideoList('fav', '1')
  lists.setItemFavorite(record.id, 'C', true)
  Object.assign(playing, { id: record.id, index: 3 })
  const current = () => lists.getVideoListItems(record.id)[playing.index].bvid
  assert.equal(current(), 'D')
  assert.equal((await lists.syncVideoList(record.id)).ok, true)
  assert.equal(current(), 'D')
  page.items = videos('XABCDE')
  page.total++
  await lists.addVideoList('fav', '1')
  assert.equal(playing.index, 4)
  assert.equal(current(), 'D')
  page.items = videos('YXABCDE')
  page.total++
  assert.equal((await lists.syncVideoList(record.id)).ok, true)
  assert.equal(playing.index, 5)
  assert.equal(current(), 'D')
})

test('a delayed OV list read cannot replace a more recent queue click', async () => {
  const { q, p } = setup()
  q.songs = songs('12')
  q.videoListsStore.lists = [{ id: 'other', name: 'Other' }]
  const pending = Promise.withResolvers()
  api.getVideoListItems = async () => pending.promise
  const reading = q.onVideoListPlay('other', 0)
  await p.playAt(1)
  pending.resolve(videos('Z'))
  await reading
  assert.equal(q.mode, 'mv')
  assert.equal(q.currentItem.platformId, '2')
  assert.equal(q.videoListsStore.activeId, '')
  assert.equal(p.currentBvid, 'A')
})

test('cache cleanup keeps choices, manual candidates, favorites and local paths', async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const { readFileSync } = await import('node:fs')
  const db = globalThis.videoDB = new DatabaseSync(':memory:')
  t.after(() => { db.close(); delete globalThis.videoDB; delete globalThis.gcSql })
  const schema = readFileSync(path('../electron/main/utils/db.ts'), 'utf8')
  globalThis.gcSql = schema.slice(schema.indexOf('export const gcOrphanVideos')).match(/DELETE FROM videos[^`]+/)[0]
  for (const table of ['videos', 'song_videos', 'song_meta', 'videolist_items']) {
    const start = schema.indexOf('CREATE TABLE IF NOT EXISTS ' + table + ' (')
    assert.ok(start >= 0)
    db.exec(schema.slice(start, schema.indexOf(');', start) + 2))
  }
  const cache = await server.ssrLoadModule('/electron/main/utils/cache.ts')
  db.exec("INSERT INTO song_videos(search_key,bvid,ord,favorites) VALUES ('song','A',0,1),('song','B',1,0)")
  cache.setSelectedBvid('song','B')
  cache.setSelectedBvid('other','C')
  for (const bv of ['A','B','C','lf_test','orphan']) {
    db.prepare('INSERT INTO videos(bvid,durl_url,playurl_at) VALUES(?,?,?)').run(bv,'mock-'+bv,bv==='A'?1:Date.now())
  }
  db.exec("INSERT INTO videolist_items(list_id,bvid,ord,favorites) VALUES ('list','A',0,1),('list','lf_test',1,0)")
  const checkChoices = () => {
    assert.deepEqual(cache.getFavorites('song'), ['A'])
    assert.equal(cache.getSelectedBvid('song'), 'B')
    assert.ok(cache.getVideoAddress('C'))
    assert.equal(cache.getVideoAddress('orphan'),null)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM song_videos').get().n, 2)
    assert.equal(db.prepare("SELECT favorites FROM videolist_items WHERE bvid='A'").get().favorites,1)
    assert.equal(cache.getVideoAddress('lf_test').durlUrl,'mock-lf_test')
  }
  cache.prune()
  checkChoices()
  assert.equal(cache.getVideoAddress('A').durlUrl,null)
  assert.equal(cache.getVideoAddress('B').durlUrl,'mock-B')
  assert.equal(await cache.clearAll(),true)
  checkChoices()
  assert.deepEqual(cache.getStats(),{count:0,bytes:0})
  assert.equal(cache.getVideoAddress('B').durlUrl,null)
})

test('cache dialog handles cancellation, false, rejection and success separately', async t => {
  const { p }=setup()
  const {default:Settings}=await server.ssrLoadModule('/src/components/SettingsDialog.vue')
  t.after(()=>{delete globalThis.confirmDialog})
  const vm={cacheBusy:false,playback:p,refreshCacheStats:Settings.methods.refreshCacheStats}
  const clear=()=>Settings.methods.clearCache.call(vm)
  let calls=0
  api.clearCache=async()=>{calls++;return false}
  api.getCacheStats=async()=>({count:0,bytes:0})
  globalThis.confirmDialog=async()=>{throw 'cancel'}
  await clear()
  assert.deepEqual([calls,messages.length,vm.cacheBusy],[0,0,false])
  globalThis.confirmDialog=async()=>true
  await clear()
  assert.equal(messages.at(-1)[0],'error')
  api.clearCache=async()=>{throw Error('test')}
  await clear()
  assert.equal(messages.at(-1)[0],'error')
  api.clearCache=async()=>true
  await clear()
  assert.deepEqual(messages.map(m=>m[0]),['error','error','success'])
  assert.deepEqual(vm.cacheStats,{count:0,bytes:0})
  assert.equal(vm.cacheBusy,false)
})

test('pure platform reorder refreshes only the playing queue without restarting it', async () => {
  const {q,p,el,saved}=setup()
  q.songs=songs('123')
  q.playlistsStore.currentId='tx_1'
  q.playlistsStore.playlists=[{id:'tx_1',name:'test',songs:songs('312')}]
  await p.playAt(1)
  p.playControl()
  el.currentTime=p.currentTime=45
  const report=id=>q.systemStore.reportSyncResults([{id,ok:true,added:0,removed:0}],'test',true)
  await report('other')
  assert.equal(q.currentIndex,1)
  await report('tx_1')
  assert.deepEqual(q.songs.map(s=>s.platformId),['3','1','2'])
  assert.equal(q.currentIndex,2)
  assert.equal(q.songs[p.stepIndex(1)].platformId,'3')
  assert.equal(q.randomList[0],2)
  assert.deepEqual([el.currentTime,p.paused,el.plays],[45,true,1])
  assert.equal(saved.at(-1).index,2)
})

test('sync heartbeat follows both lists and ignores volume updates', async t=>{
  const {q,p}=setup()
  const {boot}=await server.ssrLoadModule('/src/stores/bootstrap.ts')
  const system=q.systemStore
  const stop=boot.watchSyncTimer()
  t.after(()=>{stop();system.clearSyncTimer()})
  for(const kind of ['mv','ov']){
    const list=kind==='mv'?q.playlistsStore.playlists:q.videoListsStore.lists
    const policy=kind==='mv'?{sourceUrl:'mock',sync:{mode:'interval',intervalMs:1800000}}:{kind:'fav',sourceId:'1',syncMode:'interval',syncIntervalMs:1800000}
    list.push(policy)
    await nextTick()
    const first=system._syncTimer
    assert.ok(first)
    p.settingStore.setting['player.volume']++
    await nextTick()
    assert.equal(system._syncTimer,first)
    if(kind==='mv')list[0].sync.intervalMs=600000
    else list[0].syncIntervalMs=600000
    await nextTick()
    assert.notEqual(system._syncTimer,first)
    list.pop()
    await nextTick()
    assert.equal(system._syncTimer,null)
  }
})

const settle = () => new Promise(resolve => setImmediate(resolve))

test('automatic pause explains the cause, dismissal keeps pause, manual pause stays quiet', async () => {
  const { q,p,el,render }=setup()
  const { boot }=await server.ssrLoadModule('/src/stores/bootstrap.ts')
  const { default: PauseDialog }=await server.ssrLoadModule('/src/components/PlaybackPauseDialog.vue')
  q.songs=videos('ABC')
  await p.playAt(0)
  p.onVideoLoaded()
  p.playControl()
  p.onVideoPlayStateChange()
  assert.equal(p.interruption,null)
  p.playControl()
  el.currentTime=45
  p.settingStore.setting['player.pauseOnDeviceChange']=true
  boot.onAudioDeviceChange()
  p.onVideoPlayStateChange()
  assert.equal(p.interruption.reason,'DEVICE')
  assert.equal(el.paused,true)
  const html=await render(PauseDialog)
  assert.match(html,/播放已暂停/)
  assert.match(html,/检测到音频设备变化/)
  assert.match(html,/00:45/)
  p.interruption.open=false
  assert.match(await render(Controls),/查看暂停原因/)
  assert.equal(el.paused,true)
  await p.retryPlayback()
  assert.deepEqual([el.paused,el.currentTime,p.interruption],[false,45,null])
  el.pause()
  p.onVideoPlayStateChange()
  assert.equal(p.interruption.reason,'EXTERNAL')
  await p.playAt(1)
  assert.equal(p.interruption,null)
  el.ended=true
  el.pause()
  p.onVideoPlayStateChange()
  assert.equal(p.interruption,null)
})

test('sleep waits for the next B once, including A=0, and honors cancellation, pause and normal end', async t=>{
  let now=100000
  t.mock.method(Date,'now',()=>now)
  const { q,p,el }=setup()
  q.songs=videos('AB')
  await p.playAt(0)
  p.onVideoLoaded()
  q.currentMode=q.MODE.single
  const sleep=p.sleepStore
  sleep.setupSleepTimer()
  const timer=sleep._sleepTimer
  t.after(()=>timer.dispose())
  const options={pauseCountdown:false,waitVideoEnd:true,closeApp:false}
  const fired=t.mock.method(sleep,'onSleepTimerFired')
  for(const start of [0,20]){
    Object.assign(p,{abEnabled:true,abA:start,abB:30})
    el.currentTime=start+1
    timer.start(0,1,options)
    now+=60000
    timer.syncNow()
    assert.ok(timer.snapshot().pending)
    el.currentTime=30
    p.abTick()
    p.abTick()
    assert.equal(p.interruption.reason,'AB_END')
    assert.equal(el.paused,true)
    assert.equal(timer.snapshot().active,false)
    await p.retryPlayback()
  }
  assert.equal(fired.mock.callCount(),2)
  timer.start(0,1,options)
  timer.cancel()
  now+=60000
  p.abTick()
  assert.equal(el.currentTime,20)
  assert.equal(fired.mock.callCount(),2)
  p.clearAb()
  timer.start(0,1,options)
  now+=60000
  p.videoEnded()
  assert.equal(p.interruption.reason,'TIMER')
  assert.equal(fired.mock.callCount(),3)
  timer.start(0,1,options)
  now+=60000
  timer.syncNow()
  assert.equal(fired.mock.callCount(),4)
  timer.start(0,1,{...options,pauseCountdown:true})
  now+=1000
  timer.syncNow()
  now+=120000
  assert.equal(timer.snapshot().remainMs,59000)
  timer.cancel()
})

test('one deferred advance survives foreground work and cancels on pause, seek, list change or user choice',async()=>{
  for(const action of ['advance','pause','seek','list','switch','single']){
    const {q,p,ui,el}=setup()
    q.songs=videos('ABC')
    await p.playAt(0)
    p.onVideoLoaded()
    el.currentTime=240
    if(action==='single') q.currentMode=q.MODE.single
    const request=Promise.withResolvers()
    const work=ui.withNet(()=>request.promise)
    p.videoEnded()
    if(action!=='single')p.videoEnded()
    if(action==='pause')p.playControl()
    if(action==='seek')p.changeTime(16)
    if(action==='switch')await p.playAt(2)
    if(action==='list')q.videoListsStore.setActive('other')
    if(action==='advance')p.next()
    request.resolve()
    await work
    await settle()
    assert.equal(q.currentIndex,action==='advance'?1:action==='switch'?2:0,action)
    assert.equal(p._cancelEnd,null)
    if(action==='single')assert.equal(el.currentTime,0)
  }
})

test('only confirmed unavailable videos auto-skip, with a limit and no deletion', async()=>{
  const {q,p}=setup()
  q.songs=videos('ABC')
  const calls=[]
  api.resolveVideoUrl=async id=>{
    calls.push(id)
    return id==='B'?{code:'UNAVAILABLE',videoUrl:null}:{videoUrl:'mock-'+id}
  }
  await p.playAt(0)
  p.onVideoLoaded()
  p.videoEnded()
  await settle()
  assert.deepEqual(calls,['A','B','C'])
  assert.equal(p.currentBvid,'C')
  assert.equal(q.songs.length,3)
  p.onVideoPlaying()
  assert.equal(q._ovSkipStreak,0)
  for(const code of ['NETWORK','AUTH_FAILED','RATE_LIMIT','RESOLVE_FAILED','UNAVAILABLE']){
    calls.length=0
    api.resolveVideoUrl=async id=>{calls.push(id);return {code,videoUrl:null}}
    await p.playAt(0)
    await settle()
    assert.deepEqual(calls,code==='UNAVAILABLE'?['A','B','C']:['A'])
    assert.equal(p.interruption.reason,code)
    assert.ok(p.interruption.open && p.paused)
  }
  q.songs=videos('ABCDEFG')
  calls.length=0
  await p.playAt(0)
  await settle()
  assert.equal(calls.length,5)
  assert.equal(q.songs.length,7)
})

test('failed fallback without currentSrc and exhausted routes explain pause and retry the same BV',async()=>{
  const {q,p,el}=setup()
  q.songs=videos('AB')
  await p.playAt(0)
  p.onVideoLoaded()
  el.currentTime=74
  el.currentSrc=''
  api.resolveVideoUrl=async()=>({videoUrl:null})
  p.fallbackToDurl()
  await settle()
  assert.equal(p.interruption.reason,'FALLBACK')
  assert.ok(el.paused && p._stallGivenUp)
  api.resolveVideoUrl=async id=>({videoUrl:'retry-'+id})
  await p.retryPlayback()
  p.onVideoLoaded()
  assert.deepEqual([el.address,el.currentTime,p._stallGivenUp,p.interruption],['retry-A',74,false,null])
  p.recoverFromStall()
  assert.equal(p.interruption.reason,'STALL')
  await p.retryPlayback()
  assert.equal(p.paused,false)
  assert.equal(q.currentIndex,0)
})

test('MV resume and play use distinct fallback candidates without replacing the saved choice',async()=>{
  for(const resume of [false,true]){
    const {q,p,el}=setup()
    q.songs=songs('12')
    const picks=[],calls=[]
    api.searchSong=async()=>({data:{result:videos('AABC')}})
    api.getSelectedBvid=async()=>'A'
    api.rememberSongVideo=async(_,id)=>picks.push(id)
    api.resolveVideoUrl=async id=>{calls.push(id);return id==='A'?{code:'UNAVAILABLE'}:{videoUrl:'mock-'+id}}
    if(resume)await p.restoreSongVideo(0,99)
    else await p.playAt(0)
    p.onVideoLoaded()
    assert.deepEqual(calls,['A','B'])
    assert.equal(el.currentTime,0)
    assert.deepEqual(picks,[])
    await p.switchVersion('C')
    assert.deepEqual(picks,[])
    p.onVideoLoaded()
    p.onVideoLoaded()
    assert.deepEqual(picks,['C'])
    calls.length=0
    api.resolveVideoUrl=async id=>{calls.push(id);return {code:'NETWORK'}}
    await p.restoreSongVideo(0,99)
    assert.deepEqual(calls,['A'])
    assert.equal(p.interruption.reason,'NETWORK')
  }
})

test('failed media before the first frame never overwrites MV choice', async()=>{
  const {q,p}=setup()
  q.songs=songs('12')
  const picks=[]
  api.rememberSongVideo=async(_,id)=>picks.push(id)
  await p.playAt(0)
  p.onVideoLoaded()
  await p.switchVersion('B')
  await p.videoError()
  await p.videoError()
  assert.equal(p.interruption.reason,'MEDIA')
  assert.deepEqual(picks,['A'])
})

test('OV prefetch resolves adjacent online BVs only, skips files and drops stale or empty results',async()=>{
  const {q,p}=setup()
  q.songs=videos('ABC')
  const calls=[]
  api.resolveVideoUrl=async (...args)=>{calls.push(args);return {videoUrl:'mock-'+args[0]}}
  api.searchSong=api.rememberSongVideo=async()=>assert.fail('unexpected MV call')
  p.warmElement=()=>assert.fail('unexpected media fetch')
  await p.playAt(1)
  calls.length=0
  await p.warmApi('next')
  await p.warmApi('prev')
  p.warmMedia('next')
  assert.deepEqual(calls.map(a=>a.slice(0,2)),[['C',''],['A','']])
  await p.warmApi('prev')
  assert.equal(calls.length,2)
  p.settingStore.setting['player.videoQuality']=16
  await p.warmApi('prev')
  assert.equal(calls.at(-1)[4],16)
  p.sessionStore.isLoggedIn=true
  await p.warmApi('next')
  assert.equal(calls.length,4)
  p.clearAllWarm()
  q.songs[0].bvid='lf_file'
  await p.warmApi('prev')
  assert.equal(calls.length,4)
  api.resolveVideoUrl=async()=>({videoUrl:null})
  await p.warmApi('next')
  assert.ok(p._warmFailed.next)
  assert.equal(p._warm.next,null)
  p.clearAllWarm()
  const gate=Promise.withResolvers()
  api.resolveVideoUrl=()=>gate.promise
  const task=p.warmApi('next')
  p.clearAllWarm()
  gate.resolve({videoUrl:'mock'})
  await task
  assert.equal(p._warm.next,null)
  const changed = Promise.withResolvers()
  api.resolveVideoUrl = () => changed.promise
  const warming = p.warmApi('next')
  p.sessionStore.isLoggedIn = false
  changed.resolve({ videoUrl: 'stale' })
  await warming
  assert.equal(p._warm.next, null)
})

test('pause notifications follow visibility, deduplicate and close on resume', async t => {
  const { q, p } = setup()
  const { systemActions } = await server.ssrLoadModule('/src/stores/system.ts')
  const tray = []
  api.trayUpdateState = async state => tray.push(state)
  t.after(() => { delete api.trayUpdateState })
  q.systemStore.syncTrayState = () => systemActions.syncTrayState.call(q.systemStore)
  q.songs = videos('AB')
  await p.playAt(0)
  p.pauseWithReason('DEVICE')
  assert.deepEqual([tray.at(-1).paused, tray.at(-1).pauseReason], [true, 'DEVICE'])
  await p.retryPlayback()
  assert.deepEqual([tray.at(-1).paused, tray.at(-1).pauseReason], [false, null])
  p.playControl()
  assert.deepEqual([tray.at(-1).paused, tray.at(-1).pauseReason], [true, null])
  globalThis.systemNotices = []
  t.after(() => { delete globalThis.systemNotices })
  const { PauseNotice } = await server.ssrLoadModule('/electron/main/pauseNotice.ts')
  const notice = new PauseNotice()
  let restores = 0
  const restore = async () => { restores++ }
  notice.update('DEVICE', false, restore)
  assert.equal(systemNotices.length, 0)
  assert.match(notice.heading, /设备变化/)
  notice.update(null, true, restore)
  for (let i = 0; i < 3; i++) notice.update('NETWORK', true, restore)
  assert.equal(systemNotices.length, 1)
  const [first] = systemNotices
  assert.deepEqual(first.options, { title: '播放已暂停', body: '请求播放地址时网络出错', silent: true })
  first.click()
  assert.equal(restores, 1)
  notice.update(null, true, restore)
  assert.equal(first.closed, true)
  first.click()
  assert.equal(restores, 1)
  notice.update('NETWORK', true, restore)
  assert.equal(systemNotices.length, 2)
})

test('pause during address resolution or before first frame survives loading and wallpaper mode', async () => {
  const { default: PauseDialog } = await server.ssrLoadModule('/src/components/PlaybackPauseDialog.vue')
  for (const when of ['manual', 'resolving', 'loading']) {
    const { q, p, el, render } = setup()
    q.songs = videos('AB')
    const address = Promise.withResolvers()
    api.resolveVideoUrl = () => address.promise
    const play = p.playAt(0, { seekTo: 38 })
    el.currentTime = 239
    p.videoUpDate()
    assert.equal(p.currentTime, 0)
    if (when === 'manual') p.playControl()
    if (when === 'resolving') p.pauseWithReason('TIMER')
    address.resolve({ videoUrl: 'mock' })
    await play
    if (when === 'loading') p.pauseWithReason('DEVICE')
    p.onVideoLoaded()
    assert.ok(el.paused && p.paused && !p._awaitingFrame)
    assert.equal(el.currentTime, 38)
    if (when === 'manual') {
      assert.equal(p.interruption, null)
      continue
    }
    p.windowStore.wallpaperEnabled = true
    assert.doesNotMatch(await render(PauseDialog), /播放已暂停/)
    p.windowStore.wallpaperEnabled = false
    assert.match(await render(PauseDialog), /00:38/)
    assert.equal(p.interruption.open, true)
    p.interruption.open = false
    p.changeTime(51)
    assert.deepEqual([p.paused, el.paused, el.currentTime, p.interruption, p._stallGivenUp],
      [false, false, 51, null, false])
  }
})

test('failed play on startup, seek and single repeat explains pause, superseded failures stay quiet', async () => {
  for (const action of ['start', 'seek', 'repeat', 'superseded']) {
    const { q, p, el } = setup()
    q.songs = videos('AB')
    const pending = Promise.withResolvers()
    const original = el.play
    if (action !== 'start') {
      await p.playAt(0)
      p.onVideoLoaded()
    }
    el.play = () => pending.promise
    if (action === 'start') await p.playAt(0)
    else if (action === 'repeat') {
      q.currentMode = q.MODE.single
      p.videoEnded()
    } else {
      p.playControl()
      p.changeTime(12)
    }
    if (action === 'superseded') {
      el.play = original
      await p.playAt(1)
    }
    pending.reject(new Error('test playback failure'))
    await settle()
    if (action === 'superseded') assert.equal(p.interruption, null)
    else assert.ok(p.paused && el.paused && p.interruption.reason === 'START', action)
  }
})

test('local file repairs can be cancelled, retried, or superseded without affecting another item', async t => {
  const { q, p, el, render } = setup()
  const { default: PauseDialog } = await server.ssrLoadModule('/src/components/PlaybackPauseDialog.vue')
  t.after(() => { delete globalThis.confirmDialog })
  q.songs = [{ title: 'Local', bvid: 'lf_A' }, ...videos('B')]
  let missing = true
  api.resolveVideoUrl = async id => id === 'lf_A' && missing
    ? { code: 'LOCAL_MISSING' } : { videoUrl: 'mock-' + id, isLocal: id === 'lf_A' }
  await p.playAt(0, { seekTo: 40 })
  assert.equal(p.interruption.reason, 'LOCAL_MISSING')
  assert.match(await render(PauseDialog), /处理文件/)
  globalThis.confirmDialog = async () => { throw 'close' }
  await p.repairLocalFile()
  assert.equal(p.interruption.reason, 'LOCAL_MISSING')
  globalThis.confirmDialog = async () => true
  api.pickLocalVideo = async () => 'test-file'
  api.relocateLocalVideo = async () => { missing = false; return { ok: true } }
  await p.repairLocalFile()
  p.onVideoLoaded()
  assert.deepEqual([p.currentBvid, el.currentTime, p.paused], ['lf_A', 40, false])
  el.error = { code: 2 }
  api.localVideoExists = async () => ({ exists: false })
  await p.videoError()
  assert.equal(p.interruption.reason, 'LOCAL_MISSING')
  const dialog = Promise.withResolvers()
  globalThis.confirmDialog = () => dialog.promise
  const repair = p.repairLocalFile()
  p.removeLocalItemFromList = () => assert.fail('stale removal')
  await p.playAt(1)
  dialog.reject('cancel')
  await repair
  assert.equal(p.currentBvid, 'B')
})

test('temporary MV keeps its own position on quality change, skipped OV does not inherit a seek', async () => {
  const { q, p, el } = setup()
  q.songs = songs('12')
  api.getSelectedBvid = async () => 'A'
  api.resolveVideoUrl = async id => id === 'A' ? { code: 'UNAVAILABLE' } : { videoUrl: 'mock-' + id }
  await p.restoreSongVideo(0, 80)
  p.onVideoLoaded()
  el.currentTime = 54
  await p.switchQuality('video', 16)
  p.onVideoLoaded()
  assert.deepEqual([p.currentBvid, el.currentTime, p.engine.stream.temporary], ['B', 54, true])
  q.songs = videos('AB')
  await p.restoreSongVideo(0, 80)
  await settle()
  p.onVideoLoaded()
  assert.deepEqual([p.currentBvid, el.currentTime, p.seekAfterLoad], ['B', 0, 0])
})

test('OV handler reuses valid addresses, chooses DASH quality and refreshes expired or mismatched login data', async t => {
  const handlers = globalThis.handlers = {}
  globalThis.loggedIn = true
  t.after(() => {
    delete globalThis.handlers
    delete globalThis.loggedIn
    delete globalThis.freshAddress
  })
  const { registerApiHandlers } = await server.ssrLoadModule('/electron/main/ipc/biliApiHandlers.ts')
  const dash = {
    video: [16, 80].map(id => ({ id, mimeType: 'video/mp4', baseUrl: 'https://test.invalid/video-' + id })),
    audio: [{ id: 30280, mimeType: 'audio/mp4', baseUrl: 'https://test.invalid/audio' }],
  }
  const record = { playurl: { data: { dash } }, dashTried: true, loginState: true }
  const writes = []
  const cacheManager = {
    getVideoAddress: () => record,
    updateVideoResult: (...args) => writes.push(args.slice(0, 2)),
  }
  let fresh = 0
  globalThis.freshAddress = async () => {
    fresh++
    return { videoUrl: 'mock-fresh', playData: { data: {} } }
  }
  registerApiHandlers({ cacheManager })
  const resolve = qn => handlers['api:resolveVideo']({ bvid: 'A', keyword: '', qn })
  assert.equal((await resolve(16)).dash.videoId, 16)
  assert.equal((await resolve(80)).dash.videoId, 80)
  assert.equal(fresh, 0)
  dash.audio[0].baseUrl += '?deadline=1'
  assert.equal((await resolve(80)).videoUrl, 'mock-fresh')
  dash.audio[0].baseUrl = 'https://test.invalid/audio'
  globalThis.loggedIn = false
  assert.equal((await resolve(16)).videoUrl, 'mock-fresh')
  assert.deepEqual(writes, [['', 'A'], ['', 'A']])
  assert.equal(fresh, 2)
})

test('MV search limits and login failures stop before trying another address', async () => {
  const { checkPlaybackAccess } = await server.ssrLoadModule('/electron/main/biliApi.ts')
  for (const [code, reason] of [[-352, 'RATE_LIMIT'], [-412, 'RATE_LIMIT'], [-101, 'AUTH_FAILED']]) {
    const { q, p } = setup()
    q.songs = songs('12')
    api.getSelectedBvid = async () => 'A'
    api.searchSong = async () => checkPlaybackAccess(code)
    let resolves = 0
    api.resolveVideoUrl = async () => { resolves++; return { videoUrl: 'mock' } }
    await p.playAt(0)
    assert.equal(p.interruption.reason, reason)
    assert.equal(resolves, 0)
  }
})

test('a first frame on a backup route cannot reset the route and downgrade limits', async () => {
  const { q, p, el } = setup()
  q.songs = videos('AB')
  await p.playAt(0)
  p.onVideoLoaded()
  el.currentTime = 54
  p.dashSource = { videoUrls: ['first', 'second', 'third'] }
  p._stallQualityDrops = 2
  p.engine.retargetDash = () => { el.currentTime = 0 }
  for (const route of ['second', 'third']) {
    p.recoverFromStall()
    p.onVideoLoaded()
    assert.equal(p.dashSource.videoUrl, route)
    assert.equal(p._stallQualityDrops, 2)
    assert.equal(el.currentTime, 54)
  }
  api.resolveVideoUrl = async () => ({ code: 'NETWORK' })
  p.recoverFromStall()
  await settle()
  assert.equal(p.interruption.reason, 'NETWORK')
  assert.match(p.interruption.detail, /备用线路/)
  assert.equal(p.interruption.at, 54)
})

test('a sleep deadline cannot overwrite an existing recovery action', async t => {
  const { q, p, el } = setup()
  q.songs = videos('AB')
  await p.playAt(0)
  p.onVideoLoaded()
  el.currentTime = 68
  p.pauseWithReason('MEDIA')
  const sleep = p.sleepStore
  sleep.setupSleepTimer()
  const timer = sleep._sleepTimer
  t.after(() => timer.dispose())
  let now = 1000000
  t.mock.method(Date, 'now', () => now)
  timer.start(0, 1, { pauseCountdown: false, waitVideoEnd: true, closeApp: false })
  now += 60000
  timer.syncNow()
  assert.equal(timer.snapshot().active, false)
  assert.equal(p.interruption.reason, 'MEDIA')
  assert.equal(p.interruption.at, 68)
})

test('wallpaper closes both managers and panels, retaining the sleep timer and pause reason', async t => {
  const { p, ui } = setup()
  const { boot } = await server.ssrLoadModule('/src/stores/bootstrap.ts')
  const sleep = p.sleepStore
  const stop = boot.watchWallpaper()
  sleep.setupSleepTimer()
  t.after(() => { stop(); sleep._sleepTimer.dispose() })
  sleep._sleepTimer.start(0, 5, { pauseCountdown: false, waitVideoEnd: false, closeApp: false })
  p.pauseWithReason('DEVICE')
  for (const mode of ['mv', 'ov']) {
    await ui.openManager(mode)
    assert.ok(mode === 'mv' ? ui.playlistManagerVisible : ui.videoListVisible)
    sleep.sleepPanelVisible = true
    Object.assign(ui, { listType: 'queue', settingsVisible: true, aboutVisible: true, addVideoVisible: true })
    p.windowStore.wallpaperEnabled = true
    await nextTick()
    assert.equal(ui.listType, 'none')
    assert.ok(!ui.playlistManagerVisible && !ui.videoListVisible && !sleep.sleepPanelVisible)
    assert.ok(!ui.settingsVisible && !ui.aboutVisible && !ui.addVideoVisible)
    p.windowStore.wallpaperEnabled = false
    await nextTick()
    assert.ok(sleep._sleepTimer.snapshot().active)
    assert.equal(p.interruption.reason, 'DEVICE')
  }
})

test('both independent video import dialogs follow their parent when it closes', async () => {
  const { default: Manager } = await server.ssrLoadModule('/src/components/VideoListManager.vue')
  const fromQueue = { importVisible: true }
  const fromManager = { importVisible: true }
  Panel.watch.listType.call(fromQueue, 'none')
  Manager.watch.visible.call(fromManager, false)
  assert.ok(!fromQueue.importVisible && !fromManager.importVisible)
})

test('86 seconds stay with the same video across restart and reorder, never crossing sources', async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const dir = globalThis.testData = mkdtempSync(join(tmpdir(), 'blwe-playback-'))
  const db = globalThis.videoDB = new DatabaseSync(':memory:')
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
    delete globalThis.videoDB
    delete globalThis.testData
  })
  const schema = readFileSync(path('../electron/main/utils/db.ts'), 'utf8')
  for (const table of ['playback_state', 'videolist_items', 'playlist_songs', 'songs', 'song_meta']) {
    const start = schema.indexOf('CREATE TABLE IF NOT EXISTS ' + table + ' (')
    assert.ok(start >= 0)
    db.exec(schema.slice(start, schema.indexOf(');', start) + 2))
  }
  db.exec(`
    INSERT INTO videolist_items (list_id,bvid,ord,origin,added_at) VALUES
      ('A','X',1,'manual',0),('A','Y',4,'manual',0),('A','Z',9,'manual',0),
      ('B','X',1,'manual',0),('B','Z',4,'manual',0);
    INSERT INTO songs (id,name,singer) VALUES ('tx_1','track','artist'),('tx_2','track','artist');
    INSERT INTO playlist_songs VALUES ('M',0,'tx_1'),('M',1,'tx_2');
    INSERT INTO song_meta (search_key,selected_bvid,updated_at) VALUES ('track-artist','V',0);
  `)
  const load = id => server.ssrLoadModule('/electron/main/utils/playback.ts?restart=' + id)
  const a = { kind: 'ov', id: 'A', index: 2, itemId: 'Z', bvid: 'Z' }
  const b = { ...a, id: 'B', index: 1 }
  let store = await load(1)
  store.saveProgress(a)
  const file = join(dir, 'last_position')
  for (const value of ['86', '{', 'null']) {
    writeFileSync(file, value)
    assert.deepEqual(store.getPlaybackSource(), { kind: 'ov', id: 'A', index: 2, seconds: 0 })
  }
  store.saveLastPosition({ ...a, seconds: 86.8 })
  store = await load(2)
  assert.deepEqual(store.getPlaybackSource(), { ...a, seconds: 86 })
  db.exec("UPDATE videolist_items SET ord = 0 WHERE list_id='A' AND bvid='Z'")
  store.relocatePlaybackIndex('ov', 'A', 0)
  store.saveProgress({ ...a, index: 0 })
  assert.equal(store.getPlaybackSource().seconds, 86)
  store.setPlaybackSource('ov', 'B')
  store.saveProgress(b)
  store = await load(3)
  assert.deepEqual(store.getPlaybackSource(), { kind: 'ov', id: 'B', index: 1, seconds: 0 })
  store.saveProgress(b)
  store.saveLastPosition({ ...b, seconds: 23 })
  store.saveLastPosition({ ...a, seconds: 99 })
  assert.equal(store.getPlaybackSource().seconds, 23)
  store.clearPlaybackSource()
  store.saveLastPosition({ ...b, seconds: 81 })
  assert.deepEqual(store.getPlaybackSource(), { kind: '', id: '', index: 0, seconds: 0 })
  store.saveProgress(b)
  assert.equal(store.getPlaybackSource().seconds, 0)
  store.saveLastPosition({ ...b, seconds: 32 })
  db.exec("UPDATE videolist_items SET bvid='lf_local' WHERE list_id='B' AND bvid='Z'")
  assert.equal(store.getPlaybackSource().seconds, 0)
  assert.throws(() => store.saveProgress(b), /队列/)
  const mv = { kind: 'mv', id: 'M', index: 0, itemId: 'tx_1', bvid: 'V' }
  store.saveProgress(mv)
  store.saveLastPosition({ ...mv, seconds: 65 })
  db.exec("UPDATE playlist_songs SET ord=3 WHERE song_id='tx_1'")
  store.relocatePlaybackIndex('mv', 'M', 1)
  assert.equal(store.getPlaybackSource().seconds, 65)
  db.exec("UPDATE song_meta SET selected_bvid='W'")
  assert.equal(store.getPlaybackSource().seconds, 0)
  const other = { ...mv, index: 1, bvid: 'W' }
  store.saveProgress(other)
  store.saveLastPosition({ ...other, seconds: 46 })
  store.saveLastPosition({ ...mv, seconds: 91 })
  assert.equal(store.getPlaybackSource().seconds, 46)
  store.saveProgress({ ...other, index: 0, itemId: 'tx_2' })
  assert.equal(store.getPlaybackSource().seconds, 0)
})

test('resume checks the resolved version and track ID, fallback starts at zero', async () => {
  for (const [id, itemId, bvid, expected] of [
    ['gone', 'tx_1', 'A', 0], ['M', 'tx_2', 'A', 0], ['M', 'tx_1', 'B', 0], ['M', 'tx_1', 'A', 86],
  ]) {
    const { q, p, el } = setup()
    q.playlistsStore.playlists = [{ id: 'M', name: 'test', songs: songs('1') }]
    q.playlistsStore.currentId = 'M'
    p.settingStore.setting['player.resumeOnStart'] = true
    api.getPlaybackSource = async () => ({ kind: 'mv', id, index: 0, itemId, bvid, seconds: 86 })
    assert.equal(await p.tryResume(), true)
    p.onVideoLoaded()
    assert.equal(el.currentTime, expected)
  }
})

test('failed progress retries, pending and successful writes deduplicate even after A-B-A', async () => {
  const { q } = setup()
  q.videoListsStore.activeId = 'list'
  q.songs = videos('AB')
  const calls = []
  api.savePlaybackProgress = progress => {
    const result = Promise.withResolvers()
    calls.push({ ...result, progress })
    return result.promise
  }
  const save = index => { q.currentIndex = index; q.systemStore.saveProgress() }
  save(0); save(0)
  assert.equal(calls.length, 1)
  calls[0].reject(Error('simulated database error'))
  await settle()
  save(0)
  calls[1].resolve()
  await settle()
  save(0)
  assert.equal(calls.length, 2)
  save(1); save(0)
  calls[3].resolve()
  await settle()
  calls[2].resolve()
  await settle()
  save(0)
  assert.equal(calls.length, 4)
  save(1); save(0)
  calls[4].reject(Error('late failure'))
  calls[5].resolve()
  await settle()
  save(0)
  assert.deepEqual(calls.map(c => c.progress.itemId), [...'AABABA'])
})

test('HTTP timeout aborts a stuck fetch or body without retrying a video or changing error class', async t => {
  const bili = await server.ssrLoadModule('/electron/main/biliApi.ts')
  const { HTTP_TIMEOUT_MS } = await server.ssrLoadModule('/electron/common/requestTimeout.ts')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => { delete globalThis.testFetch })
  for (const stage of ['fetch', 'json']) {
    const stuck = Promise.withResolvers()
    let signal
    globalThis.testFetch = async (_, options) => {
      signal = options.signal
      return stage === 'fetch' ? stuck.promise : { ok: true, json: () => stuck.promise }
    }
    const work = bili.resolveVideoUrl('test')
    await settle()
    const result = assert.rejects(work, /网络请求超时/)
    assert.equal(signal.aborted, false)
    t.mock.timers.tick(HTTP_TIMEOUT_MS)
    await result
    assert.equal(signal.aborted, true)
    stuck.reject(Error('late failure'))
    await settle()
  }
  globalThis.testFetch = async () => ({ status: 429 })
  await assert.rejects(bili.resolveVideoUrl('test'), bili.isRateLimitError)
})

test('foreground timeout unlocks next and retry, late results cannot replace the new stream', async t => {
  const { IPC_TIMEOUT_MS } = await server.ssrLoadModule('/electron/common/requestTimeout.ts')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const stage of ['searchSong', 'resolveVideoUrl', 'getSelectedBvid']) {
    const { q, p, ui, el } = setup()
    q.songs = stage === 'resolveVideoUrl' ? videos('AB') : songs('12')
    const stuck = Promise.withResolvers()
    const normal = api[stage]
    api[stage] = () => stuck.promise
    const work = p.playAt(0)
    await settle()
    assert.equal(ui.netBusy, true)
    t.mock.timers.tick(IPC_TIMEOUT_MS)
    assert.equal(await work, false)
    assert.equal(p.interruption.reason, 'TIMEOUT')
    assert.equal(ui.netBusy, false)
    api[stage] = normal
    if (stage === 'resolveVideoUrl') p.next()
    else await p.retryPlayback()
    await settle()
    stuck.resolve({ videoUrl: 'late' })
    await settle()
    assert.equal(p.interruption, null)
    assert.equal(el.address, stage === 'resolveVideoUrl' ? 'mock-B' : 'mock-A')
    assert.equal(ui.netBusy, false)
  }
})

test('changing sources releases old playback waits without unlocking unrelated work', async () => {
  const { q, p, ui, el } = setup()
  const old = Promise.withResolvers(), unrelated = Promise.withResolvers()
  q.songs = videos('AB')
  const other = ui.withNet(() => unrelated.promise)
  api.resolveVideoUrl = bvid => bvid === 'A' ? old.promise : Promise.resolve({ videoUrl: bvid })
  const first = p.playAt(0)
  q.songs = videos('XY')
  await p.playAt(0)
  await settle()
  assert.equal(ui._netBusyCount, 1)
  unrelated.resolve()
  await other
  assert.equal(ui.netBusy, false)
  p.next()
  await settle()
  old.reject(Error('late response'))
  assert.equal(await first, false)
  assert.deepEqual([el.address, p.interruption, ui.netBusy], ['Y', null, false])
})

test('audio watch ignores inputs, reordering, stale results, failures, disabled and paused states', async () => {
  const { boot } = await server.ssrLoadModule('/src/stores/bootstrap.ts')
  const { q, p } = setup()
  q.songs = videos('AB')
  await p.playAt(0)
  p.onVideoLoaded()
  const output = (deviceId, groupId) => ({ kind: 'audiooutput', deviceId, groupId })
  const devices = group => [output('default', group), output('a'), output('b')]
  let list = devices('a'), refresh
  const stop = boot.setupAudioDeviceWatch({
    enumerateDevices: async () => list,
    addEventListener: (_, fn) => { refresh = fn },
    removeEventListener: (_, fn) => { assert.equal(refresh, fn); refresh = null },
  })
  await settle()
  list = [{ kind: 'audioinput' }, ...devices('a').reverse(), { kind: 'videoinput' }]
  await refresh()
  const late = Promise.withResolvers()
  list = late.promise
  const pending = refresh()
  list = devices('a')
  await refresh()
  late.resolve(devices('b'))
  await pending
  assert.equal(p.paused, false)
  list = Promise.reject(Error('unavailable'))
  await refresh()
  list = devices('b')
  await refresh()
  assert.equal(p.paused, false)
  p.settingStore.setting['player.pauseOnDeviceChange'] = false
  list = devices('a')
  await refresh()
  p.settingStore.setting['player.pauseOnDeviceChange'] = true
  await refresh()
  assert.equal(p.paused, false)
  p.playControl()
  list = devices('b')
  await refresh()
  assert.deepEqual([p.paused, p.interruption], [true, null])
  p.playControl()
  list = devices('a')
  await refresh()
  assert.equal(p.interruption.reason, 'DEVICE')
  stop()
  assert.equal(refresh, null)
})

test('wallpaper audio only retains user pause, A/B, media keys and sleep deadline across source changes', async t => {
  const { watchWallpaperAudio } = await server.ssrLoadModule('/src/utils/wallpaperAudio.ts')
  const { q, p, el } = setup()
  const events = new EventTarget()
  Object.assign(el, { audioTracks: [{ enabled: true }], videoTracks: [{ selected: true }], readyState: 2,
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) })
  let set
  const stop = watchWallpaperAudio(el, fn => { set = fn; return () => { set = null } })
  t.after(stop)
  q.songs = videos('AB')
  await p.playAt(0)
  p.onVideoLoaded()
  el.currentTime = 75
  set(true)
  assert.equal(el.videoTracks[0].selected, false)
  const controls = {}
  Object.defineProperty(navigator, 'mediaSession', { configurable: true, value: {
    setActionHandler: (key, cb) => { controls[key] = cb },
  } })
  t.after(() => { delete navigator.mediaSession })
  q.systemStore.setupMediaSessionActions()
  controls.pause()
  set(false)
  assert.deepEqual([el.paused, el.currentTime, el.videoTracks[0].selected, el.plays], [true, 75, true, 1])
  controls.play()
  set(true)
  events.dispatchEvent(new Event('emptied'))
  await p.playAt(1)
  el.videoTracks = [{ selected: true }]
  p.onVideoLoaded()
  events.dispatchEvent(new Event('loadeddata'))
  assert.equal(el.videoTracks[0].selected, false)
  let now = 100000
  t.mock.method(Date, 'now', () => now)
  const sleep = p.sleepStore
  sleep.setupSleepTimer()
  t.after(() => sleep._sleepTimer.dispose())
  q.currentMode = q.MODE.single
  p.abEnabled = true
  p.abA = 12
  p.abB = 30
  el.currentTime = 30
  p.abTick()
  assert.equal(el.currentTime, 12)
  sleep._sleepTimer.start(0, 1, { pauseCountdown: false, waitVideoEnd: true, closeApp: false })
  now += 60000
  sleep._sleepTimer.syncNow()
  el.currentTime = 30
  p.abTick()
  set(false)
  assert.deepEqual([p.interruption.reason, el.paused, el.videoTracks[0].selected], ['AB_END', true, true])
  el.audioTracks = []
  set(true)
  assert.equal(el.videoTracks[0].selected, true)
})
