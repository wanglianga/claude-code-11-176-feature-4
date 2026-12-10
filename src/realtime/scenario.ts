// 实时标记合成更新剧本（确定性、可重复播放）。
//
// 五批 × 4000 条 = 20000 条事件，事件类型仅含：
//   position（位置变化）/ level（等级变化 0..3）/ revoke（撤销）
//
// 剧本内置题目要求的三类样本（id 固定，便于演练与回查）：
//   1. LM-VER-01 同一标记的版次乱序到达：
//      批次1 到达 v2 -> 批次2 到达 v4 -> 批次3 才到达迟到的 v3（旧版，必须被版本闸丢弃）；
//      最终状态必须停在 v4（level=2, 坐标为 v2 载荷）。
//   2. 两处同名设备：LM-DUP-R1（R1 走廊）与 LM-DUP-D1（D1 密集区）同名
//      “3# 同名排水阀”，但稳定 markerId / 图纸坐标不同；详情永远按 markerId 绑定。
//   3. LM-REV-A 的详情在批次3 撤销到达之前就已打开；撤销后详情仍对应原标记，
//      撤销样式在原坐标就地显示（坐标不变）。
// 另有批次3 第一条事件 LM-URG-D1 的 level->3 紧急变化，落在 B 路径刚进入的 D1
// 密集区当前画面内，用于“到达后 300ms 内实际可见”测量。

export const RT_BATCH_COUNT = 5;
export const RT_BATCH_SIZE = 4000;
export const RT_TOTAL_EVENTS = RT_BATCH_COUNT * RT_BATCH_SIZE; // 20000
export const RT_DRAWING_ID = 'drawing-a';
/** 与 scripts/generate_drawings.py 的 W/H 一致（drawing-a 世界坐标范围） */
export const RT_WORLD_WIDTH = 16384;
export const RT_WORLD_HEIGHT = 12288;

export type RtEventType = 'position' | 'level' | 'revoke';
export type RtLevel = 0 | 1 | 2 | 3;

export interface RtRegion {
  id: string;
  name: string;
  short: string;
  drawingId: string;
  /** 0 级世界像素矩形（含边界），用于“进入/离开区域”判定与追平度量 */
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  dense?: boolean;
  targetCount: number;
}

export interface RtMarkerSeed {
  id: string;
  name: string;
  drawingId: string;
  regionId: string;
  x: number;
  y: number;
  level: RtLevel;
  crafted?: string;
}

export interface RtEvent {
  /** 全局到达序号 0..19999（批次内顺序即到达顺序） */
  seq: number;
  /** 批次号 1..5 */
  batch: number;
  regionId: string;
  markerId: string;
  type: RtEventType;
  /** 该标记的逻辑版次；乱序样本中会出现 2/4/3 的到达顺序 */
  version: number;
  x?: number;
  y?: number;
  level?: RtLevel;
  reason?: string;
  /** 剧本标记（仅合成样本使用） */
  tag?: string;
}

export interface RtCraftedIds {
  ooo: string;
  dupR1: string;
  dupD1: string;
  revOpen: string;
  urgentD1: string;
  clickD1: string;
  revD1: string;
}

export interface RtExpected {
  markerCount: number;
  eventCount: number;
  batchSizes: number[];
  revokedCount: number;
  activeCount: number;
  genericRevoked: number;
  /** 批次3 首条事件的全局 seq（紧急事件） */
  urgentSeq: number;
  oooFinalVersion: number;
  oooFinalLevel: RtLevel;
  oooFinalX: number;
  oooFinalY: number;
}

export interface RtScenario {
  seed: number;
  drawingId: string;
  regions: RtRegion[];
  markers: RtMarkerSeed[];
  batches: RtEvent[][];
  crafted: RtCraftedIds;
  expected: RtExpected;
}

/** 确定性 PRNG（mulberry32） */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const REVOKE_REASONS = [
  '检修计划停用（合成）',
  '设备报废登记（合成）',
  '管线改造拆除（合成）',
  '计量异常冻结（合成）',
  '巡检判定隔离（合成）',
];

