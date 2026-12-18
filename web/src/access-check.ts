// Only the shape needed here, so that this module stays free of the browser-side imports of api.ts.
type AccessRule = Record<string, readonly unknown[]>
interface AccessPolicy { enabled: boolean; staffBinding: string; allow: readonly AccessRule[]; deny: readonly AccessRule[]; ruleSetId?: number | null }

export interface Blocker { message: string; target: string; access?: boolean }

const filled = (rule: AccessRule) => Object.values(rule).some(values => values.length)

/**
 * The caller's staff number mapping is preselected only when it is clearly the staff number: _auth_staff_code, or
 * else the one text binding named like it. Otherwise the user chooses.
 */
export function preferredStaffBinding(bindings: readonly { name: string; type: string }[]): string {
  const strings = bindings.filter(binding => binding.type === 'string')
  if (strings.some(binding => binding.name === '_auth_staff_code')) return '_auth_staff_code'
  const likely = strings.filter(binding => /^_auth_(staff|emp|employee)_?(code|no|number|id)$/i.test(binding.name))
  return likely.length === 1 ? likely[0].name : ''
}

/**
 * What is missing before an API's access settings can let anyone in, or null when they are complete. target names
 * the element (data-check) to bring into view; access marks those in the 「谁可以调用」 section. The caller's staff
 * number mapping is needed for staff authorization, for Xingchen forwarding (staffNumber: forwarding) and for SQL that
 * uses directory fields (staffNumber: directory).
 */
export function accessProblem(api: { auth: string; authConnectionId: number | null; accessPolicy: AccessPolicy },
                              bindings: { name: string; type: string }[] | undefined, staffNumber?: 'forwarding' | 'directory'): Blocker | null {
  if (api.auth !== 'EXTERNAL') return null
  if (!api.authConnectionId) return { message: '请选择身份服务', target: 'auth-connection', access: true }
  const policy = api.accessPolicy
  if ((policy.enabled || staffNumber) && !bindings?.some(item => item.name === policy.staffBinding && item.type === 'string')) {
    return { message: staffNumber === 'directory' && !policy.enabled ? '使用人员目录参数需要选择调用人工号映射（身份服务返回的文本类型工号）'
      : '请选择调用人工号映射（身份服务返回的文本类型工号）', target: 'staff-binding', access: true }
  }
  if (!policy.enabled) return null
  // A shared rule set has at least one allow rule and only filled ones; the server checks that it exists.
  if (policy.ruleSetId === 0) return { message: '请选择授权规则集，或改用接口自定义规则', target: 'rule-set', access: true }
  if (policy.ruleSetId != null) return null
  if (!policy.allow.length) return { message: '人员授权已开启，请至少添加一条允许规则：未命中允许规则的人员会被拒绝', target: 'allow-rules', access: true }
  for (const [group, label] of [['allow', '允许'], ['deny', '拒绝']] as const) {
    const index = policy[group].findIndex(rule => !filled(rule))
    if (index >= 0) return { message: `第 ${index + 1} 条${label}规则还没有填写条件`, target: `${group}-rules`, access: true }
  }
  return null
}
