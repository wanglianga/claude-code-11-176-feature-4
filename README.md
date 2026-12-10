# 泵站管网图册（Pump Station Atlas）

面向泵站班组巡检交班场景的浏览器图册，包含**两个视图**（顶栏可切换）：

1. **双窗图册**（基线交付）：**总览窗**沿管线连续缩放/平移查隔离范围，**局部窗**固定到某个阀位读阀号；两窗独立，跨图固定语义与瓦片就绪闸门完整保留。
2. **实时标记视图**（本次新增）：在同一张图册底图上叠加 1528 个稳定设备标记，可重复播放 **5 批 × 4000 = 20000 条**合成更新（位置 / 撤销 / 等级变化）；演练时 1024×768 Chromium 中沿 **A/B 两条路径同时连续平移**，并对“紧急变化 300ms 内可见、帧间隔 p95 ≤ 55ms、进入密集区 1s 内点中有效标记、总数与撤销回查”做端到端度量。

纯前端（React 18 + TypeScript + Vite + Canvas 2D），无后端、无登录、无测试账号，打开即用。

## 技术栈

- React 18 + TypeScript + Vite 5（`tsc -b && vite build` 发布构建）
- 自研多尺度瓦片（图像金字塔）渲染：Canvas 2D + LRU 缓存 + 高/低优先级调度
- 实时流：框架无关的 `src/realtime/` 引擎（确定性剧本 + 版本仲裁存储 + rAF 分帧应用 + 区域水位）
- Python 3 + Pillow 生成可复现合成图纸（固定随机种子）
- Playwright（Chromium）演练：`tests/run-drill.mjs`（双窗）与 `tests/run-realtime-drill.mjs`（实时标记）

## 目录结构

```
.
├── src/
│   ├── App.tsx                  双窗状态机、视图切换、window.__atlas 演练 API
│   ├── tile/store.ts            瓦片 LRU、优先级队列、连接限流
│   ├── tile/TileView.tsx        多尺度瓦片画布（祖先瓦片兜底、rAF 调度）
│   ├── metrics.ts                帧间隔 p95、分阶段资源、longtask
│   ├── geo.ts / types.ts        相机几何与类型
│   └── realtime/
│       ├── scenario.ts           确定性剧本：7 个剧本样本 + 1528 标记 + 20000 事件
│       ├── engine.ts            版本仲裁、分帧队列、区域水位、计时、双路径驱动、命中
│       └── RealtimeView.tsx     双路径窗、Canvas 标记层、详情卡、统计/流水/撤销回查
├── scripts/generate_drawings.py  可复现图样/瓦片生成器
├── public/tiles/                生成产物：3 张图 × 2 图层 × 8 级瓦片 + manifest.json
├── tests/run-drill.mjs          双窗演练（8Mbps/80ms、1024×768，阈值 50ms/1500ms）
├── tests/run-realtime-drill.mjs 实时标记演练（本题全部量化口径，产出 JSON + 截图）
├── Dockerfile / docker-compose.yml / docker/nginx.conf
```

## 实时标记剧本（与题目样本一一对应）

剧本由固定种子（17604）的 `buildScenario()` 确定性生成，每次加载得到字节级同构的 20000 事件；
界面【↻ 重新播放】与演练 API `window.__atlas.realtime.reset()/ingestBatch(n)` 都可重复播放，重播后总数、
撤销数、乱序仲裁结果完全一致（演练末尾以 UI 4× 重播复核）。

- **五批结构**：每批严格 4000 条，事件类型为 `position`（11035）/ `level`（8754）/ `revoke`（210）。
  批次 3 的前四条强制样本顺序固定：① `LM-URG-D1` 等级跃迁 L0→L3（全局 seq 8000，紧急）；
  ② 详情早已打开的 `LM-REV-A` 被撤销（seq 8001）；③ 密集区 `LM-REV-D1` 撤销（seq 8002）；
  ④ 乱序迟到的旧版 `LM-VER-01 v3`（seq 8003）。
- **同一标记乱序到达的版次**：`LM-VER-01` 的到达顺序为 v2（批1，位置 3240,3080）→ v4（批2，等级 L2）
  → v3（批3，迟到的 L0 旧版）。存储按 `version` 严格仲裁，旧版计入 `staleSkipped` 并丢弃，
  最终状态固定为 **v4 / L2 / (3240,3080)**；详情卡显示当前版次与“已丢弃乱序旧版 ×1”。
- **两处同名设备**：`LM-DUP-R1`（A-北区巡检走廊，(3700,3300)）与 `LM-DUP-D1`（A-东区密集管廊，
  (12700,4050)）同名“3# 同名排水阀”，但稳定 `markerId`、区域、坐标不同；详情卡只按 `markerId` 绑定，
  切换选中绝不按名字串号（演练逐项断言）。
