import { bad } from './errors.ts'
import { body, flag, integer, text } from './input.ts'
import type { Json } from './json.ts'
import { validatePolicy, disabledPolicy, type AccessPolicy } from './access.ts'

export const STUDIO_ACTIONS = ['feedback', 'status', 'withdraw', 'skill-check', 'skill-download'] as const
export type StudioAction = typeof STUDIO_ACTIONS[number]

export interface DataSkillConfig {
  accessPolicies?: Record<StudioAction, AccessPolicy>
  baseUrl: string
  serviceToken: string
  authConnectionId: number
  staffCodeBinding: string
  identityProvider: string
  enabled: boolean
}

export function validateDataSkill(value: Json | undefined, previous?: DataSkillConfig): DataSkillConfig {
  const input = body(value ?? null)
  const baseUrl = text(input, 'baseUrl', 'Studio 根地址', { max: 2000 }).replace(/\/+$/, '')
  try {
    const url = new URL(baseUrl)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error()
  } catch { throw bad('Studio 根地址必须是 HTTP(S) 地址，不能包含凭据、查询参数或片段') }
  const tokenInput = input.serviceToken
  // Editing other settings never clears or returns the saved credential.
  const kept = tokenInput === undefined || tokenInput === ''
  // The saved credential goes only to the server it was entered for.
  if (kept && previous && new URL(previous.baseUrl).origin !== new URL(baseUrl).origin) throw bad('修改 Studio 根地址后，请重新填写服务凭据')
  const serviceToken = kept ? previous?.serviceToken : tokenInput
  if (typeof serviceToken !== 'string' || !/^[\x21-\x7e]{32,4096}$/.test(serviceToken)) {
    throw bad('Studio 服务凭据需为 32 到 4096 个可打印字符，新建时必须填写')
  }
  return {
    accessPolicies: Object.fromEntries(STUDIO_ACTIONS.map(action => {
      const policies = input.accessPolicies === undefined ? undefined : body(input.accessPolicies)
      const policy = validatePolicy(policies?.[action] ?? (previous?.accessPolicies?.[action] as unknown as Json | undefined)
        ?? (previous ? disabledPolicy() as unknown as Json : { enabled: true }))
      policy.staffBinding = String(input.staffCodeBinding ?? '')
      return [action, policy]
    })) as Record<StudioAction, AccessPolicy>,
    baseUrl, serviceToken,
    authConnectionId: integer(input, 'authConnectionId', 'UAP 身份服务连接', 1, Number.MAX_SAFE_INTEGER),
    staffCodeBinding: text(input, 'staffCodeBinding', '工号映射', { max: 63 }),
    identityProvider: text(input, 'identityProvider', '身份服务标识', { max: 64 }),
    enabled: flag(input, 'enabled', '启用反馈入口', false),
  }
}
