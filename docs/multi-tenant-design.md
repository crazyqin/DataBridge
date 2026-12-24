# 多租户改造方案（草案）

基于 v1.10.0（SQLite schema version 13）。目标：多个团队共用一套 DataBridge，各自管理自己的接口、数据源、连接、密钥和人员目录，互相看不到；现有部署挂载原 `/data` 卷升级后行为不变。

## 1. 结论先行

| 决策 | 选择 | 理由 |
| --- | --- | --- |
| 隔离方式 | 同一个 SQLite，业务表加 `tenant_id` | 不改部署形态（仍是一个进程一个卷）；`api_row` 等大表不用动；平台管理员可跨租户看日志 |
| 现有数据 | 全部归入 `id = 1` 的「默认空间」 | 原有 ID、接口路径、Key 全部不变 |
| 开放接口路由 | 仍是全局 `/open/**`，新租户的路径必须以 `/open/{租户编码}/` 开头 | 调用方零改动；`findOpen` 仍是一次索引查询；`UNIQUE(path, method)` 不用改，`api` 表不用重建 |
| 管理端定位租户 | 请求头 `X-DataBridge-Tenant: {编码}`，缺省为默认空间 | 只用于 `/admin/**`，由前端自动添加；开放接口调用方不需要带。前端只改 `web/src/api.ts` 一处；多标签页可同时开不同租户；旧脚本不带头照常工作 |
| ID | 继续全局自增，不按租户重新编号 | 现有 URL、`apiIds`、日志关联都不变；跨租户访问统一返回 404 |
| 用户 | 账号全局唯一，通过成员关系加入租户 | 一个人可以在多个租户；现有「用户」页只需拆分 |
| 现有用户 | 全部升级为平台管理员 + 默认空间管理员 | 与现在「所有用户权限相同」一致，升级后不会有人突然失去权限 |

## 2. 角色

| 角色 | 范围 | 能做什么 |
| --- | --- | --- |
| 平台管理员 | 全局 | 新建/停用租户，管理所有账号，进入任何租户，完整导出，查看全部日志和操作记录 |
| 租户管理员 | 单个租户 | 租户内全部配置：数据源、连接、人员目录、调用密钥、接口、成员 |
| 租户成员 | 单个租户 | 接口、项目、数据维护、调用日志；数据源和连接只能选择不能查看或修改（调用日志和测试中的身份验证详情也只显示结果和耗时）；不能管理密钥和成员 |

角色每次请求都从数据库读（主键查询，开销可以忽略），撤销后立即生效，和现在删除用户时的处理方式一致。

## 3. 表结构变更

### 3.1 新增

```sql
CREATE TABLE tenant (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,              -- 路由前缀，创建后不可改，^[a-z][a-z0-9-]{1,31}$
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  status TEXT NOT NULL DEFAULT 'ACTIVE',  -- ACTIVE / DISABLED
  max_concurrent_queries INTEGER,         -- NULL 表示只受全局 MAX_CONCURRENT_QUERIES 限制
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
INSERT INTO tenant (id, code, name, created_at, updated_at) VALUES (1, 'default', '默认空间', now, now);

CREATE TABLE tenant_member (
  tenant_id INTEGER NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  username TEXT NOT NULL REFERENCES admin(username) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('ADMIN', 'MEMBER')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, username)
);
CREATE INDEX tenant_member_user ON tenant_member(username);

ALTER TABLE admin ADD COLUMN platform_admin INTEGER NOT NULL DEFAULT 0;
UPDATE admin SET platform_admin = 1;
INSERT INTO tenant_member SELECT 1, username, 'ADMIN', created_at FROM admin;
```

### 3.2 只加列（`ALTER TABLE ... ADD COLUMN`，不重写数据）

SQLite 加带常量默认值的列不会改写已有行，旧行直接读到默认值，所以大表也是瞬间完成。

| 表 | 新列 | 说明 |
| --- | --- | --- |
| `api` | `tenant_id INTEGER NOT NULL DEFAULT 1` | `UNIQUE(path, method)`、`code UNIQUE` 保持全局（见第 4 节） |
| `api_key` | `tenant_id INTEGER NOT NULL DEFAULT 1` | `hash UNIQUE` 保持全局，Key 本身就能定位租户 |
| `directory_sync` | `tenant_id INTEGER NOT NULL DEFAULT 1` | |
| `request_log` | `tenant_id INTEGER DEFAULT 1` | 可为空：未匹配到接口的 404 调用写 NULL，只有平台管理员能看到 |
| `audit_log` | `tenant_id INTEGER DEFAULT 1` | 可为空：登录、账号、租户管理等平台级操作写 NULL |

