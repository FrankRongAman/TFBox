const { app, BrowserWindow, ipcMain, dialog, globalShortcut, shell } = require('electron')
const path = require('path')
const ffmpeg = require('fluent-ffmpeg')
const fs = require('fs')
const { execFile } = require('child_process')
const { autoUpdater } = require('electron-updater')

// Avoid Chromium/Electron GPU process usage. On affected display drivers this
// can trigger VIDEO_SCHEDULER_INTERNAL_ERROR after the app has been open awhile.
app.disableHardwareAcceleration()
app.commandLine.appendSwitch('disable-gpu')
app.commandLine.appendSwitch('disable-gpu-compositing')
app.commandLine.appendSwitch('disable-gpu-rasterization')
app.commandLine.appendSwitch('disable-accelerated-video-decode')
app.commandLine.appendSwitch('disable-accelerated-2d-canvas')
app.commandLine.appendSwitch('disable-features', 'UseSkiaRenderer,Vulkan,CanvasOopRasterization')

// FFmpeg 路径
const ffmpegPath = app.isPackaged
  ? path.join(process.resourcesPath, 'ffmpeg.exe')
  : path.join(__dirname, 'ffmpeg.exe')
ffmpeg.setFfmpegPath(ffmpegPath)

function inspectMediaWithFfmpeg(inputPath) {
  return new Promise((resolve, reject) => {
    execFile(ffmpegPath, ['-hide_banner', '-i', inputPath], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      const output = `${stdout || ''}\n${stderr || ''}`
      const match = output.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
      if (!match) return reject(new Error(`无法读取视频时长：${path.basename(inputPath)}`))
      const duration = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
      resolve({ duration, hasAudio: /Stream #.*Audio:/i.test(output) })
    })
  })
}

let mainWindow
let currentFFmpeg = null
let isQuitting = false
let cleanupDone = false
const appIconPath = path.join(__dirname, 'resource', 'TFBOX.png')

function cleanupBeforeQuit() {
  if (cleanupDone) return
  cleanupDone = true
  isQuitting = true

  if (currentFFmpeg) {
    try { currentFFmpeg.kill('SIGKILL') } catch {}
    currentFFmpeg = null
  }

  try { globalShortcut.unregisterAll() } catch {}

  // The native cursor overlay is intentionally disabled. It uses DirectX/GPU
  // resources and has triggered VIDEO_SCHEDULER_INTERNAL_ERROR on shutdown.
}

// 安全发送 IPC 消息，防止窗口销毁后报错
function safeSend(channel, data) {
  if (isQuitting) return;
  if (!mainWindow) return;
  try {
    if (!mainWindow.webContents || mainWindow.webContents.isDestroyed()) return;
    mainWindow.webContents.send(channel, data);
  } catch (e) {
    // 忽略发送错误
  }
}

// 临时运行配置仍放在 Electron userData；用户可见配置统一使用中文目录和文件名。
const CONFIG_PATH = path.join(app.getPath('userData'), 'config.json')
const CONFIG_DIR = path.join(app.getPath('documents'), 'TFBOX配置')
const TAB_CONFIG_DIR = path.join(CONFIG_DIR, '选项卡配置')
const CROP_SCHEME_DIR = path.join(CONFIG_DIR, '多版导出方案')
const LEGACY_CONFIG_DIR = path.join(app.getPath('documents'), 'TFBOX_Config')
const LEGACY_CROP_SCHEME_DIR = path.join(LEGACY_CONFIG_DIR, 'crop-schemes')
const CONFIG_MIGRATION_MARKER = path.join(CONFIG_DIR, '旧版配置迁移记录.json')
const TAB_CONFIG_NAMES = Object.freeze({
  export: '三版导出.json',
  crop: '多版导出.json',
  watermark: '智能水印.json',
  cursor: '金手指.json'
})

function ensureConfigLayout() {
  fs.mkdirSync(TAB_CONFIG_DIR, { recursive: true })
  fs.mkdirSync(CROP_SCHEME_DIR, { recursive: true })
  if (fs.existsSync(CONFIG_MIGRATION_MARKER)) return

  for (const [tab, fileName] of Object.entries(TAB_CONFIG_NAMES)) {
    const source = path.join(LEGACY_CONFIG_DIR, `${tab}.json`)
    const target = path.join(TAB_CONFIG_DIR, fileName)
    if (fs.existsSync(source) && !fs.existsSync(target)) fs.copyFileSync(source, target)
  }
  if (fs.existsSync(LEGACY_CROP_SCHEME_DIR)) {
    for (const entry of fs.readdirSync(LEGACY_CROP_SCHEME_DIR, { withFileTypes: true })) {
      if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.json') continue
      const source = path.join(LEGACY_CROP_SCHEME_DIR, entry.name)
      const target = path.join(CROP_SCHEME_DIR, entry.name)
      if (!fs.existsSync(target)) fs.copyFileSync(source, target)
    }
  }
  fs.writeFileSync(CONFIG_MIGRATION_MARKER, JSON.stringify({ migratedAt: new Date().toISOString(), source: LEGACY_CONFIG_DIR }, null, 2), 'utf-8')
}

function getTabConfigPath(tab) {
  const safeTab = String(tab || 'export').replace(/[^a-zA-Z0-9_-]/g, '_')
  return path.join(TAB_CONFIG_DIR, TAB_CONFIG_NAMES[safeTab] || `${safeTab}.json`)
}

function readConfig() {
  try {
    if (!fs.existsSync(CONFIG_PATH)) return {}
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'))
  } catch { return {} }
}

function writeConfig(data) {
  try {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(data, null, 2), 'utf-8')
    return true
  } catch { return false }
}

