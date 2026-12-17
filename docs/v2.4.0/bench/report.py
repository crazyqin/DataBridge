# Summarises results.jsonl into the comparison tables: the median of the runs, with the range in brackets.
import json, statistics, sys
rows = [json.loads(line) for line in open(sys.argv[1]) if line.strip()]
versions = [('v231', 'v2.3.1'), ('c1b6', '1b6bb99'), ('v240', '优化后')]
def runs(prefix, scenario):
    return [r for r in rows if r.get('label', '').startswith(f'{prefix}-{scenario}-') and not r.get('error')]
def fmt(values, unit='', scale=1, digits=0):
    values = [v for v in values if v is not None]
    if not values: return '—'
    f = lambda v: f'{v / scale:.{digits}f}'
    m = statistics.median(values)
    return f'{f(m)}{unit}' + (f'（{f(min(values))}–{f(max(values))}）' if len(values) > 1 and min(values) != max(values) else '')
def table(title, scenario, key, extra=()):
    print(f'\n### {title}\n')
    print('| 指标 | ' + ' | '.join(name for _, name in versions) + ' |')
    print('| --- |' + ' --- |' * len(versions))
    metrics = [
        ('总耗时', lambda r: r[key]['ms'], ' s', 1000, 1),
        *extra,
        ('管理接口 P50', lambda r: r[key]['admin']['p50'], ' ms', 1, 0),
        ('管理接口 P95', lambda r: r[key]['admin']['p95'], ' ms', 1, 0),
        ('管理接口 P99', lambda r: r[key]['admin']['p99'], ' ms', 1, 0),
        ('实时查询（含身份验证）P50', lambda r: r[key]['realtime']['p50'], ' ms', 1, 0),
        ('实时查询（含身份验证）P95', lambda r: r[key]['realtime']['p95'], ' ms', 1, 0),
        ('实时查询（含身份验证）P99', lambda r: r[key]['realtime']['p99'], ' ms', 1, 0),
        ('请求失败数', lambda r: r[key]['admin']['failed'] + r[key]['realtime']['failed'], '', 1, 0),
        ('事件循环最大阻塞', lambda r: r[key]['eventLoopMaxMs'], ' ms', 1, 0),
        ('事件循环延迟 P99', lambda r: r[key]['eventLoopP99Ms'], ' ms', 1, 0),
        ('WAL 文件峰值', lambda r: r[key]['walPeak'], ' MB', 1048576, 1),
        ('进程内存峰值（RSS）', lambda r: r[key]['rssPeak'], ' MB', 1048576, 0),
    ]
    for name, get, unit, scale, digits in metrics:
        cells = []
        for prefix, _ in versions:
            values = []
            for r in runs(prefix, scenario):
                try: values.append(get(r))
                except (KeyError, TypeError): pass
            cells.append(fmt(values, unit, scale, digits))
        print(f'| {name} | ' + ' | '.join(cells) + ' |')
stats = lambda field: (lambda r: r['sync']['stats'][field])
table('空闲基线（15 秒，无后台任务）', 'idle', 'idle')
table('单个 20 万行快照同步（4 个筛选字段）', 'standard', 'sync', (
    ('其中 SQLite 写入数据行', stats('writeMs'), ' s', 1000, 1), ('其中筛选索引', stats('indexMs'), ' s', 1000, 1),
    ('其中 WAL 等待', stats('waitMs'), ' s', 1000, 1), ('其中 PostgreSQL 查询', stats('queryMs'), ' s', 1000, 1),
    ('其中数据预处理', stats('prepareMs'), ' s', 1000, 1), ('旧快照清理（同步后异步）', lambda r: r['syncCleanupMs'], ' s', 1000, 1)))
table('增加 1 个筛选字段（第 5 个，整数）至索引可用', 'standard', 'addFilter', (('旧索引/旧数据清理（异步）', lambda r: r['addFilterCleanupMs'], ' s', 1000, 1),))
table('从无到有建立 4 个筛选字段索引至可用', 'standard', 'fourFilters', (('旧索引/旧数据清理（异步）', lambda r: r['fourFiltersCleanupMs'], ' s', 1000, 1),))
table('宽行快照同步（10 万行 × 约 1.5 KB）', 'wide', 'wide', (('旧快照清理（同步后异步）', lambda r: r['wideCleanupMs'], ' s', 1000, 1),))
table('两个快照并发同步（20 万行 + 10 万宽行）', 'concurrent', 'concurrent', (('旧快照清理（同步后异步）', lambda r: r['concurrentCleanupMs'], ' s', 1000, 1),))
print('\n### 最终数据库大小与一致性\n')
print('| 场景 | ' + ' | '.join(name for _, name in versions) + ' |')
print('| --- |' + ' --- |' * len(versions))
for scenario, label in [('standard', '标准场景结束后数据库文件'), ('wide', '宽行场景结束后数据库文件'), ('concurrent', '并发场景结束后数据库文件')]:
    print(f'| {label} | ' + ' | '.join(fmt([r['dbBytes'] for r in runs(p, scenario)], ' MB', 1048576, 0) for p, _ in versions) + ' |')
for scenario, key, label in [('standard', 'consistency', '同步后数据/索引（行数、索引条数、哈希）'), ('standard', 'indexConsistency', '重建索引后数据/索引'), ('wide', 'consistency', '宽行同步后')]:
    cells = []
    for p, _ in versions:
        values = {f"{r[key]['rows']} 行 / {r[key]['keys']} 条 / {r[key]['rowsHash'][:8]}·{r[key]['keysHash'][:8]}" for r in runs(p, scenario)}
        cells.append('；'.join(sorted(values)) or '—')
    print(f'| {label} | ' + ' | '.join(cells) + ' |')
busy = [r for r in rows if r.get('label', '').startswith('v240-busy-')]
if busy:
    print('\n### 优化后：同步期间同时在线备份、历史日志压缩、日志清理和 20 秒长读事务\n')
    for r in busy:
        b = r['busy']
        print(f"- 同步 {b['ms']/1000:.1f} s（WAL 等待 {b['syncStats']['waitMs']/1000:.1f} s）；管理接口 P95 {b['admin']['p95']} ms、最慢 {b['admin']['max']} ms；实时查询 P95 {b['realtime']['p95']} ms；事件循环最大阻塞 {b['eventLoopMaxMs']} ms；WAL 峰值 {b['walPeak']/1048576:.0f} MB；备份 {b['backup']['status']}（{b['backup']['check_result']}）；历史详情压缩 {b['compression']['bytes_before']/1048576:.0f} MB → {b['compression']['bytes_after']/1048576:.0f} MB；数据 {b['consistency']['rows']} 行 / 索引 {b['consistency']['keys']} 条 {b['consistency']['rowsHash'][:8]}·{b['consistency']['keysHash'][:8]}")
