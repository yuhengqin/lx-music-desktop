export const heartId = (id: unknown): string | null => {
  if (typeof id !== 'number' && (typeof id !== 'string' || !/^\d+$/.test(id))) return null
  const n = Number(id)
  return Number.isSafeInteger(n) && n > 0 ? String(n) : null
}
