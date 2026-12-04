const {contextBridge,ipcRenderer,webUtils}=require('electron');
contextBridge.exposeInMainWorld('libraryNative',{
  pick:mode=>ipcRenderer.invoke('library:pick',mode),
  refreshProject:()=>ipcRenderer.invoke('library:refresh-project'),
  filePath:file=>webUtils.getPathForFile(file),
  reveal:id=>ipcRenderer.invoke('library:reveal',id),
  drag:id=>ipcRenderer.send('library:drag',id),
  insert:selection=>ipcRenderer.invoke('library:insert',selection),
  edit:id=>ipcRenderer.invoke('library:edit',id),
});
