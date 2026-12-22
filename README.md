# API Config Manager 修复版

基于 [Lorenzzz-Elio/api-config-manager](https://github.com/Lorenzzz-Elio/api-config-manager) v1.3.1 的修复版，SillyTavern 扩展，用于管理多套 API 配置并快速切换。

## 安装

酒馆扩展 → 安装扩展，填入：

```text
https://github.com/nekomuse97/api-config-manager-fixed
```

装之前先卸载/停用原版，避免两个同名扩展冲突。已有配置存在扩展设置里，卸载时不要清数据即可保留。

## 修复三点

1. **获取模型不污染当前配置**：原版拉模型前先把填的 key 写进酒馆 secrets 并激活，url 还是旧站，造成 key/url 错位报 Invalid token。修复版直连填的 url+key 拉 `/models`，不写 secrets。对方不支持跨域时报错提示保存并应用后在酒馆连接页拉。
2. **保存后立即应用**：表单加开关默认开，保存成功自动切换 url+key 并连接，不用再去列表点应用。
3. **切换提速**：查已有 secret 串行逐个请求改并行；等连接轮询 1 秒起步 500ms 改立即查 200ms；去掉启动自动查更新的网络请求和弹窗；分组折叠动画、编辑平滑滚动去掉；模型下拉一次拼 HTML。应用时复用已有 secretId 不重复写，避免密钥下拉攒一堆重复 ACM 条目变卡。

## 本地实机验证

本地酒馆 127.0.0.1:8000 + 本地 mock 模型接口：获取模型拉到模型且当前 url/key 未被污染；保存后立即应用 url 真切换；点自定义密钥框无卡顿。

原作者 Lorenzzz-Elio，许可证见 LICENSE。


## fixed.3 新增

- 面板头部「更新本插件」按钮：只更新本扩展（自动认目录名 + discover 判 global/local，走 /api/extensions/version + /api/extensions/update），不用 Update all 刷全插件库，更新完提示刷新页面。

## fixed.2 新增
- 收藏置顶收纳区，点一条应用；记录最近使用时间。
- 站点检测（单个/全部）：死链红标不删、活绿标、跨域未知，显示检测时间。
- 剪切板暂存：持久保存，自动识别 url/key（含 sk- 斜杠串），人工加码可手动选字填入。
- 分组下拉：已有分组名 + RPM 模板，也可打新名。
- 站点备注小字，列表直接显示。

## fixed.4 新增

- 一站多模型：配置可填多个首选模型（逗号/换行分隔），卡片展开模型1/模型2…按钮，点哪个用哪个模型应用，url+key 不变只换模型，不用为切模型存多份配置。
- 获取模型列表可搜索过滤，点 Pin 收藏到本配置，只 Pin 的显示在卡片上，未 Pin 的不占卡片。

## fixed.5 新增
- 一站多 key：每 key 备注来源（群友ID）、类型（周限/月限/一次性/日限/自有）、冷却小时；卡片点 key 应用（url 不变换 key），key 只显示尾4位。
- 冷却倒计时：撞墙点「撞墙冷却」，粘贴报错自动解析 Retry-After/小时/重置时间，解析不到手动填小时；到期高亮「冷却到期可蹬」。应用后自动检测 key，检测报错带冷却信息自动开始倒计时。
- 重分组：分组头「重分组」批量改名/合并，配置编辑下拉改分组，一键合并大小写重复分组（3RPM/3rpm）。
- 当前生效配置高亮标「当前生效」。
- 内置地址模板下拉（火山 Coding/Agent Plan、OpenCode Go/Zen、硅基国内/国际、DeepSeek、AMD），选模板自动填 url，v1/v3 区别在提示里写清。
- 保存时同地址已有配置会提示合并为该配置的新 key 或仍新建；模板含 NVIDIA NIM。

## fixed.6 新增
- 分组快照：重分组前一键快照原始分组，可存多份带时间，随时一键恢复；恢复只还原分组归属，不动配置内容/key；恢复/重分组/合并大小写前自动快照，可反悔。
- 自动归类建议：按地址识别，官方站按站名分组（火山 Coding/Agent、OpenCode Go/Zen、硅基、NVIDIA、AMD 等），公益按 RPM 保留并规范成 3RPM 写法；预览勾选确认后执行，执行前自动快照，认不出的不动。
- RPM 联动 PVP：配置可填 RPM 标签（也可从分组名/备注识别 3RPM），卡片显示建议重试间隔（60000/RPM 加 10% 余量）；应用配置时自动写入 PVP 可读位置——找到唯一 PVP/断流重发脚本设置键就直接写其重试延迟，同时暴露 `window.__ACM_PVP_RETRY_MS__` / `window.ACM_PVP` 和 localStorage 通用键 `acm-pvp-retry-ms` / `acm-pvp-retry`；找不到 PVP 键只写通用键，PVP 侧需读该键。

## fixed.7 新增
- 剪切板暂存四个按钮（识别 url / key、选中文字填URL、选中文字填Key、清空暂存）改横排换行布局，文字不再被窄抽屉压成竖排；窄屏自动两列。