加索引：`api(tenant_id)`、`api_key(tenant_id)`、`request_log(tenant_id, at)`、`audit_log(tenant_id, id)`、`directory_sync(tenant_id, id)`。

**不需要改的表**：`api_row`、`api_row_filter`、`sync_log`、`api_project`、`api_key_access`、`request_auth_log`、`request_detail_log`。它们都挂在 `api` 或 `api_key` 下，经父表就能确定租户。其中最大的 `api_row` 完全不动。

### 3.3 需要重建的小表

这几张表有列级 `UNIQUE` 或 `CHECK`，SQLite 不能直接删除这类约束，只能按「新建 → 复制 → 删除 → 改名」重建。它们都是配置表，行数很少（`staff_member` 最多十万级），重建很快。

| 表 | 现在 | 改为 |
| --- | --- | --- |
| `datasource` | `name UNIQUE` | `tenant_id` + `UNIQUE(tenant_id, name)` |
| `connection` | `name UNIQUE` | `tenant_id` + `UNIQUE(tenant_id, name)` |
| `project` | `name UNIQUE NOCASE` | `tenant_id` + `UNIQUE(tenant_id, name COLLATE NOCASE)` |
| `staff_directory` | `id = 1` 单例 | 主键改为 `tenant_id` |
| `staff_member` | `PRIMARY KEY (staff_no)` | `PRIMARY KEY (tenant_id, staff_no)` |

**迁移框架要先做一处改动**：`server/db.ts` 现在在开启外键的事务里执行每条迁移。按 SQLite 官方推荐的重建流程，被引用的父表（`datasource`、`connection`、`project`）重建时要关闭外键。建议让 `MIGRATIONS` 的元素可以是 `{ sql, foreignKeysOff: true }`：在 `BEGIN` 之前执行 `PRAGMA foreign_keys = OFF`（这条 PRAGMA 在事务内无效），提交前执行 `PRAGMA foreign_key_check`，有结果就回滚，最后重新开启外键。

### 3.4 防止跨租户引用

即使应用层有遗漏，数据库也不能出现「A 租户的接口引用 B 租户的数据源」。用触发器保证（SQLite 不能用 `ALTER TABLE` 加组合外键，重建 `api` 又会牵动 `api_row` 的外键和已有触发器，代价不值得）：

```sql
CREATE TRIGGER api_tenant_refs BEFORE INSERT ON api ... -- 同理 BEFORE UPDATE OF tenant_id, datasource_id, auth_connection_id, xingchen_connection_id
WHEN (NEW.datasource_id IS NOT NULL AND (SELECT tenant_id FROM datasource WHERE id = NEW.datasource_id) IS NOT NEW.tenant_id)
  OR (NEW.auth_connection_id IS NOT NULL AND (SELECT tenant_id FROM connection WHERE id = NEW.auth_connection_id) IS NOT NEW.tenant_id)
  OR (NEW.xingchen_connection_id IS NOT NULL AND (SELECT tenant_id FROM connection WHERE id = NEW.xingchen_connection_id) IS NOT NEW.tenant_id)
BEGIN SELECT RAISE(ABORT, 'cross-tenant reference'); END;
```

同样处理 `api_project`（接口和项目同租户）和 `api_key_access`（Key 和接口同租户）。人员目录的数据源引用和 DataSkill 引用的 UAP 连接存在加密 JSON 中，触发器看不到，只能在保存时由应用层校验。

`api.tenant_id` 和 `api_key.tenant_id` 不能用 `ADD COLUMN ... REFERENCES`：开启外键时 SQLite 要求这种列的默认值为 NULL。由于租户只停用、删除时走专门流程（第 7 节），不加外键也可以接受；也可以再加一个 `BEFORE INSERT` 触发器检查租户存在。

## 4. 开放接口路由

- 默认空间：路径规则不变（任意 `/open/...`），但第一段不能是其他租户的编码。
- 其他租户：路径必须是 `/open/{租户编码}/...`。
- 新建租户时，如果默认空间已有 `/open/{编码}` 或 `/open/{编码}/...` 的路径，拒绝这个编码。
- 保留编码：`dataskill`、`admin`、`auth`、`default` 等。
- 租户编码创建后不可修改，否则调用地址会变。
- `api.code` 继续全局唯一。新租户自动生成的编码带路径前缀，基本不会冲突；万一冲突，自动加序号。自己填写的编码冲突时，提示「接口编码已存在」。

