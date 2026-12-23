// Delta tab: pods ranked by the gap between what they reserve and what they
// use. Idle request runs left of a request line, overrun right, each on its
// own scale. Rows come from App (one usageRows set, query already applied).

const { useState, useMemo } = React;
const { fmtValue, unitOf, unitDiv, USAGE_BANDS } = window.k8sResources;
const { usageTotals, deltaScales, idleOf, overOf, fmtRatio, sortRows } = window.k8sUsage;
const { workloadKey } = window.k8sWorkload;

// Rows drawn before "Show all": keeps a 1000-pod cluster responsive.
const DELTA_CAP = 200;
const BAND = Object.fromEntries(USAGE_BANDS.map(b => [b.key, b]));
const NO_USAGE = { key: "none", label: "No usage", range: "no sample", color: "#5d6788" };
// Band colors as CSS variables, so styles.css never repeats the hex values.
const BAND_VARS = {
  "--band-low": BAND.low.color, "--band-low-text": BAND.low.text, "--band-ok": BAND.ok.color,
  "--band-over": BAND.over.color, "--band-none": NO_USAGE.color,
};
const SORTS = [
  { key: "idle", label: "Idle" },
  { key: "over", label: "Over" },
  { key: "ratio", label: "Ratio" },
  { key: "name", label: "Name" },
];

const podId = p => `${p.namespace}/${p.name}`;
// Ticks and per-pod values in display units: 0.0293, 2.5, 1234, never 2.5000000001 or a small pod's "0.0".
const fmtTick = v => String(v >= 100 ? Math.round(v) : +v.toPrecision(3));

// Why a usage tab has nothing to draw, or null.
function usageEmpty(blocked, rows, shown, queryActive) {
  if (blocked) return blocked;
  if (rows.length === 0) return queryActive ? "No pods match the query." : "No pods in this cluster.";
  if (shown.length === 0) return "No pods in this status band. Click the band again, or All, to clear the filter.";
  return null;
}

