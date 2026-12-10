// 实时标记运行时：版本仲裁存储 + 分帧应用队列 + 区域追平水位 +
// 浏览器处理耗时采集 + 双路径手势驱动 + 命中/投影查询。
// 框架无关，React 组件通过 subscribeUi / subscribeDirty 接入。

import {
  getScenario,
  RT_TOTAL_EVENTS,
  RT_WORLD_HEIGHT,
  RT_WORLD_WIDTH,
  type RtEvent,
  type RtLevel,
  type RtRegion,
  type RtScenario,
} from './scenario';
import { clampCamera } from '../geo';

export type PaneId = 'A' | 'B';

export interface LiveMarkerState {
  id: string;
  name: string;
  drawingId: string;
  regionId: string;
  x: number;
  y: number;
  level: RtLevel;
  status: 'active' | 'revoked';
  version: number;
  appliedEvents: number;
  staleVersions: number;
  tag?: string;
  lastSeq: number;
  lastBatch: number;
  revokedAt: { batch: number; seq: number; at: number; reason: string } | null;
  history: RtEvent[];
}

export interface GestureReport {
  p95: number;
  count: number;
  intervals: number[];
}

export interface BatchReceipt {
  batch: number;
  receivedAt: number;
  count: number;
}

export interface UrgentObservation {
  markerId: string;
  pane: PaneId;
  receivedAt: number;
  paintedAt: number;
  ms: number;
  pixelOk: boolean;
  sx: number;
  sy: number;
}

export interface ClickTiming {
  markerId: string;
  pane: PaneId;
  enteredAt: number;
  selectedAt: number;
  msFromEnter: number;
}

export interface Timings {
  resetAt: number;
  revDetailOpenedAt: number | null;
  revokeAfterOpen: { markerId: string; openedAt: number; revokedAt: number; ms: number } | null;
  denseEnteredAt: number | null;
  leftR1At: number | null;
  batch3ReceivedAt: number | null;
  urgent: UrgentObservation | null;
  regionCatchUp: Record<string, { receivedAt: number; caughtAt: number; ms: number; applied: number }>;
  click: ClickTiming | null;
  gesture: Record<PaneId, GestureReport | null>;
}

export interface Counts {
  total: number;
  active: number;
  revoked: number;
  urgentActive: number;
  byLevel: [number, number, number, number];
  applied: number;
  eventsTotal: number;
  queueLength: number;
  staleSkipped: number;
  typeApplied: { position: number; level: number; revoke: number };
  batchesReceived: number;
  drained: boolean;
}

export interface PaneRegistration {
  wrap: HTMLElement;
}

interface RouteKeyframe {
  t: number;
  x: number;
  y: number;
}

export interface PathRoute {
  scale: number;
  start: { x: number; y: number };
  keyframes: RouteKeyframe[];
}

// 两条同步平移路径（世界坐标，drawing-a 16384×12288）：
// A：从 R1 走廊中心出发，约 3.5s 后离开 R1（批次3 改动“刚离开的区域”）；
// B：从 D1 密集区外左上接近，约 4.3s 中心进入 D1（批次3 改动“刚进入的密集区”），
//    批次3 首条紧急标记 LM-URG-D1 就放在 B 路径进入点附近 (11250,3500)。
export const PATH_ROUTES: Record<PaneId, PathRoute> = {
  A: {
    scale: 0.55,
    start: { x: 3200, y: 3150 },
    keyframes: [
      { t: 0.0, x: 3200, y: 3150 },
      { t: 0.28, x: 3450, y: 3350 },
      { t: 0.4, x: 4150, y: 4150 },
      { t: 0.52, x: 4700, y: 4650 },
      { t: 1.0, x: 5300, y: 5100 },
    ],
  },
  B: {
    scale: 0.7,
    start: { x: 10400, y: 2700 },
    keyframes: [
      { t: 0.0, x: 10400, y: 2700 },
      { t: 0.48, x: 10980, y: 3280 },
      { t: 0.56, x: 11500, y: 3700 },
      { t: 0.72, x: 12400, y: 4300 },
      { t: 1.0, x: 13300, y: 4900 },
    ],
  },
};

