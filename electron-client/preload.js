const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
    startAiEngine: () => ipcRenderer.send('start-ai-engine'),
    onAiLog: (callback) => {
        if (typeof callback !== 'function') return () => {};
        ipcRenderer.removeAllListeners('ai-log');
        const handler = (_event, value) => callback(value);
        ipcRenderer.on('ai-log', handler);
        return () => ipcRenderer.removeListener('ai-log', handler);
    },
    onCliSession: (callback) => {
        if (typeof callback !== 'function') return () => {};
        ipcRenderer.removeAllListeners('cli-session-received');
        const handler = (_event, value) => callback(value);
        ipcRenderer.on('cli-session-received', handler);
        return () => ipcRenderer.removeListener('cli-session-received', handler);
    },
    endInterview: () => ipcRenderer.send('end-interview'),
    getSessionArgs: () => ipcRenderer.invoke('get-session-args'),
    emergencyExit: () => ipcRenderer.send('emergency-exit'),
    exitApp: () => ipcRenderer.send('exit-app')
});
