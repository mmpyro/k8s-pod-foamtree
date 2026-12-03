// Scatter tab: every pod as a dot at (requested, used) on log-log axes with the
// same pixels per decade, so y = x is a 45° line and every constant ratio
// (20 %, 85 %, 100 %) is a parallel one. Zero request or usage, which a log axis
// cannot place, goes to a "0" column or row inside the frame, past a dashed line.
// The square plot fills the space it is given and redraws when that changes.

const { useState, useMemo, useRef, useLayoutEffect } = React;
const { fmtValue, unitOf, unitDiv, nodeCap, resourceMeta, USAGE_BANDS } = window.k8sResources;
const { usageTotals, logDomain, logPos, fmtRatio } = window.k8sUsage;
const { workloadKey } = window.k8sWorkload;
const { usageEmpty, fmtTick, NO_USAGE, BAND_VARS, podId } = window.k8sDelta;

// Plot geometry in px around the square frame: label gutters, the "0" lane
// inside it (wide enough that its "0" tick clears the first decade's), and the
// smallest frame side the fit will go down to.
const SC = { left: 56, right: 40, top: 24, bottom: 44, dot: 6, zero: 40, min: 280 };
// Gap between the outer decades and the log area's edge: a dot's radius plus a margin.
const SC_PAD = SC.dot + 4;
// .scatter-plot's padding and border on each axis, around the svg.
const SC_CHROME = 18;
const SC_BAND = Object.fromEntries(USAGE_BANDS.map(b => [b.key, b]));
// Shaded bands as [low, high] usage ÷ request; 0 and ∞ become far-off lines.
const SHADES = [["low", 0, 0.2], ["ok", 0.2, 0.85], ["tight", 0.85, 1], ["over", 1, Infinity]];
// Panel rows, worst first, then pods without a sample.
const PANEL_BANDS = [...[...USAGE_BANDS].reverse(), NO_USAGE];

