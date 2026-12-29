import { computed, reactive, watch } from 'vue'
import { request } from './api'
import type { Rules } from './rule-sets.ts'
import type { StaffName } from './staff-paste.ts'

/** The most numbers the server looks up at once. */
export const LOOKUP_LIMIT = 5000
export const lookupStaff = (staffNos: string[], silent = false) =>
  request<StaffName[]>('/admin/directory/members/lookup', { method: 'POST', body: { staffNos }, silent })

/**
 * The names of the people the rules list, null for a number the directory does not have; not only of those found by a
 * search, so that pasted and saved people are shown by name too.
 */
export function useStaffNames(rules: () => Rules) {
  const names = reactive(new Map<string, string | null>())
  const unnamed = computed(() => [...new Set([...rules().allow, ...rules().deny].flatMap(rule => rule.staffNos))].filter(staffNo => !names.has(staffNo)))
  watch(unnamed, async staffNos => {
    if (!staffNos.length) return
    const asked = staffNos.slice(0, LOOKUP_LIMIT)
    try {
      const found = new Map((await lookupStaff(asked, true)).map(person => [person.staffNo, person.name]))
      asked.forEach(staffNo => names.set(staffNo, found.get(staffNo) ?? null))
    } catch {} // The numbers are shown without names.
  }, { immediate: true })
  function personLabel(staffNo: string) {
    const name = names.get(staffNo)
    return name ? `${name}（${staffNo}）` : name === null ? `${staffNo}（目录中已不存在）` : staffNo
  }
  return { names, personLabel }
}