// 自动更新配置
autoUpdater.autoDownload = false  // 发现更新后先通知，不自动下载
autoUpdater.autoInstallOnAppQuit = true  // 退出时自动安装已下载的更新

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1000,
    minHeight: 700,
    icon: appIconPath,
    title: "TFBox",
    frame: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: false
    }
  })

  mainWindow.loadFile('index.html');

  // 关闭窗口时终止 FFmpeg 进程
  mainWindow.on('close', (e) => {
    if (!cleanupDone) {
      e.preventDefault()
      safeSend('app-shutdown')
      cleanupBeforeQuit()
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy()
      }, 800)
    }
  })
}

// 窗口控制
ipcMain.on('minimize-window', () => {
  mainWindow.minimize();
});
ipcMain.on('close-window', () => {
  mainWindow.close();
});

app.whenReady().then(() => {
  createWindow();
  // 注册 Shift+F5 恢复系统鼠标
  globalShortcut.register('Shift+F5', () => {
    safeSend('restore-cursor');
  });
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
app.on('will-quit', () => {
  cleanupBeforeQuit()
})

// ==============================================
//  自动更新事件
// ==============================================
autoUpdater.on('checking-for-update', () => {
  safeSend('update-status', { status: 'checking' });
});
autoUpdater.on('update-available', (info) => {
  safeSend('update-status', {
    status: 'available',
    version: info.version,
    releaseDate: info.releaseDate,
    releaseNotes: info.releaseNotes
  });
});
autoUpdater.on('update-not-available', () => {
  safeSend('update-status', { status: 'not-available' });
});
autoUpdater.on('download-progress', (progress) => {
  safeSend('update-status', {
    status: 'downloading',
    percent: Math.round(progress.percent),
    bytesPerSecond: progress.bytesPerSecond,
    transferred: progress.transferred,
    total: progress.total
  });
});
autoUpdater.on('update-downloaded', () => {
  safeSend('update-status', { status: 'downloaded' });
});
autoUpdater.on('error', (err) => {
  safeSend('update-status', { status: 'error', message: err.message });
});

// 前端读取当前安装版本
ipcMain.handle('get-app-version', () => app.getVersion());
// 前端触发的检查更新
ipcMain.handle('check-for-update', async () => {
  return autoUpdater.checkForUpdates();
});
// 前端触发的下载更新
ipcMain.handle('download-update', async () => {
  return autoUpdater.downloadUpdate();
});
// 前端触发的立即重启安装
ipcMain.handle('install-update', async () => {
  autoUpdater.quitAndInstall(false, true);
});

// ==============================================
//  FFmpeg 单视频转码
// 硬件编码器检测（NVENC > AMF > QSV > 回退软件）
// ==============================================
ipcMain.handle('ffmpeg-convert', async (event, task) => {
  const { inputPath, outputDir, fileName, width, height, offsetX, offsetY, bgType, bgPath, globalBlurLevel = 25, globalBgMode = 'blur', duration = 0 } = task;
  const savePath = path.join(outputDir, fileName);

  // 确保输出目录存在
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  // 计算原视频码率 = 文件大小(bytes) * 8 / 时长(秒)，用于同码率输出
  let sourceBitrate = null;
  try {
    if (duration > 0) {
      const fileSize = fs.statSync(inputPath).size;
      sourceBitrate = Math.round(fileSize * 8 / duration);
    }
  } catch {}

  return new Promise((resolve, reject) => {
    let cmd = ffmpeg().input(inputPath);
    let filterString = "";

    if (globalBgMode === "black" && bgType !== "image" && bgType !== "video") {
      filterString = [
        `color=c=black:s=${width}x${height}:d=1[bg]`,
        `[0:v]scale=${width}:${height}:force_original_aspect_ratio=decrease[fg]`,
        `[bg][fg]overlay=(W-w)/2+${offsetX}:(H-h)/2+${offsetY}[v]`
      ];
    }
    else if (bgType === "blur") {
      const blurRadius = globalBlurLevel / 5;
      filterString = [
        `[0:v]split=2[bgraw][fgraw];[bgraw]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},boxblur=${blurRadius}:5[bg]`,
        `[fgraw]scale=${width}:${height}:force_original_aspect_ratio=decrease[fg]`,
        `[bg][fg]overlay=x=(W-w)/2+${offsetX}:y=(H-h)/2+${offsetY}[v]`
      ];
    }
    else if (bgType === "video" && bgPath) {
      cmd.input(bgPath).inputOptions('-stream_loop', '-1');
      filterString = [
        `[1:v]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}[bg]`,
        `[0:v]scale=${width}:${height}:force_original_aspect_ratio=decrease[fg]`,
        `[bg][fg]overlay=x=(W-w)/2+${offsetX}:y=(H-h)/2+${offsetY}[v]`
      ];
    }
    else if (bgType === "image" && bgPath) {
      cmd.input(bgPath);
      filterString = [
        `[1:v]loop=-1:1,scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}[bg]`,
        `[0:v]scale=${width}:${height}:force_original_aspect_ratio=decrease[fg]`,
        `[bg][fg]overlay=x=(W-w)/2+${offsetX}:y=(H-h)/2+${offsetY}[v]`
      ];
    }
    else {
      // 无自定义背景：等比放大填满画面（cover），裁剪溢出
      filterString = `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}`;
    }

    if (Array.isArray(filterString)) {
      cmd.complexFilter(filterString).outputOptions("-map", "[v]");
    } else {
      cmd.videoFilters(filterString);
    }

    // 输出选项：码率对齐原视频，medium 预设平衡速度与压缩率
    const outOpts = ["-map", "0:a?", "-c:v", "libx264", "-preset", "medium", "-pix_fmt", "yuv420p"];
    if (sourceBitrate) {
      const capped = Math.min(sourceBitrate, 50000000); // 上限 50Mbps
      outOpts.push("-b:v", String(capped));
      outOpts.push("-maxrate", String(Math.round(capped * 1.2)));
      outOpts.push("-bufsize", String(Math.round(capped * 2)));
    }
    cmd.outputOptions(outOpts).output(savePath);

    currentFFmpeg = cmd;
    cmd.on("progress", (progress) => {
      safeSend("convert-progress", {
        taskId: task.taskId,
        percent: progress.percent || 0
      });
    });

    cmd.on("end", () => {
      currentFFmpeg = null;
      resolve({ success: true, savePath });
    });

    cmd.on("error", (err) => {
      currentFFmpeg = null;
      reject(new Error(err.message));
    });

    cmd.run();
  });
});

// ==============================================
//  TempConfig 配置持久化
// ==============================================
ipcMain.handle('read-temp-config', async () => {
  const cfg = readConfig();
  return cfg.exportPath ? { exportPath: cfg.exportPath } : {};
});
ipcMain.handle('write-temp-config', async (event, data) => {
  if (data && data.exportPath) {
    const cfg = readConfig();
    cfg.exportPath = data.exportPath;
    writeConfig(cfg);
  }
  return true;
});

// 用户手动保存的配置：每个选项卡一个 JSON 文件，位于“文档/TFBOX配置/选项卡配置”。
ipcMain.handle('get-config-directory', async () => {
  ensureConfigLayout()
  return CONFIG_DIR
});
ipcMain.handle('open-config-directory', async () => {
  try {
    ensureConfigLayout()
    const error = await shell.openPath(CONFIG_DIR)
    return error ? { success: false, error } : { success: true, path: CONFIG_DIR }
  } catch (error) {
    return { success: false, error: error.message }
  }
});
ipcMain.handle('read-tab-config', async (event, tab) => {
  try {
    ensureConfigLayout()
    const configPath = getTabConfigPath(tab);
    if (!fs.existsSync(configPath)) return null;
    return JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  } catch {
    return null;
  }
});
ipcMain.handle('write-tab-config', async (event, tab, data) => {
  try {
    ensureConfigLayout()
    fs.writeFileSync(getTabConfigPath(tab), JSON.stringify(data || {}, null, 2), 'utf-8');
    return { success: true, path: getTabConfigPath(tab) };
  } catch (error) {
    return { success: false, error: error.message };
  }
});
ipcMain.handle('reset-tab-config', async (event, tab) => {
  try {
    ensureConfigLayout()
    const configPath = getTabConfigPath(tab)
    if (fs.existsSync(configPath)) fs.unlinkSync(configPath)
    return { success: true, path: configPath }
  } catch (error) {
    return { success: false, error: error.message }
  }
});

// 多版导出方案：独立 JSON 文件，保存到“文档/TFBOX配置/多版导出方案”。
ipcMain.handle('save-crop-scheme', async (event, payload) => {
  try {
    ensureConfigLayout()
    const rawName = String(payload?.name || '').trim()
    const safeName = rawName
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
      .replace(/[. ]+$/g, '')
      .slice(0, 80)
    const data = payload?.data
    if (!safeName) return { success: false, error: '方案名称不能为空' }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { success: false, error: '方案数据无效' }

    const serialized = JSON.stringify({ ...data, schemeName: rawName, savedAt: new Date().toISOString() }, null, 2)
    if (Buffer.byteLength(serialized, 'utf8') > 5 * 1024 * 1024) return { success: false, error: '方案文件超过 5 MB' }

    fs.mkdirSync(CROP_SCHEME_DIR, { recursive: true })
    const schemePath = path.join(CROP_SCHEME_DIR, `${safeName}.json`)
    fs.writeFileSync(schemePath, serialized, 'utf-8')
    return { success: true, path: schemePath, name: rawName }
  } catch (error) {
    return { success: false, error: error.message }
  }
})

ipcMain.handle('load-crop-scheme', async () => {
  try {
    ensureConfigLayout()
    const result = await dialog.showOpenDialog({
      title: '读取多版导出方案',
      defaultPath: CROP_SCHEME_DIR,
      properties: ['openFile'],
      filters: [{ name: 'TFBox 裁剪方案', extensions: ['json'] }]
    })
    if (result.canceled || !result.filePaths?.[0]) return { success: false, canceled: true }

    const schemePath = result.filePaths[0]
    const data = JSON.parse(fs.readFileSync(schemePath, 'utf-8'))
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('方案 JSON 格式无效')
    return {
      success: true,
      path: schemePath,
      name: String(data.schemeName || path.basename(schemePath, path.extname(schemePath))),
      data
    }
  } catch (error) {
    return { success: false, error: error.message }
  }
})

// ==============================================
//  水印视频导出（FFmpeg）
// ==============================================
ipcMain.handle('ffmpeg-watermark-convert', async (event, task) => {
  const {
    taskId, inputPath, outputDir, fileName,
    wmImagePath, wmOverlayX, wmOverlayY, wmWidth, wmHeight, wmOpacity, wmRotate
  } = task;
  const savePath = path.join(outputDir, fileName);

  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  return new Promise((resolve, reject) => {
    let cmd = ffmpeg().input(inputPath);

    // 构建水印滤镜
    let wmFilter = `[1:v]loop=-1:1,scale=${wmWidth}:${wmHeight}:force_original_aspect_ratio=decrease,format=rgba`;

    // 透明度
    const alpha = Math.max(0, Math.min(1, (wmOpacity || 100) / 100));
    if (alpha < 1) {
      wmFilter += `,colorchannelmixer=aa=${alpha}`;
    }

    // 旋转
    if (wmRotate && wmRotate !== 0) {
      const rad = (wmRotate * Math.PI / 180).toFixed(6);
      wmFilter += `,rotate=${rad}:c=0x00000000`;
    }

    wmFilter += `[wm];[0:v][wm]overlay=${wmOverlayX}:${wmOverlayY}:shortest=1,format=yuv420p`;

    cmd.input(wmImagePath);
    cmd.complexFilter(wmFilter);
    cmd.outputOptions("-map", "0:a?");
    cmd.output(savePath);

    currentFFmpeg = cmd;
    cmd.on("progress", (progress) => {
      safeSend("convert-progress", {
        taskId: taskId,
        percent: progress.percent || 0
      });
    });

    cmd.on("end", () => {
      currentFFmpeg = null;
      resolve({ success: true, savePath });
    });

    cmd.on("error", (err) => {
      currentFFmpeg = null;
      reject(new Error(err.message));
    });

    cmd.run();
  });
});

// ==============================================
//  多版导出/多卡位合成（FFmpeg）
// ==============================================
ipcMain.handle('ffmpeg-crop-convert', async (event, task) => {
  const width = Math.max(64, Math.min(7680, Math.round(Number(task?.width) || 1920)))
  const height = Math.max(64, Math.min(7680, Math.round(Number(task?.height) || 1080)))
  const outputDir = String(task?.outputDir || '')
  const fileName = path.basename(String(task?.fileName || 'crop-output.mp4'))
  const slots = Array.isArray(task?.slots) ? task.slots.slice(0, 2) : []
  const introPath = String(task?.introPath || '')

  if (!outputDir) throw new Error('裁剪导出目录不能为空')
  if (fileName !== String(task?.fileName || '')) throw new Error('裁剪输出文件名无效')
  if (!slots.length && !introPath) throw new Error('至少需要一个裁剪卡位或开头视频')
  if (introPath && !fs.existsSync(introPath)) throw new Error('找不到开头视频文件')

  const normalizedSlots = slots.map((slot, index) => {
    const inputPath = String(slot?.inputPath || '')
    if (!inputPath || !fs.existsSync(inputPath)) throw new Error(`找不到卡位 ${index + 1} 的视频文件`)

    const number = (value, fallback, min, max) => {
      const parsed = Number(value)
      return Math.max(min, Math.min(max, Number.isFinite(parsed) ? parsed : fallback))
    }

    return {
      key: slot?.key === 'B' ? 'B' : (slot?.key === 'A' ? 'A' : (index === 1 ? 'B' : 'A')),
      inputPath,
      x: number(slot.x, 0, -100, 100),
      y: number(slot.y, 0, -100, 100),
      width: number(slot.width, 50, 4, 200),
      height: number(slot.height, 50, 4, 200),
      scale: number(slot.scale, 1, 0.25, 5),
      rotation: number(slot.rotation, 0, -360, 360),
      cropX: number(slot.cropX, 0, -50, 50),
      cropY: number(slot.cropY, 0, -50, 50),
      opacity: number(slot.opacity, 100, 0, 100),
      maskEnabled: Boolean(slot.maskEnabled),
      maskShape: slot.maskShape === 'ellipse' ? 'ellipse' : 'rect',
      maskFeather: number(slot.maskFeather, 0, 0, 200),
      maskExpansion: number(slot.maskExpansion, 0, -200, 200),
      maskCenterX: number(slot.maskCenterX, 50, -100, 200),
      maskCenterY: number(slot.maskCenterY, 50, -100, 200),
      maskWidth: number(slot.maskWidth, 100, 2, 200),
      maskHeight: number(slot.maskHeight, 100, 2, 200),
      maskInverted: Boolean(slot.maskInverted),
      audioLevel: number(slot.audioLevel, 100, 0, 200)
    }
  })

  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true })
  const savePath = path.join(outputDir, fileName)
  const mediaInfo = await Promise.all(normalizedSlots.map(slot => inspectMediaWithFfmpeg(slot.inputPath)))
  const introInfo = introPath ? await inspectMediaWithFfmpeg(introPath) : null
  const hasMain = normalizedSlots.length > 0
  const requestedReference = task?.durationReference === 'B' ? 'B' : 'A'
  const referenceIndex = hasMain ? Math.max(0, normalizedSlots.findIndex(slot => slot.key === requestedReference)) : -1
  const referenceInfo = hasMain ? (mediaInfo[referenceIndex] || mediaInfo[0]) : null
  const mainDuration = hasMain ? Math.max(0.1, Number(referenceInfo.duration) || 0.1) : 0
  const mainDurationText = mainDuration.toFixed(3)

  return new Promise((resolve, reject) => {
    const cmd = ffmpeg()
    normalizedSlots.forEach(slot => cmd.input(slot.inputPath))
    if (introPath) cmd.input(introPath)

    const filters = []
    let canvasRef = '[canvas]'

    if (hasMain && task?.background === 'black') {
      filters.push(`color=c=black:s=${width}x${height}:r=30[canvas]`)
    } else if (hasMain) {
      // Keep the selected duration-reference source available for both the
      // blurred background and its foreground card.
      filters.push(`[${referenceIndex}:v]split=2[bgraw][slotRefRaw]`)
      const blurRadius = Math.max(1, Math.min(40, Number(task?.blurLevel) / 5 || 5))
      filters.push(`[bgraw]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},boxblur=${blurRadius}:5[canvas]`)
    }

    normalizedSlots.forEach((slot, index) => {
      const slotWidth = Math.max(4, Math.round(width * slot.width / 100))
      const slotHeight = Math.max(4, Math.round(height * slot.height / 100))
      const slotX = Math.round(width * slot.x / 100)
      const slotY = Math.round(height * slot.y / 100)
      const sourceRef = index === referenceIndex && task?.background !== 'black' ? '[slotRefRaw]' : `[${index}:v]`
      const scale = Number(slot.scale.toFixed(3))
      const cropLabel = `cropSlot${index}`
      const scaledWidth = `trunc(iw*${scale}/2)*2`
      const scaledHeight = `trunc(ih*${scale}/2)*2`
      let slotFilter = `${sourceRef}setpts=PTS-STARTPTS,scale=${slotWidth}:${slotHeight}:force_original_aspect_ratio=increase,crop=${slotWidth}:${slotHeight}:(iw-ow)/2+(iw-ow)*${slot.cropX}/100:(ih-oh)/2+(ih-oh)*${slot.cropY}/100,scale=${scaledWidth}:${scaledHeight},format=rgba`
      if (slot.maskEnabled) {
        const feather = Number(slot.maskFeather.toFixed(3))
        const expansion = Number(slot.maskExpansion.toFixed(3))
        const centerX = Number((slot.maskCenterX / 100).toFixed(5))
        const centerY = Number((slot.maskCenterY / 100).toFixed(5))
        const maskWidth = Number((slot.maskWidth / 100).toFixed(5))
        const maskHeight = Number((slot.maskHeight / 100).toFixed(5))
        let alphaExpression
        if (slot.maskShape === 'ellipse') {
          const radiusX = `max(1,W*${maskWidth}/2+(${expansion}))`
          const radiusY = `max(1,H*${maskHeight}/2+(${expansion}))`
          const distance = `sqrt(pow((X-W*${centerX})/${radiusX},2)+pow((Y-H*${centerY})/${radiusY},2))`
          alphaExpression = feather > 0
            ? `255*clip((1+${feather}/max(1,min(${radiusX},${radiusY}))-${distance})/(${feather}/max(1,min(${radiusX},${radiusY}))),0,1)`
            : `if(lte(${distance},1),255,0)`
        } else {
          const left = `(W*${Number((centerX - maskWidth / 2).toFixed(5))}-(${expansion}))`
          const right = `(W*${Number((centerX + maskWidth / 2).toFixed(5))}+(${expansion}))`
          const top = `(H*${Number((centerY - maskHeight / 2).toFixed(5))}-(${expansion}))`
          const bottom = `(H*${Number((centerY + maskHeight / 2).toFixed(5))}+(${expansion}))`
          const distance = `min(min(X-${left},${right}-1-X),min(Y-${top},${bottom}-1-Y))`
          alphaExpression = feather > 0
            ? `255*clip((${distance}+${feather})/${feather},0,1)`
            : `if(gte(${distance},0),255,0)`
        }
        if (slot.maskInverted) alphaExpression = `255-(${alphaExpression})`
        slotFilter += `,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='${alphaExpression}'`
      }
      if (slot.opacity < 100) slotFilter += `,colorchannelmixer=aa=${(slot.opacity / 100).toFixed(4)}`
      if (slot.rotation !== 0) {
        const rotationRadians = (slot.rotation * Math.PI / 180).toFixed(6)
        slotFilter += `,rotate=${rotationRadians}:ow=rotw(${rotationRadians}):oh=roth(${rotationRadians}):c=none`
      }
      slotFilter += `[${cropLabel}]`
      filters.push(slotFilter)
      const nextCanvas = `canvas${index}`
      const overlayOptions = ':eof_action=repeat:repeatlast=1'
      filters.push(`${canvasRef}[${cropLabel}]overlay=x=${slotX}+(${slotWidth}-w)/2:y=${slotY}+(${slotHeight}-h)/2${overlayOptions}[${nextCanvas}]`)
      canvasRef = `[${nextCanvas}]`
    })

    if (hasMain) {
      filters.push(`${canvasRef}fps=30,setsar=1,format=yuv420p,trim=duration=${mainDurationText},setpts=PTS-STARTPTS[mainVideo]`)

      const audioLabels = []
      normalizedSlots.forEach((slot, index) => {
        if (!mediaInfo[index].hasAudio || slot.audioLevel <= 0) return
        const label = `slotAudio${index}`
        filters.push(`[${index}:a]aresample=48000,volume=${(slot.audioLevel / 100).toFixed(3)},apad,atrim=duration=${mainDurationText},asetpts=PTS-STARTPTS[${label}]`)
        audioLabels.push(`[${label}]`)
      })
      if (audioLabels.length > 1) {
        filters.push(`${audioLabels.join('')}amix=inputs=${audioLabels.length}:duration=longest:normalize=0,alimiter=limit=0.95[mainAudio]`)
      } else if (audioLabels.length === 1) {
        filters.push(`${audioLabels[0]}alimiter=limit=0.95[mainAudio]`)
      } else {
        filters.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${mainDurationText},asetpts=PTS-STARTPTS[mainAudio]`)
      }
    }

    if (introPath) {
      const introInputIndex = normalizedSlots.length
      const introDuration = Math.max(0.1, Number(introInfo.duration) || 0.1)
      const introDurationText = introDuration.toFixed(3)

      filters.push(`[${introInputIndex}:v]scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black,fps=30,setsar=1,format=yuv420p,trim=duration=${introDurationText},setpts=PTS-STARTPTS[introVideo]`)

      if (introInfo.hasAudio) {
        filters.push(`[${introInputIndex}:a]aresample=48000,apad,atrim=duration=${introDurationText},asetpts=PTS-STARTPTS[introAudio]`)
      } else {
        filters.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${introDurationText},asetpts=PTS-STARTPTS[introAudio]`)
      }
      if (hasMain) {
        filters.push('[introVideo][introAudio][mainVideo][mainAudio]concat=n=2:v=1:a=1[video][audio]')
      } else {
        filters.push('[introVideo]null[video]')
        filters.push('[introAudio]anull[audio]')
      }
    } else {
      filters.push('[mainVideo]null[video]')
      filters.push('[mainAudio]anull[audio]')
    }
    cmd.complexFilter(filters)
      .outputOptions([
        '-map', '[video]',
        '-map', '[audio]',
        '-c:v', 'libx264',
        '-c:a', 'aac',
        '-b:a', '192k',
        '-preset', 'medium',
        '-pix_fmt', 'yuv420p'
      ])
      .output(savePath)

    currentFFmpeg = cmd
    cmd.on('progress', progress => {
      safeSend('convert-progress', {
        taskId: task?.taskId,
        percent: progress.percent || 0
      })
    })
    cmd.on('end', () => {
      currentFFmpeg = null
      resolve({ success: true, savePath })
    })
    cmd.on('error', error => {
      currentFFmpeg = null
      reject(new Error(error.message))
    })
    cmd.run()
  })
})

