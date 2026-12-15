import { sqlLiterals } from './sql-params.ts'

/**
 * Lays out a PostgreSQL statement. The formatter is loaded on first use. Its result is taken only if strings,
 * quoted identifiers, dollar quotes, comments, casts and :name parameters are exactly as before, so that only
 * layout and spacing can change; otherwise the statement is left as written.
 */
export async function formatSql(sql: string): Promise<{ text: string } | { error: string }> {
  const { formatDialect, postgresql } = await import('sql-formatter')
  let text: string
  try {
    text = formatDialect(sql, { dialect: postgresql, tabWidth: 2, keywordCase: 'preserve', paramTypes: { named: [':'] } })
  } catch (error) {
    return { error: `无法格式化：${(error as Error).message.split('\n')[0]}` }
  }
  if (JSON.stringify(sqlLiterals(text)) !== JSON.stringify(sqlLiterals(sql))) {
    return { error: '格式化会改变字符串、注释、类型转换或参数，已保留原文' }
  }
  return { text }
}
