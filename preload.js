'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hyw', {
  /* 认证：卡密 / 管理员登录 */
  cardKeyVerify: (key) => ipcRenderer.invoke('auth:cardKeyVerify', key),
  cardKeyClear: () => ipcRenderer.invoke('auth:cardKeyClear'),
  cardKeyStatus: () => ipcRenderer.invoke('auth:cardKeyStatus'),
  adminLogin: (username, password) => ipcRenderer.invoke('auth:adminLogin', username, password),
  adminSession: () => ipcRenderer.invoke('auth:adminSession'),
  adminLogout: () => ipcRenderer.invoke('auth:adminLogout'),

  /* 音乐接口 */
  search: (params) => ipcRenderer.invoke('music:search', params),
  playUrl: (params) => ipcRenderer.invoke('music:url', params),
  lyrics: (params) => ipcRenderer.invoke('music:lyrics', params),
  playlist: (params) => ipcRenderer.invoke('music:playlist', params),
  config: () => ipcRenderer.invoke('music:config'),
  platforms: () => ipcRenderer.invoke('music:platforms'),
  download: (params) => ipcRenderer.invoke('music:download', params),

  /* 本地配置 */
  storeGet: () => ipcRenderer.invoke('store:get'),
  storeSet: (patch) => ipcRenderer.invoke('store:set', patch),
  storeReset: () => ipcRenderer.invoke('store:reset'),

  /* 窗口 / 托盘 */
  info: () => ipcRenderer.invoke('app:info'),
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),
  openSite: () => ipcRenderer.invoke('app:openSite'),
  metrics: () => ipcRenderer.invoke('app:metrics'),
  setTheme: (theme, bgColor) => ipcRenderer.invoke('app:theme', theme, bgColor),
  closePrefs: () => ipcRenderer.invoke('app:closePrefs'),
  setClosePrefs: (action, askDisabled) => ipcRenderer.invoke('app:setClosePrefs', { action, askDisabled }),
  minimizeToTray: () => ipcRenderer.invoke('app:minimizeToTray'),
  onVisibility: (cb) => {
    // 返回取消订阅函数：重复调用不会叠加监听（原来只能加不能减）
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('app:visibility', handler);
    return () => { try { ipcRenderer.removeListener('app:visibility', handler); } catch (_) {} };
  },

  /* 服务端地址 */
  getServer: () => ipcRenderer.invoke('app:getServer'),
  setServer: (target) => ipcRenderer.invoke('app:setServer', target),
  testServer: (target) => ipcRenderer.invoke('app:testServer', target),
});
