/** A time as an ISO text. `undefined`: no date can hold it. */
export function isoAt(ms: number): string | undefined {
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}
