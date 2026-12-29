# 接口配置字段

未列出的字段会被拒绝。ID 都从 `options` 取得，不要猜。

## 所有接口

| 字段 | 说明 |
| --- | --- |
| `mode` | 新建必填：`REALTIME` 实时查询、`SNAPSHOT` 定时同步、`MANUAL` 手工维护。已有接口不能修改 |
| `name` | 必填，中文业务名称 |
| `path` | 必填，以 `options` 的 `pathPrefix` 开头，只含字母、数字、`_`、`-`、`/`。发布后尽量不改 |
| `code` | 选填，留空时按路径生成 |
| `method` | `GET`（默认）或 `POST` |
| `maxRows` | 最多返回的行数，默认 10000；给 agent 用的接口建议 1000～5000 |
| `projectIds` | 所属项目的 ID 数组 |

## 谁能调用

仅新建时可写，已有接口请在页面修改。

| 字段 | 说明 |
| --- | --- |
| `auth` | `EXTERNAL`（默认，用户本人的令牌）或 `API_KEY`（系统调用，建好后需在页面授权密钥）。不能建公开接口 |
| `authConnectionId` | 身份连接，默认用 `options` 中 `default: true` 的那个 |
| `accessPolicy` | `EXTERNAL` 必填，见下 |
| `userAgents` | 选填，允许的 User-Agent，`*` 只能在末尾 |

`accessPolicy` 的写法：

```json
{"enabled": false}
{"enabled": true, "ruleSetId": 3}
{"enabled": true,
 "allow": [{"departments": [{"path": ["总部", "市场部"]}], "posts": ["经理", "主管"]}, {"staffNos": ["00123"]}],
 "deny": [{"employmentUnified": ["外包"]}]}
{"enabled": true, "ruleSetId": 3, "allow": [{"staffNos": ["00123"]}]}
```

1. 任何持有效令牌的员工都能调用。
2. 使用共享的授权规则集。`options` 的 `ruleSets` 中有合适的就优先用它。
3. 自己写规则。这个例子是：市场部（含下级部门）的经理和主管，加上工号 00123；外包人员一律不行。
4. 规则集和自己的规则同时使用。这个例子是：规则集允许的人，加上工号 00123。两边的 `allow` 满足任意一组即可，两边的 `deny` 都优先，所以自己的 `allow` 不能放行规则集拒绝的人。

规则的判断方式：

- 每组规则可用的条件：`staffNos` 工号、`departments` 部门、`posts` 岗位、`employmentUnified` 用工方式（统一）、`employmentLocal` 用工方式（本地）。
- **同一组内**，写了的条件都要满足；一个条件里的多个值满足一个即可。
- **多组之间**，满足任意一组即可。
- `deny` 优先于 `allow`；一组 `allow` 都不满足就不能调用。没有 `ruleSetId` 时，只写 `deny` 等于谁都不能调用。
- `departments` 的 `path` 从最上级部门写起，默认包含下级；只要本级时加 `"descendants": false`。
- 部门、岗位和用工方式的写法从 `directory` 取得，必须完全一致；工号由用户提供，保留前导零。校验提示「人员目录中没有」时，让用户核对。

## 实时查询 REALTIME

每次调用都到数据库执行 `sql`。

| 字段 | 说明 |
| --- | --- |
| `datasourceId`、`sql` | 必填 |
| `params` | 请求参数：`[{"name": "start_date", "required": true}]`。都是文本，不用写类型；每个都必须在 SQL 中使用 |
| `timeoutSeconds` | 1～120，默认 10 |
| `coalesce` | `true` 时，同时到达的相同请求只查询一次 |

SQL 要求：

- 只写一条 `SELECT` 或 `WITH`；显式列出列，不用 `SELECT *`。
- 参数写成 `:name`，都是文本，与其他类型的列比较时在 SQL 中转换：

  | 列的类型 | 必填参数 | 可选参数 |
  | --- | --- | --- |
  | 文本 | `city = :city` | `(:city IS NULL OR city = :city)` |
  | 日期 | `day >= :start::date` | `(:start IS NULL OR day >= :start::date)` |
  | 时间 | `created_at >= :since::timestamp` | `(:since IS NULL OR created_at >= :since::timestamp)` |
  | 整数 | `id = :id::bigint` | `(:id IS NULL OR id = :id::bigint)` |
  | 小数 | `amount >= :min::numeric` | `(:min IS NULL OR amount >= :min::numeric)` |

  转换写在参数上，不要写在列上（`day::text = :day` 用不上索引）。调用方不需要可选参数时应省略，不要传空字符串。
- 写 `ORDER BY`，排序列要能唯一确定一行，否则分页会重复或漏行。
- **查「我的」数据时用身份参数过滤**，如 `WHERE staff_no = :_auth_staff_code`，不要让调用方传工号。身份参数见 `options` 的 `identityConnections[].parameters`，人员目录参数见 `staffParameters`；它们直接使用，不要写进 `params`。
- 不返回用不到的敏感字段，如手机号、身份证号。

已有接口中其他类型的参数保持不变：修改 `params` 时照原样写回或不写 `type`。

```json
{
  "mode": "REALTIME", "name": "我的订单", "path": "/open/zhangsan/my_orders",
  "accessPolicy": {"enabled": false},
  "datasourceId": 1,
  "sql": "SELECT o.order_id, o.amount, o.created_at FROM dw.orders o WHERE o.staff_no = :_auth_staff_code AND o.created_at >= :start_date::date AND (:status IS NULL OR o.status = :status) ORDER BY o.created_at DESC, o.order_id",
  "params": [{"name": "start_date", "required": true}, {"name": "status"}],
  "maxRows": 1000
}
```

试运行的参数文件：`{"start_date": "2026-01-01"}`。试运行按用户本人的权限执行，最多返回 20 行，`more: true` 表示还有更多；用户本人不在授权范围内时不能试运行。

## 定时同步 SNAPSHOT

按计划执行 `sql` 并保存结果，调用时读取保存的数据。SQL 不能有参数。启用后等到计划时间才第一次同步，需要立即同步请在页面操作。

| 字段 | 说明 |
| --- | --- |
| `datasourceId`、`sql`、`cron` | 必填；`cron` 如 `0 6 * * *` |
| `cronTimezone` | 默认使用服务器时区，如 `Asia/Shanghai` |
| `keyFields` | 必填，能唯一确定一行的列 |
| `fields` | 列的类型 `[{"name": "id", "type": "string"}]`：`string` `integer` `decimal` `boolean` `date` `datetime`；用于过滤的列必须声明 |
| `filters` | 调用方可以用来过滤的列 |
| `allowEmpty` | 查询结果为空时是否覆盖原有数据，默认 `false` |

## 手工维护 MANUAL

数据在页面中维护。`fields` 必填，写法同上；`filters` 选填。修改 `fields` 时，已有数据必须符合新的定义。
