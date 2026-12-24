# 管理 API 规范（2.0）

管理页面使用的全部接口。调用方的开放接口（`/open/**`）不在此列；它们的说明由「接口文档」页按租户自动生成（`GET /admin/api-docs`，OpenAPI 3.0）。

## 1. 通用约定

### 登录与请求头

| 项目 | 规则 |
| --- | --- |
| 登录 | `POST /auth/login` 接收 `{"username","password"}`（请求体最多 16 KiB，超过返回 413），成功后返回 HttpOnly 会话 Cookie `databridge_session`。会话空闲 4 小时失效 |
| CSRF | 除 GET 外，`/auth/*` 和 `/admin/*` 的请求必须带 `X-Requested-With: DataBridge`，否则返回 403 |
| 租户 | `X-DataBridge-Tenant: {租户编码}` 指定请求作用的租户，缺省为默认空间（`default`）。下载链接无法带请求头，GET 请求也可以用查询参数 `?tenant={编码}`。平台级接口（第 3 节）忽略租户 |
| 内容 | 请求和响应都是 JSON（`application/json; charset=utf-8`）。大整数和精确小数原样输出，不会变成浮点数 |
| 缓存 | 管理接口的响应带 `Cache-Control: no-store` |

### 角色

| 角色 | 可用范围 |
| --- | --- |
| 平台管理员 | 全部接口；可进入任何租户，在每个租户中视为租户管理员 |
| 租户管理员 | 本租户内全部接口（第 4–8 节） |
| 租户成员 | 接口、数据、项目、日志、接口文档和读取类目录接口；表中标「管理员」的接口返回 403 |

不是某租户的成员（也不是平台管理员）时，访问该租户返回 404。租户已停用时，除 GET 外的请求返回 403。

### 状态码与响应体

| 状态码 | 含义 |
| --- | --- |
| 200 | 成功，返回资源或结果 |
| 201 | 已创建，返回新资源 |
| 202 | 已接受，任务在后台继续（导出、删除租户） |
| 204 | 成功，无响应体（删除、排序等） |
| 400 | 参数无效 |
| 401 | 未登录或会话过期 |
| 403 | 角色不足、缺少 CSRF 请求头，或租户已停用 |
| 404 | 资源不存在。其他租户的资源一律按不存在处理 |
| 409 | 版本冲突、名称重复，或资源正被引用 |
| 429 | 登录失败次数过多 |
| 503 | 服务繁忙（并发上限）或正在关闭 |

出错时响应体固定为：

```json
{"code": 40001, "message": "可读的中文原因", "request_id": "…"}
```

`code` 为 HTTP 状态码 × 100 + 序号；`request_id` 与响应头 `X-Request-ID` 一致，操作记录中也会记下。测试类接口失败时可能额外带 `externalAuthTrace`（身份服务诊断）和 `authorization`（人员授权判定）；自助 SQL 接口的 SQL 被数据库拒绝时（`code` 为 `40002`）带 `error`：`{sqlstate, message, detail, hint, position}`。

### 列表与分页

只有三种列表格式：

| 类型 | 查询参数 | 响应 | 用于 |
| --- | --- | --- | --- |
| 完整列表 | 无 | JSON 数组 | 接口、项目、数据源、连接、调用密钥、成员、租户、账号、导出任务 |
| 游标分页（新的在前） | `before`（上一页的 `nextBefore`）、`limit` | `{"items": [...], "nextBefore": 123 \| null}` | 调用日志、操作记录、同步记录、目录同步历史 |
| 页码分页 | `page`（从 1 开始）、`pageSize` | `{"items": [...], "total": 120, "page": 1, "pageSize": 50}` | 数据行、目录人员、候选批次差异 |

`nextBefore` 为 `null` 表示没有更多。分页参数必须是范围内的正整数，否则返回 400，不会被悄悄修正。各接口的 `limit`、`pageSize` 默认值和上限见下表。

### 版本号（乐观锁）

可修改的资源都带 `version`。更新时提交读取到的 `version`，如果期间被别人改过，返回 409，需要重新读取后再保存。

| 资源 | 字段 |
| --- | --- |
| 接口、数据源、连接、项目、调用密钥、租户、数据行 | `version` |
| 接口的所属项目 | `projectVersion`（与接口配置分开计数，归类不影响同步任务） |
| 人员目录配置 | `version`，首次保存提交 `0` |

