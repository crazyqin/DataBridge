import { ExactNumber, ExactObject, parseExact, stringifyExact, type ExactValue } from './exact-json.ts'

interface Parameter { name: string; type: string }

function example(type: string): ExactValue {
  switch (type) {
    case 'integer': case 'decimal': return new ExactNumber('0')
    case 'boolean': return false
    case 'date': return 'YYYY-MM-DD'
    case 'datetime': return 'YYYY-MM-DDTHH:mm:ss'
    default: return ''
  }
}

/**
 * The test parameters brought in line with the declared parameters: one key for each declared name, in their
 * order, with the value already entered where there is one (numbers keep their digits) and a typed example where
 * there is none. Keys no longer declared go, since the API rejects undeclared parameters. Text that needs no change
 * is returned as it is; null when it is not a JSON object, so that the user's input is not overwritten.
 */
export function syncTestParams(parameters: readonly Parameter[], current = '{}'): string | null {
  let values: ExactValue
  try { values = parseExact(current.trim() || '{}') } catch { return null }
  if (!(values instanceof ExactObject)) return null
  const names: Parameter[] = []
  for (const parameter of parameters) {
    if (/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(parameter.name) && !names.some(item => item.name === parameter.name)) names.push(parameter)
  }
  const entered = new Map(values.entries)
  const unchanged = current.trim() !== '' && values.entries.length === names.length && names.every((parameter, index) => values.entries[index][0] === parameter.name)
  if (unchanged) return current
  return stringifyExact(new ExactObject(names.map(parameter => [parameter.name, entered.has(parameter.name) ? entered.get(parameter.name)! : example(parameter.type)])), 2)
}