function ScatterView({ rows, filter, setFilter, metric, memUnit, blocked, queryActive, selectedWorkload, pickedPod, onSelect }) {
  const shown = useMemo(() => (filter ? rows.filter(r => r.status === filter) : rows), [rows, filter]);
  const div = unitDiv(metric, memUnit);
  // Axes span every pod of the query, so clicking a band does not rescale them.
  const dom = useMemo(() => logDomain(rows.flatMap(r => [r.req / div, (r.live || 0) / div])), [rows, div]);
  const [lo, hi] = dom;
  // Frame side in px, fitted to the view by the effect below.
  const [size, setSize] = useState(460);
  // Frame: [x0, x0 + size] × [top, bottom]. The log area is the frame minus the
  // "0" lane on the left (x) and at the bottom (y), both `logSize` px long.
  const x0 = SC.left, top = SC.top, bottom = top + size;
  const logX0 = x0 + SC.zero, logBottom = bottom - SC.zero, logSize = size - SC.zero;
  // The axes run SC_PAD px past the outer decades: a pod at exactly 10^lo or
  // 10^hi (1m, metrics-server's smallest CPU step, is common) would otherwise sit on an edge.
  const pad = (SC_PAD / (logSize - 2 * SC_PAD)) * (hi - lo);
  const axis = [lo - pad, hi + pad];
  // Decade u (an exponent) to px, for gridlines and the band polygons.
  const ux = u => logX0 + logPos(10 ** u, axis, logSize);
  const uy = u => logBottom - logPos(10 ** u, axis, logSize);
  const zeroX = x0 + SC.zero / 2, zeroY = bottom - SC.zero / 2;

  const points = useMemo(() => shown.map(r => ({
    r,
    id: podId(r.pod),
    cx: r.req > 0 ? ux(Math.log10(r.req / div)) : zeroX,
    cy: r.live > 0 ? uy(Math.log10(r.live / div)) : zeroY,
  })), [shown, dom, div, size]);
  // Keyboard order: left/right walk x, up/down walk y.
  const byX = useMemo(() => [...points].sort((a, b) => a.cx - b.cx || b.cy - a.cy), [points]);
  const byY = useMemo(() => [...points].sort((a, b) => b.cy - a.cy || a.cx - b.cx), [points]);
  const [focusId, setFocusId] = useState(null);
  const dotRefs = useRef(new Map());
  const viewRef = useRef(null);
  const tabId = points.some(p => p.id === focusId) ? focusId : byX.length ? byX[0].id : null;

  const t = useMemo(() => usageTotals(rows), [rows]);
  const sel = rows.find(r => podId(r.pod) === pickedPod && workloadKey(r.pod) === selectedWorkload)
    || (selectedWorkload && rows.find(r => workloadKey(r.pod) === selectedWorkload));
  const unit = unitOf(metric, memUnit);
  const f = v => fmtValue(v, metric, memUnit);
  const empty = usageEmpty(blocked, rows, shown, queryActive);

  // Fit the square frame to the free width (beside the panel, or the full width
  // once the panel wraps below) and the height left in the scrolling .grid-wrap.
  useLayoutEffect(() => {
    const view = viewRef.current;
    const wrap = view && view.closest(".grid-wrap");
    if (!wrap) return undefined;
    const fit = () => {
      const vs = getComputedStyle(view);
      const oneCol = vs.gridTemplateColumns.trim().split(/\s+/).length === 1;
      const panel = view.querySelector(".scatter-panel");
      const beside = oneCol || !panel ? 0 : panel.offsetWidth + (parseFloat(vs.columnGap) || 0);
      const w = view.clientWidth - beside - SC_CHROME - SC.left - SC.right;
      const above = view.getBoundingClientRect().top - wrap.getBoundingClientRect().top + wrap.scrollTop;
      const h = wrap.clientHeight - (parseFloat(getComputedStyle(wrap).paddingBottom) || 0) - above - SC_CHROME - SC.top - SC.bottom;
      // One column scrolls anyway, so only the width limits it there.
      setSize(Math.max(SC.min, Math.floor(oneCol ? w : Math.min(w, h))));
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(view);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [!!empty]);

  if (empty) return <div className="usage-view"><div className="empty-state usage-empty" role="status">{empty}</div></div>;

  const onKey = (e, p) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelect(p.r.pod); return; }
    const order = { ArrowLeft: [byX, -1], ArrowRight: [byX, 1], ArrowDown: [byY, -1], ArrowUp: [byY, 1] }[e.key];
    if (!order) return;
    e.preventDefault();
    const [list, step] = order;
    const next = list[list.findIndex(q => q.id === p.id) + step];
    if (!next) return;
    setFocusId(next.id);
    const el = dotRefs.current.get(next.id);
    if (el) el.focus();
  };

  const decades = [];
  for (let k = lo; k <= hi; k++) decades.push(k);
  const far = hi - lo + 2;
  const shade = (a, b) => {
    const la = a > 0 ? Math.log10(a) : -far;
    const lb = Number.isFinite(b) ? Math.log10(b) : far;
    const u0 = lo - 1, u1 = hi + 1;
    return [[u0, u0 + la], [u1, u1 + la], [u1, u1 + lb], [u0, u0 + lb]].map(([u, v]) => `${ux(u)},${uy(v)}`).join(" ");
  };
  const ratioLine = r => ({ x1: ux(lo - 1), y1: uy(lo - 1 + Math.log10(r)), x2: ux(hi + 1), y2: uy(hi + 1 + Math.log10(r)) });
  // Where a ratio line leaves the plot on the right, for its label (clamped into the log area).
  const ratioLabelY = r => Math.max(top + 8, Math.min(logBottom - 4, uy(axis[1] + Math.log10(r))));
  const dotTitle = ({ r }) => `${r.pod.name}\nnamespace ${r.pod.namespace} · node ${r.node.name}\n` +
    `used / requested: ${r.live === null ? "no usage reported" : f(r.live)} / ${f(r.req)} ${unit}\nratio ${fmtRatio(r.ratio)}`;
  // The picked pod is drawn last so its ring sits on top.
  const drawn = sel ? [...points.filter(p => p.r !== sel), ...points.filter(p => p.r === sel)] : points;
  const W = x0 + size + SC.right, H = bottom + SC.bottom;

  return (
    <div className="usage-view scatter-view" style={BAND_VARS} ref={viewRef}>
      <div className="scatter-plot">
        <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="group"
          aria-label={`Pods by requested (x) and used (y) ${unit}, both logarithmic. Arrow keys move between pods, Enter selects.`}>
          <defs>
            <clipPath id="scatter-clip"><rect x={logX0} y={top} width={logSize} height={logSize} /></clipPath>
          </defs>
          {/* The "0" lanes: no request on the left, no or zero usage at the bottom. */}
          <rect className="scatter-zero" x={x0} y={top} width={SC.zero} height={size} />
          <rect className="scatter-zero" x={logX0} y={logBottom} width={logSize} height={SC.zero} />
          <g clipPath="url(#scatter-clip)">
            {SHADES.map(([key, a, b]) => (
              <polygon key={key} points={shade(a, b)} fill={SC_BAND[key].color} opacity={key === "over" ? 0.12 : 0.07} />
            ))}
            {decades.map(k => (
              <g key={k} className="scatter-grid">
                <line x1={ux(k)} y1={top} x2={ux(k)} y2={logBottom} />
                <line x1={logX0} y1={uy(k)} x2={x0 + size} y2={uy(k)} />
              </g>
            ))}
            {[0.2, 0.85].map(r => <line key={r} className="scatter-ratio" {...ratioLine(r)} />)}
            <line className="scatter-diag" stroke={SC_BAND.over.color} {...ratioLine(1)} />
          </g>
          <line className="scatter-zero-edge" x1={logX0} y1={top} x2={logX0} y2={bottom} />
          <line className="scatter-zero-edge" x1={x0} y1={logBottom} x2={x0 + size} y2={logBottom} />
          <rect className="scatter-frame" x={x0} y={top} width={size} height={size} />
          {/* 100 % ends in the top-right corner, right next to 85 %, so it is named above the plot. */}
          {[[0.2, "20%"], [0.85, "85%"]].map(([r, l]) => (
            <text key={r} className="scatter-ratio-label" x={x0 + size + 6} y={ratioLabelY(r)}>{l}</text>
          ))}
          <text className="scatter-ratio-label" x={x0 + size} y={top - 6} textAnchor="end">100% · used = requested</text>
          <text className="scatter-corner" x={logX0 + 10} y={top + 18} fill={SC_BAND.over.text}>Over request ▲</text>
          <text className="scatter-corner" x={x0 + size - 10} y={logBottom - 10} textAnchor="end" fill={SC_BAND.low.text}>Idle ▼</text>

          <g className="scatter-tick">
            <text x={zeroX} y={bottom + 18} textAnchor="middle">0</text>
            <text x={x0 - 6} y={zeroY + 4} textAnchor="end">0</text>
          </g>
          {decades.map(k => (
            <g key={k} className="scatter-tick">
              <text x={ux(k)} y={bottom + 18} textAnchor="middle">{fmtTick(10 ** k)}</text>
              <text x={x0 - 6} y={uy(k) + 4} textAnchor="end">{fmtTick(10 ** k)}</text>
            </g>
          ))}
          <text className="scatter-axis" x={logX0 + logSize / 2} y={H - 6} textAnchor="middle">requested ({unit}) →</text>
          <text className="scatter-axis" transform={`translate(14 ${top + logSize / 2}) rotate(-90)`} textAnchor="middle">used ({unit}) →</text>

          {drawn.map(p => {
            const band = p.r.live === null ? null : SC_BAND[p.r.status];
            const peer = !!selectedWorkload && workloadKey(p.r.pod) === selectedWorkload;
            return (
              <circle key={p.id} ref={el => { if (el) dotRefs.current.set(p.id, el); else dotRefs.current.delete(p.id); }}
                className={`scatter-dot ${band ? "" : "is-none"} ${peer ? "is-peer" : ""} ${p.r === sel ? "is-picked" : ""}`}
                cx={p.cx} cy={p.cy} r={SC.dot}
                fill={band ? band.color : "none"}
                tabIndex={p.id === tabId ? 0 : -1} role="button" aria-pressed={p.r === sel}
                aria-label={dotTitle(p).replace(/\n/g, ", ")}
                onFocus={() => setFocusId(p.id)} onKeyDown={e => onKey(e, p)} onClick={() => onSelect(p.r.pod)}>
                <title>{dotTitle(p)}</title>
              </circle>
            );
          })}
        </svg>
      </div>

      <aside className="scatter-panel" aria-label="Scatter details">
        <section>
          <h3>Selected pod</h3>
          {sel ? <SelectedPod r={sel} f={f} unit={unit} metric={metric} /> : (
            <p className="scatter-hint">Click a dot, or focus one and press Enter, to see its numbers.</p>
          )}
        </section>
        <section>
          <h3>Pods by usage / request</h3>
          {PANEL_BANDS.map(b => (
            <button key={b.key} className="scatter-band" aria-pressed={filter === b.key}
              onClick={() => setFilter(filter === b.key ? null : b.key)}
              aria-label={`${b.label} ${b.range}: ${(b.key === "none" ? t.none : t.bands[b.key]) || 0} pods. Click to show only these.`}>
              <i className={b.key === "none" ? "is-none" : ""} style={{ background: b.key === "none" ? "none" : b.color, borderColor: b.color }} />
              <span>{b.label} <small>{b.range}</small></span>
              <em>{(b.key === "none" ? t.none : t.bands[b.key]) || 0}</em>
            </button>
          ))}
        </section>
        <p className="scatter-hint">Both axes are logarithmic: each gridline is ten times the last, and the orange 45° line is used = requested. Past the dashed lines: 0 requested (left) and 0 or no usage reported (bottom).</p>
      </aside>
    </div>
  );
}

