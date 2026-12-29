## 待办

- [ ] 循环语句 abs 优化
- [ ] 包级静态调用点发现的缓存/增量优化：默认扫描当前绕过 check/test/health/contract 缓存以保正确性，后续可把包内 usage-site 指纹纳入缓存键
- [ ] 明确包外导出边界：区分模块本地 `local`、模块 `export` 与包公共入口（`package.json#nudo.contracts` / `exports.nudo`）；需决定包公共导出是否禁止依赖内部调用点归集、必须由侧车或显式契约定义，并在分析层落地

## 进行中

## 已完成

**Complete**
