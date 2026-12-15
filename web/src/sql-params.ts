/**
 * Reads a statement as the server's lexer (server/sql.ts) does: `:name` parameters count only outside strings,
 * quoted identifiers, dollar quotes and comments, and not in `::` casts.
 */
function scan(sql: string): { params: string[]; literals: string[] } {
  const params: string[] = []
  const literals: string[] = []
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
    const start = i
    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i++
      literals.push(sql.slice(start, i).trimEnd())
    } else if (ch === '/' && next === '*') {
      for (let depth = 0; i < sql.length; i++) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth++; i++ } else if (sql[i] === '*' && sql[i + 1] === '/') {
          i++
          if (--depth === 0) { i++; break }
        }
      }
      literals.push(sql.slice(start, i))
    } else if (ch === "'" || ch === '"') {
      // E'…' strings take backslash escapes.
      skipQuoted(ch, ch === "'" && /[eE]$/.test(sql.slice(0, i)) && !/[A-Za-z0-9_$]$/.test(sql.slice(0, i - 1)))
      literals.push(sql.slice(start, i))
    } else if (ch === '$') {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))?.[0]
      if (!tag) { i++; continue }
      const end = sql.indexOf(tag, i + tag.length)
      i = end < 0 ? sql.length : end + tag.length
      literals.push(sql.slice(start, i))
    } else if (ch === ':' && next === ':') {
      i += 2
      literals.push('::')
    } else if (ch === ':' && /[A-Za-z_]/.test(next)) {
      const name = /^[A-Za-z0-9_]+/.exec(sql.slice(i + 1))![0]
      if (!params.includes(name)) params.push(name)
      i += 1 + name.length
      literals.push(':' + name)
    } else {
      i++
    }
  }
  return { params, literals }
}

/** The `:name` parameters of a statement, in order of first use. */
export function sqlParams(sql: string): string[] {
  return scan(sql).params
}

/**
 * The parts of a statement that reformatting must leave as they are, in order: strings, quoted identifiers, dollar
 * quotes, comments (without trailing spaces), casts and parameters. Equal lists mean only layout and spacing changed.
 */
export function sqlLiterals(sql: string): string[] {
  return scan(sql).literals
}
