// The parts of the product tour that decide things, kept free of browser-side imports so that tests can check them.

// ---- the Hello tour ----

export const HELLO_STEPS = [
  '创建第一个接口', '给接口起个名字', '验证调用者身份', '只允许自己调用', '选择数据库', '写一条示例 SQL', '试着调用一次', '确认后再启用',
] as const
/** After the eight steps: handing the API to an agent, on the API docs page. */
export const AGENT_STEP = HELLO_STEPS.length + 1

interface Rule { staffNos: readonly string[]; departments: readonly unknown[]; employmentUnified: readonly string[]; employmentLocal: readonly string[]; posts: readonly string[] }
interface Policy { enabled: boolean; staffBinding: string; allow: readonly Rule[]; deny: readonly Rule[]; ruleSetId?: number | null }

/** The one person the policy lets in when it is "only me": one allow rule naming one person and nothing else. */
export function onlyPerson(policy: Policy): string | null {
  if (!policy.enabled || policy.ruleSetId != null || policy.allow.length !== 1) return null
  const [rule] = policy.allow
  const other = rule.departments.length + rule.employmentUnified.length + rule.employmentLocal.length + rule.posts.length
  return rule.staffNos.length === 1 && !other ? rule.staffNos[0] : null
}

/**
 * A name and path for the Hello API that no API of the tenant uses yet: Hello 示例 at hello, then Hello 示例 2
 * at hello_2 and so on. Another user may take them first; the server refuses a duplicate path, and filling in again
 * picks the next free one.
 */
export function freeHello(existing: readonly { name: string; path: string }[], prefix: string) {
  const names = new Set(existing.map(api => api.name.toLowerCase()))
  const paths = new Set(existing.map(api => api.path.toLowerCase()))
  for (let n = 1; ; n++) {
    const segment = n === 1 ? 'hello' : `hello_${n}`
    const name = n === 1 ? 'Hello 示例' : `Hello 示例 ${n}`
    const path = `${prefix}${segment}`
    if (!names.has(name.toLowerCase()) && !paths.has(path.toLowerCase())) return { name, path }
  }
}

/** The SQL the tour suggests: the staff number from the identity service, a date from the caller. */
export const helloSql = (binding: string) => `SELECT 'hello ' || :${binding} AS greeting,\n       :start_date AS start_date`

/**
 * What a test depends on: after any of these change, the API has to be tested again before the tour lets it be
 * enabled. Test parameters and the credential are inputs of the test, not of the API.
 */
export function testedConfiguration(api: { mode: string; datasourceId: number | null; sql: string | null; params: unknown; auth: string
  authConnectionId: number | null; accessPolicy: unknown }) {
  // The server returns the same settings with their keys in another order, and without those that are not set.
  const ordered = (value: unknown): unknown => Array.isArray(value) ? value.map(ordered)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([, item]) => item != null)
      .sort(([a], [b]) => a < b ? -1 : 1).map(([key, item]) => [key, ordered(item)]))
    : value
  return JSON.stringify([api.mode, api.datasourceId, api.sql ?? '', ordered(api.params), api.auth, api.authConnectionId, ordered(api.accessPolicy)])
}

/**
 * What a passing test vouches for: the API's configuration, the test parameters and which credential was entered.
 * The credential is known only by a counter the form bumps on every edit, so it is never kept or compared as text.
 */
export function testSignature(api: Parameters<typeof testedConfiguration>[0], testParams: string, credentialVersion: number) {
  let params = testParams.trim() || '{}'
  try { params = JSON.stringify(JSON.parse(params)) } catch {}
  return JSON.stringify([testedConfiguration(api), params, credentialVersion])
}

// ---- whether the tenant is ready for the tour ----

export interface EnvironmentData {
  connections?: { kind: string; name: string; owned: boolean; bindings: { name: string; type: string }[] }[]
  sources?: { name: string; enabled: boolean }[]
  directory?: { count: number; usingShared: boolean; sharedDirectory: { count: number } | null }
}
export interface EnvironmentItem {
  key: 'identity' | 'datasource' | 'directory'; label: string
  /** error: the check itself failed, which says nothing about the configuration. */
  state: 'ok' | 'missing' | 'error'
  detail: string
  /** Who can put it right: this user (with a page to go to), the tenant administrators or the platform administrators. */
  fix?: { by: 'self'; page: 'connections' | 'sources' | 'directory' } | { by: 'tenant' | 'platform' }
}

