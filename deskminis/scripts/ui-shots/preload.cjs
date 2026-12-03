// 截图窗口的预加载：只给界面一个假引擎的端口，其余接口回空值。
const { contextBridge } = require('electron');

const port = Number((process.argv.find(a => a.startsWith('--shots-port=')) || '').slice('--shots-port='.length));

contextBridge.exposeInMainWorld('deskminis', {
  minisdInfo: async () => ({ port, token: '', alive: true }),
  pickFolder: async () => null,
  exportMarkdown: async () => null,
  getUpdatePrefs: async () => ({ autoCheck: true, version: '0.3.0', state: { status: 'idle' } }),
  setUpdateEnabled: async on => ({ autoCheck: on }),
  checkForUpdates: async () => ({ status: 'idle' }),
  onMenuOpenSettings: () => () => {},
  onMenuToggleRight: () => () => {},
  saveAttachment: async () => '',
  saveAttachmentFile: async () => '',
  relaunchApp: async () => {},
});