数据行删除时版本号放在查询参数：`DELETE /admin/apis/:id/rows/:key?version=3`。

## 2. 会话与账号

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/auth/session` | 当前账号：`{username, platformAdmin, tenants: [{id, code, name, status, role}]}`；未登录时 `{username: null}` |
| POST | `/auth/login` | 登录，返回同上 |
| POST | `/auth/logout` | 退出登录，204 |
| POST | `/admin/password` | 修改自己的密码：`{currentPassword, newPassword}`，204，之后需重新登录 |

## 3. 平台（平台管理员）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/admin/tenants` | 租户列表，含 `apiCount`、`memberCount` |
| POST | `/admin/tenants` | 新建：`{code, name, maxConcurrentQueries?, maxConcurrentSql?, adminUsername? \| newAdmin?: {username, password}}`。`newAdmin` 同时创建管理员账号；任一步失败则都不创建 |
| PUT | `/admin/tenants/:id` | `{name, maxConcurrentQueries, maxConcurrentSql, version}`；`maxConcurrentQueries` 为 `null` 时使用 `MAX_CONCURRENT_QUERIES`，`maxConcurrentSql` 为 `null` 时使用自助 SQL 设置中的租户默认值 |
| POST | `/admin/tenants/:id/enable` / `disable` | 启用、停用（默认空间不能停用；其他租户正在使用其共享的人员目录时返回 409） |
| DELETE | `/admin/tenants/:id` | 删除已停用的租户，202；数据在后台清理 |
| GET | `/admin/users` | 账号列表，含 `platformAdmin` 和所属租户 |
| POST | `/admin/users` | `{username, password, platformAdmin?}` |
| PUT | `/admin/users/:username/password` | 重置他人密码：`{password}`，204 |
| PUT | `/admin/users/:username/platform-admin` | `{platformAdmin}`；不能取消自己的 |
| DELETE | `/admin/users/:username` | 删除账号，204；不能删除自己。账号是某个仍有其他成员的租户唯一的管理员时返回 409，消息中列出这些租户 |
| GET/POST | `/admin/exports` | 完整导出（全部租户，含加密密钥）：列表 / 开始（202；磁盘剩余空间不足 507） |
| GET | `/admin/exports/:id`、`/admin/exports/:id/download` | 任务状态、下载 |
| DELETE | `/admin/exports/:id` | 删除导出任务 |
| GET | `/admin/sql-settings` | 自助 SQL 接口的设置：并发 `databaseLimit`、`tenantLimit`、`userLimit`、`queueSeconds`、`queueMax`，结果大小 `maxResultMb`、`maxRowMb`，`version`，以及 `databases`（每个「主机:端口/库名」的单独上限 `limit`、使用它的数据源、当前 `running` / `waiting`） |
| PUT | `/admin/sql-settings` | `{databaseLimit, tenantLimit, userLimit, queueSeconds, queueMax, maxResultMb, maxRowMb, databases: [{key, limit}], version}`；`maxResultMb` 1～100，`maxRowMb` 1～50 且不大于 `maxResultMb`；`databases` 整体替换，`limit` 为 `null` 表示用默认值。下一次调用起生效 |
| GET | `/admin/audit?all=true` | 全部租户和平台级操作记录（游标分页，`limit` 默认 100，最大 500；可加 `username`） |

## 4. 租户成员与操作记录

| 方法 | 路径 | 角色 | 说明 |
| --- | --- | --- | --- |
| GET | `/admin/members` | 管理员 | `[{username, role, createdAt}]` |
| GET | `/admin/members/candidates` | 管理员 | 尚未加入本租户的账号：`[{username}]` |
| POST | `/admin/members` | 管理员 | `{username, role: "ADMIN" \| "MEMBER", password?}`。不带 `password` 时账号须已存在；带 `password` 时新建账号（不能是平台管理员）并加入租户，用户名已存在返回 409 |
| PUT | `/admin/members/:username` | 管理员 | `{role}`；租户至少保留一名管理员 |
| DELETE | `/admin/members/:username` | 管理员 | 204 |
| GET | `/admin/audit` | 管理员 | 本租户操作记录（游标分页，`limit` 默认 100，最大 500；可加 `username`） |
| GET/POST | `/admin/tenant-exports` | 管理员 | 本租户数据导出：列表 / 开始（202）。不含其他租户共享的连接和人员目录、平台加密密钥及密码哈希 |
| GET/DELETE | `/admin/tenant-exports/:id`、`…/:id/download` | 管理员 | 状态、下载（链接可带 `?tenant=`）、删除 |