开放接口调用**不需要任何租户请求头**：路径全局唯一，按路径就能找到接口，接口所属的租户也随之确定。

这样 `UNIQUE(path, method)` 仍然成立，`apis.findOpen()` 的查询不变，返回的 `api.tenantId` 决定后续读哪个租户的连接、目录和 Key。租户被停用时，`findOpen` 加 `AND tenant_id IN (SELECT id FROM tenant WHERE status = 'ACTIVE')`，返回现有的「接口不存在或未启用」。

调用 API Key 接口时，`authorizeKey` 的逻辑不变：授权表 `api_key_access` 已受触发器约束，同租户才可能有授权记录。

**DataSkill**：`/open/dataskill/*` 和「只能启用一个 Studio 连接」这两个前提保持平台级。第一阶段只允许默认空间创建 DATASKILL 连接；如果以后每个租户都要接 Studio，再加 `/open/{编码}/dataskill/*`。

## 5. 管理端

### 5.1 中间件

在现有 `/admin/*` 中间件之后增加租户解析：

```ts
type Scope = { tenantId: number; role: 'ADMIN' | 'MEMBER'; platformAdmin: boolean }
// X-DataBridge-Tenant 缺省为 'default'；租户不存在、已停用或不是成员（平台管理员除外）一律 404
c.set('scope', scope)
```

路由分三类：

| 类别 | 路由 | 要求 |
| --- | --- | --- |
| 平台级 | `/admin/tenants/**`、`/admin/users/**`、`/admin/exports/**` | 平台管理员 |
| 租户管理 | `datasources`、`connections`、`directory`、`access/preview`、`keys`、`members` | 租户管理员 |
| 租户日常 | `apis`、`projects`、`rows`、`logs`、`audit`（只看本租户） | 租户成员 |

`audited()` 写操作记录时带上 `scope.tenantId`。

### 5.2 服务层

所有租户表的方法都显式接收 `tenantId`。这是改动量最大、最容易遗漏的地方：

```ts
apis.get(tenantId, id)          // SELECT * FROM api WHERE id = ? AND tenant_id = ?，查不到就 404
sources.list(tenantId)
connections.save(tenantId, id, input)
auth.listKeys(tenantId) / createKey(tenantId, input)
logs.list(tenantId | null, query) // null 表示平台视角
```

要点：

- 不用默认参数，也不提供「不带 tenantId」的重载。这样漏改的调用点会直接编译失败。
- 跨租户的 ID 一律返回 404，不返回 403，避免探测其他租户的资源。
- 复制接口、批量加入项目、Key 授权的 `apiIds`：每个 ID 都按本租户校验（`keySettings` 现在逐个查 `api`，只需加 `AND tenant_id = ?`）。
- `Connections.migrateLegacy()`、启动时的 `prepareRows()`、`startSchedules()` 按全局 ID 遍历，保持不变。

### 5.3 人员目录

`Directory` 现在是单例，状态包括 `job`、`running` 和 `id = 1` 那一行。改为 `Map<tenantId, DirectoryState>`：每个租户有自己的 Cron、同步锁和候选批次。`authorize(policy, identity, ...)` 增加 `tenantId` 参数，接口使用自己租户的目录。

### 5.4 并发配额

现在全局只有一个 `activeQueries` 计数，一个租户的大量实时查询就能把其他租户挤成 503。改为在全局上限之外再加一个按租户的计数：`activeByTenant.get(id) < (tenant.max_concurrent_queries ?? 全局上限)`。实现时只对实时查询（直接访问租户数据库的调用）加了按租户的上限；外部验证、星辰转发和 Studio 转发仍只受全局上限约束。

### 5.5 实现补充

- 成员保存接口时，如果提交内嵌的身份验证或星辰平台配置，系统会自动新建或合并共享连接，这相当于修改连接，因此只允许租户管理员这样做。成员只能选择已有连接。
- 成员测试身份验证时只能测试已保存的连接；未保存的配置可能让服务器去请求任意地址。
- 路径命名空间只在保存接口时检查（`Apis.save`），编辑页「测试」使用的草稿路径不受影响。

## 6. 前端

