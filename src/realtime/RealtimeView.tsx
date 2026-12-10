import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { TileStore } from '../tile/store';
import TileView from '../tile/TileView';
import { metrics } from '../metrics';
import { clampCamera } from '../geo';
import { RT_BATCH_COUNT, RT_BATCH_SIZE } from './scenario';
import {
  realtime as controller,
  type PaneId,
} from './engine';

const LEVEL_LABEL = ['正常', '关注', '警告', '紧急'] as const;
const LEVEL_COLOR = ['#27b89b', '#e8a33d', '#f07d2a', '#e5322d'] as const;

// ---------------------------------------------------------------- 实时标记画布
function LiveMarkerCanvas({ pane }: { pane: PaneId }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sizeRef = useRef({ w: 0, h: 0, dpr: 1 });
  const rafRef = useRef(0);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const { w, h, dpr } = sizeRef.current;
    if (w === 0 || h === 0) return;
    const cam = controller.cameras[pane];
    const tNow = performance.now();

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const toScreen = (x: number, y: number) => ({
      sx: (x - cam.x) * cam.scale + w / 2,
      sy: (y - cam.y) * cam.scale + h / 2,
    });

    // 区域追平中的警示底纹（“还没追上当前状态，不能据此下结论”）
    for (const rf of controller.getRegionFreshness()) {
      if (rf.fresh || rf.applied === 0) continue;
      const r = controller.regions.find((z) => z.id === rf.id)!;
      const a = toScreen(r.x0, r.y0);
      const b = toScreen(r.x1, r.y1);
      const rx = Math.min(a.sx, b.sx);
      const ry = Math.min(a.sy, b.sy);
      const rw = Math.abs(b.sx - a.sx);
      const rh = Math.abs(b.sy - a.sy);
      if (rx > w || ry > h || rx + rw < 0 || ry + rh < 0) continue;
      ctx.fillStyle = 'rgba(232,163,61,0.10)';
      ctx.fillRect(rx, ry, rw, rh);
      ctx.save();
      ctx.strokeStyle = 'rgba(232,163,61,0.9)';
      ctx.lineWidth = 2;
      ctx.setLineDash([10, 6]);
      ctx.strokeRect(rx + 1, ry + 1, rw - 2, rh - 2);
      ctx.restore();
    }

    const selected = controller.selected;
    const urgentId = controller.urgentWatchId();
    let urgentScreen: { sx: number; sy: number } | null = null;

    for (const m of controller.markers.values()) {
      const { sx, sy } = toScreen(m.x, m.y);
      if (sx < -40 || sx > w + 40 || sy < -40 || sy > h + 40) continue;

      const isSelected = selected?.id === m.id && selected.pane === pane;
      const isUrgent = m.id === urgentId && m.status === 'active' && m.level === 3;
      if (isUrgent) urgentScreen = { sx, sy };

      if (m.status === 'revoked') {
        // 撤销：原坐标就地显示灰色 ✕ 标记，不消失、不移动
        ctx.beginPath();
        ctx.arc(sx, sy, 7, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(120,128,142,0.92)';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = 'rgba(255,255,255,0.95)';
        ctx.stroke();
        ctx.strokeStyle = '#2b3140';
        ctx.lineWidth = 2.4;
        ctx.beginPath();
        ctx.moveTo(sx - 3.6, sy - 3.6);
        ctx.lineTo(sx + 3.6, sy + 3.6);
        ctx.moveTo(sx + 3.6, sy - 3.6);
        ctx.lineTo(sx - 3.6, sy + 3.6);
        ctx.stroke();
      } else {
        const color = LEVEL_COLOR[m.level];
        if (m.level === 3) {
          // 紧急：扩散脉冲环
          const pulse = (tNow % 900) / 900;
          ctx.beginPath();
          ctx.arc(sx, sy, 8 + pulse * 16, 0, Math.PI * 2);
          ctx.strokeStyle = `rgba(229,50,45,${0.55 * (1 - pulse)})`;
          ctx.lineWidth = 3;
          ctx.stroke();
        }
        // 白色 halo 保证在浅色底图上可辨
        ctx.beginPath();
        ctx.arc(sx, sy, m.level === 3 ? 8 : 6.5, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(sx, sy, m.level === 3 ? 6.2 : 4.6, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
        if (m.level === 3) {
          ctx.lineWidth = 1.5;
          ctx.strokeStyle = '#7a1210';
          ctx.stroke();
        }
      }

      if (isSelected) {
        ctx.beginPath();
        ctx.arc(sx, sy, 13, 0, Math.PI * 2);
        ctx.strokeStyle = '#4f8cff';
        ctx.lineWidth = 2.5;
        ctx.stroke();
      }

      // 仅给剧本样本 / 选中 / 紧急标记画文字标签，避免 1488 个标签拖慢帧
      const showLabel = !!m.tag || isSelected || (m.level === 3 && m.status === 'active');
      if (showLabel) {
        const text = m.tag === 'urgent' ? `紧急 ${m.name}` : m.name;
        ctx.font = '700 11px "PingFang SC","Microsoft YaHei",sans-serif';
        const tw = ctx.measureText(text).width;
        const lx = sx - tw / 2 - 7;
        const ly = sy - 26;
        ctx.fillStyle = m.status === 'revoked' ? 'rgba(70,76,90,0.92)' : 'rgba(255,255,255,0.94)';
        roundRect(ctx, lx, ly - 12, tw + 14, 18, 5);
        ctx.fill();
        ctx.strokeStyle = m.status === 'revoked' ? '#8a93a6' : LEVEL_COLOR[m.level];
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.fillStyle = m.status === 'revoked' ? '#e6ebf5' : '#1d2330';
        ctx.fillText(text, lx + 7, ly + 1);
      }
    }

    // 紧急变化像素级“实际可见”确认（同一帧绘制后立即取色，无异步）
    if (urgentScreen && !controller.timings.urgent && controller.timings.batch3ReceivedAt !== null) {
      const { dpr: dd } = sizeRef.current;
      const cx = Math.round(urgentScreen.sx * dd);
      const cy = Math.round(urgentScreen.sy * dd);
      const r = Math.max(6, Math.round(7 * dd));
      let pixelOk = false;
      try {
        const img = ctx.getImageData(cx - r, cy - r, r * 2 + 1, r * 2 + 1);
        let reds = 0;
        for (let i = 0; i < img.data.length; i += 4) {
          if (img.data[i] > 170 && img.data[i + 1] < 120 && img.data[i + 2] < 120) reds++;
        }
        pixelOk = reds > 18;
      } catch {
        pixelOk = false;
      }
      if (pixelOk) {
        controller.confirmUrgent({
          markerId: urgentId, pane, sx: urgentScreen.sx, sy: urgentScreen.sy,
          pixelOk: true, ts: tNow,
        });
      }
    }

    controller.markFrame(pane, tNow);
  }, [pane]);

  const schedule = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      draw();
    });
  }, [draw]);

  useEffect(() => {
    const canvas = canvasRef.current!;
    const wrap = canvas.parentElement!;
    const ro = new ResizeObserver(() => {
      const rect = wrap.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      sizeRef.current = { w: rect.width, h: rect.height, dpr };
      canvas.width = Math.round(rect.width * dpr);
      canvas.height = Math.round(rect.height * dpr);
      canvas.style.width = `${rect.width}px`;
      canvas.style.height = `${rect.height}px`;
      controller.setPaneSize(pane, rect.width, rect.height, dpr);
      schedule();
    });
    ro.observe(wrap);
    const offDirty = controller.subscribeDirty(schedule);
    return () => {
      ro.disconnect();
      offDirty();
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    };
  }, [pane, schedule]);

  const cam = controller.cameras[pane];
  useEffect(() => {
    schedule();
  }, [cam, schedule]);

  return <canvas ref={canvasRef} className="rt-marker-canvas" data-testid={`rt-canvas-${pane}`} />;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// ---------------------------------------------------------------- 标记详情卡（始终绑定稳定 markerId）