## 5. 连接与数据源

| 方法 | 路径 | 角色 | 说明 |
| --- | --- | --- | --- |
| GET | `/admin/datasources` | 成员 | 数据源列表（不含密码）。成员只得到 `id`、`name`、`enabled`、`version` 和时间，不含地址、库名和账号 |
| POST / PUT / DELETE | `/admin/datasources[/:id]` | 管理员 | `{name, host, port, database, username, password, ssl, enabled, version}`；更新时密码留空保留原值，但修改 `host` 或 `port` 时必须重新填写（400）。共享人员目录所用的数据源只有平台管理员能修改（403） |
| POST | `/admin/datasources/:id/test` | 管理员 | 测试连接 |
| GET | `/admin/connections` | 成员 | 本租户连接及其他租户共享的连接；不含地址和凭据。`owned: false` 表示只能选用 |
| GET | `/admin/connections/:id` | 管理员 | 本租户连接的完整配置（Studio 服务凭据不返回） |
| POST / PUT / DELETE | `/admin/connections[/:id]` | 管理员 | `{kind, name, config, shared?, version}`。`shared` 仅平台管理员可设置；共享的连接只有平台管理员能修改或删除。修改 Studio 连接的 `baseUrl` 到其他服务器时必须重新填写 `serviceToken`（400） |
| POST | `/admin/external-auth/test` | 成员 | 测试身份验证：`{connectionId}`，或管理员测试未保存的 `{externalAuth}`；凭证放在 `X-DataBridge-Test-Credential` |

## 6. 人员目录

| 方法 | 路径 | 角色 | 说明 |
| --- | --- | --- | --- |
| GET | `/admin/directory` | 成员 | 本租户目录状态，含 `usingShared`、`sharedDirectory`、`shared`、`usedByOtherTenants` |
| PUT | `/admin/directory` | 管理员 | 保存同步配置（含 `version`）；`mapping.extras` 为扩展字段 `[{name, column, label?}]`（最多 20 个）。目录共享期间只有平台管理员可以保存（403）；移除接口正在使用的字段时返回 409 |
| PUT | `/admin/directory/sharing` | 平台管理员 | `{shared}`：把本租户的目录共享给所有租户 |
| PUT | `/admin/directory/source` | 管理员 | `{useShared}`：人员授权改用共享目录或切回自己的；目标目录缺少本租户接口正在使用的字段时返回 409 |
| POST | `/admin/directory/preview`、`/admin/directory/sync` | 管理员 | 预览 SQL 和映射、立即同步 |
| GET | `/admin/directory/history` | 成员 | 同步历史（游标分页，`limit` 默认 50，最大 200） |
| GET | `/admin/directory/history/:id/candidate` | 成员 | 待覆盖批次的差异（页码分页，`pageSize` 默认 50，最大 200） |
| POST | `/admin/directory/history/:id/force` | 管理员 | 强制覆盖；目录共享期间只有平台管理员可以执行（403） |
| GET | `/admin/directory/members?search=` | 成员 | 授权依据的目录中的人员（页码分页，`pageSize` 默认 50，最大 200） |
| GET | `/admin/directory/options` | 成员 | 部门、用工方式、岗位选项 |
| GET | `/admin/directory/parameters` | 成员 | `{directory, parameters}`：当前有效的人员目录（`source` 为 `OWN` / `SHARED`、`name`、`configured`、`snapshotVersion`、`syncedAt`、`count`）及实时查询 SQL 可引用的参数 `[{name, label, column}]`（如 `_staff_post_1`）；`column` 为映射的结果列，使用共享目录时为 `null` |
| POST | `/admin/access/preview` | 成员 | `{policy, staffNo}`，预览人员授权结果；`policy` 可只给 `{enabled: true, ruleSetId}`，结果另含 `ruleSet: {id, name, version}` |
| GET / POST | `/admin/access-rule-sets` | 成员 | 授权规则集列表（含规则、使用它的接口 `apis: [{id, name, mode, enabled}]` 和影响范围标识 `impact`）、新建 `{name, description, allow, deny}`（至少一条允许规则） |
| GET / PUT / DELETE | `/admin/access-rule-sets/:id` | 成员 | 修改提交 `{name, description, allow, deny, version, impact}`，`version` 和 `impact` 取自确认前读取的规则集（未被使用时 `impact` 为空串）：版本已变返回 409（`code` 40912），使用它的接口已变返回 409（`code` 40911），需重新确认。仍有接口使用时删除返回 409。被自助 SQL 接口使用的规则集只有租户管理员可以修改、恢复或删除 |
| GET | `/admin/access-rule-sets/history` | 成员 | 本租户有过历史版本的全部规则集（含已删除的 `deleted: true`）：最新名称、版本、留存版本数、最近一次变更 |
| GET | `/admin/access-rule-sets/:id/versions` | 成员 | 该规则集的全部历史快照（新的在前），已删除的规则集也可查。每项 `{ruleSetId, version, action, name, description, allow, deny, apis, restoredFrom, changedBy, changedAt}`，`action` 为 `CREATE` / `UPDATE` / `RESTORE` / `DELETE` / `BASELINE`（升级到 2.6.0 时留存的当时版本） |
| GET | `/admin/access-rule-sets/:id/versions/:version` | 成员 | 某个版本的快照；没有该版本的历史时 404，不以当前规则代替 |
| POST | `/admin/access-rule-sets/:id/restore` | 成员 | `{fromVersion, version, impact}`，把历史版本的允许和拒绝规则恢复为新的版本（名称和说明不变），409 规则同修改 |
| POST | `/admin/access-rule-sets/compatibility` | 成员 | `{allow, deny}`，返回其中当前人员目录已不存在的 `staffNos`、`departments`、`employmentUnified`、`employmentLocal`、`posts` 和 `directoryVersion` |

