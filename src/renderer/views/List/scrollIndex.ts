export const parseScrollIndex = (value: unknown): number | null => {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null
  const index = Number(value)
  return Number.isSafeInteger(index) ? index : null
}