const CHUNK_EVENTS = 360; // 每 rAF 应用的事件上限：20k 事件约 56 帧内排空
const HIT_RADIUS_PX = 26; // 画布标记命中半径（连续平移中坐标有帧级漂移，留足容差）

class GestureMeter {
  private ts: number[] = [];
  private active = false;
  begin(): void {
    this.ts = [];
    this.active = true;
  }
  mark(t: number): void {
    if (this.active) this.ts.push(t);
  }
  end(): GestureReport {
    this.active = false;
    return GestureMeter.report(this.ts);
  }
  static report(ts: number[]): GestureReport {
    const intervals: number[] = [];
    for (let i = 1; i < ts.length; i++) intervals.push(ts[i] - ts[i - 1]);
    intervals.sort((a, b) => a - b);
    if (intervals.length === 0) return { p95: 0, count: ts.length, intervals: [] };
    const idx = Math.min(intervals.length - 1, Math.ceil(0.95 * intervals.length) - 1);
    return { p95: Math.round(intervals[idx] * 100) / 100, count: intervals.length + 1, intervals };
  }
}

function sampleRoute(frames: RouteKeyframe[], t: number): { x: number; y: number } {
  if (t <= frames[0].t) return { x: frames[0].x, y: frames[0].y };
  for (let i = 1; i < frames.length; i++) {
    if (t <= frames[i].t) {
      const a = frames[i - 1];
      const b = frames[i];
      const f = (t - a.t) / (b.t - a.t);
      return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
    }
  }
  const last = frames[frames.length - 1];
  return { x: last.x, y: last.y };
}

export interface MarkerClientPos {
  id: string;
  x: number; // 视口客户区坐标（Playwright mouse.click 可用）
  y: number;
  sx: number; // 相对画布的 CSS 坐标
  sy: number;
  onScreen: boolean;
}

export class RealtimeController {
  readonly scenario: RtScenario = getScenario();
  readonly regions: RtRegion[] = this.scenario.regions;
  readonly markers = new Map<string, LiveMarkerState>();

  cameras: Record<PaneId, { x: number; y: number; scale: number }> = {
    A: { ...PATH_ROUTES.A.start, scale: PATH_ROUTES.A.scale },
    B: { ...PATH_ROUTES.B.start, scale: PATH_ROUTES.B.scale },
  };
  paneSizes: Record<PaneId, { w: number; h: number; dpr: number }> = {
    A: { w: 0, h: 0, dpr: 1 },
    B: { w: 0, h: 0, dpr: 1 },
  };
  private wraps: Record<PaneId, HTMLElement | null> = { A: null, B: null };

  selected: { id: string; pane: PaneId } | null = null;

  private queue: RtEvent[] = [];
  private drainPaused = false;

  private uiListeners = new Set<() => void>();
  private dirtyListeners = new Set<() => void>();
  private cameraListeners = new Set<() => void>();
  private uiVersion = 0;

  private stats = { applied: 0, staleSkipped: 0, typeApplied: { position: 0, level: 0, revoke: 0 } };
  private regionIngested = new Map<string, number>();
  private regionApplied = new Map<string, number>();
  /** 每批已应用事件数（UI 批次进度读取） */
  batchApplied = [0, 0, 0, 0, 0];
  batchReceipts: Record<number, BatchReceipt> = {};
  recentEvents: RtEvent[] = [];

  speed: 1 | 2 | 4 = 1;
  private autoplayTimer: ReturnType<typeof setTimeout> | null = null;
  playing = false;

  presence: Record<PaneId, { inRegion: Record<string, boolean> }> = {
    A: { inRegion: { 'r1-corridor': true } },
    B: { inRegion: { 'd1-dense': false } },
  };

  timings: Timings = this.freshTimings();
  private meters: Record<PaneId, GestureMeter> = { A: new GestureMeter(), B: new GestureMeter() };
  private drivesRunning: Record<PaneId, boolean> = { A: false, B: false };

  constructor() {
    this.resetRuntime();
    this.startDrainLoop();
  }