## 7. 接口、项目与数据

| 方法 | 路径 | 角色 | 说明 |
| --- | --- | --- | --- |
| GET | `/admin/api-docs` | 成员 | 本租户已启用接口的 OpenAPI 3.0 文档 |
| GET | `/admin/apis` | 成员 | 接口列表（不含连接配置） |
| GET / POST / PUT / DELETE | `/admin/apis[/:id]` | 成员 | 接口配置。`code` 留空时按 `path` 生成，重复时加序号。`auth` 为 `EXTERNAL` 时必须提供 `authConnectionId`，星辰模式必须提供 `xingchenConnectionId`；不再接受内嵌的身份服务或平台地址。`accessPolicy.ruleSetId` 指向本租户的授权规则集时，按规则集当前的规则授权，`allow`、`deny` 保存为空；人员授权关闭时不保存 `ruleSetId`。`mode: "SQL"`（自助 SQL）只有租户管理员可以新建、修改、删除，需要 `auth: "EXTERNAL"`、开启的 `accessPolicy` 和 `datasourceId`，可选 `searchPath`；`timeoutSeconds` 1～300（默认 60），`maxRows` 1～10000（默认 1000） |
| POST | `/admin/apis/:id/enable` / `disable` / `copy` / `sync` | 成员 | 启用、停用、复制（201）、立即同步；自助 SQL 接口需要租户管理员 |
| POST | `/admin/apis/test` | 成员 | `{api, params}`，测试编辑中的配置；身份凭证放在 `X-DataBridge-Test-Credential`。自助 SQL 接口（租户管理员）的 `params` 为 `{sql, maxRows?}`，返回 `columns`、`rows`、`truncated`、`queuedMs`；SQL 出错时 400 响应带 `error`。实时查询和自助 SQL 的测试结果另含 `rowsJson`：与接口实际返回一致的结果 JSON 文本（`rows` 中浏览器会丢失精度的数字以字符串表示，`rowsJson` 保留原始数字） |
| GET | `/admin/apis/:id/sync-history` | 成员 | 同步记录（游标分页，`limit` 默认 50，最大 200） |
| GET | `/admin/apis/:id/rows?search=` | 成员 | 数据行（页码分页，`pageSize` 默认 50，最大 200；另含 `allTotal`） |
| POST / PUT / DELETE | `/admin/apis/:id/rows[/:key]` | 成员 | 手工数据：新增 `{字段…}`；修改 `{version, data}`；删除 `?version=` |
| PATCH | `/admin/apis/:id/rows/:key/remark` | 成员 | `{version, remark}` |
| POST | `/admin/apis/:id/rows/:key/move` | 成员 | `{position}`，204；同步或另一次排序调整正在进行时 409 |
| DELETE | `/admin/apis/:id/sort` | 成员 | 恢复默认排序，204；冲突情况同上 |
| GET / POST | `/admin/projects` | 成员 | 项目列表（含 `apiCount`）、新建 `{name, description}` |
| PUT / DELETE | `/admin/projects/:id` | 成员 | `{name, description, version}` |
| PATCH | `/admin/projects/:id/apis` | 成员 | `{operation: "add" \| "remove", apiIds}`，每批最多 500 个 |