- `web/src/api.ts` 的 `request()` 统一加 `X-DataBridge-Tenant` 请求头。当前租户放在 URL（如 `?t=sales`）并记在 `localStorage`，这样链接可以分享，刷新也不会丢。
- 侧边栏顶部加租户切换器；只属于一个租户的用户不显示。
- 「用户」页拆成两页：平台管理员的「租户与账号」，以及租户管理员的「成员」（从已有账号中添加，设置角色）。
- 接口表单的路径输入框，对非默认租户锁定前缀 `/open/{编码}/`。
- 按角色隐藏菜单。这只是体验优化，权限以后端为准。

## 7. 租户生命周期

- **新建**（平台管理员）：填写编码、名称，指定首个租户管理员。
- **停用**：开放接口返回 404，定时同步和目录同步暂停，管理端只读；可以恢复。
- **删除**：要求先停用。后台分批删除 `api_row` 和 `api_row_filter`（复用 row-store 现有的分批清理，避免长事务卡住服务），然后删除其余配置。日志和操作记录按保留期自然过期。
- **完整导出**：仍然导出整个库，只给平台管理员。按租户导出放到第三阶段。

## 8. 升级与回退

- 升级：挂载原 `/data` 卷启动，迁移在事务中执行，失败会回滚。升级后只有「默认空间」，所有用户都是平台管理员，调用方、页面和管理 API 不带新请求头时行为与 v1.10.0 一致。
- 回退：`openDb` 遇到更新的 schema 会拒绝启动（`newer than this build supports`），所以**升级前必须备份数据卷**。README 的升级说明需要强调这一点。
- 加密：继续使用同一个 `APP_SECRET_KEY`。按租户的数据密钥（信封加密，删除租户时同时销毁密钥）可以作为以后的选项，第一阶段不做。

## 9. 分阶段实施

| 阶段 | 内容 | 对现有用户的影响 |
| --- | --- | --- |
| 0 | 迁移框架支持关闭外键的迁移；准备从 v1.10.0 库升级的测试样本 | 无 |
| 1 | 表结构迁移；`Scope` 中间件；服务层加 `tenantId`；路径命名空间；跨租户触发器；租户和成员管理 API；跨租户隔离测试 | 无（只有默认空间） |
| 2 | 前端租户切换和成员页；按租户的人员目录；并发配额；租户停用和删除 | 平台管理员可以开始建租户 |
| 3（可选） | 按租户导出；按租户接入 DataSkill；按租户的数据密钥 | — |

## 10. 测试

- **升级测试**：用 v1.10.0 的代码生成一个 version 13 的库（含快照行、手工行、Key 授权、项目、目录、日志），用新版本打开。断言：所有数据归入租户 1，路径、ID、Key 全部可用，`PRAGMA foreign_key_check` 为空。
- **隔离测试**（`test/tenants.test.ts`）：建两个租户，用 A 的会话和请求头，拿 B 的每一种资源 ID 访问所有 `/admin` 路由，断言都是 404；Key 授权、项目归类、接口引用其他租户的数据源或连接，都要被拒绝，包括直接写 SQL 绕过应用层时由触发器拒绝。
- **路由测试**：路径前缀规则、保留编码，以及与默认空间已有路径冲突的编码被拒绝。
- **角色测试**：成员调用管理类路由返回 403；撤销成员后，同一个会话的下一次请求立即失效。
- 现有测试全部保持通过（不带请求头即默认空间）。集成测试仍需要 `TEST_PG_URL`。

## 11. 需要确认的问题（已确认：默认空间不加前缀，其余按推荐方案实现）

1. 路由用「路径前缀命名空间」可以吗？另一种做法是完全不限制路径、全局先到先得，实现更省事，但租户之间会抢路径，也能借此探测其他租户有哪些路径。
2. 租户内两种角色（管理员 / 成员）够用吗？是否需要只读角色？
3. 现有用户全部升级为平台管理员，可以吗？另一种做法是只保留 `ADMIN_USERNAME` 为平台管理员，其他人只是默认空间管理员。
4. （已实现：平台管理员可以把身份服务和星辰平台共享给所有租户，共享后只有平台管理员能修改；数据源不共享）数据源和连接需要跨租户共享吗（例如一个公共的 UAP 身份服务）？方案里不共享，每个租户各建一份。如果确实需要，可以加「平台级连接」，但引用校验和加密边界都会更复杂。