function MarkerDetailCard({ pane }: { pane: PaneId }) {
  const sel = controller.selected;
  const m = sel ? controller.getMarker(sel.id) : null;
  if (!sel || !m || sel.pane !== pane) return null;
  const region = controller.regions.find((r) => r.id === m.regionId);
  const revoked = m.status === 'revoked' && m.revokedAt;
  return (
    <div
      className={`rt-detail-card${revoked ? ' is-revoked' : ''}`}
      data-testid="rt-detail-card"
      data-marker-id={m.id}
      data-status={m.status}
    >
      <div className="rt-detail-head">
        <span className="rt-detail-name">{m.name}</span>
        <button className="rt-detail-close" data-testid="rt-detail-close" onClick={() => controller.clearSelection()}>×</button>
      </div>
      <div className="rt-detail-id" data-testid="rt-detail-id">{m.id}</div>
      <div className="rt-detail-row"><span>所属图纸</span><b>{m.drawingId}（图册 A）</b></div>
      <div className="rt-detail-row"><span>所属区域</span><b>{region?.name ?? m.regionId}</b></div>
      <div className="rt-detail-row"><span>原坐标</span><b data-testid="rt-detail-coords">({Math.round(m.x)}, {Math.round(m.y)})</b></div>
      <div className="rt-detail-row">
        <span>当前版次</span>
        <b data-testid="rt-detail-version">v{m.version}{m.staleVersions > 0 ? `（已丢弃乱序旧版 ×${m.staleVersions}）` : ''}</b>
      </div>
      <div className="rt-detail-row">
        <span>等级</span>
        <b style={{ color: LEVEL_COLOR[m.level] }} data-testid="rt-detail-level">
          L{m.level} · {LEVEL_LABEL[m.level]}
        </b>
      </div>
      <div className="rt-detail-row">
        <span>状态</span>
        {revoked ? (
          <b className="rt-revoked-text" data-testid="rt-detail-status">已撤销（第 {m.revokedAt!.batch} 批 · seq {m.revokedAt!.seq}）</b>
        ) : (
          <b className="rt-active-text" data-testid="rt-detail-status">当前有效</b>
        )}
      </div>
      {revoked && (
        <div className="rt-revoke-note" data-testid="rt-revoke-note">
          撤销原因：{m.revokedAt!.reason}。撤销标记保留在原坐标，详情仍对应本标记 {m.id}。
        </div>
      )}
      {m.history.length > 0 && (
        <div className="rt-history">
          <div className="rt-history-title">最近变更（{m.appliedEvents} 次已应用）</div>
          {[...m.history].slice(-5).reverse().map((e) => (
            <div className="rt-history-row" key={e.seq}>
              <span>第{e.batch}批</span>
              <span>{e.type}</span>
              <span>v{e.version}</span>
              <span>#{e.seq}</span>
            </div>
          ))}
        </div>
      )}
      <button
        className="primary rt-locate-btn"
        data-testid="rt-detail-locate"
        onClick={() => controller.locateMarker(m.id)}
      >在图上定位原标记</button>
    </div>
  );
}