// 区域定义与 marker 配额合计 1488
export const RT_REGIONS: RtRegion[] = [
  { id: 'r1-corridor', name: 'A-北区巡检走廊', short: '北廊', drawingId: RT_DRAWING_ID, x0: 2300, y0: 2200, x1: 4100, y1: 4100, targetCount: 48 },
  { id: 'd1-dense', name: 'A-东区密集管廊', short: '密区', drawingId: RT_DRAWING_ID, x0: 11000, y0: 3300, x1: 13800, y1: 5300, dense: true, targetCount: 960 },
  { id: 'r2-central', name: 'A-中区枢纽', short: '中枢', drawingId: RT_DRAWING_ID, x0: 6000, y0: 4800, x1: 9000, y1: 7200, targetCount: 140 },
  { id: 'r3-south', name: 'A-南区管网', short: '南网', drawingId: RT_DRAWING_ID, x0: 3800, y0: 9600, x1: 6800, y1: 11600, targetCount: 120 },
  { id: 'r4-east', name: 'A-东区干管', short: '东干', drawingId: RT_DRAWING_ID, x0: 11800, y0: 5600, x1: 14200, y1: 7600, targetCount: 120 },
  { id: 'r5-west', name: 'A-西区支管', short: '西支', drawingId: RT_DRAWING_ID, x0: 1400, y0: 5600, x1: 3400, y1: 7400, targetCount: 80 },
  { id: 'r6-north', name: 'A-北区枢纽', short: '北枢', drawingId: RT_DRAWING_ID, x0: 8000, y0: 1600, x1: 10000, y1: 2800, targetCount: 60 },
];

const CRAFTED: RtMarkerSeed[] = [
  { id: 'LM-VER-01', name: '乱序版次阀·甲', drawingId: RT_DRAWING_ID, regionId: 'r1-corridor', x: 3260, y: 3060, level: 0, crafted: 'ooo' },
  { id: 'LM-REV-A', name: '检修撤销阀·A', drawingId: RT_DRAWING_ID, regionId: 'r1-corridor', x: 3050, y: 3450, level: 1, crafted: 'rev-open' },
  { id: 'LM-DUP-R1', name: '3# 同名排水阀', drawingId: RT_DRAWING_ID, regionId: 'r1-corridor', x: 3700, y: 3300, level: 1, crafted: 'dup-r1' },
  { id: 'LM-URG-D1', name: '紧急告警阀·D1', drawingId: RT_DRAWING_ID, regionId: 'd1-dense', x: 11250, y: 3500, level: 0, crafted: 'urgent' },
  { id: 'LM-CLICK-D1', name: '密集区有效阀·C', drawingId: RT_DRAWING_ID, regionId: 'd1-dense', x: 11500, y: 3720, level: 0, crafted: 'click' },
  { id: 'LM-REV-D1', name: '密集区撤销阀·D', drawingId: RT_DRAWING_ID, regionId: 'd1-dense', x: 11350, y: 3900, level: 1, crafted: 'rev-d1' },
  { id: 'LM-DUP-D1', name: '3# 同名排水阀', drawingId: RT_DRAWING_ID, regionId: 'd1-dense', x: 12700, y: 4050, level: 2, crafted: 'dup-d1' },
];

const CRAFTED_IDS: RtCraftedIds = {
  ooo: 'LM-VER-01',
  dupR1: 'LM-DUP-R1',
  dupD1: 'LM-DUP-D1',
  revOpen: 'LM-REV-A',
  urgentD1: 'LM-URG-D1',
  clickD1: 'LM-CLICK-D1',
  revD1: 'LM-REV-D1',
};

const GENERIC_REVOKED_TOTAL = 208;
// 每批普通填充中安排的通用撤销条数（合计 208）
const REVOKE_QUOTA_BY_BATCH: Record<number, number> = { 1: 0, 2: 36, 3: 96, 4: 42, 5: 34 };