- **详情打开后才被撤销**：演练先真实点击打开 `LM-REV-A` 详情（截图 `rt-02`，状态“当前有效”），
  批次 3 撤销到达后详情卡实时变为“已撤销（第 3 批 · seq 8001）”，并记录“打开→撤销”浏览器侧耗时；
  撤销标记在**原坐标**绘制灰色 ✕（坐标不变），撤销流水行点击可定位回查（截图 `rt-06`）。
- **区域水位与“不能据此下结论”**：每个区域维护 `已接收 / 已应用` 计数与水位。批次 3 同时冲击
  刚离开的 `r1-corridor`（路径 A）与刚进入的未浏览密集区 `d1-dense`（960 个网格设备）；
  追平期间该区域在对应窗上显示琥珀色虚线框 + 警示条“正在接收第 N 批更新…追上当前状态前**不能据此下结论**”，
  底部区域标签同步 `… applied/ingested` 闪烁，追平后变为绿色 `✓ 已追平 Nms`。
- **双路径**：路径 A（左窗）从 R1 中心 (3200,3150) 沿关键帧穿行，约 3.5s 后中心离开 R1；
  路径 B（右窗）从 D1 外 (10400,2700) 接近，约 4.3s 中心进入 D1，批次 3 恰在交叉时刻注入，
  紧急标记 `LM-URG-D1` 就放在 B 路径进入点附近，保证“眼前变化”在当前画面内。

## 性能与正确性设计

- **标记渲染走独立 Canvas 2D 覆盖层**：1528 个标记每帧只做投影 + 视口裁剪 + 简单图元；
  文字标签仅给剧本样本/选中/L3 紧急标记绘制，避免 1500 个 `fillText`。
- **事件分帧应用**：每 rAF 最多应用 360 条，4000 条/批约 12 帧排空；批次注入只做入队与时间戳，
  不阻塞首帧；每个 chunk 结束才通知 React/画布一次（一帧最多一次重绘）。
- **紧急可见性像素确认**：覆盖层在绘制出 `LM-URG-D1` 脉冲红标后，同一帧对其周围 Canvas 像素取色
  （R>170,G<120,B<120 且红像素足够），确认“到达时间戳 → 像素上屏”的浏览器处理时间。
- **帧间隔口径**：覆盖层每次实际绘制向 `GestureMeter` 打时间戳，双路径驱动窗口开始即清空、结束即出报告；
  演练对两路径全部相邻间隔合并取 p95（与旧演练同口径），阈值 **≤ 55ms**。
- **点选命中**：画布无 DOM 标记，由控制器按当前相机/窗尺寸投影并做 26px 半径命中；
  演练在连续平移中以“取最新投影 → 真实鼠标点击 → 未中重试”保证点中，1s 预算用页面内
  `denseEnteredAt → select()` 时间戳（同一 `performance.now()` 时钟）权威计算。
- **内存**：事件仅保留剧本本体（单例）+ 每标记最近 12 条历史 + 流水最近 60 条；
  瓦片 LRU 上限 90 张；演练浏览器加 `--js-flags=--max-old-space-size=320`。

## 本地启动

### 方式一：Node 直接运行（推荐开发/验证）

```bash
npm ci                      # 安装依赖（registry 已配 npmmirror；Playwright 浏览器已缓存）
# 瓦片产物已随仓库提供（public/tiles，6165 个文件）；如需重新生成：
python3 scripts/generate_drawings.py   # 需 Pillow：/opt/python-3.12/bin/python3 -m pip install pillow -i https://pypi.tuna.tsinghua.edu.cn/simple

npm run dev                 # 开发服务器 http://localhost:5173
# 或发布版：
npm run build && npm run preview        # http://localhost:8080
```

> 本容器挂载文件系统 inotify 不可靠，dev 模式不依赖 HMR；修改 `src` 后重启 `npm run dev` 即可。
> 演练默认访问 `http://127.0.0.1:8080`，可用 `ATLAS_URL=http://127.0.0.1:5173` 指向 dev。

### 方式二：Docker Compose 一键启动

```bash
docker compose up --build
# 打开 http://localhost:8080
```

镜像内安装 Node 依赖、安装 `python3-pil fonts-dejavu-core fonts-wqy-zenhei`、重新生成可复现瓦片、
执行 `npm run build`，由 nginx 托管 `dist/`（含 SPA 回退与瓦片长缓存），并带 `/tiles/manifest.json` 健康检查。
（当前验证容器内未安装 docker CLI，Docker 配置按交付要求提供，未在本容器内实际构建。）

