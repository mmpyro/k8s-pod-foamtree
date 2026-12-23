// Scheduling simulators: "Can I fit this pod?", "Simulate drain", "Simulate loss", the
// consolidation finder, "Can I scale this workload?" and "Do the pending pods
// fit?". The backend runs the scheduler filter and sends verdicts with reason
// slugs; this file is the single place that decides how they read and which
// nodes the map outlines, so the modals, the drain report and both views agree.
// Fit, drain and pending also take hypothetical nodes, which the views draw as
// ghost nodes while the result is shown.

const { useState, useEffect } = React;
const { isBytes } = window.k8sResources;
const { priorityLabel, parsePriorityField, evictedNames, displacedPods } = window.k8sPriority;
const { nodeCost, fmtUsd } = window.k8sCost;
const { planSavings, savingsNote } = window.k8sSavings;
const {
  REPRESENTATIVE_SECONDS, fmtWatched, planChange, extraSavings, headline, groupWorkloads, briefly,
} = window.k8sRightsizing;

// Ordered the way the backend's filter evaluates them.
const REASONS = {
  "cordoned":            { label: "cordoned" },
  "not-ready":           { label: "not ready" },
  "node-selector":       { label: "nodeSelector mismatch" },
  "node-affinity":       { label: "node affinity mismatch" },
  "taint":               { label: "untolerated taint" },
  "insufficient-pods":   { label: "pod limit reached" },
  "insufficient-cpu":    { label: "insufficient CPU" },
  "insufficient-memory": { label: "insufficient memory" },
  "insufficient-extended": { label: "insufficient extended resource" },
  "topology-spread":     { label: "topology spread skew" },
  "pod-affinity":        { label: "pod affinity unmet" },
  "pod-anti-affinity":   { label: "pod anti-affinity conflict" },
};

const SKIP_REASONS = {
  daemonset: "DaemonSet — runs on every node, not evicted",
  static: "static pod — owned by the kubelet, not evicted",
};

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// Why a node cannot go even on its own, in the backend's order.
const BLOCKERS = {
  "control-plane": () => "control-plane node — not part of a node group",
  "pending": n => `${plural(n, "pod")} would go Pending`,
  "pdb": n => `${plural(n, "pod")} held by a PodDisruptionBudget`,
  "unmanaged": n => `${plural(n, "naked pod")} — nothing would recreate ${n === 1 ? "it" : "them"}`,
};

function blockerLabel(b) {
  return (BLOCKERS[b.slug] || (() => b.slug))(b.pods);
}

// What the simulator does not model, shown under every result so a green
// verdict is read as "necessary", not "guaranteed".
const CAVEAT = "Filter phase only: CPU, memory, extended resources (GPUs, ephemeral-storage, hugepages), " +
  "pod count, cordon, readiness, nodeSelector, taints, required node and pod (anti-)affinity and " +
  "DoNotSchedule topology spread; drains honour PodDisruptionBudgets. A pod that fits nowhere may evict pods of " +
  "lower priority, which are not placed again. Volume zones are not simulated.";

// Shown when the server could not list PodDisruptionBudgets (RBAC), so drains ignored them.
const PDB_UNCHECKED = "PodDisruptionBudgets not checked: the server may not list them (RBAC), " +
  "so a real drain may still wait on some pods.";

const PDB_UNCHECKED_EVICTS = "PodDisruptionBudgets not checked: the server may not list them (RBAC), " +
  "so evicting these pods may go past one.";

// Green for a clean fit, amber when every pod gets a node but others lose theirs, red when some pod gets none.
const summaryTone = (allPlaced, displaced) => (!allPlaced ? "fail" : displaced ? "warn" : "ok");

const byEvicting = n => `by evicting ${plural(n, "pod")} of lower priority`;

function reasonLabel(slug) {
  return (REASONS[slug] || { label: slug }).label;
}

// Backend memory is decimal kB, like the /resources payload.
const kbToMib = kb => (kb * 1000) / (1024 * 1024);

// `zone=a, disk=ssd` or one per line.
function parseSelector(text) {
  const selector = {}, errors = [];
  for (const raw of text.split(/[\n,]/)) {
    const tok = raw.trim();
    if (!tok) continue;
    const eq = tok.indexOf("=");
    if (eq <= 0) { errors.push(`"${tok}" is not key=value`); continue; }
    selector[tok.slice(0, eq).trim()] = tok.slice(eq + 1).trim();
  }
  return { selector, errors };
}

// `key=value:Effect`, `key:Effect`, `key` (any value, any effect) or `*` (everything).
const EFFECTS = ["NoSchedule", "PreferNoSchedule", "NoExecute"];
function parseTolerations(text) {
  const tolerations = [], errors = [];
  for (const raw of text.split(/[\n,]/)) {
    const tok = raw.trim();
    if (!tok) continue;
    if (tok === "*") { tolerations.push({ operator: "Exists" }); continue; }
    const [kv, effect] = tok.split(":");
    if (effect !== undefined && !EFFECTS.includes(effect.trim())) {
      errors.push(`"${tok}": effect must be one of ${EFFECTS.join(", ")}`);
      continue;
    }
    const eq = kv.indexOf("=");
    const key = (eq === -1 ? kv : kv.slice(0, eq)).trim();
    if (!key) { errors.push(`"${tok}" has no key`); continue; }
    tolerations.push(eq === -1
      ? { key, operator: "Exists", effect: effect && effect.trim() }
      : { key, operator: "Equal", value: kv.slice(eq + 1).trim(), effect: effect && effect.trim() });
  }
  return { tolerations, errors };
}

// One required node affinity term, its expressions ANDed:
// `zone in (a,b), disk notin (hdd), gpu exists, !spot, cores gt 4`.
// A bare `key` means exists. Commas inside parentheses separate values.
function splitTopLevel(text) {
  const parts = [];
  let depth = 0, current = "";
  for (const ch of text) {
    if (ch === "(") depth++;
    if (ch === ")") depth = Math.max(0, depth - 1);
    if ((ch === "," || ch === "\n") && depth === 0) { parts.push(current); current = ""; continue; }
    current += ch;
  }
  parts.push(current);
  return parts.map(p => p.trim()).filter(Boolean);
}

const SET_OPS = { in: "In", notin: "NotIn" };
const NUM_OPS = { gt: "Gt", lt: "Lt" };
const EXIST_OPS = { exists: "Exists", doesnotexist: "DoesNotExist" };
function parseNodeAffinity(text) {
  const expressions = [], errors = [];
  for (const tok of splitTopLevel(text)) {
    let m;
    if ((m = tok.match(/^(\S+)\s+(in|notin)\s*\(([^)]*)\)$/i))) {
      const values = m[3].split(",").map(v => v.trim()).filter(Boolean);
      if (!values.length) { errors.push(`"${tok}" lists no values`); continue; }
      expressions.push({ key: m[1], operator: SET_OPS[m[2].toLowerCase()], values });
    } else if ((m = tok.match(/^(\S+)\s+(gt|lt)\s+(-?\d+)$/i))) {
      expressions.push({ key: m[1], operator: NUM_OPS[m[2].toLowerCase()], values: [m[3]] });
    } else if ((m = tok.match(/^(\S+)\s+(exists|doesnotexist)$/i))) {
      expressions.push({ key: m[1], operator: EXIST_OPS[m[2].toLowerCase()], values: [] });
    } else if ((m = tok.match(/^!(\S+)$/))) {
      expressions.push({ key: m[1], operator: "DoesNotExist", values: [] });
    } else if (/^[^\s!()]+$/.test(tok)) {
      expressions.push({ key: tok, operator: "Exists", values: [] });
    } else {
      errors.push(`"${tok}" is not key in (a,b), key notin (a), key exists, !key or key gt N`);
    }
  }
  return { nodeAffinity: expressions.length ? [{ matchExpressions: expressions }] : [], errors };
}

// `zone In (a,b), spot DoesNotExist or ...` — the backend's wording.
function fmtNodeAffinity(terms) {
  const fmt = r => ["In", "NotIn"].includes(r.operator)
    ? `${r.key} ${r.operator} (${r.values.join(",")})`
    : r.values && r.values.length ? `${r.key} ${r.operator} ${r.values[0]}` : `${r.key} ${r.operator}`;
  return terms.map(t => [...(t.matchExpressions || []), ...(t.matchFields || [])].map(fmt).join(", ")).join(" or ");
}

// `app=web per kubernetes.io/hostname; ...` — what each pod affinity term selects, and over which domain.
function fmtPodTerms(terms) {
  return terms.map(t => {
    const s = t.labelSelector;
    const parts = s ? [
      ...Object.entries(s.matchLabels || {}).map(([k, v]) => `${k}=${v}`),
      ...(s.matchExpressions || []).map(r => `${r.key} ${r.operator}${r.values && r.values.length ? ` (${r.values.join(",")})` : ""}`),
    ] : [];
    return `${parts.join(", ") || "any pod"} per ${t.topologyKey}`;
  }).join("; ");
}

