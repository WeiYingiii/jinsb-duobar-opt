DuoBar 2.1.4 优化版（中文设置界面）（仅 DuoBar 一个插件）
目标设备：iPhone 16 Pro Max / iOS 27.2.1，jinsb（Terminus RemoteCall 注入）

文件：
- repo.json                                  插件源（只有一个包）
- packages/com.34306.duobar-2.1.4.json       DuoBar 包本体
- tweak.js                                   同一份脚本的明文，方便查看/改

安装：
1. 把 repo.json 和 packages/ 整个目录托管到任意 HTTPS 静态地址（GitHub 仓库 raw 链接即可，
   注意 packages/ 相对路径要保持）。
2. jinsb -> Sources 添加 repo.json 的地址。
3. 安装/更新 DuoBar 2.1.4（id 与原版相同，设置保留；版本号更高，会盖过原源的 2.0-beta.1）。
4. Tweaks 里把 DuoBar 关掉再打开，让新脚本生效。若 jinsb 本身还没注入，按 Terminus 的
   说明先完整重启一次再跑 RemoteCall 注入。

优化点（外观/几何/配色与原版一致，只改调度和缓存）：
- 修复渲染缓存：原版用 WeakMap 以 JS 代理对象为键，而 jinsb 每次消息都新建代理包装，
  缓存永远不命中，每次更新都销毁重建全部 10 个图层+标签。改为把渲染键存在图层 name 上。
- layoutSubviews 节流到约 12Hz + 尾随结算更新：Duo 图标是状态栏子视图，动画变换/透明度
  本来就以 120Hz 跟随宿主，不需要逐帧重定位。
- 数据/尺寸/设置签名不变时跳过整棵视图树遍历（之后有强制结算遍历 + 原有 5 秒兜底刷新）。
- 遍历时不再对非图标节点做坐标转换、不重复取 subviews、信号色只取一次。
- frame/hidden/bringSubviewToFront 只在真正变化时调用（原版每次 layout 都置顶，
  可能反过来再触发 layout）。
- 颜色/CGColor/字体/NSProcessInfo 缓存复用。
- 图标位置按物理像素对齐（16 Pro Max 为 1/3pt），不再按 1pt 取整跳动。
- 启动清理旧图标只扫状态栏，不再扫 SpringBoard 全部 UIView。

验证：node 语法检查通过；模拟 jinsb 运行时计数，120 次 layout（1 秒 120Hz 突发）
原版 10800 次跨进程调用，优化版 295 次 + 结算 83 次，约少 28 倍；图标 frame/图层数一致。
未在真机验证，如有异常把 jinsb 日志发回排查；关掉插件即可恢复原状（whenGone 兜底不变）。
