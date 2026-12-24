/** The code the server gives an API saved without one (codeFromPath in server/api-code.ts), before any number for a duplicate. */
export function codeFromPath(path: string): string {
  const code = path.replace(/^\/open\//, '').replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '')
  return (/^[A-Za-z]/.test(code) ? code : `api_${code}`).slice(0, 100)
}

/**
 * The form's code after its path changes from one to another. A code that came from the old path (with the number a
 * duplicate gets, if any) is left for the server to make again from the new one; a code the user chose stays. Going
 * back to the saved path brings the saved code back.
 */
export function codeAfterPathChange(code: string, from: string, to: string, saved: { path: string; code: string } | null): string {
  if (from === to || code && !new RegExp(`^${codeFromPath(from)}(_[2-9])?$`).test(code)) return code
  return saved?.path === to ? saved.code : ''
}
