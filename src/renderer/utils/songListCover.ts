// 仅接受在线图片地址，避免将「?n=1」之类的占位值解析成当前页面。
export const songListCoverUrl = (raw: unknown) => {
  if (typeof raw !== 'string') return
  const value = raw.trim().replace(/^\/\//, 'https://')
  if (!/^https?:\/\//i.test(value)) return
  // 酷狗的歌单封面可能要求客户端指定缩略图尺寸。
  const url = URL.parse(value.replace('{size}', '240'))
  if (url && !url.username && !url.password) return url.href
}
