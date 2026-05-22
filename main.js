const { app, BrowserWindow, ipcMain, dialog, globalShortcut } = require('electron')
const path = require('path')
const ffmpeg = require('fluent-ffmpeg')
const fs = require('fs')
const { execFile } = require('child_process')
const { autoUpdater } = require('electron-updater')

// FFmpeg 路径
const ffmpegPath = app.isPackaged
  ? path.join(process.resourcesPath, 'ffmpeg.exe')
  : path.join(__dirname, 'ffmpeg.exe')
ffmpeg.setFfmpegPath(ffmpegPath)

let mainWindow
let currentFFmpeg = null
let isQuitting = false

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

const REG_ROOT_PS = 'HKCU:\\Software\\TeeWeeFactory'
const REG_ROOT = 'HKCU\\Software\\TeeWeeFactory'

// 注册表读取 helper (用 PowerShell 确保 Unicode 路径正确)
function regRead(valueName) {
  return new Promise((resolve) => {
    execFile('powershell', [
      '-NoProfile',
      '-Command',
      `& { try { (Get-ItemProperty -Path '${REG_ROOT_PS}' -Name '${valueName}').${valueName} } catch { } }`
    ], { encoding: 'utf8' }, (err, stdout) => {
      if (err) return resolve(null)
      resolve(stdout.trim() || null)
    })
  })
}

// 注册表写入 helper (用 PowerShell 确保 Unicode 路径正确)
function regWrite(valueName, data) {
  return new Promise((resolve) => {
    const escaped = data.replace(/'/g, "''")
    execFile('powershell', [
      '-NoProfile',
      '-Command',
      `& { New-Item -Path '${REG_ROOT_PS}' -Force | Out-Null; Set-ItemProperty -Path '${REG_ROOT_PS}' -Name '${valueName}' -Value '${escaped}' }`
    ], (err) => {
      resolve(!err)
    })
  })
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
    title: "TeeWee Factory —— 视频工作站",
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
    e.preventDefault()
    isQuitting = true
    if (currentFFmpeg) {
      try { currentFFmpeg.kill() } catch {}
      currentFFmpeg = null
    }
    mainWindow.destroy()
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
  // 延迟几秒再检查更新，让窗口先渲染
  setTimeout(() => autoUpdater.checkForUpdates(), 5000);
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
app.on('will-quit', () => {
  globalShortcut.unregisterAll();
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
  autoUpdater.checkForUpdates();
});
// 前端触发的下载更新
ipcMain.handle('download-update', async () => {
  autoUpdater.downloadUpdate();
});
// 前端触发的立即重启安装
ipcMain.handle('install-update', async () => {
  autoUpdater.quitAndInstall();
});

// ==============================================
//  FFmpeg 单视频转码
// ==============================================
ipcMain.handle('ffmpeg-convert', async (event, task) => {
  const { inputPath, outputDir, fileName, width, height, offsetX, offsetY, bgType, bgPath, globalBlurLevel = 25 } = task;
  const savePath = path.join(outputDir, fileName);

  // 确保输出目录存在
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  return new Promise((resolve, reject) => {
    let cmd = ffmpeg().input(inputPath);
    let filterString = "";

    if (bgType === "blur") {
      cmd.input(inputPath);
      const blurRadius = globalBlurLevel / 5;
      filterString = [
        `[0:v]scale=${width}:${height},boxblur=${blurRadius}:5[bg]`,
        `[1:v]scale=w=-1:h=${height}[fg]`,
        `[bg][fg]overlay=x=(W-w)/2+${offsetX}:y=(H-h)/2+${offsetY}[v]`
      ];
    }
    else if ((bgType === "image" || bgType === "video") && bgPath) {
      cmd.input(bgPath);
      filterString = [
        `[1:v]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}[bg]`,
        `[0:v]scale=w=-1:h=${height}[fg]`,
        `[bg][fg]overlay=x=(W-w)/2+${offsetX}:y=(H-h)/2+${offsetY}[v]`
      ];
    }
    else {
      filterString = `scale=w=-1:h=${height},pad=${width}:${height}:(ow-iw)/2+${offsetX}:(oh-ih)/2+${offsetY}:color=black`;
    }

    if (Array.isArray(filterString)) {
      cmd.complexFilter(filterString).outputOptions("-map", "[v]");
    } else {
      cmd.videoFilters(filterString);
    }

    cmd.outputOptions("-map", "0:a?");
    cmd.output(savePath);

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
  const val = await regRead('ExportPath');
  return val ? { exportPath: val } : {};
});
ipcMain.handle('write-temp-config', async (event, data) => {
  if (data && data.exportPath) {
    await regWrite('ExportPath', data.exportPath);
  }
  return true;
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

function getCursorNative() {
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

ipcMain.handle('apply-global-cursor', async (event, { frames, hotX, hotY, fps, scale }) => {
  const mod = getCursorNative();
  if (!mod) throw new Error('Native cursor module not available');

  // 先停止旧引擎
  mod.stop();

  // 启动 DX11 Overlay
  const ok = mod.start(fps || 60);
  if (!ok) throw new Error('Failed to start overlay engine');

  // 加载 Default 帧
  const dataUrls = frames.map(f => f.dataUrl);
  mod.loadFrames(dataUrls, 'Default');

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

// 退出时恢复
app.on('before-quit', () => {
  if (cursorNative) {
    try { cursorNative.stop(); } catch {}
  }
});