function buildMarkers(rng: () => number): RtMarkerSeed[] {
  const markers = [...CRAFTED];
  const craftedByRegion = new Map<string, number>();
  for (const c of CRAFTED) craftedByRegion.set(c.regionId, (craftedByRegion.get(c.regionId) ?? 0) + 1);

  for (const region of RT_REGIONS) {
    const craftedHere = craftedByRegion.get(region.id) ?? 0;
    const fill = region.targetCount - craftedHere;
    const pad = 70;
    const w = region.x1 - region.x0 - pad * 2;
    const h = region.y1 - region.y0 - pad * 2;
    // 网格行列按区域形状与数量取整，再加确定性抖动
    const cols = Math.max(1, Math.round(Math.sqrt(fill * (w / h))));
    const rows = Math.max(1, Math.ceil(fill / cols));
    let n = 0;
    for (let r = 0; r < rows && n < fill; r++) {
      for (let c = 0; c < cols && n < fill; c++) {
        const gx = region.x0 + pad + ((c + 0.5) / cols) * w;
        const gy = region.y0 + pad + ((r + 0.5) / rows) * h;
        const jx = (rng() - 0.5) * (w / cols) * 0.55;
        const jy = (rng() - 0.5) * (h / rows) * 0.55;
        const x = Math.round(Math.min(region.x1 - 30, Math.max(region.x0 + 30, gx + jx)));
        const y = Math.round(Math.min(region.y1 - 30, Math.max(region.y0 + 30, gy + jy)));
        const code = region.id.split('-')[0].toUpperCase();
        const id = `LM-${code}-${String(n + 1).padStart(4, '0')}`;
        // 初始全部为正常 L0：紧急/关注/警告等级全部由五批更新流产生，
        // 保证“眼前紧急变化”是流带来的状态跃迁，而不是种子随机初始值。
        markers.push({
          id,
          name: `${region.short}设备-${String(n + 1).padStart(3, '0')}`,
          drawingId: RT_DRAWING_ID,
          regionId: region.id,
          x,
          y,
          level: 0,
        });
        n++;
      }
    }
  }
  return markers;
}

function weightedRegionForBatch(batch: number, rng: () => number, regions: RtRegion[]): string {
  // 批次3 集中冲击刚进入的 D1 与刚离开的 R1；其余批次接近均匀铺开
  const weights = new Map<string, number>();
  for (const r of regions) {
    let w = 1;
    if (batch === 3) {
      if (r.id === 'd1-dense') w = 5.5;
      else if (r.id === 'r1-corridor') w = 1.6;
      else w = 0.9;
    } else if (r.dense) {
      w = 1.4;
    }
    weights.set(r.id, w);
  }
  const total = [...weights.values()].reduce((a, b) => a + b, 0);
  let roll = rng() * total;
  for (const r of regions) {
    roll -= weights.get(r.id)!;
    if (roll <= 0) return r.id;
  }
  return regions[0].id;
}

