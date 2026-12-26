const STEP = 1024
export const ORDER_LIMIT = 2 ** 50

export const initialOrder = (index: number) => (index + 1) * STEP

/** 两端按固定步长延伸，中间等分整数间隙。返回 undefined 表示需要扩大窗口或整单归中。 */
export const allocateOrders = (count: number, prev?: number, next?: number) => {
  if (prev != null && next != null) {
    if (next - prev <= count) return
    // 两端都在保护范围内，仍然不能用浮点数计算差值与下标的乘积。
    const left = BigInt(prev)
    const right = BigInt(next)
    const span = right - left
    const divisor = BigInt(count + 1)
    const limit = BigInt(ORDER_LIMIT)
    const orders: number[] = []
    let last = left
    for (let i = 1; i <= count; i++) {
      const order = left + span * BigInt(i) / divisor
      if (order <= last || order >= right || order < -limit || order > limit) return
      orders.push(Number(order))
      last = order
    }
    return orders
  }
  const first = next == null ? (prev ?? 0) + STEP : next - count * STEP
  if (!Number.isSafeInteger(first) || first < -ORDER_LIMIT || first + (count - 1) * STEP > ORDER_LIMIT) return
  return Array.from({ length: count }, (_, index) => first + index * STEP)
}

export interface OrderRow {
  id: string
  order: number
}

/** position 为移除选中项后的目标下标，与 moveListItems 的 slice 语义一致。 */
export const getInsertionIndex = (position: number, length: number) => {
  const offset = Math.trunc(position) || 0
  return offset < 0 ? Math.max(0, length + offset) : Math.min(length, offset)
}

export const planOrderMove = (
  moved: OrderRow[], position: number, remaining: number,
  readWindow: (offset: number, count: number) => OrderRow[],
) => {
  for (const width of [0, 64, 256, 1024]) {
    if (width >= remaining) break
    const start = Math.max(0, Math.min(position - width / 2, remaining - width))
    const end = start + width
    // 多取窗口外的两个锚点，窗口外的记录不参与更新。
    const offset = Math.max(0, start - 1)
    const rows = readWindow(offset, Math.min(end + 1, remaining) - offset)
    const prev = start ? rows.shift()!.order : undefined
    const next = end < remaining ? rows.pop()!.order : undefined
    const orders = allocateOrders(width + moved.length, prev, next)
    if (orders) {
      const index = position - start
      const window = [...rows.slice(0, index), ...moved, ...rows.slice(index)]
      return window.flatMap(({ id, order }, i) => order === orders[i] ? [] : [{ id, order: orders[i] }])
    }
    // 到达边界仍分配失败，继续扩大窗口也不能保证安全，改为整单归中。
    if (prev == null || next == null) break
  }
}
