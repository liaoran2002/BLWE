// 隔离测量画面开关的代价。只在隐藏的离屏窗口自制并循环播放静音测试片。
// 不启动 BLWE，不挂载桌面，不操作锁屏、电池或其他进程。
const { mkdtempSync, readFileSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { setTimeout: sleep } = require('node:timers/promises')
const ts = require('typescript')
const { promisify } = require('node:util')
const execFile = promisify(require('node:child_process').execFile)

async function prepare(mimeType) {
  if (!MediaRecorder.isTypeSupported(mimeType)) throw Error('Unsupported recording format: ' + mimeType)
  const canvas = document.createElement('canvas')
  canvas.width = 1280
  canvas.height = 720
  const ctx = canvas.getContext('2d')
  const stream = canvas.captureStream(30)
  const audio = new AudioContext()
  const dest = audio.createMediaStreamDestination()
  const osc = audio.createOscillator()
  const gain = audio.createGain()
  gain.gain.value = 0.000001
  osc.connect(gain).connect(dest)
  osc.start()
  stream.addTrack(dest.stream.getAudioTracks()[0])
  const rec = new MediaRecorder(stream, { mimeType })
  const chunks = []
  rec.ondataavailable = e => chunks.push(e.data)
  const done = new Promise(resolve => { rec.onstop = resolve })
  let i = 0
  const tick = setInterval(() => {
    i++
    ctx.fillStyle = '#123'
    ctx.fillRect(0, 0, 1280, 720)
    for (let j = 0; j < 24; j++) {
      ctx.fillStyle = 'hsl(' + (j * 15) + ',65%,65%)'
      ctx.fillRect((i * (j + 1)) % 1240, j * 30, 40, 30)
    }
  }, 33)
  rec.start()
  await new Promise(resolve => setTimeout(resolve, 11500))
  clearInterval(tick)
  rec.stop()
  await done
  await audio.close()
  stream.getTracks().forEach(t => t.stop())
  const v = window.v = document.querySelector('video')
  v.src = URL.createObjectURL(new Blob(chunks, { type: mimeType.split(';')[0] }))
  await v.play()
  if (!v.videoTracks?.length || !v.audioTracks?.length) throw Error('Missing video or audio track')
  return [v.videoWidth, v.videoHeight, v.videoTracks.length, v.audioTracks.length]
}

// 仅汇总本次 Electron 的解码引擎。电表是系统级数据，缺失或恒为零都不推算功耗。
function counterScript(pids) {
  const ids = pids.filter(Number.isSafeInteger).join('|')
  return String.raw`
    $samples = Get-Counter -Counter '\GPU Engine(*)\Utilization Percentage','\Power Meter(_Total)\Power' -MaxSamples 3 -ErrorAction SilentlyContinue
    $decode = foreach ($s in $samples) {
      $gpu = $s.CounterSamples | Where-Object { $_.InstanceName -match '^pid_(${ids})_.*engtype_VideoDecode' -and $_.Status -eq 0 -and $_.CookedValue -ge 0 }
      if ($gpu) { ($gpu | Measure-Object CookedValue -Sum).Sum }
    }
    $power = foreach ($s in $samples) {
      $s.CounterSamples | Where-Object { $_.InstanceName -eq '_total' -and $_.Status -eq 0 -and $_.CookedValue -gt 0 } | ForEach-Object { $_.CookedValue }
    }
    [pscustomobject]@{ decode = @($decode); power = @($power) } | ConvertTo-Json -Compress
  `
}

function summarizeCounters({ decode, power }) {
  const mean = values => values.length ? +(values.reduce((a, b) => a + b, 0) / values.length).toFixed(4) : null
  return { decodePct: mean(decode), decodeSamples: decode.length, powerMeter: mean(power), powerSamples: power.length }
}

async function counters(pids) {
  const missing = summarizeCounters({ decode: [], power: [] })
  if (process.platform !== 'win32') return missing
  try {
    const { stdout } = await execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', counterScript(pids)],
      { windowsHide: true, timeout: 6000 })
    return summarizeCounters(JSON.parse(stdout))
  } catch (error) {
    console.warn('Windows counter query failed:', error.killed ? 'timeout' : error.code ?? 'invalid output')
    return missing
  }
}