/** What the Hello tour needs: an identity service that yields a staff number, an enabled data source, staff to pick from. */
export function assessEnvironment(data: EnvironmentData, role: { admin: boolean; platformAdmin: boolean }): EnvironmentItem[] {
  const self = <P extends 'connections' | 'sources' | 'directory'>(page: P) => role.admin ? { by: 'self' as const, page } : { by: 'tenant' as const }

  let identity: EnvironmentItem
  if (!data.connections) identity = { key: 'identity', label: '身份服务', state: 'error', detail: '检查失败' }
  else {
    const services = data.connections.filter(item => item.kind === 'EXTERNAL_AUTH')
    const usable = services.filter(item => item.bindings.some(binding => binding.type === 'string'))
    if (usable.length) identity = { key: 'identity', label: '身份服务', state: 'ok', detail: usable.length === 1 ? usable[0].name : `${usable.length} 个可用` }
    else if (!services.length) identity = { key: 'identity', label: '身份服务', state: 'missing', detail: '尚未配置', fix: self('connections') }
    else identity = { key: 'identity', label: '身份服务', state: 'missing', detail: '没有文本类型的工号映射',
      // A shared service of another tenant is changed by the platform administrators only.
      fix: services.some(item => item.owned) || role.platformAdmin ? self('connections') : { by: 'platform' } }
  }

  let datasource: EnvironmentItem
  if (!data.sources) datasource = { key: 'datasource', label: '数据库', state: 'error', detail: '检查失败' }
  else {
    const enabled = data.sources.filter(item => item.enabled)
    datasource = enabled.length ? { key: 'datasource', label: '数据库', state: 'ok', detail: enabled.length === 1 ? enabled[0].name : `${enabled.length} 个可用` }
      : { key: 'datasource', label: '数据库', state: 'missing', detail: data.sources.length ? '数据源均已停用' : '尚未配置', fix: self('sources') }
  }

  let directory: EnvironmentItem
  if (!data.directory) directory = { key: 'directory', label: '人员目录', state: 'error', detail: '检查失败' }
  else {
    const shared = data.directory.usingShared
    const count = shared ? data.directory.sharedDirectory?.count ?? 0 : data.directory.count
    directory = count ? { key: 'directory', label: '人员目录', state: 'ok', detail: `${count} 人${shared ? '（共享目录）' : ''}` }
      : { key: 'directory', label: '人员目录', state: 'missing', detail: '尚未同步',
        // The shared directory belongs to the platform; this tenant's own one is its administrators'.
        fix: shared && !role.platformAdmin ? { by: 'platform' } : self('directory') }
  }
  return [identity, datasource, directory]
}

// ---- where the tour card goes ----

export interface Box { left: number; top: number; width: number; height: number }
export type Side = 'right' | 'bottom' | 'left' | 'top' | 'dock'
export interface Placement { side: Side; left: number; top: number; arrow: number | null }

/**
 * Places a card of the given size next to the target in a viewport, on the first side where it fits without covering
 * the target (right, bottom, left, top), always inside the viewport. When no side has room the card docks in the
 * bottom right corner. arrow is the offset of the arrow along the card's edge, pointing at the target's middle.
 */
export function placeCard(target: Box, card: { width: number; height: number }, viewport: { width: number; height: number }, gap = 14, margin = 12): Placement {
  const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, Math.max(min, max)))
  const right = target.left + target.width, bottom = target.top + target.height
  // Only the visible part of the target counts when it is taller or wider than the viewport.
  const middleY = (Math.max(target.top, 0) + Math.min(bottom, viewport.height)) / 2
  const middleX = (Math.max(target.left, 0) + Math.min(right, viewport.width)) / 2
  const across = (side: 'right' | 'left', left: number): Placement => {
    const top = clamp(middleY - card.height / 2, margin, viewport.height - card.height - margin)
    return { side, left, top, arrow: clamp(middleY - top, 18, card.height - 18) }
  }
  const along = (side: 'bottom' | 'top', top: number): Placement => {
    const left = clamp(middleX - card.width / 2, margin, viewport.width - card.width - margin)
    return { side, left, top, arrow: clamp(middleX - left, 18, card.width - 18) }
  }
  if (viewport.width - right - gap - margin >= card.width) return across('right', right + gap)
  if (viewport.height - bottom - gap - margin >= card.height) return along('bottom', bottom + gap)
  if (target.left - gap - margin >= card.width) return across('left', target.left - gap - card.width)
  if (target.top - gap - margin >= card.height) return along('top', target.top - gap - card.height)
  return { side: 'dock', left: viewport.width - card.width - margin, top: viewport.height - card.height - margin, arrow: null }
}