function SelectedPod({ r, f, unit, metric }) {
  const cap = nodeCap(r.node, metric);
  const word = resourceMeta(metric).label;
  const idle = r.live === null ? null : r.req - r.live;
  return (
    <div className="scatter-sel">
      <div className="scatter-sel-name" title={`${r.pod.namespace}/${r.pod.name}`}>{r.pod.name}</div>
      <div className="scatter-sel-sub">{r.pod.namespace} · {r.node.name}</div>
      <dl>
        <dt>Requested</dt><dd>{f(r.req)} {unit}</dd>
        <dt>Used</dt><dd>{r.live === null ? "not reported" : `${f(r.live)} ${unit}`}</dd>
        <dt>{idle !== null && idle < 0 ? "Over" : "Idle"}</dt>
        <dd>{idle === null ? "–" : `${idle < 0 ? "+" : ""}${f(Math.abs(idle))} ${unit}`}</dd>
      </dl>
      <span className={`delta-track scatter-sel-bar ${r.req <= 0 ? "is-noreq" : ""}`} aria-hidden="true">
        {r.live !== null && r.req > 0 && <b style={{ width: `${Math.min(1, r.ratio) * 100}%` }} />}
      </span>
      <p>
        {r.live === null ? "metrics-server has no sample for this pod yet."
          : `${r.req > 0 ? `${fmtRatio(r.ratio)} of its request` : "No request"}` +
            `${cap > 0 ? `, ${fmtRatio(r.live / cap)} of the node's allocatable ${word}` : ""}.`}
      </p>
    </div>
  );
}

window.k8sScatter = { ScatterView };
