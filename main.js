const { app, BrowserWindow, ipcMain, dialog, globalShortcut } = require('electron')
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

// 临时运行配置仍放在 Electron userData；用户手动保存的选项卡配置放在文档目录。
const CONFIG_PATH = path.join(app.getPath('userData'), 'config.json')
const CONFIG_DIR = path.join(app.getPath('documents'), 'TFBOX_Config')

function getTabConfigPath(tab) {
  const safeTab = String(tab || 'export').replace(/[^a-zA-Z0-9_-]/g, '_')
  return path.join(CONFIG_DIR, `${safeTab}.json`)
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
  autoUpdater.quitAndInstall();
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

// 用户手动保存的配置：每个选项卡一个 JSON 文件，位于“文档/TFBOX_Config”。
ipcMain.handle('get-config-directory', async () => CONFIG_DIR);
ipcMain.handle('read-tab-config', async (event, tab) => {
  try {
    const configPath = getTabConfigPath(tab);
    if (!fs.existsSync(configPath)) return null;
    return JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  } catch {
    return null;
  }
});
ipcMain.handle('write-tab-config', async (event, tab, data) => {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.writeFileSync(getTabConfigPath(tab), JSON.stringify(data || {}, null, 2), 'utf-8');
    return { success: true, path: getTabConfigPath(tab) };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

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
//  自由裁剪：A/B/C 多视频模板合成
// ==============================================
ipcMain.handle('ffmpeg-crop-convert', async (event, task) => {
  const { outputDir, fileName, width, height, fps = 30, background = 'blur', slots = [] } = task;
  const validSlots = slots.filter(slot => slot && slot.path && fs.existsSync(slot.path)).slice(0, 3);
  if (!validSlots.length) throw new Error('至少需要一个有效的视频卡位');
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
  const savePath = path.join(outputDir, fileName);

  return new Promise((resolve, reject) => {
    const cmd = ffmpeg();
    validSlots.forEach(slot => cmd.input(slot.path));
    const filters = [];
    let currentLabel;

    if (background === 'black') {
      filters.push(`color=c=black:s=${width}x${height}:r=${fps}[bg]`);
      currentLabel = 'bg';
    } else {
      filters.push(`[0:v]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},boxblur=24:2[bg]`);
      currentLabel = 'bg';
    }

    validSlots.forEach((slot, index) => {
      const slotW = Math.max(32, Math.round(Number(slot.width) || width));
      const slotH = Math.max(32, Math.round(Number(slot.height) || height));
      const scale = Math.max(0.05, Number(slot.scale) || 1);
      const scaledW = Math.max(32, Math.round(slotW * scale));
      const scaledH = Math.max(32, Math.round(slotH * scale));
      const inputLabel = `slot${index}`;
      const outputLabel = `crop${index}`;
      const angle = (Number(slot.rotation) || 0) * Math.PI / 180;
      let slotFilter = `[${index}:v]setpts=PTS-STARTPTS,scale=${scaledW}:${scaledH}:force_original_aspect_ratio=decrease,pad=${scaledW}:${scaledH}:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=rgba`;
      if (Number(slot.rotation)) slotFilter += `,rotate=${angle.toFixed(6)}:c=none:ow=rotw(${angle.toFixed(6)}):oh=roth(${angle.toFixed(6)})`;
      slotFilter += `[${inputLabel}]`;
      filters.push(slotFilter);
      const x = Math.round(Number(slot.x) || 0);
      const y = Math.round(Number(slot.y) || 0);
      filters.push(`[${currentLabel}][${inputLabel}]overlay=${x}:${y}:eof_action=repeat:shortest=1[${outputLabel}]`);
      currentLabel = outputLabel;
    });

    cmd.complexFilter(filters).outputOptions([
      '-map', `[${currentLabel}]`, '-map', '0:a?', '-c:v', 'libx264', '-preset', 'medium',
      '-pix_fmt', 'yuv420p', '-r', String(fps), '-shortest'
    ]).output(savePath);
    currentFFmpeg = cmd;
    cmd.on('progress', progress => safeSend('convert-progress', { taskId: task.taskId, percent: progress.percent || 0 }));
    cmd.on('end', () => { currentFFmpeg = null; resolve({ success: true, savePath }); });
    cmd.on('error', error => { currentFFmpeg = null; reject(new Error(error.message)); });
    cmd.run();
  });
});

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
