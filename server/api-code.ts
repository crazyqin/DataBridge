export const MAX_CODE = 100

/**
 * The code an API gets when none is given: its path without /open/, as an identifier. The form previews it with
 * web/src/api-code.ts, which has to give the same.
 */
export function codeFromPath(path: string): string {
  const code = path.replace(/^\/open\//, '').replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '')
  return (/^[A-Za-z]/.test(code) ? code : `api_${code}`).slice(0, MAX_CODE)
}