export function buildScenario(seed = 17604): RtScenario {
  const rng = mulberry32(seed);
  const regions = RT_REGIONS;
  const markers = buildMarkers(rng);
  const markerById = new Map(markers.map((m) => [m.id, m]));
  const craftedIds = new Set(CRAFTED.map((c) => c.id));
  const generic = markers.filter((m) => !craftedIds.has(m.id));

  // ---- 撤销计划：从通用标记中无放回抽取，按批次配额分配（批次3 偏向 D1/R1）----
  const revokeBatchOf = new Map<string, number>();
  const revokePlan: Record<number, string[]> = { 1: [], 2: [], 3: [], 4: [], 5: [] };
  for (const batch of [2, 3, 4, 5]) {
    const quota = REVOKE_QUOTA_BY_BATCH[batch];
    const candidates = generic.filter((m) => !revokeBatchOf.has(m.id));
    const picked: RtMarkerSeed[] = [];
    while (picked.length < quota && candidates.length) {
      // 加权抽样：批次3 让 D1/R1 占比更高
      const weighted: Array<{ m: RtMarkerSeed; w: number }> = candidates.map((m) => {
        let w = 1;
        if (batch === 3) {
          if (m.regionId === 'd1-dense') w = 6;
          else if (m.regionId === 'r1-corridor') w = 2.2;
        }
        return { m, w };
      });
      const total = weighted.reduce((a, z) => a + z.w, 0);
      let roll = rng() * total;
      let idx = 0;
      for (; idx < weighted.length; idx++) {
        roll -= weighted[idx].w;
        if (roll <= 0) break;
      }
      idx = Math.min(idx, weighted.length - 1);
      const [chosen] = weighted.splice(idx, 1);
      const ci = candidates.indexOf(chosen.m);
      if (ci >= 0) candidates.splice(ci, 1);
      picked.push(chosen.m);
      revokeBatchOf.set(chosen.m.id, batch);
      revokePlan[batch].push(chosen.m.id);
    }
  }

  // 生成器跟踪每个标记的当前坐标/等级/版次（仅用于产出连贯的合成载荷）
  const posOf = new Map<string, { x: number; y: number }>(markers.map((m) => [m.id, { x: m.x, y: m.y }]));
  const levelOf = new Map<string, RtLevel>(markers.map((m) => [m.id, m.level]));
  const versionOf = new Map<string, number>(markers.map((m) => [m.id, 1]));
  const nextVersion = (id: string): number => {
    const v = (versionOf.get(id) ?? 1) + 1;
    versionOf.set(id, v);
    return v;
  };

  const batches: RtEvent[][] = [[], [], [], [], []];
  const push = (batch: number, e: Omit<RtEvent, 'seq' | 'batch'>): RtEvent => {
    // seq 在五批全部组装后按“批次顺序 + 批内顺序”统一编号（真实到达顺序）
    const full: RtEvent = { ...e, seq: 0, batch };
    batches[batch - 1].push(full);
    return full;
  };

  // ---- 强制的剧本样本事件（顺序即到达顺序）----
  // 批次1：LM-VER-01 的 v2（位置更新）先到
  push(1, {
    regionId: 'r1-corridor', markerId: CRAFTED_IDS.ooo, type: 'position', version: 2,
    x: 3240, y: 3080, tag: 'ooo-v2',
  });
  versionOf.set(CRAFTED_IDS.ooo, 2);
  posOf.set(CRAFTED_IDS.ooo, { x: 3240, y: 3080 });

  // 批次2：v4（等级升到 2 警告）先于迟到的 v3 到达
  push(2, {
    regionId: 'r1-corridor', markerId: CRAFTED_IDS.ooo, type: 'level', version: 4,
    level: 2, tag: 'ooo-v4',
  });
  versionOf.set(CRAFTED_IDS.ooo, 4);
  levelOf.set(CRAFTED_IDS.ooo, 2);

  // 批次3 开头：紧急变化（全批次第一条 = 全局 seq 8000）
  push(3, {
    regionId: 'd1-dense', markerId: CRAFTED_IDS.urgentD1, type: 'level', version: 2,
    level: 3, tag: 'urgent-b3',
  });
  versionOf.set(CRAFTED_IDS.urgentD1, 2);
  levelOf.set(CRAFTED_IDS.urgentD1, 3);

  // 详情早已打开的 LM-REV-A 在此刻被撤销（R1，刚离开的区域）
  push(3, {
    regionId: 'r1-corridor', markerId: CRAFTED_IDS.revOpen, type: 'revoke', version: 2,
    reason: REVOKE_REASONS[0], tag: 'rev-open-b3',
  });
  versionOf.set(CRAFTED_IDS.revOpen, 2);

  // D1 密集区中的一条撤销记录（批次3 同时改动刚进入的密集区）
  push(3, {
    regionId: 'd1-dense', markerId: CRAFTED_IDS.revD1, type: 'revoke', version: 2,
    reason: REVOKE_REASONS[2], tag: 'rev-d1-b3',
  });
  versionOf.set(CRAFTED_IDS.revD1, 2);

  // 迟到的旧版 v3（等级 0）——版本闸必须丢弃，最终仍为 v4/level2
  push(3, {
    regionId: 'r1-corridor', markerId: CRAFTED_IDS.ooo, type: 'level', version: 3,
    level: 0, tag: 'ooo-v3-late',
  });

  // 批次4/5：同名设备与密集区有效标记的后续等级变化（验证详情持续绑定原标记）
  push(4, {
    regionId: 'r1-corridor', markerId: CRAFTED_IDS.dupR1, type: 'level', version: 2,
    level: 2, tag: 'dup-r1-b4',
  });
  versionOf.set(CRAFTED_IDS.dupR1, 2);
  levelOf.set(CRAFTED_IDS.dupR1, 2);
  push(4, {
    regionId: 'd1-dense', markerId: CRAFTED_IDS.clickD1, type: 'level', version: 2,
    level: 1, tag: 'click-b4',
  });
  versionOf.set(CRAFTED_IDS.clickD1, 2);
  levelOf.set(CRAFTED_IDS.clickD1, 1);

  push(5, {
    regionId: 'd1-dense', markerId: CRAFTED_IDS.dupD1, type: 'level', version: 3,
    level: 1, tag: 'dup-d1-b5',
  });
  versionOf.set(CRAFTED_IDS.dupD1, 3);
  levelOf.set(CRAFTED_IDS.dupD1, 1);
  push(5, {
    regionId: 'd1-dense', markerId: CRAFTED_IDS.urgentD1, type: 'level', version: 3,
    level: 2, tag: 'urgent-b5-deescalate',
  });
  versionOf.set(CRAFTED_IDS.urgentD1, 3);
  levelOf.set(CRAFTED_IDS.urgentD1, 2);

  // ---- 普通事件填充：每批严格 4000 条；撤销按均匀槽位插入 ----
  const rotation = [...generic].sort(() => rng() - 0.5);
  let rotCursor = 0;
  for (let b = 1; b <= RT_BATCH_COUNT; b++) {
    const batchArr = batches[b - 1];
    const forcedCount = batchArr.length;
    const need = RT_BATCH_SIZE - forcedCount;
    const revokeIds = revokePlan[b];
    const revokeTargetSlots = new Map<number, string>();
    revokeIds.forEach((id, k) => {
      const slot = Math.floor(((k + 1) * need) / (revokeIds.length + 1));
      revokeTargetSlots.set(slot, id);
    });

    for (let slot = 0; slot < need; slot++) {
      const revId = revokeTargetSlots.get(slot);
      if (revId) {
        const m = markerById.get(revId)!;
        push(b, {
          regionId: m.regionId, markerId: revId, type: 'revoke', version: nextVersion(revId),
          reason: REVOKE_REASONS[Math.floor(rng() * REVOKE_REASONS.length)],
        });
        continue;
      }

      // 选一个本批次尚未撤销的通用标记：批次3 按区域权重，其余轮转铺开
      let m: RtMarkerSeed;
      if (b === 3 || rng() < 0.35) {
        const regionId = weightedRegionForBatch(b, rng, regions);
        const pool = generic.filter((g) => g.regionId === regionId && (revokeBatchOf.get(g.id) ?? 99) > b);
        const fallback = generic.filter((g) => (revokeBatchOf.get(g.id) ?? 99) > b);
        const pool2 = pool.length ? pool : fallback;
        m = pool2[Math.floor(rng() * pool2.length)];
      } else {
        // 轮转游标跳过本批已撤销标记
        let guard = 0;
        do {
          m = rotation[rotCursor % rotation.length];
          rotCursor++;
          guard++;
        } while ((revokeBatchOf.get(m.id) ?? 99) <= b && guard < rotation.length * 2);
      }

      const roll = rng();
      if (roll < 0.55) {
        // 位置变化：在所属区域矩形内做小步游走
        const region = regions.find((r) => r.id === m.regionId)!;
        const cur = posOf.get(m.id)!;
        const nx = Math.round(Math.min(region.x1 - 24, Math.max(region.x0 + 24, cur.x + (rng() - 0.5) * 96)));
        const ny = Math.round(Math.min(region.y1 - 24, Math.max(region.y0 + 24, cur.y + (rng() - 0.5) * 96)));
        posOf.set(m.id, { x: nx, y: ny });
        push(b, { regionId: m.regionId, markerId: m.id, type: 'position', version: nextVersion(m.id), x: nx, y: ny });
      } else {
        // 等级变化：保证与当前等级不同
        const curLevel = levelOf.get(m.id) ?? m.level;
        const choices: RtLevel[] = ([0, 1, 2, 3] as RtLevel[]).filter((l) => l !== curLevel);
        // 低等级变化更常见
        const weights = choices.map((l) => (l === 0 ? 0.34 : l === 1 ? 0.34 : l === 2 ? 0.22 : 0.1));
        const sum = weights.reduce((a, z) => a + z, 0);
        let r2 = rng() * sum;
        let level: RtLevel = choices[0];
        for (let i = 0; i < choices.length; i++) {
          r2 -= weights[i];
          if (r2 <= 0) { level = choices[i]; break; }
        }
        levelOf.set(m.id, level);
        push(b, { regionId: m.regionId, markerId: m.id, type: 'level', version: nextVersion(m.id), level });
      }
    }
  }

  // 按真实到达顺序（批次 1→5，批内数组顺序）分配全局 seq
  let globalSeq = 0;
  for (const b of batches) {
    for (const e of b) e.seq = globalSeq++;
  }

  // 校验（构建期不变量，失败即抛，避免剧本与演练口径不一致）
  if (globalSeq !== RT_TOTAL_EVENTS) throw new Error(`scenario event count ${globalSeq} != ${RT_TOTAL_EVENTS}`);
  const batchSizes = batches.map((b) => b.length);
  if (batchSizes.some((n) => n !== RT_BATCH_SIZE)) throw new Error(`bad batch sizes ${batchSizes.join(',')}`);
  if (batches[2][0].tag !== 'urgent-b3' || batches[2][0].seq !== RT_BATCH_SIZE * 2) {
    throw new Error(`batch3 first event must be urgent at seq ${RT_BATCH_SIZE * 2}, got tag=${batches[2][0].tag} seq=${batches[2][0].seq}`);
  }
  const revokedCount = revokePlan[1].length + revokePlan[2].length + revokePlan[3].length + revokePlan[4].length + revokePlan[5].length + 2;

  return {
    seed,
    drawingId: RT_DRAWING_ID,
    regions,
    markers,
    batches,
    crafted: CRAFTED_IDS,
    expected: {
      markerCount: markers.length,
      eventCount: RT_TOTAL_EVENTS,
      batchSizes,
      revokedCount,
      activeCount: markers.length - revokedCount,
      genericRevoked: GENERIC_REVOKED_TOTAL,
      urgentSeq: RT_BATCH_SIZE * 2,
      oooFinalVersion: 4,
      oooFinalLevel: 2,
      oooFinalX: 3240,
      oooFinalY: 3080,
    },
  };
}

let cached: RtScenario | null = null;
/** 单例确定性剧本（20k 事件构建一次，回放只重置运行时状态） */
export function getScenario(): RtScenario {
  if (!cached) cached = buildScenario();
  return cached;
}

/** 供 Node 脚本 / 演练独立核对的纯数据摘要 */
export function scenarioSummary(s: RtScenario) {
  const typeCounts = { position: 0, level: 0, revoke: 0 };
  for (const b of s.batches) for (const e of b) typeCounts[e.type]++;
  return {
    seed: s.seed,
    markerCount: s.expected.markerCount,
    eventCount: s.expected.eventCount,
    batchSizes: s.expected.batchSizes,
    revokedCount: s.expected.revokedCount,
    activeCount: s.expected.activeCount,
    typeCounts,
    regions: s.regions.map((r) => ({ id: r.id, name: r.name, count: s.markers.filter((m) => m.regionId === r.id).length, rect: [r.x0, r.y0, r.x1, r.y1] })),
    crafted: s.crafted,
  };
}