  // ------------------------------------------------------------- 订阅
  subscribeUi = (fn: () => void): (() => void) => {
    this.uiListeners.add(fn);
    return () => this.uiListeners.delete(fn);
  };
  getUiVersion = (): number => this.uiVersion;
  subscribeDirty = (fn: () => void): (() => void) => {
    this.dirtyListeners.add(fn);
    return () => this.dirtyListeners.delete(fn);
  };
  /** 相机每帧变化通知（驱动路径平移时让对应窗重绘） */
  subscribeCamera = (fn: () => void): (() => void) => {
    this.cameraListeners.add(fn);
    return () => this.cameraListeners.delete(fn);
  };
  private emitUi(): void {
    this.uiVersion++;
    for (const fn of this.uiListeners) fn();
  }
  private emitDirty(): void {
    for (const fn of this.dirtyListeners) fn();
  }

  registerWrap(pane: PaneId, el: HTMLElement | null): void {
    this.wraps[pane] = el;
  }
  setPaneSize(pane: PaneId, w: number, h: number, dpr: number): void {
    this.paneSizes[pane] = { w, h, dpr };
  }

  // ------------------------------------------------------------- 重置 / 回放
  private freshTimings(): Timings {
    return {
      resetAt: performance.now(),
      revDetailOpenedAt: null,
      revokeAfterOpen: null,
      denseEnteredAt: null,
      leftR1At: null,
      batch3ReceivedAt: null,
      urgent: null,
      regionCatchUp: {},
      click: null,
      gesture: { A: null, B: null },
    };
  }

  /** 回到剧本初始态：清空运行时状态、队列、计时与选择（确定性重复播放的基础） */
  reset(): void {
    if (this.autoplayTimer) {
      clearTimeout(this.autoplayTimer);
      this.autoplayTimer = null;
    }
    this.playing = false;
    this.drainPaused = false;
    this.queue.length = 0;
    this.resetRuntime();
    this.cameras = {
      A: { ...PATH_ROUTES.A.start, scale: PATH_ROUTES.A.scale },
      B: { ...PATH_ROUTES.B.start, scale: PATH_ROUTES.B.scale },
    };
    this.presence = {
      A: { inRegion: { 'r1-corridor': true } },
      B: { inRegion: { 'd1-dense': false } },
    };
    this.selected = null;
    this.timings = this.freshTimings();
    this.meters = { A: new GestureMeter(), B: new GestureMeter() };
    this.drivesRunning = { A: false, B: false };
    this.recentEvents = [];
    this.emitUi();
    this.emitDirty();
  }

  private resetRuntime(): void {
    this.markers.clear();
    for (const m of this.scenario.markers) {
      this.markers.set(m.id, {
        id: m.id,
        name: m.name,
        drawingId: m.drawingId,
        regionId: m.regionId,
        x: m.x,
        y: m.y,
        level: m.level,
        status: 'active',
        version: 1,
        appliedEvents: 0,
        staleVersions: 0,
        tag: m.crafted,
        lastSeq: -1,
        lastBatch: 0,
        revokedAt: null,
        history: [],
      });
    }
    this.stats = { applied: 0, staleSkipped: 0, typeApplied: { position: 0, level: 0, revoke: 0 } };
    this.regionIngested.clear();
    this.regionApplied.clear();
    for (const r of this.regions) {
      this.regionIngested.set(r.id, 0);
      this.regionApplied.set(r.id, 0);
    }
    this.batchApplied = [0, 0, 0, 0, 0];
    this.batchReceipts = {};
  }

  setSpeed(speed: 1 | 2 | 4): void {
    this.speed = speed;
    this.emitUi();
  }

  private gapMs(): number {
    return 2200 / this.speed;
  }

  /** UI【播放】：从头自动播放五批 */
  play(): void {
    if (this.playing) return;
    if (this.stats.applied >= RT_TOTAL_EVENTS) this.reset();
    this.playing = true;
    this.scheduleAutoplay(1);
    this.emitUi();
  }