// The preset whose fields the form holds, or null. Whitespace around the
// commas of a list field does not make it a different pod.
function matchPreset(presets, form) {
  const norm = s => (s || "").split(",").map(t => t.trim()).filter(Boolean).join(",");
  return presets.find(p => Object.keys(p.form).every(k => norm(p.form[k]) === norm(form[k]))) || null;
}

/* ─────────── Hypothetical nodes ─────────── */

// Matches the backend's MAX_EXTRA_NODES, over every row of one simulation.
const MAX_EXTRA_NODES = 50;
const SHAPE_DEFAULTS = { cpu: "8", memory: "32Gi", pods: "110", labels: "", taints: "" };

// `key=value:Effect` or `key:Effect`, the way kubectl taint spells them.
function parseTaints(text) {
  const taints = [], errors = [];
  for (const raw of text.split(/[\n,]/)) {
    const tok = raw.trim();
    if (!tok) continue;
    const [kv, effect] = tok.split(":");
    if (!effect || !EFFECTS.includes(effect.trim())) {
      errors.push(`"${tok}": a taint needs an effect, one of ${EFFECTS.join(", ")}`);
      continue;
    }
    const eq = kv.indexOf("=");
    const key = (eq === -1 ? kv : kv.slice(0, eq)).trim();
    if (!key) { errors.push(`"${tok}" has no key`); continue; }
    taints.push({ key, value: eq === -1 ? null : kv.slice(eq + 1).trim(), effect: effect.trim() });
  }
  return { taints, errors };
}

// What a copy can be made of: one entry per instance type the cluster runs,
// copying its first node by name. Nodes without the label are offered by name.
function nodeTemplates(nodes) {
  const byType = new Map();
  for (const n of [...nodes].sort((a, b) => a.name.localeCompare(b.name))) {
    const key = n.topology.instanceType || n.name;
    if (!byType.has(key)) byType.set(key, n);
  }
  return [...byType.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([label, node]) => ({
    label: `${label} · ${+(node.cpuCapacity / 1000).toFixed(1)} CPU / ${Math.round(node.memCapacity / 1024)} GiB`,
    node,
  }));
}

// The rows of ExtraNodesField as the backend's extraNodes.
function toExtraNodes(rows) {
  const extraNodes = [], errors = [];
  let total = 0;
  for (const r of rows) {
    const count = Number(r.count);
    if (!Number.isInteger(count) || count < 1) { errors.push("Node count must be a whole number from 1"); continue; }
    total += count;
    if (r.template) { extraNodes.push({ template: r.template, count }); continue; }
    const { selector: labels, errors: labelErrors } = parseSelector(r.shape.labels);
    const { taints, errors: taintErrors } = parseTaints(r.shape.taints);
    const pods = Number(r.shape.pods);
    errors.push(...labelErrors, ...taintErrors);
    if (!Number.isInteger(pods) || pods < 1) errors.push("Pods per node must be a whole number from 1");
    extraNodes.push({ shape: { cpu: r.shape.cpu, memory: r.shape.memory, pods, labels, taints }, count });
  }
  if (total > MAX_EXTRA_NODES) errors.push(`At most ${MAX_EXTRA_NODES} hypothetical nodes per simulation`);
  return { extraNodes, errors };
}

let rowIds = 0;

// "+ Add nodes": copies of an instance type the cluster runs, or a custom shape, each with a count.
function ExtraNodesField({ nodes, rows, setRows }) {
  const templates = nodeTemplates(nodes);
  const off = window.k8sApi.isStatic;
  const add = () => setRows(rs => [...rs, {
    id: ++rowIds, template: templates.length ? templates[0].node.name : "", count: "1", shape: { ...SHAPE_DEFAULTS },
  }]);
  const update = (id, patch) => setRows(rs => rs.map(r => (r.id === id ? { ...r, ...patch } : r)));
  const setShape = (r, field, value) => update(r.id, { shape: { ...r.shape, [field]: value } });
  return (
    <div className="sim-field sim-wide sim-extra">
      <span className="ov-label">Hypothetical nodes</span>
      {rows.map(r => (
        <div key={r.id} className="sim-extra-entry">
          <div className="sim-extra-row">
            <select value={r.template} onChange={e => update(r.id, { template: e.target.value })}
              title={r.template ? `A copy of ${r.template}: its allocatable, labels and taints` : "A node shape of your own"}>
              {templates.map(t => <option key={t.node.name} value={t.node.name}>{t.label}</option>)}
              <option value="">Custom shape…</option>
            </select>
            <span className="sim-extra-times">×</span>
            <input className="sim-extra-count" type="number" min="1" max={MAX_EXTRA_NODES} step="1" value={r.count}
              onChange={e => update(r.id, { count: e.target.value })} aria-label="Node count" />
            <button type="button" className="icon-btn" title="Remove"
              onClick={() => setRows(rs => rs.filter(x => x.id !== r.id))}><CloseIcon /></button>
          </div>
          {!r.template && (
            <div className="sim-extra-shape">
              <input value={r.shape.cpu} onChange={e => setShape(r, "cpu", e.target.value)} placeholder="CPU, e.g. 8"
                spellCheck="false" aria-label="Allocatable CPU" />
              <input value={r.shape.memory} onChange={e => setShape(r, "memory", e.target.value)} placeholder="Memory, e.g. 32Gi"
                spellCheck="false" aria-label="Allocatable memory" />
              <input value={r.shape.pods} onChange={e => setShape(r, "pods", e.target.value)} placeholder="Pods"
                spellCheck="false" aria-label="Pods per node" />
              <input className="sim-wide" value={r.shape.labels} onChange={e => setShape(r, "labels", e.target.value)}
                placeholder="labels: node.kubernetes.io/instance-type=m6i.2xlarge, topology.kubernetes.io/zone=us-east-1a"
                spellCheck="false" aria-label="Node labels" />
              <input className="sim-wide" value={r.shape.taints} onChange={e => setShape(r, "taints", e.target.value)}
                placeholder="taints: dedicated=gpu:NoSchedule" spellCheck="false" aria-label="Node taints" />
            </div>
          )}
        </div>
      ))}
      <button type="button" className="sim-preset sim-extra-add" onClick={add} disabled={off}
        title={off ? window.k8sApi.noExtraNodes : "Nodes the cluster does not have yet, for this simulation only"}>
        + Add nodes
      </button>
    </div>
  );
}

