// 收齐响应字节后还要关闭并提交文件，只有成品已保存才能显示 100%。
export const getDownloadProgress = (downloaded: number, total: number, completed: boolean = false) => {
  if (completed) return 100
  if (total <= 0 || downloaded <= 0) return 0
  return Math.min(99.99, Math.floor(downloaded * 10000 / total) / 100)
}
