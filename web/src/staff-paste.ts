// Reads a pasted list of staff, kept free of browser-side imports so that tests can check it.

export interface PastedEntry { text: string; words: string[] }
export interface StaffName { staffNo: string; name: string }

/** Full-width digits and punctuation as half-width, and every kind of bracket as (). */
const plain = (text: string) => text.normalize('NFKC').replace(/[[【<]/g, '(').replace(/[\]】>]/g, ')')
const compact = (text: string) => plain(text).replace(/\s+/g, '')
const unquote = (word: string) => word.replace(/^['"‘’“”]+|['"‘’“”]+$/g, '')
const numberLike = (word: string) => /^[\w.-]*\d[\w.-]*$/.test(word)

/**
 * The entries of a pasted list, such as 1,2,3 or 张三(1)、李四（2） or two columns copied from a sheet, each with the
 * words that may be its staff number. Null for a single name or number, which is left to the ordinary search.
 */
export function parsePasted(text: string): PastedEntry[] | null {
  const entries = plain(text).replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]*\(\s*/g, '(').replace(/\s*\)/g, ')').replace(/\)(?!\()/g, ')\n') // 张三 (1)李四(2)
    .split(/[\n,;、|]+/)
    .map(entry => ({ text: unquote(entry.trim()), words: [...new Set(entry.split(/[\s()]+/).map(unquote).filter(Boolean))] }))
    .filter(entry => entry.words.length)
  if (!entries.length) return null
  if (entries.length === 1 && (entries[0].words[0] === plain(text).trim() || !/[\d()]/.test(entries[0].text))) return null
  return entries
}

/**
 * Whom the entries name, by the people the directory has for their words. A number decides; what it does not settle
 * is reported: unknown, entries or numbers the directory does not have; renamed, entries whose name is another one.
 */
export function matchPasted(entries: readonly PastedEntry[], people: readonly StaffName[]) {
  const names = new Map(people.map(person => [person.staffNo, person.name]))
  const staffNos = new Set<string>(), unknown: string[] = [], renamed: { text: string; name: string }[] = []
  for (const { text, words } of entries) {
    const found = words.filter(word => names.has(word)), rest = words.filter(word => !names.has(word))
    found.forEach(word => staffNos.add(word))
    if (!found.length) { unknown.push(text); continue }
    unknown.push(...rest.filter(numberLike))
    const name = names.get(found[0])!
    if (found.length === 1 && rest.some(word => !numberLike(word)) && !compact(text).includes(compact(name))) renamed.push({ text, name })
  }
  // 张三,1: the name is an entry of its own beside the number.
  const added = new Set([...staffNos].map(staffNo => compact(names.get(staffNo)!)))
  return { staffNos: [...staffNos], unknown: [...new Set(unknown)].filter(text => !added.has(compact(text))), renamed }
}