// ---------------------------------------------------------------- 单路径窗
interface PaneProps {
  pane: PaneId;
  title: string;
  pathLabel: string;
  store: TileStore;
}

const RealtimePane = memo(function RealtimePane({ pane, title, pathLabel, store }: PaneProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ x: number; y: number; cam: { x: number; y: number; scale: number }; moved: boolean } | null>(null);
  useSyncExternalStore(controller.subscribeUi, controller.getUiVersion);
  // 路径驱动时相机每帧变化，单独订阅以保证该窗地图/标记逐帧重绘
  const cam = useSyncExternalStore(
    controller.subscribeCamera,
    () => controller.cameras[pane],
  );
  const freshness = controller.getRegionFreshness();
  const psize = controller.paneSizes[pane];
  const vw = psize.w || 512;
  const vh = psize.h || 512;
  const staleRegions = freshness.filter((f) => {
    if (f.fresh || f.applied === 0) return false;
    const r = controller.regions.find((z) => z.id === f.id)!;
    const rx0 = (r.x0 - cam.x) * cam.scale + vw / 2;
    const rx1 = (r.x1 - cam.x) * cam.scale + vw / 2;
    const ry0 = (r.y0 - cam.y) * cam.scale + vh / 2;
    const ry1 = (r.y1 - cam.y) * cam.scale + vh / 2;
    return rx1 > 0 && rx0 < vw && ry1 > 0 && ry0 < vh;
  });
  const gesture = controller.timings.gesture[pane];

  useEffect(() => {
    controller.registerWrap(pane, wrapRef.current);
    return () => controller.registerWrap(pane, null);
  }, [pane]);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    try {
      (e.target as Element).setPointerCapture?.(e.pointerId);
    } catch {
      // 合成事件 pointerId 可能无法捕获，拖拽逻辑不依赖捕获
    }
    dragRef.current = { x: e.clientX, y: e.clientY, cam: { ...controller.cameras[pane] }, moved: false };
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true;
    const rect = wrapRef.current!.getBoundingClientRect();
    controller.setCamera(pane, clampCamera(
      { x: d.cam.x - dx / d.cam.scale, y: d.cam.y - dy / d.cam.scale, scale: d.cam.scale },
      store.manifest.width, store.manifest.height, rect.width, rect.height,
    ));
  };
  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    dragRef.current = null;
    if (!d || d.moved) return;
    const hit = controller.hitTestClient(pane, e.clientX, e.clientY);
    if (hit) controller.select(hit.id, pane);
  };

  return (
    <div className="rt-pane" data-testid={`rt-pane-${pane}`}>
      <div className="panel-head rt-pane-head">
        <span className="title">{title}</span>
        <span className="badge rt-path-badge">{pathLabel}</span>
        {staleRegions.length > 0 ? (
          <span
            className="badge loading"
            data-testid={`rt-stale-badge-${pane}`}
            title={staleRegions.map((r) => `${r.name} ${r.applied}/${r.ingested}`).join('；')}
          >区域追平中…</span>
        ) : (
          <span className="badge ready">区域已追平</span>
        )}
        <span className={`badge ${gesture && gesture.p95 <= 55 ? 'ready' : 'loading'}`} data-testid={`rt-p95-badge-${pane}`}>
          帧p95 {gesture ? `${gesture.p95.toFixed(1)}ms` : '—'}
        </span>
      </div>
      <div
        ref={wrapRef}
        className="rt-map-wrap tile-wrap"
        data-testid={`rt-map-wrap-${pane}`}
        style={{ touchAction: 'none', cursor: 'grab' }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
      >
        <TileView
          store={store}
          drawingId={controller.scenario.drawingId}
          camera={cam}
          layers={{ base: true, pipes: true }}
          priority="lo"
          onFrameEnd={(t) => metrics.markFrame('overview', t)}
        />
        <LiveMarkerCanvas pane={pane} />
        <div className="crosshair" />
        <div className="hud rt-hud">
          <span>路径 {pane}</span>
          <span>倍率 <b>{(cam.scale * 100).toFixed(0)}%</b></span>
          <span>中心 <b>({Math.round(cam.x)}, {Math.round(cam.y)})</b></span>
        </div>
        {staleRegions.map((r) => (
          <div
            className="rt-stale-banner"
            key={r.id}
            data-testid={`rt-stale-banner-${r.id}`}
            data-pane={pane}
          >
            ⚠ {r.name} 正在接收第 {controller.getCounts().batchesReceived} 批更新（已应用 {r.applied}/{r.ingested}），
            追上当前状态前<b>不能据此下结论</b>
          </div>
        ))}
        <MarkerDetailCard pane={pane} />
      </div>
    </div>
  );
});

