import { httpFetch } from '../../request'
import { requestMsg } from '../../message'
import getSongId from './songId'
import { dateFormat2 } from '../../index'

export default {
  async getComment(musicInfo, page = 1, limit = 20, { signal, pagination = this } = {}) {
    const request = pagination.request = Symbol('comment')
    const songId = musicInfo.songId || await getSongId(musicInfo)
    if (signal?.aborted || pagination.request !== request) throw new Error(requestMsg.cancelRequest)
    if (!songId) throw new Error('获取评论失败')
    const previous = pagination.position
    const ids = page === 1 || previous?.songId !== songId || previous.limit !== limit ? new Map() : previous.ids
    const lastCommentId = ids.get(page) || ''
    if (!lastCommentId && page > 1) throw new Error('获取评论失败')
    const _requestObj = httpFetch(`https://app.c.nf.migu.cn/MIGUM3.0/user/comment/stack/v1.0?pageSize=${limit}&queryType=1&resourceId=${songId}&resourceType=2&commentId=${lastCommentId}`, {
      signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 13_2_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.0.3 Mobile/15E148 Safari/604.1',
        // Referer: 'https://music.migu.cn',
      },
    })
    const { body, statusCode } = await _requestObj.promise
    // console.log(body)
    if (statusCode != 200 || body.code !== '000000') throw new Error('获取评论失败')
    const total = parseInt(body.data.commentNums)
    const list = this.filterComment(body.data.comments)
    if (signal?.aborted || pagination.request !== request) throw new Error(requestMsg.cancelRequest)
    const next = list.at(-1)?.id
    if (ids.get(page + 1) !== next) {
      for (const key of ids.keys()) if (key > page) ids.delete(key)
      if (next) ids.set(page + 1, next)
    }
    pagination.position = { songId, limit, ids }
    return { source: 'mg', comments: list, total, page, limit, maxPage: Math.ceil(total / limit) || 1 }
  },
  async getHotComment(musicInfo, page = 1, limit = 20, { signal } = {}) {
    const songId = musicInfo.songId || await getSongId(musicInfo)
    signal?.throwIfAborted()
    if (!songId) throw new Error('获取评论失败')
    const _requestObj2 = httpFetch(`https://app.c.nf.migu.cn/MIGUM3.0/user/comment/stack/v1.0?pageSize=${limit}&queryType=2&resourceId=${songId}&resourceType=2&hotCommentStart=${(page - 1) * limit}`, {
      signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 13_2_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.0.3 Mobile/15E148 Safari/604.1',
        // Referer: 'https://music.migu.cn',
      },
    })
    const { body, statusCode } = await _requestObj2.promise
    // console.log(body)
    if (statusCode != 200 || body.code !== '000000') throw new Error('获取热门评论失败')
    const total = parseInt(body.data.cfgHotCount)
    return { source: 'mg', comments: this.filterComment(body.data.hotComments), total, page, limit, maxPage: Math.ceil(total / limit) || 1 }
  },
  async getReplyComment(musicInfo, replyId, page = 1, limit = 10) {
    // const _requestObj2 = httpFetch(`https://music.migu.cn/v3/api/comment/listCommentsById?commentId=${replyId}&pageSize=${limit}&pageNo=${page}`, {
    const _requestObj2 = httpFetch(`https://app.c.nf.migu.cn/MIGUM3.0/user/comment/stack/${replyId}/v1.0?pageSize=${limit}&queryType=2&resourceId=${musicInfo.songId}&resourceType=2&start=${(page - 1) * limit}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 13_2_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.0.3 Mobile/15E148 Safari/604.1',
      },
    })
    const { body, statusCode } = await _requestObj2.promise
    // console.log(body)
    if (statusCode != 200 || body.code !== '000000') throw new Error('获取回复评论失败')
    const total = parseInt(body.data.replyTotalCount)
    return { source: 'mg', comments: this.filterComment(body.data.mainCommentItem.replyComments), total, page, limit, maxPage: Math.ceil(total / limit) || 1 }
  },
  filterComment(rawList) {
    return rawList.map(item => ({
      id: item.commentId,
      text: item.commentInfo,
      time: item.commentTime,
      timeStr: dateFormat2(new Date(item.commentTime).getTime()),
      userName: item.user.nickName,
      avatar: item.user.middleIcon || item.user.bigIcon || item.user.smallIcon,
      userId: item.user.userId,
      likedCount: item.opNumItem.thumbNum,
      replyNum: item.replyTotalCount,
      reply: item.replyComments.map(c => ({
        id: c.replyId,
        text: c.replyInfo,
        time: c.replyTime,
        timeStr: dateFormat2(new Date(c.replyTime).getTime()),
        userName: c.user.nickName,
        avatar: c.user.middleIcon || c.user.bigIcon || c.user.smallIcon,
        userId: c.user.userId,
        likedCount: null,
        replyNum: null,
      })),
    }))
  },
}