// Re-runs a shown result with hypothetical nodes, below its summary.
function ExtraNodesRerun({ nodes, hadExtra, run }) {
  const [rows, setRows] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const { extraNodes, errors } = toExtraNodes(rows);
  const submit = async (e) => {
    e.preventDefault();
    if (errors.length) return;
    setBusy(true);
    try {
      await run(extraNodes);
      setError(null);
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="sim-form sim-rerun" onSubmit={submit}>
      <ExtraNodesField nodes={nodes} rows={rows} setRows={setRows} />
      {(rows.length > 0 || hadExtra) && (
        <div className="sim-actions sim-wide">
          {errors.map((m, i) => <span key={i} className="sim-error">{m}</span>)}
          {error && <span className="sim-error">{error}</span>}
          <button type="submit" className={`btn-primary ${busy ? "spinning" : ""}`} disabled={busy || errors.length > 0}>
            {busy ? "Simulating…" : rows.length ? "Simulate with these nodes" : "Simulate without them"}
          </button>
        </div>
      )}
    </form>
  );
}

// The fake nodes of a result as /resources payload nodes, holding their
// DaemonSet pods and the pods `placements` put there, so both views draw them.
function hypotheticalNodes(result, placements = []) {
  const pod = (p, owner) => ({
    name: p.pod, namespace: p.namespace, cpu: p.cpu, memory: p.memory, extended: p.extended || {}, owner,
    containers: [{ name: p.pod, cpu: p.cpu, memory: p.memory, extended: p.extended || {} }],
  });
  const evicted = new Set(displacedPods({ placements }).map(e => `${e.namespace}/${e.pod}`));
  return (result.hypotheticalNodes || []).map(h => ({
    name: h.name, cpu: h.cpu, memory: h.memory, extended: h.extended, taints: h.taints, topology: h.topology,
    conditions: { Ready: true }, warnings: [], unschedulable: false,
    pods: [
      // Copies are named <daemonset>-<node>.
      ...h.daemonPods.filter(p => !evicted.has(`${p.namespace}/${p.pod}`)).map(p => pod(p, { kind: "DaemonSet", name: p.pod.slice(0, -(h.name.length + 1)) })),
      ...placements.filter(p => p.to === h.name).map(p => pod(p, null)),
    ],
  }));
}

const hypotheticalCount = result => (result.hypotheticalNodes || []).length;

// Map verdicts: node name → "ok" | "fail" | "drained" | "lost". `hypothetical` holds
// the ghost nodes to draw next to the real ones.
function fitSimulation(result) {
  const extra = hypotheticalCount(result);
  const pre = result.preemption;
  return {
    kind: "fit",
    summary: pre
      ? `fits on ${pre.node} only ${byEvicting(pre.evicts.length)}`
      : `fits ${result.fits} / ${result.total} nodes${extra ? ` (${extra} hypothetical)` : ""}`,
    tone: summaryTone(result.fits || pre, pre),
    verdicts: new Map(result.nodes.map(n => [n.node, n.fits || (pre && pre.node === n.node) ? "ok" : "fail"])),
    hypothetical: hypotheticalNodes(result),
  };
}

function drainSimulation(result) {
  const verdicts = new Map([[result.node, "drained"]]);
  for (const p of result.placements) verdicts.set(p.to, "ok");
  const moved = result.placements.length + result.pending.length;
  const blocked = (result.blocked || []).length;
  const extra = hypotheticalCount(result);
  const summary = (result.pending.length
    ? `drain ${result.node}: ${result.pending.length} pending`
    : `drain ${result.node}: ${moved} pod${moved === 1 ? "" : "s"} ${result.displaced ? "placed" : "fit"}`) +
    (extra ? ` with ${plural(extra, "hypothetical node")}` : "") +
    (result.displaced ? `, ${byEvicting(result.displaced)}` : "");
  return {
    kind: "drain",
    summary: blocked ? `${summary}, ${blocked} held by PDB` : summary,
    tone: summaryTone(!result.pending.length && !blocked, result.displaced),
    verdicts,
    hypothetical: hypotheticalNodes(result, result.placements),
  };
}

// Lost nodes read "lost" and the ones taking their pods "ok".
function outageSimulation(result) {
  const verdicts = new Map(result.nodes.map(n => [n, "lost"]));
  for (const p of result.placements) verdicts.set(p.to, "ok");
  const parts = [];
  if (result.pending.length) parts.push(`${result.pending.length} pending`);
  if (result.lost.length) parts.push(`${plural(result.lost.length, "naked pod")} gone`);
  return {
    kind: "outage",
    summary: `lose ${result.value} (${plural(result.nodes.length, "node")}): ` +
      (parts.join(", ") || `${plural(result.placements.length, "pod")} ${result.displaced ? "placed" : "fit"}`) +
      (result.displaced ? `, ${byEvicting(result.displaced)}` : ""),
    tone: summaryTone(!result.pending.length && !result.lost.length, result.displaced),
    verdicts,
  };
}

// Nodes taking a pending pod read "ok"; the per-node reasons are only tallied, so no node reads "fail".
function pendingSimulation(result) {
  const verdicts = new Map(result.placements.map(p => [p.to, "ok"]));
  const extra = hypotheticalCount(result);
  const withExtra = extra ? ` with ${plural(extra, "hypothetical node")}` : "";
  return {
    kind: "pending",
    summary: (result.pending.length
      ? `${result.pending.length} of ${plural(result.total, "pending pod")} still pending${withExtra}`
      : `${plural(result.total, "pending pod")} ${result.displaced ? "placed" : "fit"}${withExtra}`) +
      (result.displaced ? `, ${byEvicting(result.displaced)}` : ""),
    tone: summaryTone(!result.pending.length, result.displaced),
    verdicts,
    hypothetical: hypotheticalNodes(result, result.placements),
  };
}

// Removed nodes read "drained", the ones taking their pods "ok", blocked ones
// "fail" — even when they take pods too, since why a node stays is the answer.
function consolidationSimulation(result) {
  const verdicts = new Map();
  for (const step of result.plan) {
    for (const p of step.placements) verdicts.set(p.to, "ok");
  }
  for (const v of result.nodes) if (!v.removable) verdicts.set(v.node, "fail");
  for (const step of result.plan) verdicts.set(step.node, "drained");
  const n = result.plan.length;
  return {
    kind: "consolidation",
    summary: n ? `${n} of ${result.total} nodes could be removed` : "no node could be removed",
    tone: summaryTone(n > 0),
    verdicts,
  };
}

// The consolidation plan with the suggested requests in place, outlined the same way.
function rightsizingSimulation(result) {
  const sim = consolidationSimulation(result.after);
  return { ...sim, kind: "rightsizing", summary: `with the suggested requests, ${sim.summary}` };
}

// Nodes taking copies read "ok". When the workload cannot grow by the whole
// count, the nodes that took none could not take one either: "fail".
function replicasSimulation(result) {
  const verdicts = new Map();
  const short = result.requested - result.placed;
  for (const v of result.nodes) {
    if (v.replicas > 0) verdicts.set(v.node, "ok");
    else if (short) verdicts.set(v.node, "fail");
  }
  const { name } = result.workload;
  return {
    kind: "replicas",
    summary: `${name} +${result.requested}: ` +
      (short ? `${result.placed} ${result.displaced ? "placed" : "fit"}, ${short} pending` : result.displaced ? "all placed" : "all fit") +
      (result.displaced ? `, ${byEvicting(result.displaced)}` : ""),
    tone: summaryTone(!short, result.displaced),
    verdicts,
  };
}

function SimCaveat() {
  return <div className="sim-caveat">{CAVEAT}</div>;
}

// "by evicting batch/report-1" under a placement that is no normal fit.
function EvictsNote({ evicts }) {
  if (!evicts || !evicts.length) return null;
  return <span className="sim-reasons-warn" title={evictedNames(evicts, Infinity)}>by evicting {evictedNames(evicts)}</span>;
}

// The pods a run evicts to make room. `unchecked` adds the PDB note where the report does not already show one.
function Displaced({ result, unchecked }) {
  const evicts = displacedPods(result);
  if (!evicts.length) return null;
  return (
    <div className="sim-group">
      <div className="ov-section-title">Displaced by preemption · {evicts.length}</div>
      <div className="sim-note">These pods lose their node. The simulation does not place them again.</div>
      {unchecked && result.pdbsChecked === false && <div className="sim-note">{PDB_UNCHECKED_EVICTS}</div>}
      <div className="sim-skipped">
        {evicts.map(e => (
          <div key={`${e.namespace}/${e.pod}`} className="taint-row">
            <code>{e.namespace}/{e.pod}</code>
            <span className="taint-effect">priority {e.priority}{e.violatesPdb ? " · goes past its PodDisruptionBudget" : ""}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function CloseIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14"><path d="M4 4 L12 12 M12 4 L4 12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
  );
}

/* ─────────── Can I fit this pod? ─────────── */

function FitModal({ ctx, nodes, memUnit, fmtMem, onSimulation, onClose }) {
  const [extraRows, setExtraRows] = useState([]);
  const [cpu, setCpu] = useState("500m");
  const [memory, setMemory] = useState("1Gi");
  const [selectorText, setSelectorText] = useState("");
  const [tolerationText, setTolerationText] = useState("");
  const [affinityText, setAffinityText] = useState("");
  const [extendedText, setExtendedText] = useState("");
  const [priorityText, setPriorityText] = useState("");
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  // The static demo can only answer for these pods; the server answers any.
  const [presets, setPresets] = useState([]);

  useEffect(() => {
    window.k8sApi.fitPresets().then(setPresets).catch(err => setError(err.message || String(err)));
  }, []);

  const { selector, errors: selErrors } = parseSelector(selectorText);
  const { tolerations, errors: tolErrors } = parseTolerations(tolerationText);
  const { nodeAffinity, errors: affErrors } = parseNodeAffinity(affinityText);
  // Same name=quantity syntax as the selector; quantities are validated server-side.
  const { selector: extended, errors: extErrors } = parseSelector(extendedText);
  const { extraNodes, errors: nodeErrors } = toExtraNodes(extraRows);
  const { priority, errors: priErrors } = parsePriorityField(priorityText);
  const formErrors = [...selErrors, ...affErrors, ...tolErrors, ...extErrors, ...priErrors, ...nodeErrors];
  const preset = matchPreset(presets, {
    cpu, memory, extended: extendedText, nodeSelector: selectorText, nodeAffinity: affinityText,
    tolerations: tolerationText, priority: priorityText,
  });
  const customInDemo = window.k8sApi.isStatic && !preset;

  const applyPreset = (p) => {
    setCpu(p.form.cpu);
    setMemory(p.form.memory);
    setExtendedText(p.form.extended);
    setSelectorText(p.form.nodeSelector);
    setAffinityText(p.form.nodeAffinity || "");
    setTolerationText(p.form.tolerations);
    setPriorityText(p.form.priority || "");
    setError(null);
  };

  const submit = async (e) => {
    e.preventDefault();
    if (formErrors.length) return;
    setBusy(true);
    try {
      const spec = { cpu, memory, extended, nodeSelector: selector, nodeAffinity, tolerations, priority, extraNodes };
      const res = await window.k8sApi.fit(ctx, spec, preset && preset.id);
      setResult(res);
      setError(null);
      onSimulation(fitSimulation(res));
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  };

  // Schedulable nodes first, then the rest by name, so the answer is on top.
  const rows = result ? [...result.nodes].sort((a, b) => (b.fits - a.fits) || a.node.localeCompare(b.node)) : [];
  const fitsOn = hypothetical => (result ? result.nodes.filter(n => !!n.hypothetical === hypothetical) : []);
  const real = fitsOn(false), extra = fitsOn(true);
  const realFits = real.filter(n => n.fits).length, extraFits = extra.filter(n => n.fits).length;

  return (
    <div className="overlay" onClick={onClose}>
      <div className="overlay-card sim-card" onClick={e => e.stopPropagation()}>
        <div className="overlay-head">
          <div>
            <div className="overlay-title">Can I fit this pod?</div>
            <div className="overlay-sub">Dry-run the scheduler against free allocatable capacity</div>
          </div>
          <button className="icon-btn" onClick={onClose}><CloseIcon /></button>
        </div>

        <form className="sim-form" onSubmit={submit}>
          {presets.length > 0 && (
            <div className="sim-field sim-wide">
              <span className="ov-label">Demo presets</span>
              <div className="sim-presets">
                {presets.map(p => (
                  <button key={p.id} type="button" className={`sim-preset ${preset && preset.id === p.id ? "sim-preset-on" : ""}`}
                    onClick={() => applyPreset(p)}>
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
          )}
          <label className="sim-field">
            <span className="ov-label">CPU request</span>
            <input value={cpu} onChange={e => setCpu(e.target.value)} placeholder="4000m or 4" spellCheck="false" />
          </label>
          <label className="sim-field">
            <span className="ov-label">Memory request</span>
            <input value={memory} onChange={e => setMemory(e.target.value)} placeholder="16Gi" spellCheck="false" />
          </label>
          <label className="sim-field sim-wide">
            <span className="ov-label">Extended resources</span>
            <input value={extendedText} onChange={e => setExtendedText(e.target.value)}
              placeholder="nvidia.com/gpu=1, ephemeral-storage=10Gi" spellCheck="false" />
          </label>
          <label className="sim-field sim-wide">
            <span className="ov-label">nodeSelector</span>
            <input value={selectorText} onChange={e => setSelectorText(e.target.value)}
              placeholder="topology.kubernetes.io/zone=us-east-1a, disk=ssd" spellCheck="false" />
          </label>
          <label className="sim-field sim-wide">
            <span className="ov-label">Node affinity (required)</span>
            <input value={affinityText} onChange={e => setAffinityText(e.target.value)}
              placeholder="topology.kubernetes.io/zone in (us-east-1a,us-east-1b), !spot, cores gt 4" spellCheck="false" />
          </label>
          <label className="sim-field sim-wide">
            <span className="ov-label">Tolerations</span>
            <input value={tolerationText} onChange={e => setTolerationText(e.target.value)}
              placeholder="dedicated=gpu:NoSchedule, spot  ( * tolerates all )" spellCheck="false" />
          </label>
          <label className="sim-field sim-wide">
            <span className="ov-label">Priority</span>
            <input value={priorityText} onChange={e => setPriorityText(e.target.value)}
              placeholder="0, or the value of its PriorityClass, e.g. 1000000" spellCheck="false" inputMode="numeric" />
          </label>
          <ExtraNodesField nodes={nodes} rows={extraRows} setRows={setExtraRows} />
          <div className="sim-actions sim-wide">
            {formErrors.map((m, i) => <span key={i} className="sim-error">{m}</span>)}
            {error && <span className="sim-error">{error}</span>}
            {customInDemo && !error && (
              <span className="sim-note">The demo only has answers for the presets — run <code>k8sfoams --synthetic</code> locally to try any pod.</span>
            )}
            <button type="submit" className={`btn-primary ${busy ? "spinning" : ""}`}
              disabled={busy || formErrors.length > 0 || customInDemo}>
              {busy ? "Simulating…" : "Simulate"}
            </button>
          </div>
        </form>

        {result && (
          <div className="overlay-pods">
            <div className={`sim-summary sim-summary-${summaryTone(result.fits || result.preemption, result.preemption)}`}>
              {result.preemption
                ? `No node has room for it. It fits on ${result.preemption.hypothetical ? "the hypothetical " : ""}${result.preemption.node} ` +
                  `only by evicting ${evictedNames(result.preemption.evicts)}.`
                : realFits
                ? `${realFits} of ${real.length} nodes can schedule it — no scale-up needed.`
                : extraFits
                  ? `No current node can schedule it, but ${extraFits} of the ${plural(extra.length, "hypothetical node")} could — that scale-up would place it.`
                  : `No node can schedule it${extra.length ? ", not even a hypothetical one" : ""} — this pod would stay Pending (or trigger a scale-up).`}
            </div>
            <Displaced result={result} unchecked />
            <div className="pod-rows">
              {rows.map(n => (
                <div key={n.node} className={`pod-row sim-row ${n.fits ? "sim-row-ok" : "sim-row-fail"}`}>
                  <div className="pod-row-name">
                    <code>{n.node}</code>
                    {n.hypothetical && <span className="sim-tag sim-tag-hyp">hypothetical</span>}
                    {n.reasons.length > 0 && (
                      <div className="sim-reasons">
                        {n.reasons.map((r, i) => <span key={i} title={reasonLabel(r.slug)}>{r.message}</span>)}
                      </div>
                    )}
                  </div>
                  <div className="pod-row-stat">
                    <span className="pod-row-num">{(n.free.cpu / 1000).toFixed(2)}</span>
                    <span className="pod-row-unit">cores free</span>
                  </div>
                  <div className="pod-row-stat">
                    <span className="pod-row-num">{fmtMem(kbToMib(n.free.memory), memUnit)}</span>
                    <span className="pod-row-unit">{memUnit} free</span>
                  </div>
                </div>
              ))}
            </div>
            <SimCaveat />
          </div>
        )}
      </div>
    </div>
  );
}

/* ─────────── Simulate drain ─────────── */

function DrainButton({ ctx, nodeName, onReport }) {
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      onReport({ result: await window.k8sApi.drain(ctx, nodeName) });
    } catch (err) {
      onReport({ error: err.message || String(err) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <button className={`btn-primary sim-drain-btn ${busy ? "spinning" : ""}`} onClick={run} disabled={busy}
      title="What happens to this node's pods if it is drained or fails?">
      {busy ? "Simulating…" : "Simulate drain"}
    </button>
  );
}

function PodLine({ p, memUnit, fmtMem, children }) {
  return (
    <div className={`pod-row sim-row sim-row-${summaryTone(!p.reasons, (p.evicts || []).length)}`}>
      <div className="pod-row-name">
        <code>{p.namespace}/{p.pod}</code>
        {children}
      </div>
      <div className="pod-row-stat">
        <span className="pod-row-num">{(p.cpu / 1000).toFixed(2)}</span>
        <span className="pod-row-unit">cores</span>
      </div>
      <div className="pod-row-stat">
        <span className="pod-row-num">{fmtMem(kbToMib(p.memory), memUnit)}</span>
        <span className="pod-row-unit">{memUnit}</span>
      </div>
    </div>
  );
}

// `nodes` are the cluster's, to copy hypothetical nodes from; `onReport` takes a re-run's report.
function DrainReport({ report, ctx, nodes, onReport, memUnit, fmtMem }) {
  if (report.error) return <div className="sim-summary sim-summary-fail">Drain simulation failed: {report.error}</div>;
  const r = report.result;
  const moved = r.placements.length + r.pending.length;
  const unmanaged = [...r.placements, ...r.pending].filter(p => p.unmanaged).length;
  const blocked = r.blocked || [];
  const extra = hypotheticalCount(r);
  const rerun = async (extraNodes) => onReport({ result: await window.k8sApi.drain(ctx, r.node, extraNodes) });
  return (
    <>
      <div className={`sim-summary sim-summary-${summaryTone(!r.pending.length && !blocked.length, r.displaced)}`}>
        {moved === 0
          ? (blocked.length ? "Nothing can be evicted yet." : "Nothing to move — this node runs no evictable pods.")
          : !r.pending.length
            ? `All ${moved} evicted pod${moved === 1 ? "" : "s"} ${r.displaced ? "get a place" : "fit"} on the remaining ${r.remainingNodes} node${r.remainingNodes === 1 ? "" : "s"}` +
              `${extra ? `, ${extra} of them hypothetical` : ""}${r.displaced ? `, but only ${byEvicting(r.displaced)}` : ""}.`
            : `${r.pending.length} of ${moved} pods would go Pending — the cluster lacks headroom` +
              `${extra ? `, even with ${plural(extra, "hypothetical node")}` : ""}` +
              `${r.displaced ? `, and others only get a place ${byEvicting(r.displaced)}` : ""}.`}
        {blocked.length > 0 && ` kubectl drain would wait on ${plural(blocked.length, "pod")} held by a PodDisruptionBudget.`}
        {unmanaged > 0 && ` ${unmanaged} naked pod${unmanaged === 1 ? " has" : "s have"} no controller and would not be recreated.`}
      </div>
      {r.pdbsChecked === false && <div className="sim-note">{PDB_UNCHECKED}</div>}
      {onReport && moved > 0 && <ExtraNodesRerun nodes={nodes} hadExtra={extra > 0} run={rerun} />}

      {blocked.length > 0 && (
        <div className="sim-group">
          <div className="ov-section-title">Blocked by PDB · {blocked.length}</div>
          <div className="sim-skipped">
            {blocked.map(b => (
              <div key={`${b.namespace}/${b.pod}`} className="taint-row">
                <code>{b.namespace}/{b.pod}</code>
                <span className="taint-effect">
                  {b.multiplePdbs
                    ? `${b.pdb}: eviction refuses a pod selected by more than one PodDisruptionBudget`
                    : <>{b.pdb} allows {plural(b.disruptionsAllowed, "disruption")}
                      {b.disruptionsAllowed > 0 ? ", used up by this drain" : ""}</>}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {r.pending.length > 0 && (
        <div className="sim-group">
          <div className="ov-section-title">Would go Pending · {r.pending.length}</div>
          <div className="pod-rows">
            {r.pending.map(p => (
              <PodLine key={`${p.namespace}/${p.pod}`} p={p} memUnit={memUnit} fmtMem={fmtMem}>
                <div className="sim-reasons">
                  <span>
                    {r.remainingNodes === 0
                      ? "no other nodes in the cluster"
                      : `0/${r.remainingNodes} nodes available: ` +
                        p.reasons.map(x => `${x.nodes} ${reasonLabel(x.slug)}`).join(", ")}
                  </span>
                  {p.unmanaged && <span className="sim-tag">naked pod</span>}
                </div>
              </PodLine>
            ))}
          </div>
        </div>
      )}

      {r.placements.length > 0 && (
        <div className="sim-group">
          <div className="ov-section-title">Rescheduled · {r.placements.length}</div>
          <div className="pod-rows">
            {r.placements.map(p => (
              <PodLine key={`${p.namespace}/${p.pod}`} p={p} memUnit={memUnit} fmtMem={fmtMem}>
                <div className="sim-reasons sim-reasons-ok">
                  <span>→ {p.to}</span>
                  <EvictsNote evicts={p.evicts} />
                  {p.hypothetical && <span className="sim-tag sim-tag-hyp">hypothetical</span>}
                  {p.unmanaged && <span className="sim-tag" title="No controller owns it: the drain deletes it for good">naked pod</span>}
                </div>
              </PodLine>
            ))}
          </div>
        </div>
      )}

      <Displaced result={r} />

      {r.skipped.length > 0 && (
        <div className="sim-group">
          <div className="ov-section-title">Stays on the node · {r.skipped.length}</div>
          <div className="sim-skipped">
            {r.skipped.map(s => (
              <div key={`${s.namespace}/${s.pod}`} className="taint-row">
                <code>{s.namespace}/{s.pod}</code>
                <span className="taint-effect">{SKIP_REASONS[s.reason] || s.reason}</span>
              </div>
            ))}
          </div>
        </div>
      )}
      <SimCaveat />
    </>
  );
}

/* ─────────── What if we lose a zone or node pool? ─────────── */

function outageHeadline(r) {
  const moved = r.placements.length + r.pending.length;
  const left = plural(r.remainingNodes, "remaining node");
  const lost = r.lost.length
    ? ` ${plural(r.lost.length, "naked pod")} would be gone for good.` : "";
  if (moved === 0) return `No pod has to move.${lost}`;
  if (!r.pending.length) {
    return `All ${plural(moved, "pod")} to move ${r.displaced ? "get a place" : "fit"} on the ${left}` +
      `${r.displaced ? `, but only ${byEvicting(r.displaced)}` : ""}.${lost}`;
  }
  return `${r.pending.length} of ${plural(moved, "pod")} would stay Pending` +
    `${r.remainingNodes ? ` — the ${left} cannot take them` : " — no node is left"}` +
    `${r.displaced ? `, and others only get a place ${byEvicting(r.displaced)}` : ""}.${lost}`;
}

// `group` is { by, value, mode }: a node.topology field, its value and the grouping's label.
function OutageModal({ ctx, group, memUnit, fmtMem, onSimulation, onClose }) {
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let live = true;
    window.k8sApi.outage(ctx, group.by, group.value)
      .then(res => {
        if (!live) return;
        setResult(res);
        onSimulation(outageSimulation(res));
      })
      .catch(err => live && setError(err.message || String(err)));
    return () => { live = false; };
  }, [ctx, group]);

  return (
    <div className="overlay" onClick={onClose}>
      <div className="overlay-card sim-card" onClick={e => e.stopPropagation()}>
        <div className="overlay-head">
          <div>
            <div className="overlay-title">What if we lose {group.value}?</div>
            <div className="overlay-sub">
              {group.mode}{result && <span title={result.nodes.join("\n")}> · {plural(result.nodes.length, "node")} gone at once</span>}
            </div>
          </div>
          <button className="icon-btn" onClick={onClose} aria-label="Close"><CloseIcon /></button>
        </div>

        <div className="overlay-pods">
          {error && <div className="sim-summary sim-summary-fail">Outage simulation failed: {error}</div>}
          {!result && !error && <div className="sim-note">Simulating the outage…</div>}

          {result && (
            <>
              <div className={`sim-summary sim-summary-${summaryTone(!result.pending.length && !result.lost.length, result.displaced)}`}>
                {outageHeadline(result)}
              </div>
              <div className="sim-note">
                PodDisruptionBudgets do not protect the pods that go down: an outage does not ask them. Pods that were already Pending are left out.
              </div>

              {result.pending.length > 0 && (
                <div className="sim-group">
                  <div className="ov-section-title">Would stay Pending · {result.pending.length}</div>
                  <div className="pod-rows">
                    {result.pending.map(p => (
                      <PodLine key={`${p.namespace}/${p.pod}`} p={p} memUnit={memUnit} fmtMem={fmtMem}>
                        <div className="sim-reasons">
                          <span>
                            {result.remainingNodes === 0
                              ? "no node is left in the cluster"
                              : `0/${result.remainingNodes} nodes available: ` +
                                p.reasons.map(x => `${x.nodes} ${reasonLabel(x.slug)}`).join(", ")}
                          </span>
                          <span className="sim-muted">was on {p.from}</span>
                        </div>
                      </PodLine>
                    ))}
                  </div>
                </div>
              )}

              {result.lost.length > 0 && (
                <div className="sim-group">
                  <div className="ov-section-title">Lost for good · {result.lost.length}</div>
                  <div className="sim-skipped">
                    {result.lost.map(p => (
                      <div key={`${p.namespace}/${p.pod}`} className="taint-row">
                        <code>{p.namespace}/{p.pod}</code>
                        <span className="taint-effect">naked pod on {p.from} — no controller recreates it</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {result.placements.length > 0 && (
                <div className="sim-group">
                  <div className="ov-section-title">Rescheduled · {result.placements.length}</div>
                  <div className="pod-rows">
                    {result.placements.map(p => (
                      <PodLine key={`${p.namespace}/${p.pod}`} p={p} memUnit={memUnit} fmtMem={fmtMem}>
                        <div className="sim-reasons sim-reasons-ok">
                          <span>{p.from} → {p.to}</span>
                          <EvictsNote evicts={p.evicts} />
                        </div>
                      </PodLine>
                    ))}
                  </div>
                </div>
              )}

              <Displaced result={result} unchecked />

              {result.skipped.length > 0 && (
                <div className="sim-group">
                  <div className="ov-section-title">Goes down with its node · {result.skipped.length}</div>
                  <div className="sim-skipped">
                    {result.skipped.map(s => (
                      <div key={`${s.namespace}/${s.pod}`} className="taint-row">
                        <code>{s.namespace}/{s.pod}</code>
                        <span className="taint-effect">{s.reason === "static" ? "static pod" : "DaemonSet"} on {s.from}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              <SimCaveat />
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/* ─────────── Which nodes could be removed? ─────────── */

// `24 CPU / 96 GiB / 2 nvidia.com/gpu` — what removing the planned nodes gives back.
// Byte-sized extended resources (ephemeral-storage, hugepages) are node disk and
// memory carve-outs, not capacity anyone scales down for, so they stay out.
function fmtFreed(freed, memUnit, fmtMem) {
  const parts = [`${+(freed.cpu / 1000).toFixed(1)} CPU`, `${fmtMem(kbToMib(freed.memory), memUnit, true)} ${memUnit}`];
  for (const [name, amount] of Object.entries(freed.extended).sort()) {
    if (amount && !isBytes(name)) parts.push(`${amount} ${name}`);
  }
  return parts.join(" / ");
}

// Monthly price of a node by name, or null when no node of the cluster has a price
// (kind, bare metal): the lines then show no cost column at all.
function nodePricer(nodes) {
  const costs = new Map(nodes.map(n => [n.name, nodeCost(n)]));
  return [...costs.values()].some(Boolean) ? name => costs.get(name) || null : null;
}

function NodeLine({ v, tone, priceOf, memUnit, fmtMem, onClick, children }) {
  const cost = priceOf && priceOf(v.node);
  return (
    <div className={`pod-row sim-row sim-row-${tone} ${priceOf ? "sim-row-cost" : ""} ${onClick ? "sim-row-click" : ""}`} onClick={onClick}>
      <div className="pod-row-name">
        <code>{v.node}</code>
        {children}
      </div>
      {priceOf && (
        <div className="pod-row-stat" title={cost ? "The node's full on-demand list price" : "No price for this node"}>
          <span className="pod-row-num">{cost ? fmtUsd(cost.monthly) : "—"}</span>
          {cost && <span className="pod-row-unit">/mo</span>}
        </div>
      )}
      <div className="pod-row-stat" title="Requests of the pods a drain would move">
        <span className="pod-row-num">{(v.cpu / 1000).toFixed(2)}</span>
        <span className="pod-row-unit">cores</span>
      </div>
      <div className="pod-row-stat" title="Requests of the pods a drain would move">
        <span className="pod-row-num">{fmtMem(kbToMib(v.memory), memUnit)}</span>
        <span className="pod-row-unit">{memUnit}</span>
      </div>
    </div>
  );
}

function PlanStep({ index, step, v, priceOf, memUnit, fmtMem }) {
  const [open, setOpen] = useState(false);
  const moves = step.placements.length;
  return (
    <>
      <NodeLine v={v} tone="ok" priceOf={priceOf} memUnit={memUnit} fmtMem={fmtMem} onClick={moves ? () => setOpen(o => !o) : null}>
        <div className="sim-reasons sim-reasons-ok">
          <span className="sim-step">{index + 1}</span>
          <span>{moves ? `${plural(moves, "pod")} move ${open ? "▾" : "▸"}` : "nothing to move"}</span>
          {step.skipped.length > 0 && <span className="sim-muted">{step.skipped.length} DaemonSet/static stay</span>}
        </div>
      </NodeLine>
      {open && (
        <div className="pod-rows sim-nested">
          {step.placements.map(p => (
            <PodLine key={`${p.namespace}/${p.pod}`} p={p} memUnit={memUnit} fmtMem={fmtMem}>
              <div className="sim-reasons sim-reasons-ok"><span>→ {p.to}</span></div>
            </PodLine>
          ))}
        </div>
      )}
    </>
  );
}

// `nodes` are the cluster's, for their prices.
function ConsolidationModal({ ctx, nodes, memUnit, fmtMem, onSimulation, onClose }) {
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let live = true;
    window.k8sApi.consolidation(ctx)
      .then(res => {
        if (!live) return;
        setResult(res);
        onSimulation(consolidationSimulation(res));
      })
      .catch(err => live && setError(err.message || String(err)));
    return () => { live = false; };
  }, [ctx]);

  const byNode = result ? new Map(result.nodes.map(v => [v.node, v])) : new Map();
  const conflicts = result ? result.nodes.filter(v => v.removable && !v.inPlan) : [];
  const blocked = result ? result.nodes.filter(v => !v.removable).sort((a, b) => a.node.localeCompare(b.node)) : [];
  const priceOf = nodePricer(nodes);
  const savings = planSavings(result ? result.plan.map(s => s.node) : [], nodes, nodeCost);

  return (
    <div className="overlay" onClick={onClose}>
      <div className="overlay-card sim-card" onClick={e => e.stopPropagation()}>
        <div className="overlay-head">
          <div>
            <div className="overlay-title">Which nodes could be removed?</div>
            <div className="overlay-sub">Drain every node, then plan a scale-down one node at a time</div>
          </div>
          <button className="icon-btn" onClick={onClose}><CloseIcon /></button>
        </div>

        <div className="overlay-pods">
          {error && <div className="sim-summary sim-summary-fail">Consolidation finder failed: {error}</div>}
          {!result && !error && <div className="sim-note">Simulating a drain of every node…</div>}

          {result && (
            <>
              <div className={`sim-summary ${result.plan.length ? "sim-summary-ok" : "sim-summary-neutral"}`}>
                {result.plan.length
                  ? `${plural(result.plan.length, "node")} of ${result.total} can go, freeing ${fmtFreed(result.freed, memUnit, fmtMem)}` +
                    `${savings.priced ? `, saving ${fmtUsd(savings.monthly)}/mo` : ""}.`
                  : `No node can be removed — every one of the ${result.total} is either needed for headroom or blocked.`}
              </div>
              {savingsNote(savings) && <div className="sim-note">{savingsNote(savings)}</div>}
              {result.pdbsChecked === false && <div className="sim-note">{PDB_UNCHECKED}</div>}

              {result.plan.length > 0 && (
                <div className="sim-group">
                  <div className="ov-section-title">Removal plan · {result.plan.length}</div>
                  <div className="pod-rows">
                    {result.plan.map((step, i) => (
                      <PlanStep key={step.node} index={i} step={step} v={byNode.get(step.node)} priceOf={priceOf}
                        memUnit={memUnit} fmtMem={fmtMem} />
                    ))}
                  </div>
                </div>
              )}

              {conflicts.length > 0 && (
                <div className="sim-group">
                  <div className="ov-section-title">Removable alone, not together · {conflicts.length}</div>
                  <div className="pod-rows">
                    {conflicts.map(v => (
                      <NodeLine key={v.node} v={v} tone="warn" priceOf={priceOf} memUnit={memUnit} fmtMem={fmtMem}>
                        <div className="sim-reasons sim-reasons-warn">
                          <span title={v.conflictWith.join(", ")}>
                            its pods no longer fit after removing {plural(v.conflictWith.length, "planned node")} first
                          </span>
                        </div>
                      </NodeLine>
                    ))}
                  </div>
                </div>
              )}

              {blocked.length > 0 && (
                <div className="sim-group">
                  <div className="ov-section-title">Cannot be removed · {blocked.length}</div>
                  <div className="pod-rows">
                    {blocked.map(v => (
                      <NodeLine key={v.node} v={v} tone="fail" priceOf={priceOf} memUnit={memUnit} fmtMem={fmtMem}>
                        <div className="sim-reasons">
                          {v.blockers.map(b => <span key={b.slug}>{blockerLabel(b)}</span>)}
                        </div>
                      </NodeLine>
                    ))}
                  </div>
                </div>
              )}
              <SimCaveat />
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/* ─────────── What if requests matched usage? ─────────── */

const DEFAULT_MARGIN = 20;

// "2.00 → 0.35": the request per pod today and the suggested one.
function RequestChange({ from, to, fmt, unit }) {
  const tone = to > from ? "sim-change-up" : to < from ? "sim-change-down" : "";
  return (
    <div className="pod-row-stat" title={`Request per pod: ${fmt(from)} ${unit} today, ${fmt(to)} ${unit} suggested`}>
      <span className="pod-row-num">{fmt(from)} → <span className={tone}>{fmt(to)}</span></span>
      <span className="pod-row-unit">{unit}</span>
    </div>
  );
}

function WorkloadLine({ w, tone, memUnit, fmtMem }) {
  const cores = v => (v / 1000).toFixed(2);
  const mem = v => fmtMem(kbToMib(v), memUnit);
  return (
    <div className={`pod-row sim-row sim-row-${tone} sim-row-change`}>
      <div className="pod-row-name">
        <code title={`${w.namespace}/${w.name}`}>{w.namespace}/{w.name}</code>
        <div className="sim-reasons">
          <span className="sim-muted">{w.kind || "naked pod"} · {plural(w.pods, "pod")}</span>
          <span className="sim-muted">
            {w.peak
              ? `peak ${cores(w.peak.cpu)} cores, ${mem(w.peak.memory)} ${memUnit} · watched ${fmtWatched(w.window.watchedSeconds)}, ` +
                plural(w.window.samples, "sample")
              : "no usage sample yet"}
          </span>
        </div>
      </div>
      <RequestChange from={w.current.cpu} to={w.suggested.cpu} fmt={cores} unit="cores" />
      <RequestChange from={w.current.memory} to={w.suggested.memory} fmt={mem} unit={memUnit} />
    </div>
  );
}

function RightsizingResult({ r, nodes, memUnit, fmtMem }) {
  const change = planChange(r);
  const extra = extraSavings(change, names => planSavings(names, nodes, nodeCost));
  const groups = groupWorkloads(r.workloads);
  const brief = briefly(r.workloads);
  const priceOf = nodePricer(nodes);
  const verdicts = new Map(r.after.nodes.map(v => [v.node, v]));
  const nodeGroup = (title, names, tone) => names.length > 0 && (
    <div className="sim-group">
      <div className="ov-section-title">{title} · {names.length}</div>
      <div className="pod-rows">
        {names.map(n => <NodeLine key={n} v={verdicts.get(n)} tone={tone} priceOf={priceOf} memUnit={memUnit} fmtMem={fmtMem} />)}
      </div>
    </div>
  );
  const workloadGroup = (title, list, tone) => list.length > 0 && (
    <div className="sim-group">
      <div className="ov-section-title">{title} · {list.length}</div>
      <div className="pod-rows">
        {list.map(w => (
          <WorkloadLine key={`${w.namespace}/${w.kind}/${w.name}`} w={w} tone={tone} memUnit={memUnit} fmtMem={fmtMem} />
        ))}
      </div>
    </div>
  );
  return (
    <>
      <div className="sim-summary sim-summary-neutral">{headline(r, extra, fmtUsd)}</div>
      <div className="sim-note">
        Usage watched for {fmtWatched(r.window.watchedSeconds)}, {plural(r.window.samples, "sample")}.
        {" "}Today {plural(r.before.plan.length, "node")} of {r.before.total} can go, with the suggested requests {r.after.plan.length}.
        {" "}{savingsNote(extra)}
      </div>
      {brief > 0 && (
        <div className="sim-summary sim-summary-warn" role="alert">
          {r.window.watchedSeconds < REPRESENTATIVE_SECONDS
            ? "Watched for less than 24 hours: these peaks are not representative yet. Busier hours, nightly jobs and weekly peaks are " +
              "missing. Keep this tab open so sampling goes on."
            : `${plural(brief, "workload")} watched for less than 24 hours: their peaks are not representative yet.`}
        </div>
      )}
      {r.overcommittedNodes.length > 0 && (
        <div className="sim-summary sim-summary-warn">
          With the raised requests {plural(r.overcommittedNodes.length, "node")} could not hold all the pods running there
          today ({r.overcommittedNodes.join(", ")}). Some would have to move, which the plan does not count.
        </div>
      )}
      {r.after.pdbsChecked === false && <div className="sim-note">{PDB_UNCHECKED}</div>}

      {nodeGroup("Removable only with the suggested requests", change.gained, "ok")}
      {nodeGroup("In today's plan, but not with the suggested requests", change.lost, "warn")}
      {workloadGroup("Uses more than it requests, raise", groups.raise, "warn")}
      {workloadGroup("Requests more than its peak needs, lower", groups.lower, "ok")}
      {workloadGroup("Already matches", groups.same, "ok")}
      {workloadGroup("No sample, counted with its current requests", groups.unsampled, "fail")}
      <div className="sim-caveat">
        Suggested = peak of the busiest pod + {r.margin} %, per pod. A what-if from sampled usage, not a recommendation to apply
        as is: spikes between two samples are missed, and a memory request that is too low gets pods evicted. Extended
        resources stay as they are.
      </div>
      <SimCaveat />
    </>
  );
}

// `nodes` are the cluster's, for their prices.
function RightsizingModal({ ctx, nodes, memUnit, fmtMem, onSimulation, onClose }) {
  const [marginText, setMarginText] = useState(String(DEFAULT_MARGIN));
  const [margin, setMargin] = useState(String(DEFAULT_MARGIN));
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const fixed = window.k8sApi.fixedMargin;

  useEffect(() => {
    let live = true;
    setResult(null);
    setError(null);
    window.k8sApi.rightsizing(ctx, margin)
      .then(res => {
        if (!live) return;
        setResult(res);
        if (res.available) onSimulation(rightsizingSimulation(res));
      })
      .catch(err => live && setError(err.message || String(err)));
    return () => { live = false; };
  }, [ctx, margin]);

  return (
    <div className="overlay" onClick={onClose}>
      <div className="overlay-card sim-card" onClick={e => e.stopPropagation()}>
        <div className="overlay-head">
          <div>
            <div className="overlay-title">What if requests matched usage?</div>
            <div className="overlay-sub">Set each workload's requests to its peak usage plus a margin, then plan the scale-down again</div>
          </div>
          <button className="icon-btn" onClick={onClose}><CloseIcon /></button>
        </div>

        <form className="sim-form" onSubmit={e => { e.preventDefault(); setMargin(marginText.trim()); }}>
          <label className="sim-field">
            <span className="ov-label">Margin over the peak (%)</span>
            <input type="number" min="0" max="500" step="any" required value={marginText} disabled={!!fixed} title={fixed}
              onChange={e => setMarginText(e.target.value)} />
          </label>
          <div className="sim-actions">
            <button className="btn-primary" type="submit" disabled={!!fixed || (!result && !error)} title={fixed}>Simulate</button>
          </div>
        </form>

        <div className="overlay-pods">
          {error && <div className="sim-summary sim-summary-fail">Right-sizing failed: {error}</div>}
          {!result && !error && <div className="sim-note">Comparing requests with peak usage…</div>}
          {result && !result.available && (
            <div className="sim-summary sim-summary-neutral">Right-sizing needs metrics-server: {result.reason}</div>
          )}
          {result && result.available && <RightsizingResult r={result} nodes={nodes} memUnit={memUnit} fmtMem={fmtMem} />}
        </div>
      </div>
    </div>
  );
}

/* ─────────── Can I scale this workload? ─────────── */

// Matches the backend's MAX_REPLICAS; the static demo stores runs of this many copies.
const MAX_REPLICAS = 100;
// A DaemonSet runs one pod per matching node and a static pod belongs to its kubelet.
const UNSCALABLE = ["DaemonSet", "Node"];

// The workload a pinned key names, or null when it has no replica count to scale.
// Only owned pods have a "namespace/Kind/name" key; a name-only key is a guess.
function scalableWorkload(key) {
  const parts = (key || "").split("/");
  if (parts.length !== 3 || UNSCALABLE.includes(parts[1])) return null;
  const [namespace, kind, name] = parts;
  return { namespace, kind, name };
}

function fmtToleration(t) {
  if (!t.key) return "*";
  const kv = t.operator === "Exists" ? t.key : `${t.key}=${t.value || ""}`;
  return t.effect ? `${kv}:${t.effect}` : kv;
}

function TemplateLine({ t, memUnit, fmtMem }) {
  const ext = Object.entries(t.extended).sort().map(([name, v]) =>
    `${name}=${isBytes(name) ? `${fmtMem(kbToMib(v), memUnit)} ${memUnit}` : v}`);
  const selector = Object.entries(t.nodeSelector).map(([k, v]) => `${k}=${v}`);
  return (
    <div className="sim-template">
      <span>copies of <code>{t.pod}</code></span>
      <span>requests <code>{(t.cpu / 1000).toFixed(2)} cores · {fmtMem(kbToMib(t.memory), memUnit)} {memUnit}</code></span>
      {ext.length > 0 && <span>extended <code>{ext.join(", ")}</code></span>}
      {selector.length > 0 && <span>nodeSelector <code>{selector.join(", ")}</code></span>}
      {(t.nodeAffinity || []).length > 0 && <span>node affinity <code>{fmtNodeAffinity(t.nodeAffinity)}</code></span>}
      {(t.podAffinity || []).length > 0 && <span>pod affinity <code>{fmtPodTerms(t.podAffinity)}</code></span>}
      {(t.podAntiAffinity || []).length > 0 && <span>pod anti-affinity <code>{fmtPodTerms(t.podAntiAffinity)}</code></span>}
      {(t.topologySpread || []).length > 0 && (
        <span>topology spread <code>{t.topologySpread.map(c => `maxSkew ${c.maxSkew} per ${c.topologyKey}`).join("; ")}</code></span>
      )}
      {priorityLabel(t) && <span>priority <code>{priorityLabel(t)}</code></span>}
      {t.tolerations.length > 0 && <span>tolerations <code>{t.tolerations.map(fmtToleration).join(", ")}</code></span>}
    </div>
  );
}

function replicasHeadline(r, current) {
  const name = r.workload.name;
  if (r.displaced) {
    const how = `${r.placed === 1 ? "1 more replica gets" : `${r.placed} more replicas get`} a place only ${byEvicting(r.displaced)}`;
    return r.placed === r.requested
      ? `${how} — ${name} can scale from ${current} to ${current + r.placed} at their expense.`
      : `${how} — replica ${current + r.placed + 1} of ${name} would stay Pending.`;
  }
  if (r.fits) {
    const lead = r.requested === 1 ? "1 more replica fits" : `All ${r.requested} more replicas fit`;
    return `${lead} — ${name} can scale from ${current} to ${current + r.requested}.`;
  }
  if (r.placed === 0) return `No more replicas fit — replica ${current + 1} of ${name} would stay Pending.`;
  return `Only ${r.placed} of ${r.requested} more replicas fit — ${name} can grow from ${current} to ` +
    `${current + r.placed}, and replica ${current + r.placed + 1} would stay Pending.`;
}

function ReplicasModal({ ctx, workload, current, memUnit, fmtMem, onSimulation, onClose }) {
  // Asking to double the workload answers the common question without typing.
  const initial = Math.min(Math.max(current, 1), MAX_REPLICAS);
  const [countText, setCountText] = useState(String(initial));
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const count = Number(countText);
  const valid = Number.isInteger(count) && count >= 1 && count <= MAX_REPLICAS;

  const run = async (n) => {
    setBusy(true);
    try {
      const res = await window.k8sApi.replicas(ctx, workload, n);
      setResult(res);
      setError(null);
      onSimulation(replicasSimulation(res));
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => { run(initial); }, []);

  const submit = (e) => {
    e.preventDefault();
    if (valid) run(count);
  };

  const landing = result
    ? result.nodes.filter(v => v.replicas > 0).sort((a, b) => (b.replicas - a.replicas) || a.node.localeCompare(b.node))
    : [];

  return (
    <div className="overlay" onClick={onClose}>
      <div className="overlay-card sim-card" onClick={e => e.stopPropagation()}>
        <div className="overlay-head">
          <div>
            <div className="overlay-title">Can I scale {workload.name}?</div>
            <div className="overlay-sub">
              {workload.namespace}/{workload.kind} · {plural(current, "replica")} now · copy its pod and place each copy in turn
            </div>
          </div>
          <button className="icon-btn" onClick={onClose}><CloseIcon /></button>
        </div>

        <form className="sim-form" onSubmit={submit}>
          <label className="sim-field">
            <span className="ov-label">More replicas</span>
            <input type="number" min="1" max={MAX_REPLICAS} step="1" value={countText}
              onChange={e => setCountText(e.target.value)} />
          </label>
          <div className="sim-actions">
            {!valid && <span className="sim-error">Enter a whole number from 1 to {MAX_REPLICAS}</span>}
            {error && <span className="sim-error">{error}</span>}
            <button type="submit" className={`btn-primary ${busy ? "spinning" : ""}`} disabled={busy || !valid}>
              {busy ? "Simulating…" : "Simulate"}
            </button>
          </div>
        </form>

        {result && (
          <div className="overlay-pods">
            <TemplateLine t={result.template} memUnit={memUnit} fmtMem={fmtMem} />
            <div className={`sim-summary sim-summary-${summaryTone(result.placed === result.requested, result.displaced)}`}>
              {replicasHeadline(result, current)}
            </div>

            {result.placed < result.requested && (
              <div className="sim-group">
                <div className="ov-section-title">Where it stops</div>
                <div className="sim-reasons">
                  <span>
                    {result.total === 0
                      ? "the cluster has no nodes"
                      : `0/${result.total} nodes available: ` +
                        result.pending.map(x => `${x.nodes} ${reasonLabel(x.slug)}`).join(", ")}
                  </span>
                </div>
              </div>
            )}

            {landing.length > 0 && (
              <div className="sim-group">
                <div className="ov-section-title">Where they land · {plural(landing.length, "node")}</div>
                <div className="pod-rows">
                  {landing.map(v => (
                    <div key={v.node} className="pod-row sim-row sim-row-ok">
                      <div className="pod-row-name"><code>{v.node}</code></div>
                      <div className="pod-row-stat">
                        <span className="pod-row-num">+{v.replicas}</span>
                        <span className="pod-row-unit">{v.replicas === 1 ? "replica" : "replicas"}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
            <Displaced result={result} unchecked />
            <SimCaveat />
          </div>
        )}
      </div>
    </div>
  );
}

/* ─────────── Do the pending pods fit? ─────────── */

function pendingHeadline(r) {
  const extra = hypotheticalCount(r);
  if (r.total === 0) return r.gated.length ? "Every waiting pod is gated — nothing for the scheduler to place." : "No pod is waiting for a node.";
  if (r.displaced) {
    const how = `only get a place ${byEvicting(r.displaced)}`;
    return r.pending.length
      ? `${r.pending.length} of ${plural(r.total, "pending pod")} fit nowhere, and others ${how}.`
      : `${plural(r.total, "pending pod")}: all get a node, but some ${how}.`;
  }
  if (r.fits && extra) return `All ${plural(r.total, "pending pod")} fit once the ${plural(extra, "hypothetical node")} are added.`;
  if (r.fits) return `All ${plural(r.total, "pending pod")} fit on the current nodes — what keeps them Pending is something the simulator does not model, e.g. volumes.`;
  return `${r.pending.length} of ${plural(r.total, "pending pod")} fit nowhere${extra ? `, even with ${plural(extra, "hypothetical node")}` : ""}.`;
}

function PendingModal({ ctx, nodes, memUnit, fmtMem, onSimulation, onClose }) {
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);

  const show = (res) => {
    setResult(res);
    onSimulation(pendingSimulation(res));
  };

  useEffect(() => {
    let live = true;
    window.k8sApi.pending(ctx)
      .then(res => live && show(res))
      .catch(err => live && setError(err.message || String(err)));
    return () => { live = false; };
  }, [ctx]);

  return (
    <div className="overlay" onClick={onClose}>
      <div className="overlay-card sim-card" onClick={e => e.stopPropagation()}>
        <div className="overlay-head">
          <div>
            <div className="overlay-title">Do the pending pods fit?</div>
            <div className="overlay-sub">Place every pod waiting for a node, highest priority first, then biggest, like a drain does</div>
          </div>
          <button className="icon-btn" onClick={onClose}><CloseIcon /></button>
        </div>

        <div className="overlay-pods">
          {error && <div className="sim-summary sim-summary-fail">Pending pods simulation failed: {error}</div>}
          {!result && !error && <div className="sim-note">Simulating the pending pods…</div>}

          {result && (
            <>
              <div className={`sim-summary sim-summary-${summaryTone(!result.pending.length, result.displaced)}`}>
                {pendingHeadline(result)}
              </div>
              {result.total > 0 && (
                <ExtraNodesRerun nodes={nodes} hadExtra={hypotheticalCount(result) > 0}
                  run={async extraNodes => show(await window.k8sApi.pending(ctx, extraNodes))} />
              )}

              {result.pending.length > 0 && (
                <div className="sim-group">
                  <div className="ov-section-title">Still Pending · {result.pending.length}</div>
                  <div className="pod-rows">
                    {result.pending.map(p => (
                      <PodLine key={`${p.namespace}/${p.pod}`} p={p} memUnit={memUnit} fmtMem={fmtMem}>
                        <div className="sim-reasons">
                          <span>
                            {result.nodes === 0
                              ? "the cluster has no nodes"
                              : `0/${result.nodes} nodes available: ` +
                                p.reasons.map(x => `${x.nodes} ${reasonLabel(x.slug)}`).join(", ")}
                          </span>
                        </div>
                      </PodLine>
                    ))}
                  </div>
                </div>
              )}

              {result.placements.length > 0 && (
                <div className="sim-group">
                  <div className="ov-section-title">Would be placed · {result.placements.length}</div>
                  <div className="pod-rows">
                    {result.placements.map(p => (
                      <PodLine key={`${p.namespace}/${p.pod}`} p={p} memUnit={memUnit} fmtMem={fmtMem}>
                        <div className="sim-reasons sim-reasons-ok">
                          <span>→ {p.to}</span>
                          <EvictsNote evicts={p.evicts} />
                          {p.hypothetical && <span className="sim-tag sim-tag-hyp">hypothetical</span>}
                        </div>
                      </PodLine>
                    ))}
                  </div>
                </div>
              )}

              <Displaced result={result} unchecked />

              {result.gated.length > 0 && (
                <div className="sim-group">
                  <div className="ov-section-title">Scheduling-gated · {result.gated.length}</div>
                  <div className="sim-skipped">
                    {result.gated.map(g => (
                      <div key={`${g.namespace}/${g.pod}`} className="taint-row">
                        <code>{g.namespace}/{g.pod}</code>
                        <span className="taint-effect" title="The scheduler skips the pod until every gate is removed">
                          waits for {g.gates.join(", ")}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              <SimCaveat />
            </>
          )}
        </div>
      </div>
    </div>
  );
}

window.k8sSimulate = {
  REASONS, reasonLabel, parseSelector, parseTolerations, parseTaints, toExtraNodes, fitSimulation, drainSimulation,
  consolidationSimulation, replicasSimulation, pendingSimulation, scalableWorkload, FitModal, DrainButton, DrainReport,
  OutageModal, ConsolidationModal, RightsizingModal, ReplicasModal, PendingModal, CloseIcon,
};