## 测试账号

本系统是**纯前端图册，没有账号/鉴权体系，打开即用**，无需测试账号。
所有播放状态、选中详情、确认记录均在页面会话内，刷新即回到初始态；`reset()`/【重新播放】可随时复现同一剧本。

## 验证方式（两道演练，均为 1024×768 Chromium）

```bash
npm run build && npm run preview &     # 发布版 :8080
npx playwright install chromium        # 仅首次（环境已缓存 chromium-1255/1148）

npm run drill            # 双窗图册演练（旧口径，8Mbps/80ms/禁缓存）
npm run drill:realtime   # 实时标记演练（本题口径，约 1 分钟，产出 test-results/realtime-drill-report.json 与 rt-*.png）
```

实时演练流程与断言（脚本 `tests/run-realtime-drill.mjs`，共 25 项断言）：

1. 装载并切换到【实时标记】，等两窗瓦片排空；注入区域警示条 DOM 目击记录；`reset()` 干净起点。
2. 先真实点击打开 `LM-REV-A` 详情，断言撤销前为“当前有效”（截图 `rt-02`）。
3. 同时启动 A/B 两条 9s 路径；依次注入批次 1、2 并等应用到 4000/8000。
4. `waitForCrossing` 等“B 进入 D1 且 A 离开 R1”交叉时刻，立即注入批次 3；
   页面内像素确认 `LM-URG-D1` 可见耗时（阈值 **300ms**）。
5. 立刻在 B 窗 D1 当前视口取最新有效标记坐标并真实鼠标点击（未中自动换坐标重试），
   用页面内时间戳核对“首次进入 D1 → 选中”≤ **1000ms**。
6. 重新打开 `LM-REV-A` 详情，核对撤销后仍绑定原 id、状态已撤销、坐标仍为 (3050,3450)、
   撤销来自第 3 批 seq 8001，并读取“打开→撤销”耗时；核对 D1 警示条确实出现。
7. 注入批次 4、5 至 20000 全部处理完；等待双路径结束，读取 pooled p95（阈值 **55ms**，每窗 ≥120 帧）。
8. 核对总数 1528 / 有效 1318 / 撤销 210、事件 20000、乱序丢弃 1、`LM-VER-01` 终态 v4/L2/(3240,3080)、
   两处同名设备 id/区域/坐标不同、D1/R1 追平耗时与最终水位。
9. 当场继续操作：撤销回查 tab 点击 `LM-REV-A` 流水行→定位+详情（`rt-06`）；
   回查后真实点击 A 窗另一有效标记（`LM-R1-*`）确认查看/选中可用；
   分别定位两处同名设备核对详情不串号（`rt-08`）；点 4× 与【重新播放】，
   等重播完成并核对计数/版次/五批 chips 全 done（`rt-09`，可重复性）；最后断言无页面运行时错误。

产物：`test-results/realtime-drill-report.json`（全部指标、时间戳、断言、错误）与
`rt-01..rt-09-*.png` 截图。

### 实时演练实测结果

以下数据均在本容器内对**发布版（`vite preview`，:8080，`npm run build` 产物 `index-DJxE26ju.js`）**
连续执行两次 `npm run drill:realtime` 得到，条件为 1024×768 视口、无头 Chromium（Playwright 1.65 / chromium-1255）、
双路径各 9s 同步连续平移、五批剧本由页面内确定性引擎注入。两次均 **25/25 断言通过、0 页面运行时错误**；
完整原始数据见 `test-results/realtime-drill-report-runA.json`、`realtime-drill-report-runB.json`
（当前 `realtime-drill-report.json` 为 runB），截图见 `test-results/rt-01..rt-09-*.png`。

| 指标（题目阈值） | run A | run B |
| --- | ---: | ---: |
| 批次3 紧急变化到达 → 像素级实际可见（≤ 300 ms） | **13 ms**（pixelOk） | **25 ms**（pixelOk） |
| 首次进入 D1 → 点中当前有效标记并打开详情（≤ 1000 ms） | **225 ms**（第 2 次取坐标点击命中 `LM-CLICK-D1`） | **458 ms**（第 1 次命中 `LM-CLICK-D1`） |
| 双路径相邻画面更新间隔 p95（pooled，≤ 55 ms） | **18.9 ms** | **35.5 ms** |
| └ 路径 A / 路径 B（帧数） | 18.8 ms / 523 帧；18.9 ms / 523 帧 | 35.4 ms / 473 帧；36.1 ms / 473 帧 |
| D1 密集区追上批次3 当前状态（浏览器处理时间，记录值） | **187 ms**（应用 5772 个 D1 事件） | **332 ms** |
| R1 刚离开区域批次3 追平（记录值） | **187 ms** | **332 ms** |
| 断言通过 | 25/25 | 25/25 |