  /** UI【暂停】：停止释放后续批次（已在队列中的事件继续应用） */
  pause(): void {
    this.playing = false;
    if (this.autoplayTimer) {
      clearTimeout(this.autoplayTimer);
      this.autoplayTimer = null;
    }
    this.emitUi();
  }

  /** UI【重新播放】：重置后按当前倍速自动播完整剧本 */
  restart(): void {
    this.reset();
    this.playing = true;
    this.scheduleAutoplay(1);
    this.emitUi();
  }

  private scheduleAutoplay(batch: number): void {
    if (!this.playing) return;
    this.ingestBatch(batch);
    if (batch < 5) {
      this.autoplayTimer = setTimeout(() => this.scheduleAutoplay(batch + 1), this.gapMs());
    } else {
      this.autoplayTimer = setTimeout(() => {
        this.playing = false;
        this.emitUi();
      }, this.gapMs() * 1.2 + 600);
    }
  }

  // ------------------------------------------------------------- 事件接入
  /** 接收（到达）某一批：整批 4000 条进入分帧应用队列，记录到达时间戳 */
  ingestBatch(batch: number): BatchReceipt {
    const events = this.scenario.batches[batch - 1];
    if (!events) throw new Error(`no batch ${batch}`);
    if (this.batchReceipts[batch]) throw new Error(`batch ${batch} already ingested; reset() first`);
    const receivedAt = performance.now();
    const receipt: BatchReceipt = { batch, receivedAt, count: events.length };
    this.batchReceipts[batch] = receipt;
    for (const e of events) {
      this.queue.push(e);
      this.regionIngested.set(e.regionId, (this.regionIngested.get(e.regionId) ?? 0) + 1);
    }
    if (batch === 3) this.timings.batch3ReceivedAt = receivedAt;
    this.emitUi();
    return receipt;
  }

  isDrained(): boolean {
    return this.queue.length === 0 && this.stats.applied >= 0;
  }

