const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('electronAPI', {
  // 单视频转码
  convertVideo: (task) => ipcRenderer.invoke('ffmpeg-convert', task),
  // 批量转码
  batchConvert: (tasks) => ipcRenderer.invoke('batch-convert', tasks),
  // 进度监听
  onConvertProgress: (callback) => ipcRenderer.on('convert-progress', (_, data) => callback(data)),
  // 获取文件路径
  getFilePath: (file) => ipcRenderer.invoke('get-file-path', file),
  // 选择视频文件
  selectVideoFiles: () => ipcRenderer.invoke('select-video-files'),
  // 选择导出目录
  selectOutputFolder: () => ipcRenderer.invoke('select-output-folder'),
  // 窗口控制
  minimizeWindow: () => ipcRenderer.send('minimize-window'),
  closeWindow: () => ipcRenderer.send('close-window'),
  onAppShutdown: (callback) => ipcRenderer.on('app-shutdown', () => callback()),
  // 自动更新
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  onUpdateStatus: (callback) => ipcRenderer.on('update-status', (_, data) => callback(data)),
  checkForUpdate: () => ipcRenderer.invoke('check-for-update'),
  downloadUpdate: () => ipcRenderer.invoke('download-update'),
  installUpdate: () => ipcRenderer.invoke('install-update'),
  // 配置持久化 (TempConfig)
  readTempConfig: () => ipcRenderer.invoke('read-temp-config'),
  writeTempConfig: (data) => ipcRenderer.invoke('write-temp-config', data),
  getConfigDirectory: () => ipcRenderer.invoke('get-config-directory'),
  openConfigDirectory: () => ipcRenderer.invoke('open-config-directory'),
  readTabConfig: (tab) => ipcRenderer.invoke('read-tab-config', tab),
  writeTabConfig: (tab, data) => ipcRenderer.invoke('write-tab-config', tab, data),
  resetTabConfig: (tab) => ipcRenderer.invoke('reset-tab-config', tab),
  saveCropScheme: (payload) => ipcRenderer.invoke('save-crop-scheme', payload),
  loadCropScheme: () => ipcRenderer.invoke('load-crop-scheme'),
  // 水印视频导出
  convertWatermarkVideo: (task) => ipcRenderer.invoke('ffmpeg-watermark-convert', task),
  // 多版导出/多卡位视频导出
  convertCropVideo: (task) => ipcRenderer.invoke('ffmpeg-crop-convert', task),
  // 金手指：恢复系统鼠标 (Shift+F5)
  onRestoreCursor: (callback) => ipcRenderer.on('restore-cursor', () => callback()),
  // 金手指：从 ClickPack 目录读取 PNG 序列帧
  readClickPackFrames: (dirPath) => ipcRenderer.invoke('read-clickpack-frames', dirPath),
  // 金手指：从 ClickPack 目录读取 config.json
  readClickPackConfig: (dirPath) => ipcRenderer.invoke('read-clickpack-config', dirPath),
  // 金手指：全局系统光标替换
  applyGlobalCursor: (opts) => ipcRenderer.invoke('apply-global-cursor', opts),
  restoreGlobalCursor: () => ipcRenderer.invoke('restore-global-cursor')
})