核对到的最终数据（两次一致）：设备总数 **1528**、当前有效 **1318**、已撤销 **210**
（208 个通用撤销 + 剧本样本 `LM-REV-A`/`LM-REV-D1`，后两者均在第 3 批）、
20000 条事件全部处理（position 10988 / level 8801 / revoke 210，随确定性 PRNG 流在两次同构运行中一致）、
乱序旧版丢弃 **1**（`LM-VER-01` 终态 v4 / L2 / (3240,3080)）、
两处同名设备 `LM-DUP-R1`（r1-corridor, 3700,3300）与 `LM-DUP-D1`（d1-dense, 12700,4050）详情各自绑定。

关键过程证据（截图）：

- `rt-01-realtime-view-loaded.png`：实时视图初始双路径窗、统计/区域水位/撤销回查面板；初始 1528 标记全部 L0 有效。
- `rt-02-rev-a-detail-open-before-revoke.png`：批次注入前已打开 `LM-REV-A` 详情，状态“当前有效”。
- `rt-03-urgent-d1-visible-within-300ms.png`：批次3 首条紧急变化在 B 窗当前画面红色脉冲可见（页面像素取色确认）。
- `rt-04-d1-click-within-1s-detail.png`：进入 D1 后 1s 内点中的有效标记详情卡。
- `rt-05-rev-a-revoked-still-bound.png`：`LM-REV-A` 撤销后详情仍为同一稳定 id，显示“已撤销（第 3 批 · seq 8001）”。
- `rt-06-revoke-lookup-in-place.png`：撤销流水行回查，相机偏移使原坐标处灰色 ✕ 与详情卡同屏；头部帧 p95 徽章显示 18.8/18.9 ms。
- `rt-07-select-after-revoke-lookup.png`：回查后继续在 A 窗真实点击另一有效标记（`LM-R1-0031`）并打开详情。
- `rt-08-duplicate-name-detail-binding.png`：分别定位两处“3# 同名排水阀”，详情 id 各自正确、不串号。
- `rt-09-replay-complete.png`：UI 4×【重新播放】后五批 chips 全“已应用 4000”，计数与乱序仲裁和首次一致。

开发服务器（Vite dev，含 React StrictMode 与未压缩产物）迭代期一次完整运行同样 25/25 通过：
紧急 41 ms、进入→点选 529 ms、pooled p95 33.8 ms、追平 269 ms，说明结论不依赖发布压缩或单次调度运气。

## 双窗图册演练（基线能力，保持通过）

`npm run drill` 在 1024×768、下行 8 Mbps、RTT 80ms、HTTP 缓存禁用条件下验证：
同区域三紧邻位置、跨图时固定窗仍核原图、新图同名阀冷取数到齐前确认按钮锁定、回查 P1；
阈值为总览帧 p95 ≤ 50ms、局部选定→可辨认 ≤ 1500ms、进程树 RSS 增量 ≤ 260 MiB，
并产出 `test-results/drill-report.json` 与 `01..07-*.png`。

本迭代完成后已在同一份最终发布构建上重新执行 `npm run drill`：**13/13 断言通过、0 页面错误**
（`test-results/drill-report.json`）；最差帧 p95 26.9 ms（阈值 50）、局部选定→可辨认最差 683 ms
（首次 P1 364 ms、冷取回查 683 ms，阈值 1500）、Chromium 进程树 RSS 增量 183 MiB（阈值 260）。
基线交付时的两次历史运行同样 13/13（帧 p95 最差 17.4 ms、局部 290–471 ms、内存增量约 135 MiB）。
新增实时模块只在页面加载时构建确定性剧本单例，不改变双窗视图的任何交互与断言口径。

## 关键工程设计（双窗基线）

- **瓦片金字塔**：每张图每图层 8 级 512px 瓦片，目标级未命中时绘制最近祖先瓦片，缩放/平移全程连续。
- **优先级调度**：局部窗（hi）优先于总览（lo）；总览最多占 2 条连接，锚定瞬间 `holdLowPriority()` 让出连接。
- **内存约束**：瓦片 LRU 上限 90 张（≈90MiB 解码），演练浏览器加 V8 堆上限，适配容器 cgroup 1.5GiB。
- **确认闸门**：锚定即重置就绪态，目标级瓦片未到齐时确认按钮禁用，杜绝沿用上一轮就绪状态误确认。
