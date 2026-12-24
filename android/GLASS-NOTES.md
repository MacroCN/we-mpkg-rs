# 液态玻璃材质说明（分层方案）

实现入口：

- `app/src/main/java/com/wempkg/app/ui/Glass.kt`：`LiquidGlass`、`GlassNavBar`
- `app/src/main/java/com/wempkg/app/ui/GlassConfig.kt`：默认参数 / 预设 / v2 迁移
- `app/src/main/java/com/wempkg/app/ui/BrowseScreen.kt`：悬浮筛选面板

分层要点：

1. 底栏外壳：4dp 级低模糊 + 约 23dp 折射 + 40% 容器底色 + 17% 可读性压色 + 单层刃口。
2. 静止指示器：只画 10% 黑白表面，不录层、不常驻模糊/折射。
3. 运动指示器：按住/拖动时用 `rememberCombinedBackdrop(页面层, 底栏捕获层)` 双源采样，
   启用 lens(10dp/14dp, depth, 色散)。底栏捕获采用隐藏捕获方案：可见底栏永远直接画到屏幕，运动态另挂一个 `drawWithContent` 只把
   `drawContent()` 录进 `contentLayer`（不向屏幕画），再由 `layerBackdrop` 重放到
   `navBackdrop`。外层 `drawWithContent` 在录制完成后才 complete `firstRecording`，
   运动胶囊仅在 `navCaptureReady` 后才显示，确保采到的是完整录制的一帧而不是空层。
4. 运动胶囊的按压/拖动形变直接改布局宽高/位置，不用 `drawBackdrop` 的 `layerBlock`：
   Backdrop 2.0.2 的逆变换按左上角缩放，而 Compose `graphicsLayer` 默认按中心缩放，
   放大时会让折射取样整体偏移；改尺寸后页面层与底栏捕获层的采样坐标一致。
   可见底栏外壳抽成 `GlassNavShell` 独立 composable，并配合稳定的
   `onGloballyPositioned` Modifier，按压动画重组时跳过外壳重组，避免每帧重建
   `DrawBackdrop` 的 RenderEffect；隐藏捕获外壳使用同一份 `GlassNavShell`。
5. 阴影：Backdrop 路径改用库自带的 `Shadow` / `InnerShadow` 节点（不再用
   `Modifier.shadow` 包住带 RenderEffect 的层）；运动胶囊只保留内阴影（8dp、黑 15%）。
6. 悬浮面板：约 12dp 模糊 + 12dp 折射 + 单层 68%/28% 表面染色；无 Backdrop 时退回实底并保留刃口。

## Backdrop 2.0.2 lens padding 注意点

`lens()` 内部会先把已有 `padding` 扣掉 `refractionHeight`，再用扣减后的值同时作为
采样层扩展尺寸和 shader 的 `offset`：

```kotlin
if (padding > 0f) padding = (padding - refractionHeight).coerceAtLeast(0f)
...
setFloatUniform("offset", -padding, -padding)
```

所以必须在调用 `lens()` **之前**先把 padding 垫到 `目标值 + refractionHeight`：

```kotlin
val target = ceil(maxOf(padding, refract, if (blurPx > 0.5f) blurPx else 0f)).coerceAtLeast(1f)
padding = target + bandPx
lens(refractionHeight = bandPx, refractionAmount = refract, ...)
// lens 扣完后 padding == target，shader offset == -target，与扩展层对齐
```

不能在 `lens()` 之后再改 padding：那样 shader 仍按旧 offset（通常为 0）计算形状，
折射带会留在扩展层左上角、边缘取样越界，真机上表现为胶囊发黑与折射错位。

## 运动胶囊起手黑闪（beta.12）

`PillIdleSurface` 自身是带 10% alpha 的黑色（深色主题为 10% 白色）。
运动胶囊在 `surface` 中用 `idleSurface.copy(alpha = 1f - optical)` 淡出静止态表面时，
`Color.copy(alpha=...)` 是**替换** alpha 而不是乘以 alpha：按下起手 `optical≈0` 时
10% 黑被放大成 100% 黑，覆盖在胶囊表面，直到按压弹簧爬升到 1 的几帧里才从纯黑
渐变成透明，这就是真机“点击/按住胶囊黑色闪烁”的来源。改为：

```kotlin
val idleAlpha = idleSurface.alpha * (1f - optical).coerceIn(0f, 1f)
drawRect(idleSurface.copy(alpha = idleAlpha))
```

静止态表面淡出只叠加在其原始 10% alpha 上，起手不再出现纯黑帧。

## Miuix 主题实底（beta.13）

Miuix 档的 `LiquidGlass` 之前是 `.background(tint ?: SolidColor(Glass.card))`：
底栏传入 `SolidColor(Glass.NavFill)`（`navFillSolid` 仅 0xE0/0xF4 alpha），
筛选面板传入 `FloatBarTint`（直接取玻璃的 `palette.floatBarTint` 半透明渐变），
导致 Miuix 档仍透出下方卡片和标题，筛选文字叠在一起读不清。

修复：Miuix 档 `LiquidGlass` 固定画不透明 `Glass.card`（忽略玻璃档的半透明 tint），
`Glass.FloatBarTint` 在 solid 时也返回不透明 `card`。玻璃档路径不变。