function DeltaView({
  rows, filter, metric, memUnit, blocked, queryActive, nodes, selectedWorkload, pickedPod, onSelect,
  sort, setSort, scope, setScope,
}) {
  const [showAll, setShowAll] = useState(false);
  // A scoped node that left the cluster falls back to the whole cluster.
  const nodeScope = scope && nodes.some(n => n.name === scope) ? scope : "";
  const shown = useMemo(
    () => rows.filter(r => (!nodeScope || r.node.name === nodeScope) && (!filter || r.status === filter)),
    [rows, nodeScope, filter]
  );
  const sorted = useMemo(() => sortRows(shown, sort), [shown, sort]);
  const t = useMemo(() => usageTotals(shown), [shown]);
  const div = unitDiv(metric, memUnit);
  const scale = useMemo(
    () => deltaScales(Math.max(0, ...shown.map(idleOf)) / div, Math.max(0, ...shown.map(overOf)) / div),
    [shown, div]
  );
  const unit = unitOf(metric, memUnit);
  const f = v => fmtValue(v, metric, memUnit);
  const empty = usageEmpty(blocked, rows, shown, queryActive);
  const nodeNames = useMemo(() => nodes.filter(n => n.pods.length > 0).map(n => n.name).sort(), [nodes]);

  const onSort = key => setSort(s => (s.key === key ? { key, desc: !s.desc } : { key, desc: key !== "name" }));
  const ariaSort = key => (sort.key === key ? (sort.desc ? "descending" : "ascending") : "none");
  const sortBtn = (key, label) => (
    <button className={`delta-sort ${sort.key === key ? "is-on" : ""}`} onClick={() => onSort(key)}
      aria-label={`Sort by ${label}`}>
      {label}{sort.key === key ? (sort.desc ? " ↓" : " ↑") : ""}
    </button>
  );
  const sp = scale.split * 100;

  return (
    <div className="usage-view delta-view" style={BAND_VARS}>
      <div className="delta-toolbar">
        <label className="delta-scope">
          <span>Scope</span>
          <select value={nodeScope} onChange={e => setScope(e.target.value)} aria-label="Scope: whole cluster or one node">
            <option value="">Whole cluster</option>
            {nodeNames.map(n => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
        <div className="delta-sorts" role="group" aria-label="Sort pods">
          <span>Sort</span>
          {SORTS.map(s => <React.Fragment key={s.key}>{sortBtn(s.key, s.label)}</React.Fragment>)}
        </div>
      </div>

      {empty ? <div className="empty-state usage-empty" role="status">{empty}</div> : (
        <>
          <div className="delta-cards">
            <div className="delta-card">
              <div className="delta-card-label">Idle reservation</div>
              <div className="delta-card-value" style={{ color: BAND.low.text }}>{f(t.idle)} <small>{unit}</small></div>
              <div className="delta-card-sub">requested, not used</div>
            </div>
            <div className="delta-card">
              <div className="delta-card-label">Over request</div>
              <div className="delta-card-value" style={{ color: BAND.over.color }}>{f(t.over)} <small>{unit}</small></div>
              <div className="delta-card-sub">used above the request</div>
            </div>
            <div className="delta-card">
              <div className="delta-card-label">Used / requested</div>
              <div className="delta-card-value">{t.req > 0 ? fmtRatio(t.used / t.req) : "–"}</div>
              <div className="delta-card-sub">{f(t.used)} of {f(t.req)} {unit} · {shown.length} pods</div>
            </div>
          </div>

          <div className="delta-table" role="grid" aria-label={`Pods by reservation delta, ${unit}`}>
            <div className="delta-row delta-head" role="row">
              <div role="columnheader" aria-sort={ariaSort("name")}>{sortBtn("name", "Pod")}</div>
              <div role="columnheader" className="delta-axis" aria-sort={ariaSort(sort.key === "over" ? "over" : "idle")}>
                <span className="delta-axis-title" style={{ right: `${100 - sp}%` }}>◀ idle {unit}</span>
                <span className="delta-axis-title is-over" style={{ left: `${sp}%` }}>over {unit} ▶</span>
                {scale.ticks(scale.idle).map(v => (
                  <span key={`i${v}`} className="delta-tick" style={{ left: `${sp * (1 - v / scale.idle)}%` }}>{fmtTick(v)}</span>
                ))}
                {scale.ticks(scale.over).slice(1).map(v => (
                  <span key={`o${v}`} className="delta-tick" style={{ left: `${sp + (100 - sp) * (v / scale.over)}%` }}>+{fmtTick(v)}</span>
                ))}
              </div>
              <div role="columnheader">Used / req</div>
              <div role="columnheader" aria-sort={ariaSort("ratio")}>{sortBtn("ratio", "Ratio")}</div>
            </div>
            {(showAll ? sorted : sorted.slice(0, DELTA_CAP)).map(r => (
              <DeltaRow key={podId(r.pod)} r={r} scale={scale} div={div} unit={unit}
                peer={!!selectedWorkload && workloadKey(r.pod) === selectedWorkload}
                picked={pickedPod === podId(r.pod)} onSelect={onSelect} />
            ))}
          </div>
          {!showAll && sorted.length > DELTA_CAP && (
            <button className="usage-chip delta-more" onClick={() => setShowAll(true)}>
              Show all {sorted.length} pods ({sorted.length - DELTA_CAP} more)
            </button>
          )}
        </>
      )}
    </div>
  );
}

function DeltaRow({ r, scale, div, unit, peer, picked, onSelect }) {
  const f = v => fmtTick(v / div);
  const idle = idleOf(r) / div;
  const over = overOf(r) / div;
  const sp = scale.split * 100;
  const idleW = Math.min(1, idle / scale.idle) * sp;
  const overW = Math.min(1, over / scale.over) * (100 - sp);
  // A bar near its track end takes its number inside, so it never spills into the next column.
  const idleIn = idleW > sp * 0.8;
  const overIn = overW > (100 - sp) * 0.6;
  const band = r.live === null ? NO_USAGE : BAND[r.status];
  const noReq = r.req <= 0;
  const ratioColor = r.live === null ? undefined : r.ratio > 1 ? BAND.over.color : BAND.low.text;
  const label = `${r.pod.namespace}/${r.pod.name} on ${r.node.name}: ` + (r.live === null
    ? `requests ${f(r.req)} ${unit}, no usage reported`
    : `uses ${f(r.live)} of ${f(r.req)} ${unit} requested, ${fmtRatio(r.ratio)}, ${band.label}`);
  const select = () => onSelect(r.pod);
  return (
    <div role="row" tabIndex={0} aria-selected={picked || peer}
      className={`delta-row ${peer ? "is-peer" : ""} ${picked ? "is-picked" : ""}`}
      title={`${label}\nClick to select its workload`} aria-label={label}
      onClick={select} onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); select(); } }}>
      <div role="gridcell" className="delta-pod">
        <span className="delta-pod-name">{r.pod.name}</span>
        <span className="delta-pod-ns">{r.pod.namespace} · <span className="node">{r.node.name}</span></span>
      </div>
      <div role="gridcell" className="delta-bar">
        <i className="delta-line" style={{ left: `${sp}%` }} />
        {r.live === null ? <span className="delta-na" style={{ left: `${sp}%` }}>no usage reported</span> : <>
          {idle > 0 && <b className="delta-idle" style={{ right: `${100 - sp}%`, width: `${idleW}%` }} />}
          {idle > 0 && (
            <span className={`delta-num is-idle ${idleIn ? "is-in" : ""}`}
              style={idleIn ? { left: `calc(${sp - idleW}% + 4px)` } : { right: `calc(${100 - sp + idleW}% + 4px)` }}>{fmtTick(idle)}</span>
          )}
          {over > 0 && <b className="delta-over" style={{ left: `${sp}%`, width: `${overW}%` }} />}
          {over > 0 && (
            <span className={`delta-num is-over ${overIn ? "is-in" : ""}`}
              style={overIn ? { right: `calc(${100 - sp - overW}% + 4px)` } : { left: `calc(${sp + overW}% + 4px)` }}>+{fmtTick(over)}</span>
          )}
        </>}
      </div>
      <div role="gridcell" className="delta-bullet">
        <span className={`delta-track ${noReq ? "is-noreq" : ""}`}>
          {r.live !== null && !noReq && <b style={{ width: `${Math.min(1, r.ratio) * 100}%` }} />}
        </span>
        <span className="delta-nums">{r.live === null ? "–" : f(r.live)} / {f(r.req)}</span>
      </div>
      <div role="gridcell" className="delta-ratio">
        <span style={{ color: ratioColor }}>{band.glyph || ""}{fmtRatio(r.ratio)}</span>
        <small>{band.label}</small>
      </div>
    </div>
  );
}

window.k8sDelta = { DeltaView, usageEmpty, fmtTick, NO_USAGE, BAND_VARS, podId };