// ---------------------------------------------------------------- 底部统计 / 流水 / 撤销回查
type LedgerTab = 'stats' | 'events' | 'revokes';

function Ledger() {
  const [tab, setTab] = useState<LedgerTab>('revokes');
  useSyncExternalStore(controller.subscribeUi, controller.getUiVersion);
  const counts = controller.getCounts();
  const freshness = controller.getRegionFreshness();
  const revocations = useMemo(() => controller.getRevocations(), [counts.revoked, counts.applied]);
  const recent = controller.recentEvents;

  return (
    <div className="rt-ledger" data-testid="rt-ledger">
      <div className="rt-ledger-left">
        <div className="rt-stat-chips">
          <div className="rt-chip"><span>设备总数</span><b data-testid="rt-stat-total">{counts.total}</b></div>
          <div className="rt-chip good"><span>当前有效</span><b data-testid="rt-stat-active">{counts.active}</b></div>
          <div className="rt-chip bad"><span>已撤销</span><b data-testid="rt-stat-revoked">{counts.revoked}</b></div>
          <div className="rt-chip urgent"><span>紧急 L3</span><b data-testid="rt-stat-urgent">{counts.urgentActive}</b></div>
          <div className="rt-chip"><span>已应用事件</span><b data-testid="rt-stat-applied">{counts.applied}/{counts.eventsTotal}</b></div>
          <div className="rt-chip"><span>乱序旧版丢弃</span><b data-testid="rt-stat-stale">{counts.staleSkipped}</b></div>
        </div>
        <div className="rt-region-list">
          {freshness.map((r) => (
            <span
              key={r.id}
              className={`rt-region-tag ${r.fresh ? 'fresh' : 'syncing'}`}
              data-testid={`rt-region-tag-${r.id}`}
              data-fresh={r.fresh}
            >
              {r.name}
              {r.fresh ? ` ✓ 已追平${r.catchUpMs !== null ? ` ${r.catchUpMs}ms` : ''}` : ` … ${r.applied}/${r.ingested}`}
            </span>
          ))}
        </div>
      </div>
      <div className="rt-ledger-right">
        <div className="rt-tabs">
          <button className={tab === 'stats' ? 'active' : ''} data-testid="rt-tab-stats" onClick={() => setTab('stats')}>区域水位</button>
          <button className={tab === 'events' ? 'active' : ''} data-testid="rt-tab-events" onClick={() => setTab('events')}>更新流水</button>
          <button className={tab === 'revokes' ? 'active' : ''} data-testid="rt-tab-revokes" onClick={() => setTab('revokes')}>
            撤销回查（{counts.revoked}）
          </button>
        </div>
        <div className="rt-tab-panel">
          {tab === 'stats' && (
            <table className="rt-water-table" data-testid="rt-water-table">
              <thead><tr><th>区域</th><th>已接收事件</th><th>已应用</th><th>水位</th><th>追平耗时</th></tr></thead>
              <tbody>
                {freshness.map((r) => (
                  <tr key={r.id} data-testid={`rt-water-row-${r.id}`}>
                    <td>{r.name}{r.dense ? '（密集）' : ''}</td>
                    <td>{r.ingested}</td>
                    <td>{r.applied}</td>
                    <td>{r.fresh ? '已追上当前批次' : '追平中'}</td>
                    <td>{r.catchUpMs !== null ? `${r.catchUpMs} ms` : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {tab === 'events' && (
            <div className="rt-event-list" data-testid="rt-event-list">
              {recent.length === 0 && <div className="empty-note">尚未播放更新。点击上方【重新播放】或由演练 API 注入批次。</div>}
              {[...recent].reverse().map((e) => (
                <div className="rt-event-row" key={e.seq} data-testid="rt-event-row">
                  <span className="rt-ev-batch">第{e.batch}批</span>
                  <span className={`rt-ev-type type-${e.type}`}>{e.type === 'position' ? '位置' : e.type === 'level' ? '等级' : '撤销'}</span>
                  <span className="rt-ev-id">{e.markerId}</span>
                  <span>v{e.version}</span>
                  <span className="muted">#{e.seq}</span>
                </div>
              ))}
            </div>
          )}
          {tab === 'revokes' && (
            <div className="rt-revoke-list" data-testid="rt-revoke-list">
              {revocations.length === 0 && <div className="empty-note">暂无撤销记录。</div>}
              {revocations.map((m) => (
                <button
                  key={m.id}
                  className="rt-revoke-row"
                  data-testid={`rt-revoke-row-${m.id}`}
                  onClick={() => controller.locateMarker(m.id)}
                  title="点击在图上定位原标记并打开详情"
                >
                  <span className="rt-rev-id">{m.id}</span>
                  <span className="rt-rev-name">{m.name}</span>
                  <span className="rt-rev-batch">第{m.revokedAt!.batch}批</span>
                  <span className="rt-rev-reason">{m.revokedAt!.reason}</span>
                  <span className="rt-rev-go">回查 →</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- 视图主体
export default function RealtimeView({ store }: { store: TileStore }) {
  useSyncExternalStore(controller.subscribeUi, controller.getUiVersion);
  const counts = controller.getCounts();
  const [speed, setSpeed] = useState<1 | 2 | 4>(1);
  const batchState = (b: number): 'pending' | 'streaming' | 'done' => {
    if (!controller.batchReceipts[b]) return 'pending';
    return controller.batchApplied[b - 1] >= RT_BATCH_SIZE ? 'done' : 'streaming';
  };

  return (
    <div className="rt-view" data-testid="realtime-view">
      <div className="rt-bar">
        <div className="rt-bar-title">
          <span className="rt-logo-dot" />
          实时标记视图
          <span className="muted rt-bar-sub">合成更新可重复播放 · 5 批 × 4000 = 20000 条（位置 / 撤销 / 等级）</span>
        </div>
        <div className="rt-controls">
          <button className="primary" data-testid="rt-restart" onClick={() => controller.restart()}>↻ 重新播放</button>
          <button data-testid="rt-play" onClick={() => controller.play()}>▶ 播放</button>
          <button data-testid="rt-pause" onClick={() => controller.pause()}>⏸ 暂停</button>
          <div className="rt-speed" role="group" aria-label="播放倍速">
            {([1, 2, 4] as const).map((sp) => (
              <button
                key={sp}
                className={speed === sp ? 'active' : ''}
                data-testid={`rt-speed-${sp}x`}
                onClick={() => { setSpeed(sp); controller.setSpeed(sp); }}
              >{sp}×</button>
            ))}
          </div>
          <span className={`rt-play-state ${controller.playing ? 'playing' : ''}`} data-testid="rt-play-state">
            {controller.playing ? '播放中' : counts.drained ? '已播完' : '待机/演练控制'}
          </span>
        </div>
        <div className="rt-batches">
          {Array.from({ length: RT_BATCH_COUNT }, (_, i) => i + 1).map((b) => {
            const st = batchState(b);
            return (
              <span key={b} className={`rt-batch-chip ${st}`} data-testid={`rt-batch-${b}`} data-state={st}>
                第{b}批 · {st === 'done' ? '已应用 4000' : st === 'streaming' ? `应用 ${controller.batchApplied[b - 1]}/4000` : '待到达'}
              </span>
            );
          })}
        </div>
      </div>

      <div className="rt-panes">
        <RealtimePane pane="A" title="巡检路径 A · 北区走廊" pathLabel="路径 A · R1 穿行→离开" store={store} />
        <RealtimePane pane="B" title="巡检路径 B · 东区密集管廊" pathLabel="路径 B · 进入 D1 密集区" store={store} />
      </div>

      <Ledger />
    </div>
  );
}