// ==============================================
//  选择导出目录（系统对话框）
// ==============================================
ipcMain.handle('select-output-folder', async () => {
  const { filePaths } = await dialog.showOpenDialog({
    title: '选择导出目录',
    properties: ['openDirectory']
  });
  return filePaths?.[0] || null;
});

// ==============================================
//  批量转码（依次执行）
// ==============================================
ipcMain.handle('batch-convert', async (event, tasks) => {
  for (const t of tasks) {
    await ipcMain.invoke('ffmpeg-convert', event, t)
  }
  return { success: true }
});

// ==============================================
//  获取文件路径
// ==============================================
ipcMain.handle('get-file-path', async (event, file) => {
  return file.path
});

// ==============================================
//  选择视频文件（系统对话框）
// ==============================================
ipcMain.handle('select-video-files', async () => {
  const { filePaths } = await dialog.showOpenDialog({
    title: '选择视频',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Videos', extensions: ['mp4', 'mov', 'avi', 'mkv'] }
    ]
  });
  return filePaths || [];
});

// ==============================================
//  金手指：ClickPack 目录读取
// ==============================================
ipcMain.handle('read-clickpack-frames', async (event, dirPath) => {
  try {
    const files = fs.readdirSync(dirPath)
      .filter(f => f.toLowerCase().endsWith('.png'))
      .sort((a, b) => {
        const na = parseInt(a.replace(/\D/g, '')) || 0;
        const nb = parseInt(b.replace(/\D/g, '')) || 0;
        return na - nb;
      })
      .map(name => {
        const buf = fs.readFileSync(path.join(dirPath, name));
        return { name, dataUrl: `data:image/png;base64,${buf.toString('base64')}` };
      });
    return files;
  } catch {
    return [];
  }
});

