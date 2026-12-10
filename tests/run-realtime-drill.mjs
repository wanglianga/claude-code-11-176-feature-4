// 实时标记视图演练：1024×768 Chromium
// 剧本：5 批 × 4000 = 20000 条合成更新（位置/撤销/等级），两条路径同时连续平移。
// 关键断言（题目口径）：
//   1) 批次3 首条紧急变化（LM-URG-D1，D1 密集区当前画面）到达后 ≤300ms 像素级实际可见；
//   2) 双路径连续平移期间相邻画面更新间隔 p95 ≤ 55ms；
//   3) 首次进入 D1 密集区后 ≤1000ms 点中当前有效标记并打开详情；
//   4) 核对设备总数 1488、撤销总数 210（含 LM-REV-A / LM-REV-D1），
//      乱序版次 LM-VER-01 最终停在 v4（迟到 v3 被丢弃），两处同名设备 id 不同；
//   5) 记录“眼前变化出现”与“新区域追上当前状态”的浏览器处理时间；
//   6) 当场继续完成：查看详情、画布选中、撤销流水回查、UI 一键重播可重复。
// 产出：test-results/realtime-drill-report.json + rt-*.png + 控制台 PASS/FAIL。
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'test-results');
mkdirSync(OUT, { recursive: true });

const BASE_URL = process.env.ATLAS_URL ?? 'http://127.0.0.1:8080';
const VIEWPORT = { width: 1024, height: 768 };
const LIMITS = {
  urgentVisibleMs: 300,
  gestureP95Ms: 55,
  clickAfterEnterMs: 1000,
  regionCatchUpMs: 1500, // 题目要求“记录”追平耗时；另设宽松上限防回归
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

async function main() {
  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--force-color-profile=srgb',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=Translate,BackForwardCache',
      '--js-flags=--max-old-space-size=320',
    ],
  });
  const context = await browser.newContext({ viewport: VIEWPORT });
  const page = await context.newPage();

  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console.error: ${m.text()}`);
  });

  const report = {
    scenario: 'realtime-markers-5batches-20k-dual-path',
    environment: { viewport: VIEWPORT, baseUrl: BASE_URL, userAgent: null },
    limits: LIMITS,
    timings: {},
    gesture: null,
    counts: null,
    crafted: {},
    uiChecks: {},
    replay: null,
    screenshots: [],
    assertions: [],
    errors,
  };
  const check = (name, ok, detail = '') => {
    report.assertions.push({ name, ok: !!ok, detail: String(detail) });
    console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' — ' + detail : ''}`);
  };
  const shot = async (name) => {
    await page.screenshot({ path: join(OUT, name) });
    report.screenshots.push(name);
  };

  // ------------------------------------------------------------- 装载
  await page.goto(BASE_URL, { waitUntil: 'load' });
  await page.waitForFunction(() => !!window.__atlas?.realtime, undefined, { timeout: 15000 });
  report.environment.userAgent = await page.evaluate(() => navigator.userAgent);
  await sleep(1200);
  // 切到实时标记视图
  await page.getByTestId('mode-realtime').click();
  await page.waitForSelector('[data-testid="realtime-view"]', { timeout: 5000 });
  await page.waitForSelector('[data-testid="rt-canvas-A"]', { timeout: 5000 });
  await page.waitForSelector('[data-testid="rt-canvas-B"]', { timeout: 5000 });
  // 等两张路径窗的初始瓦片排空（标记渲染不依赖瓦片，但截图/帧度量需要稳定背景）
  const inflightIdle = async (timeoutMs = 15000) => {
    const t0 = now();
    for (;;) {
      const n = await page.evaluate(() => window.__atlas.getInflight());
      if (n === 0) return;
      if (now() - t0 > timeoutMs) throw new Error(`tile inflight not idle: ${n}`);
      await sleep(100);
    }
  };
  await inflightIdle();
  await sleep(400);
  await shot('rt-01-realtime-view-loaded.png');

  // 安装“区域追平警示条”DOM 目击记录（在批次3 之前）
  await page.evaluate(() => {
    window.__rtBanner = { seenB: false, firstSeenAt: null, samples: 0 };
    const probe = () => {
      const el = document.querySelector('[data-testid="rt-stale-banner-d1-dense"][data-pane="B"]');
      if (el) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          window.__rtBanner.samples++;
          if (!window.__rtBanner.seenB) {
            window.__rtBanner.seenB = true;
            window.__rtBanner.firstSeenAt = performance.now();
          }
        }
      }
    };
    const mo = new MutationObserver(probe);
    mo.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    window.__rtBannerMO = mo;
    window.__rtBannerTimer = setInterval(probe, 16);
  });

  // 干净起点
  await page.evaluate(() => window.__atlas.realtime.reset());
  await sleep(120);

  // ------------------------------------------------------------- 样本 3：先打开 LM-REV-A 详情（撤销尚未到达）
  const revPos = await page.evaluate(() => window.__atlas.realtime.getMarkerClientPosition('LM-REV-A', 'A'));
  check('REV-A 初始位于 A 路径窗可视区内', !!revPos && revPos.onScreen, JSON.stringify(revPos));
  await page.mouse.click(revPos.x, revPos.y);
  await page.waitForSelector('[data-testid="rt-detail-card"][data-marker-id="LM-REV-A"]', { timeout: 3000 });
  const revCardBefore = await page.evaluate(() => {
    const c = document.querySelector('[data-testid="rt-detail-card"]');
    return {
      id: c?.getAttribute('data-marker-id'),
      status: c?.getAttribute('data-status'),
      statusText: c?.querySelector('[data-testid="rt-detail-status"]')?.textContent?.trim(),
    };
  });
  check('撤销前详情对应原标记 LM-REV-A 且状态有效',
    revCardBefore.id === 'LM-REV-A' && revCardBefore.status === 'active',
    JSON.stringify(revCardBefore));
  await shot('rt-02-rev-a-detail-open-before-revoke.png');
  const detailOpenedAt = await page.evaluate(() => window.__atlas.realtime.timings.revDetailOpenedAt);

  // ------------------------------------------------------------- 双路径同时连续平移（各 9s）
  const driveA = page.evaluate(() => window.__atlas.realtime.startPathDrive('A', 9000));
  const driveB = page.evaluate(() => window.__atlas.realtime.startPathDrive('B', 9000));
  await sleep(600);

  // 批次 1（4000）
  await page.evaluate(() => window.__atlas.realtime.ingestBatch(1));
  await page.waitForFunction(() => window.__atlas.realtime.getCounts().applied >= 4000, null, { timeout: 8000 });
  // 批次 2（4000）
  await sleep(1500);
  await page.evaluate(() => window.__atlas.realtime.ingestBatch(2));
  await page.waitForFunction(() => window.__atlas.realtime.getCounts().applied >= 8000, null, { timeout: 8000 });

  // 等待交叉时刻：B 刚进入 D1 密集区、A 刚离开 R1
  const crossing = await page.evaluate(() => window.__atlas.realtime.waitForCrossing(9000));
  report.timings.crossing = crossing;
  console.log('  crossing:', JSON.stringify(crossing));

  // ------------------------------------------------------------- 批次 3：同时改 R1（刚离开）与 D1（刚进入）
  const b3WallT0 = now();
  const receipt3 = await page.evaluate(() => window.__atlas.realtime.ingestBatch(3));
  report.timings.batch3Receipt = { receivedAtPage: receipt3.receivedAt, nodeWallMs: Math.round(now() - b3WallT0) };

  // 眼前紧急变化：页面内像素级可见确认（权威浏览器处理时间）
  const urgent = await page.evaluate(() => window.__atlas.realtime.whenUrgentObserved(2500));
  report.timings.urgent = urgent;
  check('批次3 紧急变化到达后 ≤300ms 实际可见（像素确认）',
    !!urgent && urgent.ms <= LIMITS.urgentVisibleMs && urgent.pixelOk === true && urgent.markerId === 'LM-URG-D1',
    urgent ? `ms=${urgent.ms} pixelOk=${urgent.pixelOk} at=(${urgent.sx},${urgent.sy}) pane=${urgent.pane}` : '未观测到');
  await sleep(30);
  await shot('rt-03-urgent-d1-visible-within-300ms.png');

  // ------------------------------------------------------------- 第一次进入 D1 后 1s 内点中当前有效标记
  // 双路径仍在逐帧平移：坐标每帧变化，因此每次点击前取最新投影，真实鼠标点击，
  // 未命中则用新坐标重试；页面内 timings.click 以第一次成功选中的时间戳为准。
  let clickHit = null;
  for (let attempt = 1; attempt <= 6 && !clickHit; attempt++) {
    const tgt = await page.evaluate(() => window.__atlas.realtime.pickClickTarget('d1-dense', 'B'));
    if (!tgt) { await sleep(40); continue; }
    await page.mouse.click(tgt.x, tgt.y);
    await sleep(140);
    const sel = await page.evaluate(() => {
      const s = window.__atlas.realtime.selected;
      if (!s) return null;
      const m = window.__atlas.realtime.getMarker(s.id);
      return { id: s.id, pane: s.pane, status: m?.status ?? null, regionId: m?.regionId ?? null };
    });
    if (sel && sel.pane === 'B' && sel.status === 'active' && sel.regionId === 'd1-dense') {
      await page.waitForSelector(`[data-testid="rt-detail-card"][data-marker-id="${sel.id}"]`, { timeout: 1500 });
      const card = await page.evaluate((id) => {
        const c = document.querySelector(`[data-testid="rt-detail-card"][data-marker-id="${id}"]`);
        return { status: c?.getAttribute('data-status'), level: c?.querySelector('[data-testid="rt-detail-level"]')?.textContent?.trim() };
      }, sel.id);
      clickHit = { attempt, picked: tgt.id, selected: sel, card };
    }
  }
  const clickTiming = await page.evaluate(() => window.__atlas.realtime.timings.click);
  report.timings.click = { ...clickTiming, clickHit };
  check('首次进入 D1 后 ≤1000ms 点中当前有效标记并打开其详情',
    !!clickTiming && clickTiming.msFromEnter <= LIMITS.clickAfterEnterMs &&
    !!clickHit && clickHit.card.status === 'active',
    `enter→select=${clickTiming?.msFromEnter}ms 尝试=${clickHit?.attempt} 选中=${JSON.stringify(clickHit?.selected)} card=${JSON.stringify(clickHit?.card)}`);
  await shot('rt-04-d1-click-within-1s-detail.png');

  // ------------------------------------------------------------- 样本 3 核对：早先打开的 LM-REV-A 已在批次3 被撤销
  // （点选 D1 后选中项切走；这里重新打开原标记详情，核对它始终对应 LM-REV-A、撤销就地显示）
  await page.evaluate(() => window.__atlas.realtime.select('LM-REV-A', 'A'));
  const revAfter = await page.waitForFunction(() => {
    const c = document.querySelector('[data-testid="rt-detail-card"][data-marker-id="LM-REV-A"]');
    return c && c.getAttribute('data-status') === 'revoked' ? true : false;
  }, null, { timeout: 2500 }).then(() => true).catch(() => false);
  const revCardAfter = await page.evaluate(() => {
    const c = document.querySelector('[data-testid="rt-detail-card"][data-marker-id="LM-REV-A"]');
    const m = window.__atlas.realtime.getMarker('LM-REV-A');
    return {
      cardId: c?.getAttribute('data-marker-id') ?? null,
      cardStatus: c?.getAttribute('data-status') ?? null,
      statusText: c?.querySelector('[data-testid="rt-detail-status"]')?.textContent?.trim() ?? null,
      markerStatus: m?.status,
      coords: m ? [m.x, m.y] : null,
      revokedBatch: m?.revokedAt?.batch ?? null,
    };
  });
  report.crafted.revOpen = { detailOpenedAt, ...revCardAfter, revokeAfterOpen: await page.evaluate(() => window.__atlas.realtime.timings.revokeAfterOpen) };
  check('LM-REV-A 详情在撤销后仍对应原标记且显示已撤销',
    revAfter && revCardAfter.cardId === 'LM-REV-A' && revCardAfter.cardStatus === 'revoked' && revCardAfter.markerStatus === 'revoked',
    JSON.stringify(revCardAfter));
  check('撤销在原处显示（坐标保持 (3050,3450) 未移动，撤销来自第3批 seq 8001）',
    Array.isArray(revCardAfter.coords) && revCardAfter.coords[0] === 3050 && revCardAfter.coords[1] === 3450 && revCardAfter.revokedBatch === 3,
    JSON.stringify(revCardAfter.coords));
  check('记录“详情打开→LM-REV-A 撤销到达”浏览器侧时间（事件确为该标记）',
    !!report.crafted.revOpen.revokeAfterOpen &&
    report.crafted.revOpen.revokeAfterOpen.markerId === 'LM-REV-A' &&
    report.crafted.revOpen.revokeAfterOpen.ms > 0,
    JSON.stringify(report.crafted.revOpen.revokeAfterOpen));
  await shot('rt-05-rev-a-revoked-still-bound.png');

  // 区域追平警示条确实出现过（“没追上当前信息不能下结论”）
  const bannerObs = await page.evaluate(() => ({ ...window.__rtBanner }));
  report.uiChecks.staleBanner = bannerObs;
  check('D1 追平期间界面显示“不能据此下结论”警示条', bannerObs.seenB === true && bannerObs.samples > 0,
    `seen=${bannerObs.seenB} samples=${bannerObs.samples}`);

  // ------------------------------------------------------------- 批次 4 / 5，收齐 20000
  await page.evaluate(() => window.__atlas.realtime.ingestBatch(4));
  await page.waitForFunction(() => window.__atlas.realtime.getCounts().applied >= 16000, null, { timeout: 10000 });
  await sleep(400);
  await page.evaluate(() => window.__atlas.realtime.ingestBatch(5));
  await page.waitForFunction(() => window.__atlas.realtime.getCounts().drained === true, null, { timeout: 15000 });

  // 等两条路径驱动结束并取帧 p95
  const [repA, repB] = await Promise.all([driveA, driveB]);
  const gesture = await page.evaluate(() => window.__atlas.realtime.getGestureSummary());
  gesture.driveReturnA = repA;
  gesture.driveReturnB = repB;
  report.gesture = gesture;
  check('双路径连续平移相邻画面更新间隔 p95 ≤ 55ms（两路径 pooled）',
    gesture.pooledP95 <= LIMITS.gestureP95Ms && gesture.A.count >= 120 && gesture.B.count >= 120,
    `pooledP95=${gesture.pooledP95} A=${gesture.A?.p95}ms/${gesture.A?.count}帧 B=${gesture.B?.p95}ms/${gesture.B?.count}帧 intervals=${gesture.pooledIntervals}`);
  check('两条路径各自 p95 均 ≤ 55ms',
    gesture.A.p95 <= LIMITS.gestureP95Ms && gesture.B.p95 <= LIMITS.gestureP95Ms,
    `A=${gesture.A.p95} B=${gesture.B.p95}`);

  // ------------------------------------------------------------- 总量 / 撤销 / 乱序 / 同名 核对
  const data = await page.evaluate(() => {
    const c = window.__atlas.realtime.getCounts();
    const ooo = window.__atlas.realtime.getMarker('LM-VER-01');
    const dupR1 = window.__atlas.realtime.getMarker('LM-DUP-R1');
    const dupD1 = window.__atlas.realtime.getMarker('LM-DUP-D1');
    const revs = window.__atlas.realtime.getRevocations();
    const report0 = window.__atlas.realtime.getReport();
    return {
      counts: c,
      ooo: { id: ooo.id, version: ooo.version, level: ooo.level, x: ooo.x, y: ooo.y, staleVersions: ooo.staleVersions, appliedEvents: ooo.appliedEvents },
      dup: [
        { id: dupR1.id, name: dupR1.name, regionId: dupR1.regionId, x: dupR1.x, y: dupR1.y, status: dupR1.status },
        { id: dupD1.id, name: dupD1.name, regionId: dupD1.regionId, x: dupD1.x, y: dupD1.y, status: dupD1.status },
      ],
      revocationCount: revs.length,
      hasRevA: !!revs.find((m) => m.id === 'LM-REV-A'),
      hasRevD1: !!revs.find((m) => m.id === 'LM-REV-D1'),
      revD1: (() => { const m = revs.find((x) => x.id === 'LM-REV-D1'); return m ? { id: m.id, batch: m.revokedAt.batch, reason: m.revokedAt.reason } : null; })(),
      freshness: report0.freshness,
      timings: report0.timings,
      scenarioExpected: report0.scenario,
    };
  });
  report.counts = data.counts;
  report.crafted.ooo = data.ooo;
  report.crafted.dup = data.dup;
  report.crafted.revocations = { count: data.revocationCount, hasRevA: data.hasRevA, hasRevD1: data.hasRevD1, revD1: data.revD1 };
  report.timings.regionCatchUp = data.timings.regionCatchUp;

  check('五批各 4000、事件总数 20000 且全部应用',
    data.counts.eventsTotal === 20000 && data.counts.applied === 20000 &&
    data.scenarioExpected.batchSizes.every((n) => n === 4000),
    `applied=${data.counts.applied} batches=${JSON.stringify(data.scenarioExpected.batchSizes)}`);
  check('设备总数核对 = 1528（7 个剧本样本 + 各区域网格设备）', data.counts.total === data.scenarioExpected.markerCount && data.counts.total === 1528, `total=${data.counts.total}`);
  check('当前有效 + 已撤销 = 总数，撤销总数 = 210（208 通用 + LM-REV-A/LM-REV-D1）',
    data.counts.active + data.counts.revoked === data.counts.total && data.counts.revoked === 210 && data.counts.active === 1318 && data.scenarioExpected.expectedRevoked === 210,
    `active=${data.counts.active} revoked=${data.counts.revoked}`);
  check('撤销记录清单包含 LM-REV-A 与 D1 的 LM-REV-D1（第3批）',
    data.revocationCount === 210 && data.hasRevA && data.hasRevD1 && data.revD1?.batch === 3,
    JSON.stringify({ count: data.revocationCount, hasRevA: data.hasRevA, hasRevD1: data.hasRevD1, revD1: data.revD1 }));
  check('乱序版次：LM-VER-01 最终停在 v4/L2/(3240,3080)，迟到 v3 被丢弃',
    data.ooo.version === 4 && data.ooo.level === 2 && data.ooo.x === 3240 && data.ooo.y === 3080 && data.ooo.staleVersions === 1 && data.counts.staleSkipped === 1,
    JSON.stringify(data.ooo));
  check('两处同名设备：同名 “3# 同名排水阀” 但稳定 id/区域/坐标不同',
    data.dup[0].name === data.dup[1].name && data.dup[0].id !== data.dup[1].id &&
    data.dup[0].regionId !== data.dup[1].regionId && (data.dup[0].x !== data.dup[1].x || data.dup[0].y !== data.dup[1].y),
    JSON.stringify(data.dup));
  const cuD1 = data.timings.regionCatchUp['d1-dense'];
  const cuR1 = data.timings.regionCatchUp['r1-corridor'];
  check('记录 D1 新区域追上当前状态的浏览器处理时间（≤1500ms）',
    !!cuD1 && cuD1.ms > 0 && cuD1.ms <= LIMITS.regionCatchUpMs,
    cuD1 ? `D1 catchUp=${cuD1.ms}ms applied=${cuD1.applied}` : '缺失');
  check('记录 R1 刚离开区域批次3 追平时间',
    !!cuR1 && cuR1.ms > 0, cuR1 ? `R1 catchUp=${cuR1.ms}ms` : '缺失');
  check('D1 水位最终为 fresh（applied>=ingested）',
    data.freshness.find((r) => r.id === 'd1-dense')?.fresh === true);

  // ------------------------------------------------------------- 当场继续办：撤销流水 UI 回查
  await page.getByTestId('rt-tab-revokes').click();
  const revRow = page.getByTestId('rt-revoke-row-LM-REV-A');
  await revRow.waitFor({ state: 'visible', timeout: 3000 });
  await revRow.click();
  await page.waitForSelector('[data-testid="rt-detail-card"][data-marker-id="LM-REV-A"]', { timeout: 3000 });
  const lookupCard = await page.evaluate(() => {
    const c = document.querySelector('[data-testid="rt-detail-card"][data-marker-id="LM-REV-A"]');
    return {
      status: c?.getAttribute('data-status'),
      statusText: c?.querySelector('[data-testid="rt-detail-status"]')?.textContent?.trim(),
      note: c?.querySelector('[data-testid="rt-revoke-note"]')?.textContent?.trim()?.slice(0, 40) ?? null,
    };
  });
  report.uiChecks.revokeLookup = lookupCard;
  check('撤销回查：点击撤销流水行 → 原处定位并打开 LM-REV-A 撤销详情',
    lookupCard.status === 'revoked' && /已撤销（第 3 批/.test(lookupCard.statusText ?? ''),
    JSON.stringify(lookupCard));
  await sleep(200);
  await shot('rt-06-revoke-lookup-in-place.png');

  // 回查之后继续画布选中另一个当前有效标记（真实鼠标点击，路径驱动已结束）
  const t2 = await page.evaluate(() => window.__atlas.realtime.pickClickTarget('r1-corridor', 'A'));
  check('回查后仍可在 A 路径窗点选 R1 当前有效标记', !!t2, JSON.stringify(t2));
  if (t2) {
    await page.mouse.click(t2.x, t2.y);
    await page.waitForSelector(`[data-testid="rt-detail-card"][data-marker-id="${t2.id}"]`, { timeout: 3000 });
    const card2 = await page.evaluate((id) => document.querySelector(`[data-testid="rt-detail-card"][data-marker-id="${id}"]`)?.getAttribute('data-status'), t2.id);
    report.uiChecks.afterLookupSelect = { id: t2.id, status: card2 };
    check('查看/选中可接着办：新选中详情绑定所点标记且有效', card2 === 'active', `${t2.id} status=${card2}`);
    await shot('rt-07-select-after-revoke-lookup.png');
  }

  // 同名设备详情绑定：分别定位两处同名设备，等 React 提交卡片后核对 id 各自对应
  await page.evaluate(() => window.__atlas.realtime.locateMarker('LM-DUP-R1'));
  await page.waitForSelector('[data-testid="rt-detail-card"][data-marker-id="LM-DUP-R1"]', { timeout: 2000 });
  const dupR1Card = await page.evaluate(() => {
    const a = document.querySelector('[data-testid="rt-detail-card"]');
    return { id: a?.getAttribute('data-marker-id'), name: a?.querySelector('.rt-detail-name')?.textContent?.trim() };
  });
  await page.evaluate(() => window.__atlas.realtime.locateMarker('LM-DUP-D1'));
  await page.waitForSelector('[data-testid="rt-detail-card"][data-marker-id="LM-DUP-D1"]', { timeout: 2000 });
  const dupD1Card = await page.evaluate(() => {
    const b = document.querySelector('[data-testid="rt-detail-card"]');
    return { id: b?.getAttribute('data-marker-id'), name: b?.querySelector('.rt-detail-name')?.textContent?.trim() };
  });
  const dupUi = { r1: dupR1Card, r2: dupD1Card };
  report.uiChecks.dupDetailBinding = dupUi;
  check('两处同名设备的详情始终对应各自原标记（不按名字串号）',
    dupUi.r1.id === 'LM-DUP-R1' && dupUi.r2.id === 'LM-DUP-D1' && dupUi.r1.name === '3# 同名排水阀' && dupUi.r2.name === '3# 同名排水阀',
    JSON.stringify(dupUi));
  await shot('rt-08-duplicate-name-detail-binding.png');

  // ------------------------------------------------------------- 可重复播放：UI 4× 重新播放，结果必须一致
  await page.getByTestId('rt-speed-4x').click();
  await page.getByTestId('rt-restart').click();
  await page.waitForFunction(() => window.__atlas.realtime.getCounts().drained === true, null, { timeout: 20000 });
  await sleep(300);
  const replay = await page.evaluate(() => {
    const c = window.__atlas.realtime.getCounts();
    const ooo = window.__atlas.realtime.getMarker('LM-VER-01');
    const chips = [1, 2, 3, 4, 5].map((b) => document.querySelector(`[data-testid="rt-batch-${b}"]`)?.getAttribute('data-state'));
    return { total: c.total, revoked: c.revoked, applied: c.applied, stale: c.staleSkipped, oooVersion: ooo.version, oooLevel: ooo.level, chips };
  });
  report.replay = replay;
  check('【重新播放】可重复：4× 重播后总数/撤销/事件数/乱序仲裁与首次一致，5 批 chips 全 done',
    replay.total === 1528 && replay.revoked === 210 && replay.applied === 20000 && replay.stale === 1 &&
    replay.oooVersion === 4 && replay.oooLevel === 2 && replay.chips.every((s) => s === 'done'),
    JSON.stringify(replay));
  await shot('rt-09-replay-complete.png');

  // 清理横幅观察器
  await page.evaluate(() => { clearInterval(window.__rtBannerTimer); window.__rtBannerMO?.disconnect(); });

  check('全程无页面运行时错误', errors.length === 0, errors.slice(0, 5).join(' | '));

  writeFileSync(join(OUT, 'realtime-drill-report.json'), JSON.stringify(report, null, 2));
  console.log('\n==== 实时演练摘要 ====');
  console.log('紧急可见 ms:', report.timings.urgent && report.timings.urgent.ms, '（阈值 300）');
  console.log('D1 追平 ms:', cuD1?.ms, ' R1 追平 ms:', cuR1?.ms);
  console.log('进入D1→点选 ms:', clickTiming?.msFromEnter, '（阈值 1000）');
  console.log('手势 p95 pooled:', gesture.pooledP95, 'A:', gesture.A?.p95, 'B:', gesture.B?.p95, '（阈值 55）');
  console.log('计数:', JSON.stringify(data.counts));
  const failed = report.assertions.filter((a) => !a.ok);
  console.log(`\n断言 ${report.assertions.length - failed.length}/${report.assertions.length} 通过`);
  await browser.close();
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  try {
    writeFileSync(join(OUT, 'realtime-drill-report.json'), JSON.stringify({ fatal: String(e && e.stack || e), assertions: [] }, null, 2));
  } catch { /* ignore */ }
  process.exit(2);
});
