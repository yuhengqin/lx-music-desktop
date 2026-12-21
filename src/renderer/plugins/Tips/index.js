import tips from './Tips'

let instance
let prevTips
let timer
let prevX = 0
let prevY = 0
let isDragging = false

// 文本使用现有省略样式时，仅在实际溢出后展示完整内容。
const getOverflowText = el => {
  if (!(el instanceof window.HTMLElement) || !el.clientWidth || !el.clientHeight) return
  const horizontal = el.scrollWidth > el.clientWidth
  const vertical = el.scrollHeight > el.clientHeight
  if (!horizontal && !vertical) return
  const style = window.getComputedStyle(el)
  if (style.textOverflow === 'ellipsis' && (horizontal || (style.webkitLineClamp !== 'none' && vertical))) {
    return el.innerText.trim()
  }
}

const getTips = el => {
  // 播放列表自行管理提示位置和截断文本。
  if (!el || el.closest('[ignore-tip]')) return
  for (; el && el !== document.body; el = el.parentElement) {
    // aria-label 用于无障碍命名，只有显式声明的补充提示才读取它。
    const message = el.hasAttribute('data-tip')
      ? (el.getAttribute('data-tip') || el.getAttribute('aria-label'))?.trim()
      : null
    const overflowText = getOverflowText(el)
    if (message) return overflowText && !message.includes(overflowText) ? `${overflowText}\n${message}` : message
    if (overflowText) return overflowText
  }
}

const showTips = event => {
  clearTimeout(timer)
  timer = setTimeout(() => {
    if (isDragging) return
    const msg = getTips(document.elementFromPoint(event.clientX, event.clientY))
    if (!msg) return
    prevTips = msg
    instance = tips({
      message: msg,
      autoCloseTime: 10000,
      position: {
        top: event.y + 12,
        left: event.x + 8,
      },
    }, {
      beforeClose(closeInstance) {
        if (instance !== closeInstance) return
        prevTips = null
        instance = null
      },
    })
  }, 400)
}

const hideTips = () => {
  clearTimeout(timer)
  if (!instance) return
  instance.cancel()
}

const updateTips = event => {
  if (isDragging) return
  if (!instance) return showTips(event)
  setTimeout(() => {
    if (!instance || isDragging) return
    const msg = getTips(document.elementFromPoint(event.clientX, event.clientY))
    if (!msg) return hideTips()
    if (prevTips === msg) return
    instance.setTips(msg)
    prevTips = msg
  })
}

setTimeout(() => {
  document.body.addEventListener('mousemove', event => {
    if ((event.x == prevX && event.y == prevY) || isDragging) return
    prevX = event.x
    prevY = event.y
    hideTips()
    showTips(event)
  })

  document.body.addEventListener('click', updateTips)

  document.body.addEventListener('contextmenu', updateTips)

  document.body.addEventListener('mouseleave', hideTips)
  document.addEventListener('scroll', hideTips, true)
  window.addEventListener('resize', hideTips)

  window.app_event.on('focus', () => {
    hideTips()
  })
  window.app_event.on('dragStart', () => {
    isDragging = true
    hideTips()
  })
  window.app_event.on('dragEnd', () => {
    isDragging = false
  })
})
