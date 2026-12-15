// Only the shape needed here, so that this module stays free of the browser-side imports of api.ts.
type AccessRule = Record<string, readonly unknown[]>
interface AccessPolicy { enabled: boolean; staffBinding: string; allow: readonly AccessRule[]; deny: readonly AccessRule[] }

export interface Blocker { message: string; target: string; access?: boolean }

const filled = (rule: AccessRule) => Object.values(rule).some(values => values.length)

/**
 * What is missing before an API's access settings can let anyone in, or null when they are complete. target names
 * the element (data-check) to bring into view; access marks those in the 「谁可以调用」 section.
 */
export function accessProblem(api: { auth: string; authConnectionId: number | null; accessPolicy: AccessPolicy },
                              bindings: { name: string; type: string }[] | undefined, xingchenBinding?: string): Blocker | null {
  if (api.auth !== 'EXTERNAL') return null
  if (!api.authConnectionId) return { message: '请选择身份服务', target: 'auth-connection', access: true }
  const policy = api.accessPolicy
  if (!policy.enabled) return null
  const forwarding = xingchenBinding !== undefined
  const binding = forwarding ? xingchenBinding : policy.staffBinding
  if (!binding || !bindings?.some(item => item.name === binding && item.type === 'string')) {
    return forwarding ? { message: '请在星辰配置中选择工号身份参数', target: 'staff-code' }
      : { message: '请选择授权使用的工号映射（文本类型的身份字段）', target: 'staff-binding', access: true }
  }
  if (!policy.allow.length) return { message: '人员授权已开启，请至少添加一条允许规则：未命中允许规则的人员会被拒绝', target: 'allow-rules', access: true }
  for (const [group, label] of [['allow', '允许'], ['deny', '拒绝']] as const) {
    const index = policy[group].findIndex(rule => !filled(rule))
    if (index >= 0) return { message: `第 ${index + 1} 条${label}规则还没有填写条件`, target: `${group}-rules`, access: true }
  }
  return null
}
