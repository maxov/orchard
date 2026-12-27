// Numeric five-field UTC cron. Match day of month OR weekday when both are restricted.
export function cron(schedule: string) {
  const fields = schedule.trim().split(/\s+/)
  const invalid = () => {
    throw Error('orchard.toml: invalid UTC cron schedule')
  }
  if (fields.length !== 5 || schedule.length > 128 || !/^[0-9*/, -]+$/.test(schedule)) invalid()
  const sets = fields.map((field, i) => {
    const min = i === 2 || i === 3 ? 1 : 0,
      max = [59, 23, 31, 12, 7][i]
    const values = new Set<number>()
    for (const part of field.split(',')) {
      const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part)
      if (!m) return invalid()
      const start = Number(m[2] ?? min),
        end = Number(m[3] ?? (m[4] ? max : (m[2] ?? max))),
        step = Number(m[4] ?? 1)
      if (start < min || end > max || end < start || step < 1 || step > max + 1) invalid()
      for (let n = start; n <= end; n += step) values.add(i === 4 && n === 7 ? 0 : n)
    }
    return values
  })
  return (d: Date) => {
    const day = sets[2].has(d.getUTCDate()),
      weekday = sets[4].has(d.getUTCDay())
    return (
      sets[0].has(d.getUTCMinutes()) &&
      sets[1].has(d.getUTCHours()) &&
      sets[3].has(d.getUTCMonth() + 1) &&
      (fields[2].startsWith('*') || fields[4].startsWith('*') ? day && weekday : day || weekday)
    )
  }
}
export function due(schedule: string, after: number, now: number) {
  const matches = cron(schedule)
  for (let t = Math.floor(now / 60000) * 60000; t > Math.max(after, now - 86400000); t -= 60000)
    if (matches(new Date(t))) return true
  return false
}