ipcMain.handle('read-clickpack-config', async (event, dirPath) => {
  try {
    const configPath = path.join(dirPath, 'config.json');
    if (!fs.existsSync(configPath)) return null;
    return JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  } catch {
    return null;
  }
});

// ==============================================
//  金手指：Native C++ DirectX Overlay 引擎
// ==============================================
let cursorNative = null;
const CURSOR_OVERLAY_ENABLED = false;

function getCursorNative() {
  if (!CURSOR_OVERLAY_ENABLED) return null;
  if (!cursorNative) {
    try {
      cursorNative = require('native-cursor');
    } catch (e) {
      console.error('Failed to load cursor_native:', e.message);
      return null;
    }
  }
  return cursorNative;
}

ipcMain.handle('apply-global-cursor', async (event, { frames, states, hotX, hotY, fps, scale }) => {
  const mod = getCursorNative();
  if (!mod) throw new Error('Cursor overlay is disabled for system stability');

  // 先停止旧引擎
  mod.stop();

  // 启动 DX11 Overlay
  const ok = mod.start(fps || 60);
  if (!ok) throw new Error('Failed to start overlay engine');

  const stateFrames = states || { Default: frames || [] };
  const defaultFrames = stateFrames.Default || [];
  if (!defaultFrames.length) throw new Error('Default cursor frames are required');

  for (const [stateName, frameList] of Object.entries(stateFrames)) {
    const dataUrls = (frameList || []).map(f => f.dataUrl).filter(Boolean);
    if (dataUrls.length > 0) {
      mod.loadFrames(dataUrls, stateName);
    }
  }

  // 设置热点 + 缩放
  mod.setHotspot(hotX, hotY);
  if (scale && scale !== 1) mod.setScale(scale);

  return { success: true };
});

ipcMain.handle('restore-global-cursor', async () => {
  const mod = getCursorNative();
  if (mod) mod.stop();
  return { success: true };
});

app.on('before-quit', () => {
  cleanupBeforeQuit()
});
