/** 按操作中的 ID 顺序移动现有条目，忽略已删除或重复的 ID。 */
export const moveListItems = <T extends { id: string }>(list: T[], position: number, ids: string[]): T[] => {
  const remaining = new Map(list.map(item => [item.id, item]))
  const moved: T[] = []
  for (const id of ids) {
    const item = remaining.get(id)
    if (!item) continue
    moved.push(item)
    remaining.delete(id)
  }
  const rest = [...remaining.values()]
  return [...rest.slice(0, position), ...moved, ...rest.slice(position)]
}