async function run({ app, BrowserWindow }) {
  const w = new BrowserWindow({
    show: false, width: 1280, height: 720, frame: false,
    webPreferences: { offscreen: true, backgroundThrottling: false, enableBlinkFeatures: 'AudioVideoTracks' },
  })
  w.webContents.on('paint', () => {})
  const exec = code => w.webContents.executeJavaScript(code)
  await w.loadURL('data:text/html,<body style="margin:0"><video muted loop style="width:100vw"></video>')
  const mimeType = process.argv.includes('--h264') ? 'video/mp4;codecs=avc1.42001f,mp4a.40.2' : 'video/webm;codecs=vp8,opus'
  console.log('Offscreen benchmark', mimeType)
  console.log('Video and tracks', await exec('(' + prepare.toString() + ')(' + JSON.stringify(mimeType) + ')'))
  const source = readFileSync(join(__dirname, '../src/utils/wallpaperAudio.ts'), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  })
  await exec(`(() => {
    const exports = {}
    ${outputText}
    exports.watchWallpaperAudio(v, callback => { window.audioOnly = callback })
  })()`)
  const media = () => exec(`({
    time: v.currentTime, frames: v.webkitDecodedFrameCount, audio: v.webkitAudioDecodedByteCount,
    dropped: v.getVideoPlaybackQuality().droppedVideoFrames, selected: v.videoTracks.selectedIndex,
    paused: v.paused
  })`)
  const measure = async (label, selected) => {
    await exec('v.currentTime = 0.1')
    await sleep(400)
    await exec('audioOnly(' + !selected + ')')
    await sleep(850)
    const before = await media()
    const metrics = counters(app.getAppMetrics().map(p => p.pid))
    const samples = []
    for (let j = 0; j < 4; j++) {
      await sleep(1000)
      const all = app.getAppMetrics()
      samples.push({
        cpu: all.reduce((a, p) => a + p.cpu.percentCPUUsage, 0),
        mib: all.reduce((a, p) => a + p.memory.workingSetSize / 1024, 0),
      })
    }
    const after = await media()
    const mean = key => +(samples.reduce((n, s) => n + s[key], 0) / samples.length).toFixed(2)
    const result = { label, cpu: mean('cpu'), mib: mean('mib'), frames: after.frames - before.frames,
      dropped: after.dropped - before.dropped, audioBytes: after.audio - before.audio,
      selected: after.selected, start: +before.time.toFixed(3), end: +after.time.toFixed(3) }
    console.log(JSON.stringify({ ...result, ...await metrics }))
    if (after.paused || after.selected !== (selected ? 0 : -1) || result.audioBytes <= 0 || after.time <= before.time ||
        (selected ? result.frames <= 0 : result.frames !== 0)) throw Error('Unexpected media state')
  }
  async function recover() {
    const recovery = await exec(`new Promise(resolve => {
      const start = performance.now()
      v.requestVideoFrameCallback((_, frame) => resolve({
        ms: Math.round(performance.now() - start),
        skewMs: Math.round(1000 * (frame.mediaTime - v.currentTime))
      }))
      audioOnly(false)
      setTimeout(() => resolve(null), 2500)
    })`)
    console.log('First frame', recovery)
    if (!recovery) throw Error('No frame after switching the track back on')
  }
  // 只模拟场景对应的策略输入。游戏负载、锁屏与电池放电需另在测试机测量。
  async function round() {
    for (const scene of ['window', 'visible']) await measure(scene, true)
    for (const scene of ['covered', 'fullscreen-game', 'locked', 'battery']) {
      await measure(scene, false)
      await recover()
    }
  }
  if (process.argv.includes('--probe')) {
    await measure('visible', true)
    await measure('covered', false)
    await recover()
    return
  }
  await round()
  await sleep(60000)
  await round()
  const paused = await exec(`(async () => {
    v.pause()
    const time = v.currentTime
    audioOnly(true)
    await new Promise(r => setTimeout(r, 300))
    audioOnly(false)
    await new Promise(r => setTimeout(r, 500))
    return v.paused && Math.abs(time - v.currentTime) < .05
  })()`)
  if (!paused) throw Error('Pause was lost')
  console.log('Pause preserved')
}

// Node 回归只导入采样函数，不启动 Electron 或创建用户目录。
module.exports = { counterScript, summarizeCounters }
if (process.versions.electron) {
  const electron = require('electron')
  const { app } = electron
  const dir = mkdtempSync(join(tmpdir(), 'blwe-frames-'))
  app.setPath('userData', dir)
  app.setPath('sessionData', dir)
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
  app.whenReady().then(() => run(electron)).then(() => app.exit(0)).catch(error => {
    console.error(error.message)
    app.exit(1)
  })
  setTimeout(() => app.exit(2), 220000)
}
