// 与 public/tiles/manifest.json 对应的类型定义
export interface Valve {
  id: string;
  name: string;
  x: number;
  y: number;
  labelDx: number;
  labelDy: number;
}

export interface LevelInfo {
  level: number;
  width: number;
  height: number;
  scale: number; // 0 级像素 / 当前级像素
  cols: number;
  rows: number;
}

export interface LayerInfo {
  id: 'base' | 'pipes';
  name: string;
  format: string;
  levels: LevelInfo[];
}

export interface DrawingInfo {
  id: string;
  title: string;
  seed: number;
  width: number;
  height: number;
  layers: LayerInfo[];
  valves: Valve[];
}

export interface DrillPosition {
  key: string;
  drawingId: string;
  valveId: string;
}

export interface Manifest {
  width: number;
  height: number;
  tileSize: number;
  levels: number;
  pipeFormat: string;
  sharedValveNames: string[];
  closePair: { drawingId: string; valves: string[]; distancePx: number };
  drill: DrillPosition[];
  drawings: DrawingInfo[];
}

export interface Camera {
  x: number; // 视口中心，0 级世界像素
  y: number;
  scale: number; // 屏幕像素 / 世界像素
}

export type LayerVis = Record<'base' | 'pipes', boolean>;

export interface Confirmation {
  id: string;
  at: number;
  phase: string;
  drawingId: string;
  drawingTitle: string;
  valveId: string;
  mode: 'fixed' | 'follow';
  layers: LayerVis;
  scale: number;
  worldX: number;
  worldY: number;
  latencyMs: number | null; // 从选定/锚定到可辨认的耗时
}

export interface DetailAnchor {
  drawingId: string;
  x: number;
  y: number;
  targetValveId: string | null;
  fixed: boolean;
  anchoredAt: number;
}