  private startDrainLoop(): void {
    const tick = () => {
      if (!this.drainPaused && this.queue.length > 0) {
        const chunk = this.queue.splice(0, CHUNK_EVENTS);
        for (const e of chunk) this.applyEvent(e);
        this.afterChunk(chunk);
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  private applyEvent(e: RtEvent): 'applied' | 'stale' {
    const m = this.markers.get(e.markerId);
    if (!m) return 'stale';
    // 版本仲裁：只接受严格更新的版次；乱序迟到的旧版直接丢弃（仍计入“已处理”）
    if (e.version <= m.version) {
      this.stats.staleSkipped++;
      this.stats.applied++;
      m.staleVersions++;
      this.batchApplied[e.batch - 1]++;
      this.regionApplied.set(e.regionId, (this.regionApplied.get(e.regionId) ?? 0) + 1);
      return 'stale';
    }
    const now = performance.now();
    switch (e.type) {
      case 'position':
        if (typeof e.x === 'number' && typeof e.y === 'number') {
          m.x = e.x;
          m.y = e.y;
        }
        break;
      case 'level':
        if (typeof e.level === 'number') m.level = e.level as RtLevel;
        break;
      case 'revoke':
        if (m.status !== 'revoked') {
          m.status = 'revoked';
          m.revokedAt = { batch: e.batch, seq: e.seq, at: now, reason: e.reason ?? '未知原因' };
          // 撤销就地显示：坐标保持最后位置，不做任何移动
        }
        break;
    }
    m.version = e.version;
    m.appliedEvents++;
    m.lastSeq = e.seq;
    m.lastBatch = e.batch;
    m.history.push(e);
    if (m.history.length > 12) m.history.shift();
    this.stats.applied++;
    this.stats.typeApplied[e.type]++;
    this.batchApplied[e.batch - 1]++;
    this.regionApplied.set(e.regionId, (this.regionApplied.get(e.regionId) ?? 0) + 1);

    // 样本：早先打开过详情的 LM-REV-A 此刻被撤销 -> 记录“打开→撤销”浏览器侧时间。
    // 只按该标记自身的撤销事件触发（批次2 中其他标记的撤销不得冒充）。
    if (
      e.type === 'revoke' &&
      e.markerId === this.scenario.crafted.revOpen &&
      this.timings.revDetailOpenedAt !== null &&
      !this.timings.revokeAfterOpen
    ) {
      this.timings.revokeAfterOpen = {
        markerId: e.markerId,
        openedAt: this.timings.revDetailOpenedAt,
        revokedAt: now,
        ms: Math.round(now - this.timings.revDetailOpenedAt),
      };
    }
    return 'applied';
  }

  private afterChunk(chunk: RtEvent[]): void {
    this.recentEvents.push(...chunk.slice(-40));
    if (this.recentEvents.length > 60) this.recentEvents = this.recentEvents.slice(-60);
    // 区域追平：某区域已应用数追上已接收数（批次3 后 D1/R1 的 catch-up 计时）
    const b3 = this.batchReceipts[3];
    if (b3) {
      for (const rid of ['d1-dense', 'r1-corridor']) {
        if (this.timings.regionCatchUp[rid]) continue;
        const ingested = this.regionIngested.get(rid) ?? 0;
        const applied = this.regionApplied.get(rid) ?? 0;
        if (ingested > 0 && applied >= ingested) {
          const caughtAt = performance.now();
          this.timings.regionCatchUp[rid] = {
            receivedAt: b3.receivedAt,
            caughtAt,
            ms: Math.round(caughtAt - b3.receivedAt),
            applied,
          };
        }
      }
    }
    this.emitUi();
    this.emitDirty();
  }

  // ------------------------------------------------------------- 相机 /  presence
  setCamera(pane: PaneId, cam: { x: number; y: number; scale: number }): void {
    this.cameras[pane] = cam;
    this.updatePresence(pane);
    for (const fn of this.cameraListeners) fn();
    this.emitDirty();
  }

  private updatePresence(pane: PaneId): void {
    const cam = this.cameras[pane];
    const now = performance.now();
    if (pane === 'B') {
      const r = this.regions.find((z) => z.id === 'd1-dense')!;
      const inside = cam.x >= r.x0 && cam.x <= r.x1 && cam.y >= r.y0 && cam.y <= r.y1;
      if (inside && !this.presence.B.inRegion['d1-dense'] && this.timings.denseEnteredAt === null) {
        this.timings.denseEnteredAt = now;
      }
      this.presence.B.inRegion['d1-dense'] = inside;
    } else {
      const r = this.regions.find((z) => z.id === 'r1-corridor')!;
      const inside = cam.x >= r.x0 && cam.x <= r.x1 && cam.y >= r.y0 && cam.y <= r.y1;
      if (!inside && this.presence.A.inRegion['r1-corridor'] && this.timings.leftR1At === null) {
        this.timings.leftR1At = now;
      }
      this.presence.A.inRegion['r1-corridor'] = inside;
    }
  }

  /** 演练用：等待“B 已进入 D1 且 A 已离开 R1”的交叉时刻 */
  waitForCrossing(timeoutMs = 9000): Promise<{ denseEnteredAt: number | null; leftR1At: number | null; at: number }> {
    return new Promise((resolve, reject) => {
      const t0 = performance.now();
      const timer = setInterval(() => {
        const ok = this.presence.B.inRegion['d1-dense'] && !this.presence.A.inRegion['r1-corridor'];
        if (ok) {
          clearInterval(timer);
          resolve({ denseEnteredAt: this.timings.denseEnteredAt, leftR1At: this.timings.leftR1At, at: performance.now() });
        } else if (performance.now() - t0 > timeoutMs) {
          clearInterval(timer);
          reject(new Error(`crossing timeout: B.inD1=${this.presence.B.inRegion['d1-dense']} A.inR1=${this.presence.A.inRegion['r1-corridor']} cams=${JSON.stringify(this.cameras)}`));
        }
      }, 16);
    });
  }

  // ------------------------------------------------------------- 投影 / 命中 / 选择
  private viewRect(pane: PaneId): DOMRect | null {
    return this.wraps[pane]?.getBoundingClientRect() ?? null;
  }

  project(pane: PaneId, m: LiveMarkerState): MarkerClientPos {
    const rect = this.viewRect(pane);
    const { w, h } = this.paneSizes[pane];
    const cam = this.cameras[pane];
    const vw = rect?.width ?? w;
    const vh = rect?.height ?? h;
    const sx = (m.x - cam.x) * cam.scale + vw / 2;
    const sy = (m.y - cam.y) * cam.scale + vh / 2;
    const left = rect?.left ?? 0;
    const top = rect?.top ?? 0;
    return {
      id: m.id,
      sx,
      sy,
      x: left + sx,
      y: top + sy,
      onScreen: sx >= -24 && sx <= vw + 24 && sy >= -24 && sy <= vh + 24,
    };
  }

  getMarkerClientPosition(id: string, pane: PaneId): MarkerClientPos | null {
    const m = this.markers.get(id);
    if (!m) return null;
    return this.project(pane, m);
  }

  /** 点击命中：返回视口坐标附近的标记（撤销标记也可点选回查） */
  hitTestClient(pane: PaneId, clientX: number, clientY: number): LiveMarkerState | null {
    const rect = this.viewRect(pane);
    if (!rect) return null;
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    let best: LiveMarkerState | null = null;
    let bestD = HIT_RADIUS_PX;
    for (const m of this.markers.values()) {
      const p = this.project(pane, m);
      const d = Math.hypot(p.sx - sx, p.sy - sy);
      if (d < bestD) {
        bestD = d;
        best = m;
      }
    }
    return best;
  }

  /** 为演练挑选当前视口内、指定区域的有效标记（优先剧本 click 锚点） */
  pickClickTarget(regionId: string, pane: PaneId): MarkerClientPos & { name: string; status: string } | null {
    const rect = this.viewRect(pane);
    const { w, h } = this.paneSizes[pane];
    const vw = rect?.width ?? w;
    const vh = rect?.height ?? h;
    const candidates: Array<{ m: LiveMarkerState; p: MarkerClientPos; score: number }> = [];
    for (const m of this.markers.values()) {
      if (m.regionId !== regionId || m.status !== 'active') continue;
      const p = this.project(pane, m);
      if (p.sx < 70 || p.sx > vw - 70 || p.sy < 64 || p.sy > vh - 84) continue;
      // 离视口中心越近越容易点中；剧本锚点加权
      const centerDist = Math.hypot(p.sx - vw / 2, p.sy - vh / 2);
      let score = centerDist;
      if (m.id === this.scenario.crafted.clickD1) score -= 400;
      candidates.push({ m, p, score });
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => a.score - b.score);
    const pick = candidates[0];
    return { ...pick.p, name: pick.m.name, status: pick.m.status };
  }

  select(id: string, pane: PaneId): void {
    const m = this.markers.get(id);
    if (!m) return;
    this.selected = { id, pane };
    if (id === this.scenario.crafted.revOpen && this.timings.revDetailOpenedAt === null) {
      this.timings.revDetailOpenedAt = performance.now();
    }
    if (pane === 'B' && this.timings.denseEnteredAt !== null && this.timings.click === null) {
      const selectedAt = performance.now();
      this.timings.click = {
        markerId: id,
        pane,
        enteredAt: this.timings.denseEnteredAt,
        selectedAt,
        msFromEnter: Math.round(selectedAt - this.timings.denseEnteredAt),
      };
    }
    this.emitUi();
    this.emitDirty();
  }

  clearSelection(): void {
    this.selected = null;
    this.emitUi();
  }

  /** 撤销流水/记录行点击：把对应区域的窗移动到原标记处并打开详情（回查）。
   *  相机中心向右偏移，让原标记落在详情卡左侧，撤销 ✕ 与卡片同屏可见。 */
  locateMarker(id: string): { pane: PaneId; pos: MarkerClientPos } | null {
    const m = this.markers.get(id);
    if (!m) return null;
    const pane: PaneId = m.regionId === 'd1-dense' ? 'B' : 'A';
    const rect = this.wraps[pane]?.getBoundingClientRect();
    const vw = rect?.width || this.paneSizes[pane].w || 512;
    const scale = 0.9;
    const targetSx = Math.min(196, vw * 0.38); // 标记目标屏幕 x（卡片左缘约在 vw-284）
    const camX = m.x - (targetSx - vw / 2) / scale;
    this.cameras[pane] = { x: camX, y: m.y, scale };
    this.updatePresence(pane);
    this.selected = { id, pane };
    this.emitUi();
    this.emitDirty();
    return { pane, pos: this.project(pane, m) };
  }

  // ------------------------------------------------------------- 紧急可见性像素确认
  urgentWatchId(): string {
    return this.scenario.crafted.urgentD1;
  }

  /** 画布在真实绘制出紧急标记并完成像素取色后上报 */
  confirmUrgent(obs: Omit<UrgentObservation, 'receivedAt' | 'paintedAt' | 'ms'> & { ts: number }): UrgentObservation | null {
    if (this.timings.urgent) return this.timings.urgent;
    const receivedAt = this.timings.batch3ReceivedAt;
    if (receivedAt === null) return null;
    const paintedAt = obs.ts || performance.now();
    const rec: UrgentObservation = {
      markerId: obs.markerId,
      pane: obs.pane,
      receivedAt,
      paintedAt,
      ms: Math.round(paintedAt - receivedAt),
      pixelOk: obs.pixelOk,
      sx: Math.round(obs.sx),
      sy: Math.round(obs.sy),
    };
    this.timings.urgent = rec;
    this.emitUi();
    return rec;
  }

  whenUrgentObserved(timeoutMs = 2000): Promise<UrgentObservation | null> {
    if (this.timings.urgent) return Promise.resolve(this.timings.urgent);
    return new Promise((resolve) => {
      const t0 = performance.now();
      const timer = setInterval(() => {
        if (this.timings.urgent) {
          clearInterval(timer);
          resolve(this.timings.urgent);
        } else if (performance.now() - t0 > timeoutMs) {
          clearInterval(timer);
          resolve(null);
        }
      }, 8);
    });
  }

  // ------------------------------------------------------------- 帧间隔计量
  markFrame(pane: PaneId, ts: number): void {
    this.meters[pane].mark(ts);
  }

  /**
   * 沿脚本路径逐帧驱动指定窗相机（与真实拖拽写同一个 camera 状态、同一条渲染管线）。
   * 直接写相机而不是派发合成拖拽事件：演练中 1s 内的真实鼠标点选会与合成拖拽
   * 共用同一个 pointer 拖拽引用，直接相机驱动可避免互相覆盖。
   */
  async startPathDrive(pane: PaneId, durationMs: number): Promise<GestureReport> {
    const route = PATH_ROUTES[pane];
    const c0 = { ...this.cameras[pane] };
    const scale = c0.scale || route.scale;
    const size = this.paneSizes[pane];
    const rect = this.wraps[pane]?.getBoundingClientRect();
    const viewW = rect?.width || size.w || 512;
    const viewH = rect?.height || size.h || 512;
    this.meters[pane] = new GestureMeter();
    this.meters[pane].begin();
    this.drivesRunning[pane] = true;
    const t0 = performance.now();
    await new Promise<void>((resolve) => {
      const tick = () => {
        const t = Math.min(1, (performance.now() - t0) / durationMs);
        const p = sampleRoute(route.keyframes, t);
        const cam = clampCamera(
          { x: p.x, y: p.y, scale },
          RT_WORLD_WIDTH,
          RT_WORLD_HEIGHT,
          viewW, viewH,
        );
        this.setCamera(pane, cam);
        if (t < 1) {
          requestAnimationFrame(tick);
        } else {
          this.drivesRunning[pane] = false;
          const rep = this.meters[pane].end();
          this.timings.gesture[pane] = rep;
          this.emitUi();
          resolve();
        }
      };
      requestAnimationFrame(tick);
    });
    return this.timings.gesture[pane]!;
  }

  drivesDone(): boolean {
    return !this.drivesRunning.A && !this.drivesRunning.B;
  }

  // ------------------------------------------------------------- 统计 / 报告
  getRegionFreshness(): Array<{
    id: string; name: string; dense: boolean;
    ingested: number; applied: number; fresh: boolean;
    catchUpMs: number | null;
  }> {
    return this.regions.map((r) => {
      const ingested = this.regionIngested.get(r.id) ?? 0;
      const applied = this.regionApplied.get(r.id) ?? 0;
      const cu = this.timings.regionCatchUp[r.id];
      return {
        id: r.id, name: r.name, dense: !!r.dense,
        ingested, applied, fresh: applied >= ingested,
        catchUpMs: cu ? cu.ms : null,
      };
    });
  }

  getCounts(): Counts {
    let active = 0;
    let revoked = 0;
    let urgentActive = 0;
    const byLevel: [number, number, number, number] = [0, 0, 0, 0];
    for (const m of this.markers.values()) {
      byLevel[m.level]++;
      if (m.status === 'revoked') revoked++;
      else {
        active++;
        if (m.level === 3) urgentActive++;
      }
    }
    return {
      total: this.markers.size,
      active,
      revoked,
      urgentActive,
      byLevel,
      applied: this.stats.applied,
      eventsTotal: RT_TOTAL_EVENTS,
      queueLength: this.queue.length,
      staleSkipped: this.stats.staleSkipped,
      typeApplied: { ...this.stats.typeApplied },
      batchesReceived: Object.keys(this.batchReceipts).length,
      drained: this.queue.length === 0 && this.stats.applied === RT_TOTAL_EVENTS,
    };
  }

  getRevocations(): LiveMarkerState[] {
    return [...this.markers.values()]
      .filter((m) => m.status === 'revoked' && m.revokedAt)
      .sort((a, b) => (a.revokedAt!.seq - b.revokedAt!.seq));
  }

  getMarker(id: string): LiveMarkerState | null {
    return this.markers.get(id) ?? null;
  }

  getGestureSummary(): {
    A: GestureReport | null; B: GestureReport | null;
    pooledP95: number; maxP95: number; pooledIntervals: number;
  } {
    const A = this.timings.gesture.A;
    const B = this.timings.gesture.B;
    const all = [...(A?.intervals ?? []), ...(B?.intervals ?? [])].sort((a, b) => a - b);
    let pooledP95 = 0;
    if (all.length) {
      const idx = Math.min(all.length - 1, Math.ceil(0.95 * all.length) - 1);
      pooledP95 = Math.round(all[idx] * 100) / 100;
    }
    return {
      A, B,
      pooledP95,
      maxP95: Math.max(A?.p95 ?? 0, B?.p95 ?? 0),
      pooledIntervals: all.length,
    };
  }

  getReport() {
    return {
      scenario: {
        seed: this.scenario.seed,
        markerCount: this.scenario.expected.markerCount,
        eventCount: this.scenario.expected.eventCount,
        batchSizes: this.scenario.expected.batchSizes,
        expectedRevoked: this.scenario.expected.revokedCount,
        crafted: this.scenario.crafted,
      },
      counts: this.getCounts(),
      freshness: this.getRegionFreshness(),
      batchReceipts: Object.values(this.batchReceipts).map((r) => ({ ...r, receivedAt: Math.round(r.receivedAt * 100) / 100 })),
      batchApplied: [...this.batchApplied],
      timings: {
        ...this.timings,
        resetAt: Math.round(this.timings.resetAt),
        revDetailOpenedAt: this.timings.revDetailOpenedAt ? Math.round(this.timings.revDetailOpenedAt) : null,
        denseEnteredAt: this.timings.denseEnteredAt ? Math.round(this.timings.denseEnteredAt) : null,
        leftR1At: this.timings.leftR1At ? Math.round(this.timings.leftR1At) : null,
        batch3ReceivedAt: this.timings.batch3ReceivedAt ? Math.round(this.timings.batch3ReceivedAt) : null,
      },
      gesture: this.getGestureSummary(),
      presence: this.presence,
      selected: this.selected,
    };
  }
}

export const realtime = new RealtimeController();
