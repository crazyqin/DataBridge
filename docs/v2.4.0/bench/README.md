# 2.4.0 性能对比脚本

用于 `docs/v2.4.0/report.md` 的测试。需要一份生产数据库备份（不在仓库中）和本机 PostgreSQL。

1. 在 PostgreSQL 中建立同步源表 `bench_rows`（20 万行）和 `bench_wide`（10 万行宽行），见 `report.md` 第 2 节的字段说明。
2. 准备基准库：把备份复制为 `base20.db`，与其 `secret.key` 放在本目录，执行 `node prepare.ts base20.db secret.key`（数据源指向本机 PostgreSQL、身份服务指向本机模拟服务、冻结定时任务、设置管理员密码），再分别用 v2.3.1 和 2.4.0 的 `openDb` 升级出 `base21.db`、`base26.db`，并执行 `node sources.ts secret.key base21.db base26.db`。
3. 单次运行：`node run.mjs <标签> <DataBridge 目录> <基准库> <场景>`，场景为 `idle`、`standard`、`wide`、`concurrent`、`busy`（仅 2.4.0）、`sync`。每次运行复制一份基准库，结束后删除，结果以一行 JSON 输出；`BENCH_STALL=1` 时额外记录慢语句和事件循环卡顿。
4. 汇总：`python3 report.py results.jsonl`。

`identity.mjs` 是模拟的身份服务；`preload.mjs` 由 `--import` 加载到被测服务进程中，三个版本用同一方式采集事件循环延迟和内存。
