/**
 * The `:name` parameters of a statement, in order of first use, as the server's lexer (server/sql.ts) finds them:
 * not inside strings, quoted identifiers, dollar quotes or comments, and not in `::` casts.
 */
export function sqlParams(sql: string): string[] {
  const names: string[] = []
  let i = 0
  const skipQuoted = (quote: string, backslashEscapes: boolean) => {
    for (i++; i < sql.length; i++) {
      if (backslashEscapes && sql[i] === '\\') { i++; continue }
      if (sql[i] === quote) {
        if (sql[i + 1] === quote) { i++; continue }
        i++
        return
      }
    }
  }
  while (i < sql.length) {
    const ch = sql[i], next = sql[i + 1] ?? ''
    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i++
    } else if (ch === '/' && next === '*') {
      for (let depth = 0; i < sql.length; i++) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth++; i++ } else if (sql[i] === '*' && sql[i + 1] === '/') {
          i++
          if (--depth === 0) { i++; break }
        }
      }
    } else if (ch === "'" || ch === '"') {
      // E'…' strings take backslash escapes.
      skipQuoted(ch, ch === "'" && /[eE]$/.test(sql.slice(0, i)) && !/[A-Za-z0-9_$]$/.test(sql.slice(0, i - 1)))
    } else if (ch === '$') {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))?.[0]
      if (!tag) { i++; continue }
      const end = sql.indexOf(tag, i + tag.length)
      i = end < 0 ? sql.length : end + tag.length
    } else if (ch === ':' && next === ':') {
      i += 2
    } else if (ch === ':' && /[A-Za-z_]/.test(next)) {
      const name = /^[A-Za-z0-9_]+/.exec(sql.slice(i + 1))![0]
      if (!names.includes(name)) names.push(name)
      i += 1 + name.length
    } else {
      i++
    }
  }
  return names
}