## 8. 调用密钥与日志

| 方法 | 路径 | 角色 | 说明 |
| --- | --- | --- | --- |
| GET | `/admin/keys` | 管理员 | `[{id, name, prefix, createdAt, lastUsedAt, version, apiIds}]` |
| POST | `/admin/keys` | 管理员 | `{name, apiIds}`；只有创建响应含明文 `key` |
| PUT / DELETE | `/admin/keys/:id` | 管理员 | `{name, apiIds, version}`；删除即吊销 |
| GET | `/admin/logs?apiId=&ok=&from=&to=&origin=` | 成员 | 调用日志（游标分页，`limit` 默认 100，最大 500）。`from`/`to` 为带时区的 ISO 8601 时间；`apiName` 为调用时的接口名称；按 `apiId` 筛选时只含该接口创建之后的调用。`origin` 为 `CALL`（正式调用）或 `TEST`（接口编辑页测试自助 SQL 的审计记录）；`testBy` 为测试的管理账号，正式调用为 `null` |
| GET / PUT | `/admin/log-settings` | 平台管理员 | 保留期限与清理、压缩状态。`sqlDays` 为自助 SQL 审计记录（正式调用和管理页面测试）的保留天数，0 为永久保留；缩短它（含取消永久保留）时须同时提交 `confirmSqlShorten: true`，否则 400 |
| GET | `/admin/log-settings/preview?sqlDays=` | 平台管理员 | 按已保存的期限（或指定的 `sqlDays`）统计下一次清理会删除的记录数，含 `sqlRequests` |
| GET | `/admin/logs/:id/authorization-rules` | 成员 | 这次调用权限检查所用规则集版本的快照（按调用记录中的规则集 ID 和版本号）；调用没有使用规则集，或该版本没有历史记录时 404 |
| GET | `/admin/logs/stats` | 成员 | 近 24 小时 `{from, to, total, failed}`，不含管理页面测试 |
| GET | `/admin/logs/:id/details`、`/admin/logs/:id/external-auth` | 成员 | 调用详情、身份验证详情。身份验证详情：平台管理员看到完整内容；租户管理员看到本租户自建身份服务的完整内容，其他租户共享的服务只有结果；成员只有结果、耗时和失败原因（`request`、`response` 为 `null`，`checks` 为空，`redacted` 为 `true`）。归属按调用时记录的 `ownerTenantId` 判断；`/admin/apis/test`、`/admin/external-auth/test` 返回给成员的 `externalAuthTrace` 相同。自助 SQL 接口的调用，非租户管理员看不到查询字符串、请求体、`sql.text` 和 `sql.message`（`sql.hidden` 为 `true`），失败响应的预览只保留 `code`、`message`、`request_id` 和 `error` 中的 `sqlstate`、`position`（包括 v2.1.0 记录的日志） |

平台管理员在默认空间中查看日志时，还会看到未匹配任何接口的调用。

## 9. 从 1.x 迁移的变化

- 保存接口时不再接受内嵌的 `externalAuth` 或带 `baseUrl` 的 `xingchen`，必须引用连接（`authConnectionId`、`xingchenConnectionId`）。
- `GET /admin/directory/history` 由数组改为 `{items, nextBefore}`，并支持 `limit`。
- `GET /admin/directory/members` 和 `…/candidate` 增加 `pageSize`，响应增加 `page`、`pageSize`。
- 所有游标和页码参数超出范围时返回 400，不再自动修正（例如 `limit=1000` 不再被改成 500）。
- 完整导出仅平台管理员可用；租户数据导出改用 `/admin/tenant-exports`。
