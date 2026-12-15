// JSON handled without turning numbers into doubles: DataBridge returns big integers and decimals such as 1.50 with
// all their digits, and the test pages show and edit them as returned. Objects keep their keys as entries, in order,
// so names such as "__proto__" stay ordinary keys.

/** A JSON number kept as its source text. */
export class ExactNumber {
  readonly raw: string
  constructor(raw: string) { this.raw = raw }
  toString() { return this.raw }
}

export class ExactObject {
  readonly entries: [string, ExactValue][]
  constructor(entries: [string, ExactValue][]) { this.entries = entries }
}

export type ExactValue = null | boolean | string | ExactNumber | ExactObject | ExactValue[]

const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y
const STRING = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y

/** Parses JSON as JSON.parse does, but numbers become ExactNumber. Throws SyntaxError on invalid input. */
export function parseExact(text: string): ExactValue {
  let i = 0
  const fail = (): never => { throw new SyntaxError(`JSON 格式错误（第 ${i + 1} 个字符附近）`) }
  const space = () => { while (i < text.length && ' \t\n\r'.includes(text[i])) i++ }
  const token = (pattern: RegExp) => {
    pattern.lastIndex = i
    const match = pattern.exec(text)
    if (!match) fail()
    i += match![0].length
    return match![0]
  }
  const value = (): ExactValue => {
    space()
    const ch = text[i]
    if (ch === '{') {
      i++
      const entries: [string, ExactValue][] = []
      space()
      if (text[i] === '}') { i++; return new ExactObject(entries) }
      for (;;) {
        space()
        const key = JSON.parse(token(STRING)) as string
        space()
        if (text[i++] !== ':') fail()
        // A repeated key replaces the earlier one, as with JSON.parse.
        const item = value(), at = entries.findIndex(([name]) => name === key)
        if (at >= 0) entries.splice(at, 1)
        entries.push([key, item])
        space()
        if (text[i] === ',') { i++; continue }
        if (text[i++] === '}') return new ExactObject(entries)
        fail()
      }
    }
    if (ch === '[') {
      i++
      const items: ExactValue[] = []
      space()
      if (text[i] === ']') { i++; return items }
      for (;;) {
        items.push(value())
        space()
        if (text[i] === ',') { i++; continue }
        if (text[i++] === ']') return items
        fail()
      }
    }
    if (ch === '"') return JSON.parse(token(STRING)) as string
    for (const [word, result] of [['true', true], ['false', false], ['null', null]] as const) {
      if (text.startsWith(word, i)) { i += word.length; return result }
    }
    return new ExactNumber(token(NUMBER))
  }
  const result = value()
  space()
  if (i < text.length) fail()
  return result
}

/** JSON text of a value; with indent, laid out like JSON.stringify(value, null, indent). */
export function stringifyExact(value: ExactValue, indent = 0, depth = 0): string {
  if (value === null || typeof value === 'boolean') return String(value)
  if (typeof value === 'string') return JSON.stringify(value)
  if (value instanceof ExactNumber) return value.raw
  const items = value instanceof ExactObject
    ? value.entries.map(([key, item]) => `${JSON.stringify(key)}:${indent ? ' ' : ''}${stringifyExact(item, indent, depth + 1)}`)
    : value.map(item => stringifyExact(item, indent, depth + 1))
  const [open, close] = value instanceof ExactObject ? ['{', '}'] : ['[', ']']
  if (!items.length) return open + close
  if (!indent) return open + items.join(',') + close
  const inner = '\n' + ' '.repeat(indent * (depth + 1)), outer = '\n' + ' '.repeat(indent * depth)
  return open + inner + items.join(',' + inner) + outer + close
}

/** Plain text of a value for a table cell or the clipboard: strings as they are, everything else as JSON. */
export function plainText(value: ExactValue): string {
  return typeof value === 'string' ? value : stringifyExact(value)
}
