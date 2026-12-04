import { contextBridge, ipcRenderer } from 'electron';

/** alive（F06）：引擎进程是否还在。旧主进程不带这个字段，渲染端按「还在」处理。 */
export interface MinisdInfo { port: number; token: string; alive?: boolean }

contextBridge.exposeInMainWorld('deskminis', {
  // 旧接口保留：只给端口，连不上带 token 认证的 minisd（仅作兼容/降级用）
  minisdPort: (): Promise<number> => ipcRenderer.invoke('minisd:port'),
  // 新接口：端口 + per-run token。主进程需提供 ipcMain.handle('minisd:info', ...)
  minisdInfo: (): Promise<MinisdInfo> => ipcRenderer.invoke('minisd:info'),
  // 工作区目录选择器：取消返回 null（不是空串——空串会被当成「清空工作区」）
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke('dialog:pickFolder'),
  // W10：只给建议名与Markdown，保存路径由主进程的另存为对话框选择。
  exportMarkdown: (defaultName: string, content: string): Promise<string | null> => ipcRenderer.invoke('dialog:saveMarkdown', defaultName, content),
  // 自动更新：开关归主进程管（它才是做检查的那一方），渲染端只读写与手动触发
  getUpdatePrefs: (): Promise<{ autoCheck: boolean; version: string; state: { status: string; version?: string; error?: string } }> =>
    ipcRenderer.invoke('update:getPrefs'),
  setUpdateEnabled: (on: boolean): Promise<{ autoCheck: boolean }> => ipcRenderer.invoke('update:setEnabled', on),
  checkForUpdates: (): Promise<{ status: string; version?: string; error?: string }> => ipcRenderer.invoke('update:check'),
  // MU2b Task 5：托盘菜单死通道接通（main 已在 menu:open-settings / menu:toggle-right 上 send，本 Task 仅追加订阅）。
  // 返回取消订阅函数（removeListener 对称移除同一 listener 引用）。
  onMenuOpenSettings: (cb: () => void): (() => void) => {
    const listener = (): void => { cb(); };
    ipcRenderer.on('menu:open-settings', listener);
    return () => { ipcRenderer.removeListener('menu:open-settings', listener); };
  },
  onMenuToggleRight: (cb: () => void): (() => void) => {
    const listener = (): void => { cb(); };
    ipcRenderer.on('menu:toggle-right', listener);
    return () => { ipcRenderer.removeListener('menu:toggle-right', listener); };
  },
  // MU2b Task 6：图片粘贴/拖拽附件落盘（main 白名单一处 handler 的渲染端入口；返回会话相对路径）。
  saveAttachment: (sessionId: string, dataUrl: string): Promise<string> =>
    ipcRenderer.invoke('attachments:save', sessionId, dataUrl),
  // 图片以外的文件附件：字节原样落盘，扩展名取自 fileName；同样返回会话相对路径。
  saveAttachmentFile: (sessionId: string, fileName: string, bytes: Uint8Array): Promise<string> =>
    ipcRenderer.invoke('attachments:saveFile', sessionId, fileName, bytes),
  // W2b-3：断线横幅的「重启应用」。重启整个应用；主进程只认主窗口发来的请求，退出走 app.quit()（before-quit 里先停引擎）
  relaunchApp: (): Promise<void> => ipcRenderer.invoke('app:relaunch'),
});
