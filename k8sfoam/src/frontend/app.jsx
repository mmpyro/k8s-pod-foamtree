// Main app — sidebar + treemap grid for the k8sfoams dashboard.

const { useState, useEffect, useMemo, useRef } = React;
const { NodeCard, gridLayout, SLOT_GAP, ZONE_HEADER } = window.k8sTreemap;
const { Scene3D } = window.k8sScene3D;
const { workloadKey, workloadLabel } = window.k8sWorkload;
const { warnInfo, statusOf, WARNING_ORDER } = window.k8sNodeStatus;
const { findingInfo, FINDING_ORDER, PodAuditBadge } = window.k8sPodAudit;
const { QOS_INFO, QOS_ORDER, NEUTRAL_HUE } = window.k8sQos;
const { GROUP_MODES, groupMode, groupNodes } = window.k8sTopology;
const { nodeCost, fmtUsd } = window.k8sCost;
const { costBreakdown } = window.k8sPodCost;
const {
  isBytes, isDevice, resourceMeta, nodeCap, nodeUsed, detectResources, fmtMem, fmtValue, unitOf, fragmentation,
  metricValue, podUsage, USAGE_BANDS,
} = window.k8sResources;
const { usageRows, usageTotals, capacitySplit } = window.k8sUsage;
const { DeltaView } = window.k8sDelta;
const { ScatterView } = window.k8sScatter;
const {
  FitModal, DrainButton, DrainReport, OutageModal, ConsolidationModal, RightsizingModal, ReplicasModal, PendingModal, drainSimulation,
  scalableWorkload,
} = window.k8sSimulate;
const { AdvisorModal, AssistantModal } = window.k8sAdvisor;

const SIM_KINDS = {
  fit: "Fit simulation", drain: "Drain simulation", outage: "Outage simulation", consolidation: "Consolidation", rightsizing: "Right-sizing", replicas: "Replica simulation",
  pending: "Pending pods",
};
const { readHash, writeHash } = window.k8sUrlState;
const api = window.k8sApi;

// ?embed=1 — the dashboard inside a docs page: sidebar collapsed, with a link
// out to the full-page demo. Separate from the #… view state on purpose.
const EMBED = new URLSearchParams(window.location.search).get("embed") === "1";

const COLOR_MODES = [
  { id: "node", label: "Node" },
  { id: "qos", label: "QoS" },
];
// Offered only while comparing snapshots, so a link never carries it.
const DIFF_COLOR = { id: "diff", label: "Diff" };
const { DIFF_KINDS, DIFF_HUES, diffNodes } = window.k8sSnapDiff;

// Per-node hue assignment — deterministic from index, evenly spaced around wheel.
function nodeHue(idx, scheme) {
  if (scheme === "monochrome") return 265;
  if (scheme === "status") {
    // returned from utilization later — we'll override at card level
    return [200, 145, 50, 25][idx % 4];
  }
  // spectrum
  return Math.floor((idx * 137.5) % 360);
}

// Always offered; extended resources detected on the cluster are appended.
const BASE_METRICS = [resourceMeta("cpu"), resourceMeta("mem")];
const isBase = metric => metric === "cpu" || metric === "mem";

const VIEWS = [
  { id: "2d", label: "2D Map", icon: "rect" },
  { id: "3d", label: "3D Cubes", icon: "cube" },
  // `short`: the header pill label; DELTA and SCATTER would squeeze the title.
  { id: "delta", label: "Delta", icon: "delta", short: "Δ" },
  { id: "scatter", label: "Scatter", icon: "scatter", short: "XY" },
];
// Views that compare requests with live usage.
const USAGE_VIEWS = ["delta", "scatter"];

const MEM_UNITS = ["MiB", "GiB", "TiB"];
// metrics-server scrapes every 15 s by default; polling faster shows nothing new.
const USAGE_POLL_MS = 30000;
// Sample fill height of each band's chip swatch, in USAGE_BANDS order.
const BAND_SWATCH = ["15%", "55%", "90%", "100%"];

// What the view shows with nothing in the URL; also what writeHash leaves out.
const URL_DEFAULTS = {
  view: "2d", metric: "cpu", colorBy: "node", groupBy: "none", memUnit: "GiB", query: "", workload: null,
};

// Hash values checked against what the UI offers; anything else is its default.
// The metric is kept as is: only loaded data can tell whether it exists, and
// App falls back to CPU once it does.
function linkState(raw) {
  const pick = (v, ids, field) => (ids.includes(v) ? v : URL_DEFAULTS[field]);
  return {
    ctx: raw.ctx || null,
    view: pick(raw.view, VIEWS.map(v => v.id), "view"),
    metric: raw.metric || URL_DEFAULTS.metric,
    colorBy: pick(raw.colorBy, COLOR_MODES.map(c => c.id), "colorBy"),
    groupBy: pick(raw.groupBy, GROUP_MODES.map(g => g.id), "groupBy"),
    memUnit: pick(raw.memUnit, MEM_UNITS, "memUnit"),
    query: raw.query || URL_DEFAULTS.query,
    workload: raw.workload || URL_DEFAULTS.workload,
  };
}

const TWEAK_DEFAULTS = /*EDITMODE-BEGIN*/{
  "colorScheme": "spectrum",
  "nodeStyle": "gradient",
  "density": "comfortable",
  "showLabels": true,
  "accent": "#7c5cff"
}/*EDITMODE-END*/;

// Backend memory values are decimal kB (1 kB = 1000 bytes),
// so MiB = kB * 1000 / 1024^2 — not a plain /1024, which would treat kB as KiB.
function kbToMib(kb) {
  return (kb * 1000) / (1024 * 1024);
}

// Extended resource map from the backend, with byte-sized values converted
// from kB to MiB like memory. Devices stay a plain count.
function extOf(extended) {
  const out = {};
  for (const [name, v] of Object.entries(extended || {})) out[name] = isBytes(name) ? kbToMib(v) : v;
  return out;
}

// Node objects the views share, from the GET /resources payload: memory and
// byte-sized extended resources converted to MiB, pod requests summed per node.
function toNodes(payload) {
  return (payload.nodes || []).map(toNode);
}

// A simulation's hypothetical nodes, drawn after the real ones as dashed ghosts.
// Their ids cannot collide with real ones, and their hues follow the real nodes'.
function toGhostNodes(sim, offset) {
  return ((sim && sim.hypothetical) || []).map((n, i) => ({
    ...toNode(n, offset + i), id: `hyp-${n.name}`, hypothetical: true,
  }));
}

// GET /usage as the views' lookup: memory converted from kB to MiB like the requests.
function toUsage(payload) {
  const pods = Object.fromEntries(Object.entries(payload.pods || {}).map(([k, v]) => [k, { cpu: v.cpu, mem: kbToMib(v.memory) }]));
  return { available: !!payload.available, reason: payload.reason || null, pods };
}

function toNode(n, idx) {
  let cpuUsed = 0;
  let memUsed = 0;
  const extUsed = {};

  const pods = (n.pods || []).map(p => {
    const podExt = extOf(p.extended);
    cpuUsed += p.cpu || 0;
    memUsed += p.memory || 0;
    for (const [name, v] of Object.entries(podExt)) extUsed[name] = (extUsed[name] || 0) + v;

    return {
      name: p.name,
      shortName: p.name.split('-')[0],
      // Selector metadata for the query bar.
      namespace: p.namespace || "",
      labels: p.labels || {},
      qos: p.qos || "",
      hasInit: !!p.hasInitContainers,
      // Best-practice rule slugs, decided by the backend.
      findings: p.findings || [],
      // Controlling workload { kind, name }; null for naked pods and old data.
      owner: p.owner || null,
      // null on snapshots from versions without it; the live backend sends 0 for none.
      priority: p.priority ?? null,
      priorityClass: p.priorityClass || null,
      preemptionPolicy: p.preemptionPolicy || null,
      // Effective request (what the scheduler reserves) — init containers
      // run sequentially, so this is max(sum regular, max init), not a sum.
      cpu: p.cpu || 0,
      mem: kbToMib(p.memory || 0),
      ext: podExt,
      containers: (p.containers || []).map(c => ({
        name: c.name,
        init: !!c.init,
        cpu: c.cpu || 0,
        mem: kbToMib(c.memory || 0),
        ext: extOf(c.extended)
      }))
    };
  });

  const cpuCapacity = n.cpu || 0;
  const memCapacity = kbToMib(n.memory || 0);
  const convertedMemUsed = kbToMib(memUsed);
  // Placement labels from the backend; null wherever the node is unlabelled.
  const topo = n.topology || {};
  const extCap = extOf(n.extended);
  const extFree = {};
  for (const [name, cap] of Object.entries(extCap)) extFree[name] = Math.max(0, cap - (extUsed[name] || 0));

  return {
    id: `node-${idx}`,
    name: n.name,
    topology: {
      zone: topo.zone || null,
      region: topo.region || null,
      instanceType: topo.instanceType || null,
      nodePool: topo.nodePool || null,
      capacityType: topo.capacityType || null,
    },
    cpuCapacity,
    memCapacity,
    cpuUsed,
    memUsed: convertedMemUsed,
    cpuFree: Math.max(0, cpuCapacity - cpuUsed),
    memFree: Math.max(0, memCapacity - convertedMemUsed),
    extCap,
    extUsed,
    extFree,
    pods,
    // Node health from the backend.
    warnings: n.warnings || [],
    taints: n.taints || [],
    conditions: n.conditions || {},
    unschedulable: !!n.unschedulable,
    status: statusOf(n.warnings || []),
    // On-demand list price {hourly, source}; null when unknown.
    price: n.price || null,
  };
}

function App() {
  const [tw, setTweak] = useTweaks(TWEAK_DEFAULTS);
  // The view a link opened with, read once.
  const [initial] = useState(() => linkState(readHash(window.location.hash)));

  const [view, setView] = useState(initial.view);
  const [zoom, setZoom] = useState(0.7);
  const [metric, setMetric] = useState(initial.metric);
  const [colorBy, setColorBy] = useState(initial.colorBy);
  // "none" keeps the flat map; any other mode boxes nodes by that topology label.
  const [groupBy, setGroupBy] = useState(initial.groupBy);
  const [memUnit, setMemUnit] = useState(initial.memUnit);
  // Last /usage answer for `ctx` (toUsage), or { available: false, reason } when it failed.
  const [usage, setUsage] = useState(null);
  // A USAGE_BANDS key: Delta and Scatter show only the pods in that band.
  const [usageFilter, setUsageFilter] = useState(null);
  // "ns/name" of the pod last clicked in Delta or Scatter; the workload pin is the shared selection.
  const [pickedPod, setPickedPod] = useState(null);
  // Delta list sort and node scope, kept here so a tab switch does not reset them.
  const [deltaSort, setDeltaSort] = useState({ key: "idle", desc: true });
  const [deltaScope, setDeltaScope] = useState("");
  const [refreshInterval, setRefreshInterval] = useState(60);
  // Live: refetch when the server's watch cache reports a change (/events).
  // Polling every refreshInterval stays on whenever the stream is not live.
  const [liveMode, setLiveMode] = useState(true);
  // "connecting" | "live" | "reconnecting" | "off" (no stream: polling only).
  const [liveStatus, setLiveStatus] = useState("off");
  const [contexts, setContexts] = useState([]);
  const [contextIdx, setContextIdx] = useState(0);
  const [query, setQuery] = useState(initial.query);
  const [refreshing, setRefreshing] = useState(false);
  const [lastRefresh, setLastRefresh] = useState(Date.now());
  const [focused, setFocused] = useState(null);
  // Cross-node workload highlighting. A click pins a workload; hover only
  // previews one, so a pinned selection always wins over the pointer.
  const [selectedWorkload, setSelectedWorkload] = useState(initial.workload);
  const [hoveredWorkload, setHoveredWorkload] = useState(null);
  // Latest fit, drain, outage, consolidation or replica simulation: { kind, summary, ok, verdicts: Map<node, verdict> }.
  // Its verdicts outline nodes in both views until cleared.
  const [sim, setSim] = useState(null);
  const [fitOpen, setFitOpen] = useState(false);
  // Topology group whose loss is simulated, { by, value, mode }; null while closed.
  const [outageGroup, setOutageGroup] = useState(null);
  const [consolidationOpen, setConsolidationOpen] = useState(false);
  const [rightsizingOpen, setRightsizingOpen] = useState(false);
  const [replicasOpen, setReplicasOpen] = useState(false);
  const [pendingOpen, setPendingOpen] = useState(false);
  // AI advisor: {enabled, model} from the server, null until known or when it fails.
  const [advisor, setAdvisor] = useState(null);
  const [advisorOpen, setAdvisorOpen] = useState(false);
  // Consent is per page load: until Send in the consent step, nothing goes to the model.
  const [advisorConsent, setAdvisorConsent] = useState(false);
  const [advisorRedact, setAdvisorRedact] = useState(true);
  // Last ask: { ctx, busy } while waiting, then { ctx, result } or { ctx, error }.
  const [advice, setAdvice] = useState(null);
  // Assistant chat: { ctx, turns, busy, error }; a new context starts a new chat.
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [chat, setChat] = useState(null);
  const [sidebarOpen, setSidebarOpen] = useState(!EMBED);
  const [liveNodes, setNodes] = useState([]);
  // Unbound pods the scheduler is trying to place; offers the pending pods simulation.
  const [pendingPods, setPendingPods] = useState(0);
  // Snapshot date, live price errors and the cloud nodes left unpriced; null without pricing.
  const [livePricing, setPricing] = useState(null);
  // Context name the loaded nodes came from; null until the first load.
  const [loadedCtx, setLoadedCtx] = useState(null);
  const [error, setError] = useState(null);
  const [exportError, setExportError] = useState(null);
  // Why the view differs from the link that opened it, e.g. an unknown context.
  const [urlNotice, setUrlNotice] = useState(null);
  // A JSON report opened from a file: { context, generatedAt, version, nodes, pendingPods, pricing }.
  // While set it replaces the live data, and everything that asks the server is off.
  const [snapshot, setSnapshot] = useState(null);
  const [fileError, setFileError] = useState(null);
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef(null);
  // What the file picker was opened for: "open" or "compare".
  const fileModeRef = useRef("open");
  // A report the view is compared with (same shape as `snapshot`), or null.
  const [baseline, setBaseline] = useState(null);
  const shownNodes = snapshot ? snapshot.nodes : liveNodes;
  // Recomputed on every live refresh, so a snapshot compares with live as it changes.
  const diff = useMemo(
    () => (baseline && shownNodes.length > 0 ? diffNodes(baseline.nodes, shownNodes, workloadKey) : null),
    [baseline, shownNodes]
  );
  const nodes = diff ? diff.after : shownNodes;
  // Nodes only the baseline has, drawn as ghosts with their pods marked removed.
  const diffGhosts = useMemo(() => (diff ? diff.removedNodes.map(n => ({
    ...n, id: `gone-${n.name}`, hypothetical: true, ghostLabel: "removed", ghostTitle: "In the compared snapshot only",
  })) : []), [diff]);
  const pricing = snapshot ? snapshot.pricing : livePricing;
  const gridWrapRef = useRef(null);
  const captureRef = useRef(null);
  // Set by a link that switches context, so the switch keeps the link's pin.
  const keepPinRef = useRef(false);
  // Context whose data a link's pinned workload is still to be checked against.
  const pinCheckRef = useRef(null);

  // Index of the context a link names. An unknown name keeps `fallback` and
  // says so, rather than leaving the link's recipient on an empty view.
  const resolveContext = (list, name, fallback) => {
    if (!name) return fallback;
    const idx = list.findIndex(c => c.context === name);
    if (idx !== -1) return idx;
    const where = api.isStatic ? "the demo" : "your kubeconfig";
    setUrlNotice(`Context "${name}" from the link is not in ${where}; showing ${shortContext(list[fallback].context)} instead.`);
    return fallback;
  };

  // Load contexts from server
  useEffect(() => {
    api.contexts()
      .then(data => {
        if (data && data.length > 0) {
          setContexts(data);
          const activeIdx = data.findIndex(c => c.active);
          const idx = resolveContext(data, initial.ctx, activeIdx !== -1 ? activeIdx : 0);
          setContextIdx(idx);
          if (initial.workload) pinCheckRef.current = data[idx].context;
        } else {
          console.warn("No contexts config found");
          setContexts([]);
          setContextIdx(0);
        }
      })
      .catch(err => {
        console.warn("Failed to fetch contexts:", err);
        setError(err.message || String(err));
        setContexts([]);
        setContextIdx(0);
      });
  }, []);

  const currentCtx = contexts[contextIdx];
  const ctxName = currentCtx ? currentCtx.context : null;

  useEffect(() => {
    api.advisorStatus().then(setAdvisor).catch(() => setAdvisor(null));
  }, []);

  // Lives in App, not the modal: a local model answers in minutes and the modal may be closed meanwhile.
  // An answer for a context or scope the user has since left is dropped.
  const scopeKey = scope => (scope ? scope.pods.join(",") : null);
  const askAdvisor = () => {
    const ctx = ctxName;
    const scope = advisorScope;
    setAdvisorConsent(true);
    setAdvice({ ctx, busy: true, scope });
    const settle = next => setAdvice(a => (a && a.ctx === ctx && scopeKey(a.scope) === scopeKey(scope) ? next : a));
    api.advisor(ctx, advisorRedact, scope && scope.pods)
      .then(result => settle({ ctx, result, scope }))
      .catch(err => settle({ ctx, error: err.message || String(err), scope }));
  };
  const ctxAdvice = advice && advice.ctx === ctxName ? advice : null;
  const openAdvisor = () => {
    setAdvisorOpen(true);
    // Ask again when the query or the pin changed since the last answer, not only on a first open.
    if (advisorConsent && (!ctxAdvice || scopeKey(ctxAdvice.scope) !== scopeKey(advisorScope))) askAdvisor();
  };
  // Like askAdvisor: the request outlives the modal, and an answer for a context since left is dropped.
  const ctxChat = chat && chat.ctx === ctxName ? chat : null;
  const askAssistant = question => {
    const ctx = ctxName;
    const history = (ctxChat ? ctxChat.turns : []).map(({ role, content }) => ({ role, content }));
    const turns = [...history, { role: "user", content: question }];
    setChat({ ctx, turns, busy: true });
    const settle = next => setChat(c => (c && c.ctx === ctx ? next : c));
    let partial = "";
    const onDelta = delta => {
      partial += delta;
      const content = partial;
      settle({ ctx, turns: [...turns, { role: "assistant", content }], busy: true });
    };
    api.assistant(ctx, { question, history, redact: advisorRedact }, onDelta)
      .then(r => settle({ ctx, turns: [...turns, { role: "assistant", content: r.answer, sources: r.sources, usage: r.usage }] }))
      .catch(err => settle({ ctx, turns, error: err.message || String(err) }));
  };
  const applyQuery = q => {
    setQuery(q);
    setAssistantOpen(false);
  };
  const highlightAdvice = target => {
    if (target.workload) setSelectedWorkload(target.workload);
    if (target.query) setQuery(target.query);
    setAdvisorOpen(false);
  };

  // One load at a time: a request made meanwhile (a change event, a context
  // switch) runs once the current one ends, with the latest context.
  const loadingRef = useRef(false);
  const reloadRef = useRef(false);

  // Fetch cluster resource data
  const loadData = async () => {
    if (loadingRef.current) {
      reloadRef.current = true;
      return;
    }
    loadingRef.current = true;
    setRefreshing(true);
    try {
      const payload = await api.resources(ctxName);
      setNodes(toNodes(payload));
      setPendingPods(payload.pendingPods || 0);
      setPricing(payload.pricing || null);
      setLoadedCtx(ctxName);
      setError(null);
      setLastRefresh(Date.now());
    } catch (err) {
      console.error("Error loading resources from live cluster:", err);
      setError(err.message || String(err));
    } finally {
      loadingRef.current = false;
      setRefreshing(false);
      if (reloadRef.current) {
        reloadRef.current = false;
        loadDataRef.current();
      }
    }
  };

  useEffect(() => {
    if (contexts.length > 0) {
      loadData();
    }
  }, [contextIdx, contexts.length]);

  // Switching context swaps the whole data set, so a workload pinned in the
  // previous cluster is meaningless in the new one: it would match nothing and
  // dim every pod on screen with no pod glowing to explain why. Resolving the
  // first context is not a switch, and a link that switches brings its own pin.
  const prevCtxRef = useRef(null);
  useEffect(() => {
    const prev = prevCtxRef.current;
    prevCtxRef.current = ctxName;
    if (prev === null || prev === ctxName) return;
    if (keepPinRef.current) keepPinRef.current = false;
    else setSelectedWorkload(null);
    setHoveredWorkload(null);
    setSim(null);
  }, [ctxName]);

  // Keep a stable ref to the latest loadData so the auto-refresh interval
  // always calls the current closure without re-subscribing each render.
  const loadDataRef = useRef(loadData);
  loadDataRef.current = loadData;

  const parsedQuery = useMemo(() => window.k8sQuery.parseQuery(query), [query]);

  // Matched pods are highlighted and unmatched ones dimmed — nodes are never
  // removed. A malformed query stays inert (and reports itself in the header)
  // rather than dimming everything on a half-typed token.
  const match = useMemo(() => {
    const active = parsedQuery.terms.length > 0 && parsedQuery.errors.length === 0;
    const pods = new Set();
    const dimNodes = new Set();
    let total = 0;
    for (const n of [...nodes, ...diffGhosts]) {
      if (!n.hypothetical) total += n.pods.length;
      if (!active) continue;
      if (!window.k8sQuery.nodeMatches(n, parsedQuery)) dimNodes.add(n.name);
      for (const p of n.pods) {
        if (window.k8sQuery.podMatches(p, parsedQuery, n)) pods.add(p);
      }
    }
    return { active, pods, dimNodes, count: active ? pods.size : total, total, errors: parsedQuery.errors };
  }, [nodes, diffGhosts, parsedQuery]);

  const highlight = selectedWorkload || hoveredWorkload;
  const highlightActive = !!selectedWorkload;

  // What the advisor looks at: the pinned workload's pods, else the query's matches, else the whole cluster (null).
  const advisorScope = useMemo(() => {
    let pods, label;
    if (selectedWorkload) {
      pods = nodes.flatMap(n => n.pods.filter(p => workloadKey(p) === selectedWorkload));
      label = `the pinned workload ${workloadLabel(selectedWorkload)}`;
    } else if (match.active) {
      pods = [...match.pods];
      label = "the query";
    } else {
      return null;
    }
    return { label, pods: pods.map(p => `${p.namespace}/${p.name}`) };
  }, [nodes, selectedWorkload, match]);

  const toggleWorkload = (wl) => setSelectedWorkload(prev => (prev === wl ? null : wl));
  // Delta / Scatter click: pins the pod's workload like the map does, and remembers the pod itself.
  const selectPod = (pod) => {
    const id = `${pod.namespace}/${pod.name}`;
    const wl = workloadKey(pod);
    if (selectedWorkload === wl && pickedPod === id) { setSelectedWorkload(null); return; }
    setSelectedWorkload(wl);
    setPickedPod(id);
  };

  // Replica spread of the pinned workload. Counted over every node, ignoring
  // the query — the point of the readout is the cluster-wide picture.
  const workloadStats = useMemo(() => {
    if (!selectedWorkload) return null;
    const spread = new Set();
    let replicas = 0;
    for (const n of nodes) {
      for (const p of n.pods) {
        if (workloadKey(p) !== selectedWorkload) continue;
        replicas++;
        spread.add(n.name);
      }
    }
    return { key: selectedWorkload, replicas, nodes: spread.size, scalable: scalableWorkload(selectedWorkload) };
  }, [nodes, selectedWorkload]);

  // Resource picker: cpu and memory, then whatever this cluster can allocate.
  const extended = useMemo(() => detectResources(nodes), [nodes]);
  const metrics = useMemo(() => [...BASE_METRICS, ...extended.map(resourceMeta)], [extended]);

  // A context without GPUs cannot show a GPU map; fall back instead of
  // drawing an empty grid. Skipped while nothing is loaded yet, and while the
  // data on screen still belongs to the previous context.
  useEffect(() => {
    if (nodes.length > 0 && (snapshot || loadedCtx === ctxName) && !metrics.some(m => m.id === metric)) setMetric("cpu");
  }, [metrics, nodes.length, metric, loadedCtx, ctxName, snapshot]);

  // A link can pin a workload the cluster no longer runs, which would dim every
  // pod; once its context has loaded, drop such a pin.
  useEffect(() => {
    if (pinCheckRef.current === null || loadedCtx !== pinCheckRef.current) return;
    pinCheckRef.current = null;
    if (workloadStats && workloadStats.replicas === 0) setSelectedWorkload(null);
  }, [loadedCtx, workloadStats]);

  // Applies a link pasted into an open tab. Every field is set, so keys the
  // link leaves out go back to their defaults.
  const applyLink = (link) => {
    setView(link.view);
    setMetric(link.metric);
    setColorBy(link.colorBy);
    setGroupBy(link.groupBy);
    setMemUnit(link.memUnit);
    setQuery(link.query);
    setSelectedWorkload(link.workload);
    setUrlNotice(null);
    if (contexts.length === 0) return;
    const idx = resolveContext(contexts, link.ctx, contextIdx);
    keepPinRef.current = idx !== contextIdx;
    setContextIdx(idx);
    pinCheckRef.current = link.workload ? contexts[idx].context : null;
  };
  const applyLinkRef = useRef(applyLink);
  applyLinkRef.current = applyLink;

  // replaceState fires no hashchange, so only an edited or pasted URL lands here.
  useEffect(() => {
    const onHash = () => applyLinkRef.current(linkState(readHash(window.location.hash)));
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  // Mirror the view into the URL. Replace, not push: typing a query must not
  // flood history. Waits for /contexts, so an incoming link is applied before
  // anything is written over it.
  useEffect(() => {
    if (!ctxName) return;
    const hash = writeHash(
      { ctx: ctxName, view, metric, colorBy, groupBy, memUnit, query, workload: selectedWorkload },
      URL_DEFAULTS,
    );
    if (hash === window.location.hash) return;
    const { pathname, search } = window.location;
    window.history.replaceState(null, "", `${pathname}${search}${hash}`);
  }, [ctxName, view, metric, colorBy, groupBy, memUnit, query, selectedWorkload]);

  // What the 2D map and the 3D view draw: the cluster, plus the shown simulation's
  // hypothetical nodes. Everything else — totals, query, sidebar, exports — reads `nodes`.
  const viewNodes = useMemo(() => {
    const ghosts = [...diffGhosts, ...toGhostNodes(sim, nodes.length + diffGhosts.length)];
    return ghosts.length ? [...nodes, ...ghosts] : nodes;
  }, [nodes, sim, diffGhosts]);
  // A ghost has no pods to list and nothing to drain.
  const focusNode = node => { if (!node.hypothetical) setFocused(node); };

  // Totals
  const totals = useMemo(() => {
    const t = { cpuCap: 0, cpuUsed: 0, memCap: 0, memUsed: 0, pods: 0, nodes: nodes.length, extCap: {}, extUsed: {} };
    for (const n of nodes) {
      t.cpuCap += n.cpuCapacity;
      t.cpuUsed += n.cpuUsed;
      t.memCap += n.memCapacity;
      t.memUsed += n.memUsed;
      t.pods += n.pods.length;
      for (const [name, v] of Object.entries(n.extCap)) t.extCap[name] = (t.extCap[name] || 0) + v;
      for (const [name, v] of Object.entries(n.extUsed)) t.extUsed[name] = (t.extUsed[name] || 0) + v;
    }
    return t;
  }, [nodes]);

  // Monthly cost of the priced nodes; spot ones are counted at on-demand price.
  const cost = useMemo(() => {
    const c = { monthly: 0, idle: 0, priced: 0, spot: 0 };
    for (const n of nodes) {
      const nc = nodeCost(n);
      if (!nc) continue;
      c.monthly += nc.monthly;
      c.idle += nc.idle;
      c.priced += 1;
      if (n.topology.capacityType === "spot") c.spot += 1;
    }
    return c;
  }, [nodes]);
  // The same money per namespace and workload; null when no node has a price.
  const breakdown = useMemo(() => costBreakdown(nodes), [nodes]);

  // Live updates. The browser reconnects a dropped stream by itself; it gives
  // up (CLOSED) only when the server refuses it, e.g. a 404 under --no-watch.
  useEffect(() => {
    if (!liveMode || contexts.length === 0 || snapshot) {
      setLiveStatus("off");
      return;
    }
    const source = api.events(ctxName);
    if (!source) {
      setLiveStatus("off");
      return;
    }
    let reconnect = false;
    setLiveStatus("connecting");
    source.addEventListener("ready", () => {
      setLiveStatus("live");
      // The context switch already loaded once; a reconnect may have missed changes.
      if (reconnect) loadDataRef.current();
      reconnect = true;
    });
    source.addEventListener("changed", () => loadDataRef.current());
    source.onerror = () => setLiveStatus(source.readyState === EventSource.CLOSED ? "off" : "reconnecting");
    return () => source.close();
  }, [liveMode, contextIdx, contexts.length, !!snapshot]);

  // Auto-refresh tick — re-fetch live cluster data every refreshInterval
  // seconds, unless the live stream is delivering changes.
  useEffect(() => {
    if (liveStatus === "live" || api.isStatic || snapshot) return;
    const id = setInterval(() => {
      if (contexts.length > 0) loadDataRef.current();
    }, refreshInterval * 1000);
    return () => clearInterval(id);
  }, [refreshInterval, contexts.length, liveStatus, !!snapshot]);

  const usageView = USAGE_VIEWS.includes(view);
  // Live usage: read every USAGE_POLL_MS while Delta or Scatter is shown, and dropped on
  // leaving them so a return never shows old numbers. Not on every data reload: a busy
  // cluster reloads up to once a second, metrics-server refreshes every ~15 s.
  useEffect(() => {
    if (!ctxName || snapshot || !usageView) return;
    let stale = false;
    const fetchUsage = () => api.usage(ctxName)
      .then(u => { if (!stale) setUsage({ ...toUsage(u), ctx: ctxName }); })
      .catch(err => { if (!stale) setUsage({ available: false, reason: err.message || String(err), ctx: ctxName }); });
    fetchUsage();
    const id = !api.isStatic ? setInterval(fetchUsage, USAGE_POLL_MS) : null;
    return () => { stale = true; if (id) clearInterval(id); setUsage(null); };
  }, [ctxName, usageView, !!snapshot]);
  // Why Delta and Scatter have nothing to compare, or null when they can. Snapshots carry no usage.
  const usageBlocked = snapshot || diff ? "Live only: snapshots carry no usage"
    : !usage || usage.ctx !== ctxName ? "Checking metrics-server…"
    : usage.available ? null : `Usage needs metrics-server: ${usage.reason}`;
  // What Delta and Scatter compare: the lookup on those tabs, null otherwise.
  const shownUsage = usageView && !usageBlocked ? usage : null;
  // The usage strip and its band filter: Delta and Scatter, cpu/mem only (what metrics-server reports).
  const usageStrip = !!shownUsage && isBase(metric);
  // One row per pod for the strip, Delta and Scatter, so their totals and band counts agree.
  const allUsageRows = useMemo(
    () => (usageStrip ? usageRows(nodes, p => metricValue(p, metric), p => podUsage(shownUsage, p, metric)) : []),
    [usageStrip, nodes, shownUsage, metric]
  );
  // Delta and Scatter draw only the query's pods (the map dims the rest instead).
  const queryRows = useMemo(
    () => (match.active ? allUsageRows.filter(r => match.pods.has(r.pod)) : allUsageRows),
    [allUsageRows, match]
  );

  // React fires no mouseleave when the hovered pod unmounts — a refresh
  // dropping the pod or a view switch both do that — so a stale preview would
  // dim the grid with the cursor over nothing. Drop the preview whenever the
  // rendered set is replaced; the pin is unaffected.
  useEffect(() => { setHoveredWorkload(null); }, [nodes, view]);

  // Escape clears the highlight — pin, hover preview and simulation outlines alike.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== "Escape") return;
      setSelectedWorkload(null);
      setHoveredWorkload(null);
      setSim(null);
      setFitOpen(false);
      setOutageGroup(null);
      setConsolidationOpen(false);
      setRightsizingOpen(false);
      setReplicasOpen(false);
      setPendingOpen(false);
      setAdvisorOpen(false);
      setAssistantOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // One row per distinct warning present in the cluster, worst first. Empty on
  // a healthy cluster, which is what hides the legend entirely.
  const health = useMemo(() => {
    const counts = new Map();
    for (const n of nodes) {
      for (const w of n.warnings || []) counts.set(w, (counts.get(w) || 0) + 1);
    }
    return [...counts.entries()]
      .map(([slug, count]) => ({ slug, count, ...warnInfo(slug) }))
      .sort((a, b) => WARNING_ORDER.indexOf(a.slug) - WARNING_ORDER.indexOf(b.slug));
  }, [nodes]);

  // One row per audit rule broken anywhere in the cluster, counted in pods.
  const audit = useMemo(() => {
    const counts = new Map();
    for (const n of nodes) {
      for (const p of n.pods) {
        for (const f of p.findings || []) counts.set(f, (counts.get(f) || 0) + 1);
      }
    }
    return [...counts.entries()]
      .map(([slug, count]) => ({ slug, count, ...findingInfo(slug) }))
      .sort((a, b) => FINDING_ORDER.indexOf(a.slug) - FINDING_ORDER.indexOf(b.slug));
  }, [nodes]);

  // Every class gets a row, even at zero — "no BestEffort pods" is the answer
  // an SRE is usually looking for. Pods with no reported class are not counted.
  const qosBreakdown = useMemo(() => {
    const counts = new Map(QOS_ORDER.map(q => [q, 0]));
    for (const n of nodes) {
      for (const p of n.pods) if (counts.has(p.qos)) counts.set(p.qos, counts.get(p.qos) + 1);
    }
    return QOS_ORDER.map(q => ({ qos: q, count: counts.get(q), ...QOS_INFO[q] }));
  }, [nodes]);

  // One row per zone / pool when grouping is on — the capacity imbalance view.
  const topology = useMemo(
    () => (groupBy === "none" ? [] : groupNodes(nodes, groupBy, metric)),
    [nodes, groupBy, metric]
  );

  // In QoS mode node chrome goes neutral, so only the pods carry colour.
  const hueOf = idx => (colorBy !== "node" ? NEUTRAL_HUE : nodeHue(idx, tw.colorScheme));

  // Diff colours mean nothing once the comparison ends.
  useEffect(() => {
    if (!baseline && colorBy === "diff") setColorBy("node");
  }, [baseline, colorBy]);

  // A pin, simulation or open node card belongs to the data it was made on.
  const resetSelection = () => {
    setSelectedWorkload(null);
    setHoveredWorkload(null);
    setSim(null);
    setFocused(null);
  };
  const readReport = async (file) => {
    const snap = window.k8sSnapshot.parseReport(await file.text(), isBytes);
    return {
      context: snap.context, generatedAt: snap.generatedAt, version: snap.version,
      nodes: toNodes(snap.payload), pendingPods: snap.payload.pendingPods, pricing: snap.payload.pricing,
    };
  };
  const openSnapshot = async (file) => {
    try {
      setFileError(null);
      setSnapshot(await readReport(file));
      resetSelection();
    } catch (err) {
      setFileError(`${file.name}: ${err.message || String(err)}`);
    }
  };
  // The file is the "before" side and the view the "after" one; with a snapshot
  // open, the older of the two is "before" whichever was picked first.
  const compareWith = async (file) => {
    try {
      setFileError(null);
      const other = await readReport(file);
      if (snapshot && other.generatedAt && snapshot.generatedAt && other.generatedAt > snapshot.generatedAt) {
        setBaseline(snapshot);
        setSnapshot(other);
      } else {
        setBaseline(other);
      }
      setColorBy("diff");
    } catch (err) {
      setFileError(`${file.name}: ${err.message || String(err)}`);
    }
  };
  const backToLive = () => {
    setSnapshot(null);
    resetSelection();
    if (contexts.length > 0) loadData();
  };
  // Only a file drag shows the drop target; dragging text or a pod does not.
  const isFileDrag = e => Array.from(e.dataTransfer.types || []).includes("Files");
  const onDragOver = e => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    setDragging(true);
  };
  const onDrop = e => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files[0];
    if (file) openSnapshot(file);
  };

  // Image and report downloads. Images show what is on screen — current view,
  // metric, colours, query and pinned workload; reports carry every pod.
  const onExport = async (kind) => {
    const k = window.k8sExport;
    const ctx = snapshot ? snapshot.context : contexts[contextIdx] ? contexts[contextIdx].context : "";
    try {
      setExportError(null);
      if (kind === "open" || kind === "compare") {
        fileModeRef.current = kind;
        fileRef.current.click();
        return;
      }
      if (kind === "link") {
        await copyText(window.location.href);
        return true;
      }
      if (kind === "json") {
        const body = k.reportJson({
          nodes, totals, context: ctx, metric, query, match, pricing,
          pendingPods: snapshot ? snapshot.pendingPods : pendingPods,
        });
        k.download(new Blob([body], { type: "application/json" }), k.fileName(ctx, "report", "json"));
        return;
      }
      if (kind === "csv") {
        const body = k.toCsv(k.podRows(nodes, match, ctx), k.csvColumns(nodes));
        k.download(new Blob([body], { type: "text/csv" }), k.fileName(ctx, "report", "csv"));
        return;
      }
      if (view === "3d") {
        if (!captureRef.current) throw new Error("3D view is not ready");
        const blob = await k.canvasBlob(captureRef.current(2));
        k.download(blob, k.fileName(ctx, "3d", "png"));
        return;
      }
      const grid = gridWrapRef.current && gridWrapRef.current.querySelector(".grid");
      const r = grid ? grid.getBoundingClientRect() : { width: 1600, height: 1000 };
      const memPct = Math.round((totals.memUsed / (totals.memCap || 1)) * 100);
      const cpuPct = Math.round((totals.cpuUsed / (totals.cpuCap || 1)) * 100);
      const ext = isBase(metric) ? null : {
        used: totals.extUsed[metric] || 0, cap: totals.extCap[metric] || 0, meta: resourceMeta(metric),
      };
      const svg = k.treemapSvg({
        nodes, match, metric, hueOf, colorBy, groupBy,
        nodeStyle: tw.nodeStyle, density: tw.density, showLabels: tw.showLabels,
        pinned: selectedWorkload,
        width: r.width, height: r.height,
        meta: {
          title: `${resourceMeta(metric).label} Resources · ${ctx ? shortContext(ctx) : "cluster"}`,
          subtitle: `${totals.nodes} nodes · ${totals.pods} pods` +
            `${match.active ? ` · query: ${query.trim()} (${match.count} matched)` : ""}` +
            `${colorBy === "qos" ? " · color = QoS class" : colorBy === "diff" ? " · color = change" : ""}` +
            `${groupBy !== "none" ? ` · grouped by ${groupMode(groupBy).label.toLowerCase()}` : ""}`,
          stats: `CPU ${(totals.cpuUsed / 1000).toFixed(1)} / ${(totals.cpuCap / 1000).toFixed(0)} cores (${cpuPct}%)` +
            ` · Memory ${fmtMem(totals.memUsed, memUnit)} / ${fmtMem(totals.memCap, memUnit, true)} ${memUnit} (${memPct}%)` +
            (ext ? ` · ${ext.meta.label} ${fmtValue(ext.used, metric, memUnit)} / ${fmtValue(ext.cap, metric, memUnit, true)}` +
              ` ${unitOf(metric, memUnit)} (${Math.round((ext.used / (ext.cap || 1)) * 100)}%)` : ""),
          stamp: snapshot
            ? `k8sfoams snapshot · ${new Date(snapshot.generatedAt).toLocaleString()}`
            : `k8sfoams · ${new Date(lastRefresh).toLocaleString()}`,
        },
      });
      if (kind === "svg") {
        k.download(new Blob([svg], { type: "image/svg+xml" }), k.fileName(ctx, "2d", "svg"));
      } else {
        k.download(await k.svgToPng(svg, 2), k.fileName(ctx, "2d", "png"));
      }
    } catch (err) {
      console.error("Export failed:", err);
      setExportError(err.message || String(err));
    }
  };

  // Auto-set accent CSS var
  useEffect(() => {
    document.documentElement.style.setProperty("--accent", tw.accent);
  }, [tw.accent]);

  return (
    <div className={`app ${sidebarOpen ? "sidebar-open" : "sidebar-collapsed"}`}
      onDragOver={onDragOver} onDragLeave={e => { if (!e.relatedTarget) setDragging(false); }} onDrop={onDrop}>
      <input type="file" accept=".json,application/json" hidden ref={fileRef}
        onChange={e => {
          const f = e.target.files[0];
          e.target.value = "";
          if (f) (fileModeRef.current === "compare" ? compareWith : openSnapshot)(f);
        }} />
      {dragging && <div className="drop-overlay">Drop a k8sfoams JSON report to open it as a snapshot</div>}
      <Sidebar
        open={sidebarOpen}
        onToggle={() => setSidebarOpen(s => !s)}
        view={view} setView={setView}
        zoom={zoom} setZoom={setZoom}
        metric={metric} setMetric={setMetric} metrics={metrics} totals={totals}
        memUnit={memUnit} setMemUnit={setMemUnit}
        refreshInterval={refreshInterval} setRefreshInterval={setRefreshInterval}
        liveMode={liveMode} setLiveMode={setLiveMode} liveStatus={liveStatus}
        contexts={contexts}
        contextIdx={contextIdx} setContextIdx={setContextIdx}
        doRefresh={loadData} refreshing={refreshing}
        lastRefresh={lastRefresh} snapshot={snapshot}
        diff={diff} baseline={baseline} onEndCompare={() => setBaseline(null)}
        nodeCount={nodes.length}
        health={health}
        audit={audit}
        qosBreakdown={qosBreakdown}
        colorBy={colorBy} setColorBy={setColorBy}
        groupBy={groupBy} setGroupBy={setGroupBy}
        topology={topology} onOutage={snapshot ? null : setOutageGroup}
        query={query} setQuery={setQuery}
        cost={cost} pricing={pricing} breakdown={breakdown} pendingPods={snapshot ? snapshot.pendingPods : pendingPods}
        advisor={advisor} advice={ctxAdvice} onAdvisor={openAdvisor} onAssistant={() => setAssistantOpen(true)}
        error={error}
      />

      <main className="main">
        {snapshot && (
          <div className="error-banner notice-banner snapshot-banner">
            <span>
              Snapshot of {snapshot.context ? shortContext(snapshot.context) : "a cluster"}
              {snapshot.generatedAt && ` taken ${new Date(snapshot.generatedAt).toLocaleString()}`}
              {snapshot.version && ` · k8sfoams ${snapshot.version}`}
              {" "}· auto-refresh, simulators and context switching are off
            </span>
            <button className="snapshot-live" onClick={backToLive}>Back to live</button>
          </div>
        )}
        {error && !snapshot && (
          <div className="error-banner">
            <span>Failed to connect to cluster: {error}</span>
          </div>
        )}
        {fileError && (
          <div className="error-banner">
            <span>Could not open {fileError}</span>
            <button onClick={() => setFileError(null)} title="Dismiss">×</button>
          </div>
        )}
        {exportError && (
          <div className="error-banner">
            <span>Export failed: {exportError}</span>
          </div>
        )}
        {urlNotice && (
          <div className="error-banner notice-banner">
            <span>{urlNotice}</span>
            <button onClick={() => setUrlNotice(null)} title="Dismiss">×</button>
          </div>
        )}

        <Header
          metric={metric}
          nodes={nodes}
          view={view} setView={setView}
          totals={totals}
          query={query} setQuery={setQuery}
          match={match}
          memUnit={memUnit}
          contexts={contexts}
          contextIdx={contextIdx}
          snapshot={snapshot}
          onMenu={() => setSidebarOpen(s => !s)}
          onRefresh={loadData}
          refreshing={refreshing}
          liveStatus={liveStatus}
          workload={workloadStats}
          onClearWorkload={() => setSelectedWorkload(null)}
          onExport={onExport}
          canExport={nodes.length > 0}
          onFit={() => setFitOpen(true)}
          onConsolidation={() => setConsolidationOpen(true)}
          onRightsizing={() => setRightsizingOpen(true)}
          onReplicas={() => setReplicasOpen(true)}
          pendingPods={snapshot ? 0 : pendingPods}
          onPending={() => setPendingOpen(true)}
        />

        {/* Active simulation — explains the green/red node outlines. A strip,
            not a header chip: the header title has no room left at laptop widths. */}
        {sim && (
          <div className={`sim-strip sim-strip-${sim.tone}`}>
            <span className="sim-strip-kind">{SIM_KINDS[sim.kind]}</span>
            <span>{sim.summary}</span>
            {sim.kind === "consolidation" || sim.kind === "rightsizing" ? (
              <span className="sim-strip-legend">
                <span className="sim-badge sim-badge-drained" title="Removed by the plan">drained</span>
                <span className="sim-badge sim-badge-ok" title="Takes the removed nodes' pods">fits</span>
                <span className="sim-badge sim-badge-fail" title="Cannot be removed, even alone">no fit</span>
              </span>
            ) : (
              <span className="sim-strip-legend">
                <span className="sim-badge sim-badge-ok">fits</span>
                {sim.kind !== "pending" && sim.kind !== "outage" && <span className="sim-badge sim-badge-fail">no fit</span>}
                {sim.kind === "drain" && <span className="sim-badge sim-badge-drained">drained</span>}
                {sim.kind === "outage" && <span className="sim-badge sim-badge-lost">lost</span>}
              </span>
            )}
            {sim.hypothetical && sim.hypothetical.length > 0 && (
              <span className="sim-badge sim-badge-hyp" title="Dashed nodes exist only in this simulation; they are left out of exports">
                {sim.hypothetical.length} hypothetical
              </span>
            )}
            <button className="wl-chip-clear" onClick={() => setSim(null)} title="Clear simulation (Esc)">×</button>
          </div>
        )}

        {usageStrip && (
          <UsageStrip nodes={nodes} rows={queryRows} allRows={allUsageRows} metric={metric} memUnit={memUnit}
            filter={usageFilter} setFilter={setUsageFilter} />
        )}

        <div className={`grid-wrap ${usageView ? "usage-view-wrap" : ""}`} ref={gridWrapRef}>
          {usageView ? (
            React.createElement(view === "delta" ? DeltaView : ScatterView, {
              rows: queryRows, filter: usageFilter, setFilter: setUsageFilter, metric, memUnit,
              // Why there is nothing to compare, or null.
              blocked: !isBase(metric) ? "metrics-server reports CPU and memory only. Pick CPU or Memory as the resource."
                : usageBlocked,
              queryActive: match.active, nodes, selectedWorkload, pickedPod, onSelect: selectPod,
              sort: deltaSort, setSort: setDeltaSort, scope: deltaScope, setScope: setDeltaScope,
            })
          ) : view === "3d" ? (
            <Scene3D
              nodes={viewNodes}
              match={match}
              zoom={zoom}
              hueOf={hueOf}
              colorBy={colorBy}
              groupBy={groupBy}
              memUnit={memUnit}
              fmtMem={fmtMem}
              metric={metric}
              onFocus={focusNode}
              highlight={highlight}
              highlightActive={highlightActive}
              onPodSelect={toggleWorkload}
              onPodHover={setHoveredWorkload}
              captureRef={captureRef}
              verdicts={sim && sim.verdicts}
            />
          ) : (
            <TreemapGrid
              nodes={viewNodes}
              match={match}
              metric={metric}
              hueOf={hueOf}
              colorBy={colorBy}
              groupBy={groupBy}
              nodeStyle={tw.nodeStyle}
              density={tw.density}
              showLabels={tw.showLabels}
              onFocus={focusNode}
              highlight={highlight}
              highlightActive={highlightActive}
              onPodSelect={toggleWorkload}
              onPodHover={setHoveredWorkload}
              verdicts={sim && sim.verdicts}
            />
          )}
        </div>
      </main>

      {focused && (
        <FocusOverlay key={focused.name} node={focused} nodes={nodes} onClose={() => setFocused(null)} metric={metric}
          memUnit={memUnit} ctx={ctxName} onSimulation={setSim} live={!snapshot} />
      )}

      {fitOpen && (
        <FitModal ctx={ctxName} nodes={nodes} memUnit={memUnit} fmtMem={fmtMem}
          onSimulation={setSim} onClose={() => setFitOpen(false)} />
      )}

      {pendingOpen && (
        <PendingModal ctx={ctxName} nodes={nodes} memUnit={memUnit} fmtMem={fmtMem}
          onSimulation={setSim} onClose={() => setPendingOpen(false)} />
      )}

      {outageGroup && (
        <OutageModal ctx={ctxName} group={outageGroup} memUnit={memUnit} fmtMem={fmtMem}
          onSimulation={setSim} onClose={() => setOutageGroup(null)} />
      )}

      {consolidationOpen && (
        <ConsolidationModal ctx={ctxName} nodes={nodes} memUnit={memUnit} fmtMem={fmtMem}
          onSimulation={setSim} onClose={() => setConsolidationOpen(false)} />
      )}

      {rightsizingOpen && (
        <RightsizingModal ctx={ctxName} nodes={nodes} memUnit={memUnit} fmtMem={fmtMem}
          onSimulation={setSim} onClose={() => setRightsizingOpen(false)} />
      )}

      {replicasOpen && workloadStats && workloadStats.scalable && (
        <ReplicasModal key={workloadStats.key} ctx={ctxName} workload={workloadStats.scalable}
          current={workloadStats.replicas} memUnit={memUnit} fmtMem={fmtMem}
          onSimulation={setSim} onClose={() => setReplicasOpen(false)} />
      )}

      {advisorOpen && advisor && advisor.enabled && (
        <AdvisorModal ctx={ctxName} model={advisor.model} consented={advisorConsent} scope={advisorScope}
          redact={advisorRedact} setRedact={setAdvisorRedact} advice={ctxAdvice} onAsk={askAdvisor}
          onCopy={copyText} onHighlight={highlightAdvice} onClose={() => setAdvisorOpen(false)} />
      )}

      {assistantOpen && advisor && advisor.enabled && (
        <AssistantModal model={advisor.model} redact={advisorRedact} setRedact={setAdvisorRedact} chat={ctxChat}
          onSend={askAssistant} onQuery={applyQuery} onClear={() => setChat(null)} onClose={() => setAssistantOpen(false)} />
      )}

      <TweaksPanel>
        <TweakSection label="Color">
          <TweakRadio label="Color scheme" value={tw.colorScheme}
            onChange={v => setTweak("colorScheme", v)}
            options={[
              { value: "spectrum", label: "Spectrum" },
              { value: "monochrome", label: "Mono" },
            ]} />
          <TweakColor label="Accent" value={tw.accent}
            onChange={v => setTweak("accent", v)}
            options={["#7c5cff", "#22d3ee", "#f472b6", "#84cc16", "#fb923c"]} />
        </TweakSection>
        <TweakSection label="Cards">
          <TweakRadio label="Node style" value={tw.nodeStyle}
            onChange={v => setTweak("nodeStyle", v)}
            options={[
              { value: "gradient", label: "Gradient" },
              { value: "solid", label: "Solid" },
              { value: "outlined", label: "Outline" },
            ]} />
          <TweakRadio label="Density" value={tw.density}
            onChange={v => setTweak("density", v)}
            options={[
              { value: "comfortable", label: "Comfortable" },
              { value: "compact", label: "Compact" },
            ]} />
          <TweakToggle label="Pod & container labels" value={tw.showLabels}
            onChange={v => setTweak("showLabels", v)} />
        </TweakSection>
      </TweaksPanel>
    </div>
  );
}

/* ─────────── Sidebar ─────────── */

function Sidebar({
  open, onToggle, view, setView, zoom, setZoom, metric, setMetric, metrics, totals, memUnit, setMemUnit,
  refreshInterval, setRefreshInterval, liveMode, setLiveMode, liveStatus,
  contexts, contextIdx, setContextIdx, doRefresh, refreshing, lastRefresh, nodeCount, health,
  audit, qosBreakdown, colorBy, setColorBy, groupBy, setGroupBy, topology, onOutage, query, setQuery, cost, pricing, breakdown, pendingPods,
  advisor, advice, onAdvisor, onAssistant, error, snapshot, diff, baseline, onEndCompare
}) {
  const is3d = view === "3d";
  return (
    <aside className="sidebar" data-screen-label="sidebar">
      <div className="brand">
        <div className="brand-mark">
          <svg viewBox="0 0 32 32" width="22" height="22" fill="none">
            <path d="M6 14 L16 6 L26 14 L26 26 L18 26 L18 19 L14 19 L14 26 L6 26 Z"
              stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" fill="none" />
            <circle cx="11" cy="11" r="1.5" fill="currentColor" />
            <circle cx="21" cy="11" r="1.5" fill="currentColor" />
          </svg>
        </div>
        <div className="brand-text">
          <div className="brand-title">k8sfoams</div>
          <div className="brand-sub">cluster topology</div>
        </div>
        <button className="icon-btn brand-collapse" onClick={onToggle} title="Collapse">
          <svg viewBox="0 0 16 16" width="14" height="14"><path d="M10 4 L6 8 L10 12" stroke="currentColor" strokeWidth="1.5" fill="none" strokeLinecap="round" /></svg>
        </button>
      </div>

      <div className="sidebar-section">
        <div className="section-label">View</div>
        <div className="seg seg-2">
          {VIEWS.map(v => (
            <button key={v.id} className={view === v.id ? "seg-on" : ""}
              onClick={() => setView(v.id)}>
              <ViewIcon kind={v.icon} /> {v.label}
            </button>
          ))}
        </div>
      </div>

      {is3d && (
        <div className="sidebar-section">
          <div className="section-label">
            <span>Zoom</span>
            <span className="section-value">{Math.round(zoom * 100)}%</span>
          </div>
          <input type="range" min="0.4" max="1.6" step="0.05" value={zoom}
            onChange={e => setZoom(+e.target.value)} className="slider" />
        </div>
      )}

      <div className="sidebar-section">
        <div className="section-label">Resource</div>
        {metrics.length > 2 ? (
          // A cluster with extended resources can offer any number of them,
          // so a dropdown replaces the two-button toggle. In 3D it picks which
          // extended resource the cubes highlight.
          <ResourceMenu metrics={metrics} metric={metric} setMetric={setMetric}
            totals={totals} memUnit={memUnit} />
        ) : (
          /* Cubes plot CPU and Memory on separate axes, so there is nothing for
             this control to switch between in 3D. */
          <div className={`seg seg-2 ${is3d ? "seg-disabled" : ""}`}>
            {metrics.map(m => (
              <button key={m.id} className={!is3d && metric === m.id ? "seg-on" : ""}
                disabled={is3d}
                onClick={() => !is3d && setMetric(m.id)}>
                <MetricIcon kind={m.icon} /> {m.label}
              </button>
            ))}
          </div>
        )}
        {is3d && (
          <div className="seg-note">
            Cubes encode both — footprint is CPU, height is Memory.
            {!isBase(metric) && ` Pods requesting ${resourceMeta(metric).label} are highlighted.`}
          </div>
        )}
      </div>

      <div className="sidebar-section">
        <div className="section-label">Color by</div>
        <div className={`seg ${diff ? "seg-3" : "seg-2"}`}>
          {(diff ? [...COLOR_MODES, DIFF_COLOR] : COLOR_MODES).map(c => (
            <button key={c.id} className={colorBy === c.id ? "seg-on" : ""}
              onClick={() => setColorBy(c.id)}>
              {c.label}
            </button>
          ))}
        </div>
      </div>

      <div className="sidebar-section">
        <div className="section-label">Group by</div>
        <div className="seg seg-wrap">
          {GROUP_MODES.map(g => (
            <button key={g.id} className={groupBy === g.id ? "seg-on" : ""}
              onClick={() => setGroupBy(g.id)}>
              {g.label}
            </button>
          ))}
        </div>
      </div>

      <div className="sidebar-section">
        <div className="section-label">Context</div>
        <div className="ctx-list">
          {contexts
            .map((c, i) => ({ c, i }))
            .sort((a, b) => (a.i === contextIdx ? -1 : b.i === contextIdx ? 1 : 0))
            .map(o => (
              <button key={o.i}
                className={`ctx-item ${o.i === contextIdx ? "ctx-on" : ""}`}
                disabled={!!snapshot} title={snapshot ? "Live only: go back to live to switch context" : undefined}
                onClick={() => setContextIdx(o.i)}>
                <span className="ctx-dot" style={{
                  background: o.i === contextIdx ? "var(--accent)" : "var(--line)"
                }} />
                <span className="ctx-name">{o.c.context.split("/").pop()}</span>
                <span className="ctx-tail">{o.c.context.includes("eks") ? "eks" : o.c.context.includes("gke") ? "gke" : "k8s"}</span>
              </button>
            ))}
        </div>
      </div>

      <div className="sidebar-section">
        <div className="section-label">
          <span>Refresh</span>
          <span className="section-value">
            {api.isStatic || snapshot ? "snapshot" : liveStatus === "live" ? "on change" : `${refreshInterval}s`}
          </span>
        </div>
        {!api.isStatic && !snapshot && (
          <>
            <div className="seg seg-2">
              <button className={liveMode ? "seg-on" : ""} onClick={() => setLiveMode(true)}>Live</button>
              <button className={liveMode ? "" : "seg-on"} onClick={() => setLiveMode(false)}>Interval</button>
            </div>
            {/* The slider still sets the fallback while Live is connecting or down. */}
            <input type="range" min="5" max="600" step="5" value={refreshInterval}
              disabled={liveStatus === "live"}
              onChange={e => setRefreshInterval(+e.target.value)} className="slider" />
          </>
        )}
        {snapshot ? (
          <div className="seg-note">A snapshot file does not change; go back to live to refresh.</div>
        ) : api.isStatic ? (
          <div className="seg-note">
            Demo data: a fixed snapshot of a synthetic cluster. Run <code>k8sfoams --synthetic</code> for one that keeps changing.
          </div>
        ) : liveMode && liveStatus === "off" && (
          <div className="seg-note">Live updates are unavailable, so the view polls instead.</div>
        )}
        <button className={`btn-primary ${refreshing ? "spinning" : ""}`} onClick={doRefresh} disabled={!!snapshot}>
          <svg viewBox="0 0 16 16" width="14" height="14" className="refresh-icon">
            <path d="M13.5 8 A5.5 5.5 0 1 1 11.5 4 M13.5 2 V5 H10.5"
              stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          Refresh now
        </button>
      </div>

      <div className="sidebar-section">
        <div className="section-label">Memory unit</div>
        <div className="seg seg-3">
          {MEM_UNITS.map(u => (
            <button key={u} className={memUnit === u ? "seg-on" : ""} onClick={() => setMemUnit(u)}>{u}</button>
          ))}
        </div>
      </div>

      {/* Only rendered when something is actually wrong, so a healthy cluster
          looks exactly as it did before this feature existed. A row toggles its
          health: query, which lights the affected nodes and dims the rest. */}
      {health.length > 0 && (
        <div className="sidebar-section">
          <div className="section-label">Node health</div>
          <div className="health-rows">
            {health.map(h => {
              const token = `health:${h.slug}`;
              const on = query.trim() === token;
              return (
                <button key={h.slug} className={`health-row audit-row ${on ? "audit-on" : ""}`}
                  onClick={() => setQuery(on ? "" : token)}>
                  <span className={`health-swatch sev-${h.sev}`} />
                  <span className="health-name">{h.label}</span>
                  <span className="health-count">{h.count}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {diff && (
        <ComparePanel diff={diff} baseline={baseline} snapshot={snapshot} query={query} setQuery={setQuery}
          memUnit={memUnit} onEnd={onEndCompare} />
      )}

      {/* Monthly on-demand cost. Hidden where no cloud prices the nodes (kind,
          bare metal); a cloud node the price book does not know gets a warning
          row and is left out of the total. */}
      {(cost.priced > 0 || (pricing && pricing.missing.length > 0)) && (
        <div className="sidebar-section">
          <div className="section-label">
            <span>Cost</span>
            <span className="section-value">{fmtUsd(cost.monthly)}/mo</span>
          </div>
          <div className="health-rows">
            <div className="health-row" title="The unrequested share of each node's busier resource (CPU or memory), priced">
              <span className="health-name">Idle (unrequested)</span>
              <span className="health-count">{fmtUsd(cost.idle)}/mo · {pct(cost.idle / (cost.monthly || 1))}</span>
            </div>
            {pricing && pricing.missing.map(m => (
              <div key={`${m.provider}/${m.region}/${m.instanceType}`} className="health-row"
                title={`No ${m.provider} on-demand price for ${m.instanceType || "an unlabelled type"} in ${m.region || "an unlabelled region"}; not in the total`}>
                <span className="health-swatch sev-warn" />
                <span className="health-name">No price · {m.instanceType || "no type"} · {m.region || "no region"}</span>
                <span className="health-count">{m.count}</span>
              </div>
            ))}
          </div>
          <div className="seg-note"
            title={Object.entries((pricing && pricing.liveErrors) || {}).map(([p, e]) => `${p}: ${e}`).join("\n")}>
            On-demand list prices{pricing && pricing.generated ? ` (snapshot ${pricing.generated})` : ""}.
            {cost.spot > 0 && ` ${cost.spot} spot node${cost.spot === 1 ? "" : "s"} counted at on-demand price.`}
            {pricing && Object.keys(pricing.liveErrors || {}).length > 0 &&
              ` Live prices unavailable for ${Object.keys(pricing.liveErrors).join(", ")}.`}
          </div>
        </div>
      )}

      {breakdown && <CostPanel breakdown={breakdown} pendingPods={pendingPods} query={query} setQuery={setQuery} />}

      {/* Capacity per zone / pool, so an imbalance reads without hovering. A
          row toggles its zone:/pool:/… query; the unlabelled group has no
          token to toggle. */}
      {topology.length > 0 && (
        <div className="sidebar-section">
          <div className="section-label">
            <span>Topology</span>
            <span className="section-value">{topology.length} group{topology.length === 1 ? "" : "s"}</span>
          </div>
          <div className="health-rows">
            {topology.map(g => {
              const on = !!g.token && query.trim() === g.token;
              return (
                <div key={g.label} className="topo-line">
                  <button className={`health-row topo-row ${g.token ? "audit-row" : "topo-none"} ${on ? "audit-on" : ""}`}
                    disabled={!g.token}
                    title={`${g.items.length} node${g.items.length === 1 ? "" : "s"} · CPU ${pct(g.cpuUtil)} · Memory ${pct(g.memUtil)}`
                      + (g.priced ? ` · ${fmtUsd(g.cost)}/mo, ${fmtUsd(g.idleCost)} idle` : "")}
                    onClick={() => g.token && setQuery(on ? "" : g.token)}>
                    <span className="health-name">{g.label}</span>
                    <span className="topo-util" style={{ color: utilColor(g.cpuUtil) }}>{pct(g.cpuUtil)}</span>
                    <span className="topo-util" style={{ color: utilColor(g.memUtil) }}>{pct(g.memUtil)}</span>
                    {cost.priced > 0 && <span className="topo-cost">{g.priced ? fmtUsd(g.cost) : "—"}</span>}
                    <span className="health-count">{g.items.length}</span>
                  </button>
                  {onOutage && (g.labelled ? (
                    <button className="topo-loss" title="Simulate loss: what happens to the pods if all these nodes vanish at once?"
                      aria-label={`Simulate loss of ${groupMode(groupBy).label.toLowerCase()} ${g.label}`}
                      onClick={() => onOutage({ by: groupMode(groupBy).field, value: g.key, mode: groupMode(groupBy).label })}>
                      <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.6"
                        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 1.5 L3.5 9 H7.5 L6.5 14.5 L12.5 6.5 H8.5 Z" /></svg>
                    </button>
                  ) : <span className="topo-loss" />)}
                </div>
              );
            })}
          </div>
          <div className="seg-note">CPU % · Memory % · {cost.priced > 0 ? "$/mo · " : ""}nodes</div>
        </div>
      )}

      {/* Riskiest class first. The swatches double as the legend for Color by →
          QoS, and a row toggles its qos: query, like the audit panel below. */}
      {nodeCount > 0 && (
        <div className="sidebar-section">
          <div className="section-label">QoS &amp; Eviction Risk</div>
          <div className="health-rows">
            {qosBreakdown.map(q => {
              const token = `qos:${q.qos}`;
              const on = query.trim() === token;
              return (
                <button key={q.qos} className={`health-row audit-row ${on ? "audit-on" : ""}`}
                  title={q.risk} onClick={() => setQuery(on ? "" : token)}>
                  <span className="audit-swatch" style={{ background: `hsl(${q.hue} 70% 55%)` }} />
                  <span className="health-name">{q.label}</span>
                  <span className="health-count">{q.count}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Always shown once data is in: "nothing to fix" is an answer too. A row
          toggles its audit: query, which reuses the match highlight in 2D and 3D. */}
      {nodeCount > 0 && (
        <div className="sidebar-section">
          <div className="section-label">Audit &amp; Hygiene</div>
          <div className="health-rows">
            {audit.length === 0 && <div className="audit-clean">No issues found</div>}
            {audit.map(a => {
              const token = `audit:${a.slug}`;
              const on = query.trim() === token;
              return (
                <button key={a.slug} className={`health-row audit-row ${on ? "audit-on" : ""}`}
                  title={a.why} onClick={() => setQuery(on ? "" : token)}>
                  <span className={`audit-swatch sev-${a.sev}`} />
                  <span className="health-name">{a.label}</span>
                  <span className="health-count">{a.count}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Only when the server has an LLM configured; the static demo never does. */}
      {nodeCount > 0 && advisor && advisor.enabled && !snapshot && (
        <div className="sidebar-section advisor-side">
          <div className="section-label">AI Advisor<span className="section-value">{advisor.model}</span></div>
          <button className={`btn-primary ${advice && advice.busy ? "spinning" : ""}`} onClick={onAdvisor}>
            {advice && advice.busy ? <><span className="advisor-spinner" aria-hidden="true" />Asking…</> : "Ask advisor"}
          </button>
          {advice && advice.error && <span className="sim-error">{advice.error}</span>}
          {advice && advice.result && (
            <span className="sim-note">{advice.result.recommendations.length} recommendations · AI-generated</span>
          )}
          <button className="sim-preset" onClick={onAssistant}>Ask a question</button>
        </div>
      )}

      <div className="sidebar-footer">
        <div className="footer-row">
          <span className={`dot ${error && !snapshot ? "dot-warn" : "dot-ok"}`} />
          <span>{snapshot ? "Snapshot file" : api.isStatic ? "Synthetic demo data" : error ? "Not connected" : "Cluster connected"}</span>
          <span className="footer-tail">{api.isStatic || snapshot ? "Snapshot" : error ? "Error" : "Ready"}</span>
        </div>
        <div className="footer-row dim">
          <span>{nodeCount} nodes</span>
          <span className="footer-tail">· {snapshot ? "file" : timeAgo(lastRefresh)}</span>
        </div>
      </div>
    </aside>
  );
}

// Who the monthly cost goes to. A row toggles its ns: / workload: query; idle
// capacity is its own line and belongs to nobody.
function CostPanel({ breakdown, pendingPods, query, setQuery }) {
  const [by, setBy] = useState("namespaces");
  const rows = breakdown[by];
  const TOP = 10;
  const share = v => v / (breakdown.monthly || 1);
  // Bars are relative to the dearest row; as a share of a big cluster they would all be slivers.
  const top = (rows[0] && rows[0].monthly) || 1;
  const unpriced = [
    breakdown.unpriced > 0 && `${breakdown.unpriced} on nodes without a price`,
    pendingPods > 0 && `${pendingPods} pending`,
  ].filter(Boolean);
  return (
    <div className="sidebar-section">
      <div className="section-label">
        <span>Cost by {by === "namespaces" ? "namespace" : "workload"}</span>
        <span className="section-value">{rows.length}</span>
      </div>
      <div className="seg seg-2">
        <button className={by === "namespaces" ? "seg-on" : ""} onClick={() => setBy("namespaces")}>Namespace</button>
        <button className={by === "workloads" ? "seg-on" : ""} onClick={() => setBy("workloads")}>Workload</button>
      </div>
      <div className="health-rows">
        {rows.slice(0, TOP).map(g => {
          const on = !!g.token && query.trim() === g.token;
          return (
            <button key={g.key} className={`health-row topo-row ${g.token ? "audit-row" : "topo-none"} ${on ? "audit-on" : ""}`}
              disabled={!g.token}
              title={`${g.key || g.label} · ${g.monthly === null ? "no price" : `${fmtUsd(g.monthly, 2)}/mo, ${pct(share(g.monthly))} of the cluster`}`
                + ` · ${g.pods} pod${g.pods === 1 ? "" : "s"}${g.unpriced > 0 ? `, ${g.unpriced} not priced` : ""}`}
              onClick={() => setQuery(on ? "" : g.token)}>
              <span className="health-name">{g.label}</span>
              <span className="stat-bar cost-share"><span className="stat-bar-fill" style={{ width: `${((g.monthly || 0) / top) * 100}%` }} /></span>
              <span className="topo-cost">{g.monthly === null ? "—" : fmtUsd(g.monthly)}</span>
              <span className="health-count">{g.pods}</span>
            </button>
          );
        })}
        <div className="health-row cost-idle" title="Capacity no pod requests. Not charged to any namespace or workload">
          <span className="health-name">Idle (unrequested) · {pct(share(breakdown.idle))}</span>
          <span className="topo-cost">{fmtUsd(breakdown.idle)}</span>
          <span className="health-count">—</span>
        </div>
      </div>
      {rows.length > TOP && <div className="seg-note">{rows.length - TOP} more not shown</div>}
      <div className="seg-note">
        $/mo · pods. Whole cluster, not the current query.
        {unpriced.length > 0 && ` Pods not priced: ${unpriced.join(", ")}.`}
      </div>
    </div>
  );
}

// Snapshot comparison: change counts (a row toggles its diff: query, and the
// swatches are the Diff colour legend), then where requests grew or shrank.
function ComparePanel({ diff, baseline, snapshot, query, setQuery, memUnit, onEnd }) {
  const { summary } = diff;
  const label = s => `${s.context ? shortContext(s.context) : "snapshot"} · ${s.generatedAt ? new Date(s.generatedAt).toLocaleString() : "unknown time"}`;
  const cores = v => `${v > 0 ? "+" : v < 0 ? "−" : ""}${(Math.abs(v) / 1000).toFixed(2)}`;
  const mem = v => `${v > 0 ? "+" : v < 0 ? "−" : ""}${fmtMem(Math.abs(v), memUnit)}`;
  const TOP = 10;
  const table = (title, rows) => rows.length > 0 && (
    <>
      <div className="compare-sub">{title}</div>
      <div className="health-rows">
        {rows.slice(0, TOP).map(r => (
          <div key={r.name} className="health-row" title={r.name}>
            <span className="health-name">{r.name}</span>
            <span className="topo-util">{cores(r.cpu)}</span>
            <span className="topo-util">{mem(r.mem)}</span>
          </div>
        ))}
      </div>
      {rows.length > TOP && <div className="seg-note">{rows.length - TOP} more not shown</div>}
    </>
  );
  return (
    <div className="sidebar-section">
      <div className="section-label">
        <span>Comparison</span>
        <button className="wl-chip-clear" onClick={onEnd} title="End the comparison">×</button>
      </div>
      <div className="seg-note">
        {label(baseline)} → {snapshot ? label(snapshot) : "live"}
      </div>
      <div className="health-rows">
        {DIFF_KINDS.map(k => {
          const token = `diff:${k}`;
          const on = query.trim() === token;
          return (
            <button key={k} className={`health-row audit-row ${on ? "audit-on" : ""}`}
              onClick={() => setQuery(on ? "" : token)}>
              <span className="audit-swatch" style={{ background: `hsl(${DIFF_HUES[k]} 70% 55%)` }} />
              <span className="health-name">{k}</span>
              <span className="health-count">{summary.counts[k]}</span>
            </button>
          );
        })}
      </div>
      {summary.changed === 0 ? <div className="audit-clean">No changes</div> : (
        <div className="seg-note">
          Requests {cores(summary.total.cpu)} cores · {mem(summary.total.mem)} {memUnit}
          {summary.addedNodes.length > 0 && ` · ${summary.addedNodes.length} node${summary.addedNodes.length === 1 ? "" : "s"} added`}
          {summary.removedNodes.length > 0 && ` · ${summary.removedNodes.length} node${summary.removedNodes.length === 1 ? "" : "s"} removed`}
        </div>
      )}
      {table("Namespaces · cores · " + memUnit, summary.byNamespace)}
      {table("Pools", summary.byPool)}
      {table("Nodes", summary.byNode)}
      {diff.removedPods.length > 0 && (
        <>
          <div className="compare-sub">Removed from surviving nodes</div>
          <div className="health-rows">
            {diff.removedPods.slice(0, TOP).map(p => (
              <div key={`${p.namespace}/${p.name}`} className="health-row" title={`${p.namespace}/${p.name} on ${p.node}`}>
                <span className="health-swatch" style={{ background: `hsl(${DIFF_HUES.removed} 70% 55%)` }} />
                <span className="health-name">{p.namespace}/{p.name}</span>
              </div>
            ))}
          </div>
          {diff.removedPods.length > TOP && <div className="seg-note">{diff.removedPods.length - TOP} more not shown</div>}
        </>
      )}
    </div>
  );
}

// Resource picker once the cluster offers extended resources. A styled menu,
// not a <select>: the native popup is drawn by the OS and ignores the theme.
function ResourceMenu({ metrics, metric, setMetric, totals, memUnit }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const current = resourceMeta(metric);

  useEffect(() => {
    if (!open) return;
    const onDown = e => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const onKey = e => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // Cluster-wide allocatable, so the list doubles as an inventory.
  const capOf = id => {
    const cap = id === "cpu" ? totals.cpuCap : id === "mem" ? totals.memCap : totals.extCap[id] || 0;
    return `${fmtValue(cap, id, memUnit, true)} ${unitOf(id, memUnit)}`;
  };
  const item = m => (
    <button key={m.id} role="menuitemradio" aria-checked={m.id === metric}
      className={`res-item ${m.id === metric ? "res-item-on" : ""}`}
      onClick={() => { setMetric(m.id); setOpen(false); }}>
      <MetricIcon kind={m.icon} />
      <span className="res-item-label">{m.label}</span>
      <span className="export-hint">{capOf(m.id)}</span>
    </button>
  );

  return (
    <div className="res-menu" ref={ref}>
      <button className={`res-trigger ${open ? "res-trigger-open" : ""}`}
        onClick={() => setOpen(o => !o)} aria-haspopup="menu" aria-expanded={open}>
        <MetricIcon kind={current.icon} />
        <span className="res-item-label">{current.label}</span>
        <svg className="res-caret" viewBox="0 0 16 16" width="12" height="12" fill="none">
          <path d="M4 6 L8 10 L12 6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div className="query-pop res-pop" role="menu">
          {metrics.filter(m => isBase(m.id)).map(item)}
          <div className="query-hint-title res-group">Extended</div>
          {metrics.filter(m => !isBase(m.id)).map(item)}
        </div>
      )}
    </div>
  );
}

/* ─────────── Header ─────────── */

function Header({
  metric, nodes, view, setView, totals, query, setQuery, match, memUnit, contexts, contextIdx, snapshot,
  onMenu, onRefresh, refreshing, liveStatus, workload, onClearWorkload, onExport, canExport,
  onFit, onConsolidation, onRightsizing, onReplicas, pendingPods, onPending,
}) {
  const [hintOpen, setHintOpen] = useState(false);
  const cpuPct = totals.cpuUsed / (totals.cpuCap || 1);
  const memPct = totals.memUsed / (totals.memCap || 1);

  const currentCtx = contexts[contextIdx];
  const contextLabel = snapshot ? shortContext(snapshot.context || "snapshot")
    : currentCtx ? shortContext(currentCtx.context) : "No Context";
  const liveOnly = "Live only: go back to live to simulate";

  const is3d = view === "3d";
  const extMetric = isBase(metric) ? null : metric;
  const extMeta = extMetric && resourceMeta(extMetric);
  // 3D always plots CPU × Memory; the selected extended resource is named by
  // its stat card, the legend and the sidebar note, so the title stays short.
  const titleMain = is3d ? "CPU + Memory" : resourceMeta(metric).label;
  // Nodes without the selected resource are left out of the 2D map.
  const hidden = extMetric && !is3d ? nodes.filter(n => nodeCap(n, extMetric) <= 0).length : 0;
  const frag = extMetric && isDevice(extMetric) ? fragmentation(nodes, extMetric) : null;

  return (
    <header className="header">
      <button className="icon-btn" onClick={onMenu} aria-label="toggle sidebar">
        <svg viewBox="0 0 20 20" width="16" height="16"><path d="M3 6h14M3 10h14M3 14h14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
      </button>

      <div className="header-title">
        <div className="title-row">
          <span className="title-main">{titleMain} Resources</span>
          <span className="title-chip">{contextLabel}</span>
          {snapshot && <span className="title-chip demo-chip" title="Opened from a JSON report">snapshot</span>}
          {api.isStatic && (
            <span className="title-chip demo-chip" title="Generated by k8sfoams --synthetic; no real cluster behind it">
              demo data
            </span>
          )}
          {(liveStatus === "live" || liveStatus === "reconnecting") && (
            <span className={`title-chip live-chip live-${liveStatus}`}
              title={liveStatus === "live" ? "Updates as the cluster changes" : "Live stream lost; polling until it reconnects"}>
              <span className="live-dot" />
              {liveStatus}
            </span>
          )}
          {pendingPods > 0 && (
            <button className="title-chip pending-chip" onClick={onPending}
              title="Do pending pods fit? Simulate where the pods waiting for a node would go">
              {pendingPods} pending · do they fit?
            </button>
          )}
          {/* Replica spread of the pinned workload — the anti-affinity check. */}
          {workload && (
            <span className="title-chip wl-chip" title={workload.key}>
              <span className="wl-chip-name">{workloadLabel(workload.key)}</span>
              <span className="wl-chip-meta">
                {workload.replicas} replica{workload.replicas === 1 ? "" : "s"} · {workload.nodes} node{workload.nodes === 1 ? "" : "s"}
              </span>
              {workload.scalable && !snapshot && (
                <button className="wl-chip-sim" onClick={onReplicas} title="Can I scale this workload? Simulate more replicas">
                  +N
                </button>
              )}
              <button className="wl-chip-clear" onClick={onClearWorkload} title="Clear selection (Esc)">×</button>
            </span>
          )}
        </div>
        <div className="title-sub">
          {totals.nodes} nodes · {totals.pods} pods · {is3d ? "isometric cube topology" : view === "delta" ? "reserved vs used, ranked" : view === "scatter" ? "request × usage, log-log" : "live foam-tree topology"}
          {hidden > 0 && ` · ${hidden} node${hidden === 1 ? "" : "s"} without ${extMeta.label} hidden`}
          {/* Fragmentation: free devices only help a pod if enough sit on one node. */}
          {frag && (frag.largestNode
            ? ` · ${frag.free} ${extMeta.short} free, largest block ${frag.largest} on ${frag.largestNode}`
            : ` · no ${extMeta.short} free`)}
        </div>
      </div>

      <div className={`header-stats ${extMetric ? "has-ext" : ""}`}>
        <Stat label="CPU" value={`${(totals.cpuUsed / 1000).toFixed(1)} / ${(totals.cpuCap / 1000).toFixed(0)}`} unit="cores" pct={cpuPct} />
        <Stat label="Memory" value={`${fmtMem(totals.memUsed, memUnit)} / ${fmtMem(totals.memCap, memUnit, true)}`} unit={memUnit} pct={memPct} />
        <Stat className="stat-pods" label="Pods" value={totals.pods} unit={`/ ${totals.nodes * 110} cap`} pct={totals.pods / (totals.nodes * 110 || 1)} />
        {extMetric && (
          <Stat label={extMeta.label}
            value={`${fmtValue(totals.extUsed[extMetric] || 0, extMetric, memUnit)} / ${fmtValue(totals.extCap[extMetric] || 0, extMetric, memUnit, true)}`}
            unit={unitOf(extMetric, memUnit)}
            pct={(totals.extUsed[extMetric] || 0) / (totals.extCap[extMetric] || 1)} />
        )}
      </div>

      <div className="header-tools">
        <div className="view-pill">
          {VIEWS.map(v => (
            <button key={v.id}
              className={view === v.id ? `view-on ${v.id === "3d" ? "view-3d" : ""}` : ""}
              onClick={() => setView(v.id)}
              title={v.label} aria-label={v.label}>
              {v.short || v.id.toUpperCase()}
            </button>
          ))}
        </div>
        <QueryBar query={query} setQuery={setQuery} match={match}
          hintOpen={hintOpen} setHintOpen={setHintOpen} />
        <button className="icon-btn" onClick={onFit} disabled={!canExport || !!snapshot} title={snapshot ? liveOnly : "Can I fit this pod?"}>
          {/* A dashed pod slot with a plus — "place a new pod". */}
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none">
            <rect x="2" y="2" width="12" height="12" rx="2" stroke="currentColor" strokeWidth="1.4" strokeDasharray="2.4 1.6" />
            <path d="M8 5.2 V10.8 M5.2 8 H10.8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        </button>
        <button className="icon-btn" onClick={onConsolidation} disabled={!canExport || !!snapshot}
          title={snapshot ? liveOnly : "Which nodes could be removed?"}>
          {/* A dashed node folding into a solid one — "consolidate". */}
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none">
            <rect x="1.5" y="3.5" width="6" height="9" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
            <rect x="9.5" y="3.5" width="5" height="9" rx="1.5" stroke="currentColor" strokeWidth="1.4" strokeDasharray="2.2 1.6" />
            <path d="M11 8 H5.5 M7.2 6.3 L5.5 8 L7.2 9.7" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <button className="icon-btn" onClick={onRightsizing} disabled={!canExport || !!snapshot}
          title={snapshot ? liveOnly : "What if requests matched usage?"} aria-label="What if requests matched usage?">
          {/* A dashed request box shrinking to the solid usage inside — "right-size". */}
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none">
            <rect x="2" y="2" width="12" height="12" rx="2" stroke="currentColor" strokeWidth="1.4" strokeDasharray="2.4 1.6" />
            <rect x="2" y="8" width="6" height="6" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
            <path d="M12 4 L8.8 7.2 M8.8 4.8 V7.2 H11.2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <ExportMenu is3d={is3d} canExport={canExport} snapshot={!!snapshot} onExport={onExport} />
        <button className={`icon-btn ${refreshing ? "spinning" : ""}`} onClick={onRefresh} disabled={!!snapshot}
          title={snapshot ? "A snapshot does not refresh" : "Refresh"}>
          <svg viewBox="0 0 16 16" width="14" height="14" className="refresh-icon">
            <path d="M13.5 8 A5.5 5.5 0 1 1 11.5 4 M13.5 2 V5 H10.5"
              stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        {EMBED && <FullDemoLink />}
      </div>
    </header>
  );
}

// Opens the current view full-page in a new tab. The href is read on click,
// since the view state lands in the hash only after a render.
function FullDemoLink() {
  return (
    <a className="icon-btn full-demo-link" href={window.location.pathname} target="_blank" rel="noopener"
      title="Open this view in the full demo"
      onClick={e => { e.currentTarget.href = `${window.location.pathname}${window.location.hash}`; }}>
      <svg viewBox="0 0 16 16" width="14" height="14" fill="none">
        <path d="M9 2.5 H13.5 V7 M13.5 2.5 L7.5 8.5 M11.5 9.5 V13.5 H2.5 V4.5 H6.5"
          stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </a>
  );
}

const EXPORTS = [
  { id: "png", label: "PNG image", hint: "2× resolution" },
  { id: "svg", label: "SVG image", hint: "vector, 2D only", only2d: true },
  { id: "json", label: "JSON report", hint: "nodes, pods, containers" },
  { id: "csv", label: "CSV report", hint: "one row per pod" },
  { id: "link", label: "Copy link", hint: "current view", divider: true },
  // Reads a file rather than writing one, so it works with nothing loaded.
  { id: "open", label: "Open snapshot…", hint: "JSON report", divider: true, file: true },
  { id: "compare", label: "Compare with snapshot…", hint: "what changed since" },
];

// Download menu next to Refresh. Images capture the current view; reports
// are the same in both views. Copy link keeps the menu open to confirm.
function ExportMenu({ is3d, canExport, snapshot, onExport }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(id);
  }, [copied]);

  const onItem = async (id) => {
    if (id !== "link") {
      setOpen(false);
      onExport(id);
      return;
    }
    if (await onExport(id)) setCopied(true);
    else setOpen(false);
  };

  useEffect(() => {
    if (!open) return;
    const onDown = e => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const onKey = e => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="export-menu" ref={ref}>
      <button className={`icon-btn ${open ? "icon-btn-on" : ""}`}
        onClick={() => setOpen(o => !o)} title="Export" aria-haspopup="menu" aria-expanded={open}>
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none">
          <path d="M8 2.5 V10 M4.5 6.5 L8 10 L11.5 6.5 M3 13.5 H13" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div className="query-pop export-pop" role="menu">
          <div className="query-hint-title">Export {is3d ? "3D view" : "2D map"}</div>
          {EXPORTS.map(x => {
            // Why an item is off, shown as its hint; null when it is on.
            const offHint = x.only2d && is3d ? "2D only"
              : !x.file && !canExport ? "no data"
                : x.id === "link" && snapshot ? "live only" : null;
            const off = !!offHint;
            const done = x.id === "link" && copied;
            return (
              <React.Fragment key={x.id}>
                {x.divider && <div className="export-sep" />}
                <button role="menuitem" className="export-item" disabled={off}
                  title={offHint === "2D only" ? "The 3D view is WebGL; switch to 2D for vector SVG"
                    : offHint === "live only" ? "A link cannot carry a snapshot file" : undefined}
                  onClick={() => onItem(x.id)}>
                  <span>{x.label}</span>
                  <span className={`export-hint ${done ? "export-hint-ok" : ""}`}>{offHint || (done ? "copied" : x.hint)}</span>
                </button>
              </React.Fragment>
            );
          })}
        </div>
      )}
    </div>
  );
}

// Query bar — search input plus live match count, inline token errors and a
// hint listing the grammar. The grammar itself lives in query.jsx.
function QueryBar({ query, setQuery, match, hintOpen, setHintOpen }) {
  const errors = (match && match.errors) || [];
  const invalid = errors.length > 0;
  const counting = !!query && !invalid && match;

  return (
    <div className="query-bar">
      <div className={`search ${invalid ? "search-invalid" : ""}`}>
        <svg viewBox="0 0 16 16" width="14" height="14"><circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.5" fill="none" /><path d="M11 11l3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
        <input value={query} onChange={e => setQuery(e.target.value)}
          onFocus={() => setHintOpen(true)} onBlur={() => setHintOpen(false)}
          spellCheck="false"
          placeholder="ns:kube-system app=frontend node:worker-*" />
        {counting && (
          <span className={`query-count ${match.count === 0 ? "query-count-none" : ""}`}>
            {match.count} / {match.total} pods
          </span>
        )}
        {query && <button className="search-clear" onClick={() => setQuery("")}>×</button>}
      </div>

      {invalid && (
        <div className="query-pop query-errors">
          {errors.map((e, i) => (
            <div key={i} className="query-err"><code>{e.token}</code><span>{e.message}</span></div>
          ))}
        </div>
      )}

      {hintOpen && !invalid && (
        <div className="query-pop query-hint">
          <div className="query-hint-title">Filter tokens · combined with AND</div>
          {window.k8sQuery.TOKEN_HINTS.map((h, i) => (
            <div key={i} className="query-hint-row"><code>{h.form}</code><span>{h.desc}</span></div>
          ))}
          <div className="query-hint-foot">Quote values with spaces: app="my app"</div>
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, unit, pct, className = "" }) {
  const color = utilColor(pct);
  return (
    <div className={`stat ${className}`} title={`${label}: ${value} ${unit}`}>
      <div className="stat-label">{label}</div>
      <div className="stat-val">
        <span className="stat-num">{value}</span>
        <span className="stat-unit">{unit}</span>
      </div>
      <div className="stat-bar">
        <div className="stat-bar-fill" style={{ width: `${Math.min(100, (pct || 0) * 100)}%`, background: color }} />
      </div>
    </div>
  );
}

/* ─────────── Requests vs usage strip ─────────── */

// Where the metric's capacity goes (in use / reserved but idle / other pods / free) and the
// pods per usage ÷ request band. A band chip narrows Delta and Scatter to that band.
function UsageStrip({ nodes, rows, allRows, metric, memUnit, filter, setFilter }) {
  const s = useMemo(() => {
    const t = usageTotals(rows);
    const cap = nodes.reduce((sum, n) => sum + nodeCap(n, metric), 0);
    return { ...t, cap, ...capacitySplit(cap, t, allRows) };
  }, [nodes, rows, allRows, metric]);
  const { idle, other, free } = s;
  const f = v => fmtValue(v, metric, memUnit);
  const unit = unitOf(metric, memUnit);
  const word = metric === "cpu" ? "CPU" : "memory";
  const share = v => (s.cap > 0 ? ` · ${pct(v / s.cap)}` : "");
  return (
    <section className="usage-strip" aria-label="Requests vs usage">
      <div className="usage-head">
        <div className="usage-title">
          <em>{s.req > 0 ? pct(s.used / s.req) : "–"}</em> of requested {word} is in use
        </div>
        <div className="usage-sub">
          Pods reserve <b>{f(s.req)}</b> and use <b>{f(s.used)}</b> {unit} of <b>{f(s.cap)}</b> allocatable
        </div>
      </div>
      <div className="usage-bar" role="img"
        aria-label={`${f(s.used)} ${unit} in use, ${f(idle)} reserved but idle, ${other > 0 ? `${f(other)} held by other pods, ` : ""}${f(free)} free`}>
        <i className="is-used" style={{ flex: `${s.used} 0 0` }} title={`In use: ${f(s.used)} ${unit}${share(s.used)}`} />
        <i className="is-idle" style={{ flex: `${idle} 0 0` }}
          title={`Reserved but idle: ${f(idle)} ${unit}${share(idle)}. Requested, not used; reclaimable.`} />
        {other > 0 && <i className="is-other" style={{ flex: `${other} 0 0` }}
          title={`Other pods: ${f(other)} ${unit}${share(other)}. Hidden by the query, or no usage reported yet.`} />}
        <i className="is-free" style={{ flex: `${free} 0 0` }} title={`Free: ${f(free)} ${unit}${share(free)}. Neither in use nor reserved.`} />
      </div>
      <div className="usage-row">
        <div className="usage-chips">
          <button className="usage-chip" aria-pressed={!filter} onClick={() => setFilter(null)}>All <em>{s.pods}</em></button>
          {USAGE_BANDS.map((b, i) => (
            <button key={b.key} className="usage-chip" aria-pressed={filter === b.key}
              title={`Usage ${b.range} of the request. Click to show only these pods.`}
              onClick={() => setFilter(filter === b.key ? null : b.key)}>
              <i style={{ color: b.color, "--lvl": BAND_SWATCH[i] }} />{b.label} {b.range} <em>{s.bands[b.key] || 0}</em>
            </button>
          ))}
          {s.none > 0 && (
            <button className="usage-chip" aria-pressed={filter === "none"} onClick={() => setFilter(filter === "none" ? null : "none")}
              title="metrics-server has no sample for these pods yet; not counted as zero">
              <i className="no-usage-swatch" />no usage <em>{s.none}</em>
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

/* ─────────── Grid ─────────── */

function TreemapGrid({
  nodes, match, metric, hueOf, colorBy, groupBy, nodeStyle, density, showLabels, onFocus,
  highlight, highlightActive, onPodSelect, onPodHover, verdicts,
}) {
  const containerRef = useRef(null);
  const [box, setBox] = useState({ w: 0, h: 0 });

  useEffect(() => {
    if (!containerRef.current) return;
    const measure = () => {
      const r = containerRef.current.getBoundingClientRect();
      setBox({ w: r.width, h: r.height });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(containerRef.current);
    return () => ro.disconnect();
  }, []);

  // Nodes sized by capacity, boxed by zone / pool when grouping is on. A node
  // without the selected extended resource has nothing to draw, so gridLayout
  // leaves it out (the header counts it); idx is kept so node hues stay put.
  const { zones, slots } = box.w > 0 && box.h > 0
    ? gridLayout(nodes, metric, groupBy, box.w, box.h)
    : { zones: [], slots: [] };
  const groupWord = groupMode(groupBy).label.toLowerCase();

  return (
    <div className="grid" ref={containerRef}>
      {zones.map(z => {
        const util = z.group.util;
        // Every node in the group ruled out by the query → the box steps back too.
        const dim = !!(match && match.active) && z.group.items.every(it => match.dimNodes.has(it.node.name));
        return (
          <div key={z.group.label} className={`zone-box ${z.group.labelled ? "" : "zone-unlabelled"} ${dim ? "is-dim" : ""}`}
            style={{ left: z.x, top: z.y, width: z.w, height: z.h }}>
            <div className="zone-head" style={{ height: ZONE_HEADER }}>
              <span className="zone-kind">{groupWord}</span>
              <span className="zone-name">{z.group.label}</span>
              <span className="zone-meta">
                {z.group.items.length} node{z.group.items.length === 1 ? "" : "s"}
                <span className="zone-util" style={{ color: utilColor(util) }}>{pct(util)}</span>
              </span>
            </div>
          </div>
        );
      })}
      {slots.map((it, i) => {
        const hue = hueOf(it.idx);
        return (
          <div key={it.node.id} className="grid-slot"
            style={{
              left: it.x, top: it.y, width: it.w - SLOT_GAP, height: it.h - SLOT_GAP,
            }}>
            <NodeCard
              node={it.node}
              match={match}
              metric={metric}
              hue={hue}
              colorBy={colorBy}
              style={nodeStyle}
              density={density}
              showLabels={showLabels}
              onClick={() => onFocus(it.node)}
              highlight={highlight}
              highlightActive={highlightActive}
              onPodSelect={onPodSelect}
              onPodHover={onPodHover}
              verdict={verdicts && verdicts.get(it.node.name)}
            />
          </div>
        );
      })}
    </div>
  );
}

/* ─────────── Focus overlay ─────────── */

function FocusOverlay({ node, nodes, onClose, metric, memUnit, ctx, onSimulation, live }) {
  // Drain report for this node; replaces the workload list while shown.
  const [drain, setDrain] = useState(null);
  const cost = nodeCost(node);
  const onDrainReport = (report) => {
    setDrain(report);
    if (report.result) onSimulation(drainSimulation(report.result));
  };
  return (
    <div className="overlay" onClick={onClose}>
      <div className="overlay-card" onClick={e => e.stopPropagation()}>
        <div className="overlay-head">
          <div>
            <div className="overlay-title">{node.name}</div>
            <div className="overlay-sub">
              {topologyLine(node)}
              <span className={`status-pill status-${node.status}`}>{node.status}</span>
            </div>
          </div>
          <div className="overlay-head-tools">
            {live && <DrainButton ctx={ctx} nodeName={node.name} onReport={onDrainReport} />}
            <button className="icon-btn" onClick={onClose}>
              <svg viewBox="0 0 16 16" width="14" height="14"><path d="M4 4 L12 12 M12 4 L4 12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
            </button>
          </div>
        </div>
        <div className="overlay-stats">
          <div className="ov-stat">
            <div className="ov-label">CPU</div>
            <div className="ov-val">{(node.cpuUsed / 1000).toFixed(2)} / {(node.cpuCapacity / 1000).toFixed(0)} <span>cores</span></div>
            <div className="ov-bar"><div style={{ width: `${(node.cpuUsed / (node.cpuCapacity || 1)) * 100}%` }} /></div>
          </div>
          <div className="ov-stat">
            <div className="ov-label">Memory</div>
            <div className="ov-val">{fmtMem(node.memUsed, memUnit)} / {fmtMem(node.memCapacity, memUnit, true)} <span>{memUnit}</span></div>
            <div className="ov-bar"><div style={{ width: `${(node.memUsed / (node.memCapacity || 1)) * 100}%`, background: "#a78bfa" }} /></div>
          </div>
          {Object.entries(node.extCap).filter(([, cap]) => cap > 0).map(([name, cap]) => (
            <div className="ov-stat" key={name}>
              <div className="ov-label">{resourceMeta(name).label}</div>
              <div className="ov-val">
                {fmtValue(node.extUsed[name] || 0, name, memUnit)} / {fmtValue(cap, name, memUnit, true)} <span>{unitOf(name, memUnit)}</span>
              </div>
              <div className="ov-bar"><div style={{ width: `${((node.extUsed[name] || 0) / cap) * 100}%`, background: "#f472b6" }} /></div>
            </div>
          ))}
          <div className="ov-stat">
            <div className="ov-label">Pods</div>
            <div className="ov-val">{node.pods.length} <span>scheduled</span></div>
            <div className="ov-bar"><div style={{ width: `${(node.pods.length / 110) * 100}%`, background: "#22d3ee" }} /></div>
          </div>
          {cost && (
            <div className="ov-stat" title={`${fmtUsd(cost.hourly, 3)}/h on-demand list price (${cost.source})`
              + (node.topology.capacityType === "spot" ? "; spot is billed lower" : "")}>
              <div className="ov-label">Cost{node.topology.capacityType === "spot" ? " (on-demand)" : ""}</div>
              <div className="ov-val">{fmtUsd(cost.monthly)} <span>/mo · {fmtUsd(cost.idle)} idle</span></div>
              <div className="ov-bar"><div style={{ width: `${(1 - cost.idle / (cost.monthly || 1)) * 100}%`, background: "#34d399" }} /></div>
            </div>
          )}
        </div>
        {(node.warnings.length > 0 || node.taints.length > 0) && (
          <div className="overlay-sched">
            <div className="ov-section-title">Scheduling</div>
            <div className="ov-chips">
              {node.warnings.map(w => (
                <span key={w} className={`status-pill status-${warnInfo(w).pill}`}>{warnInfo(w).label}</span>
              ))}
              {node.warnings.length === 0 && (
                <span className="ov-chips-note">Schedulable — the taints below are advisory.</span>
              )}
            </div>
            {node.taints.length > 0 && (
              <div className="taint-rows">
                {node.taints.map((t, i) => (
                  <div key={i} className="taint-row">
                    <code>{t.key}{t.value ? `=${t.value}` : ""}</code>
                    <span className={`taint-effect eff-${t.effect}`}>{t.effect}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        {drain && (
          <div className="overlay-pods">
            <div className="sim-report-head">
              <div className="ov-section-title">Drain simulation</div>
              <button className="sim-link" onClick={() => setDrain(null)}>← back to workloads</button>
            </div>
            <DrainReport report={drain} ctx={ctx} nodes={nodes} onReport={onDrainReport} memUnit={memUnit} fmtMem={fmtMem} />
          </div>
        )}
        {!drain && <div className="overlay-pods">
          <div className="ov-section-title">Workloads</div>
          {node.pods.length === 0 && <div className="empty-state">Node has no scheduled pods.</div>}
          <div className="pod-rows">
            {node.pods.map((p, i) => {
              // Effective request from the backend, not a container sum —
              // init containers don't add on top of regular ones.
              const cpu = p.cpu;
              const mem = p.mem;
              return (
                <div key={i} className="pod-row">
                  <div className="pod-row-name">
                    <code>{p.name}</code>
                    <div className="pod-row-containers">
                      {p.containers.map((c, j) => (
                        <span key={j} className={`container-pill${c.init ? " init" : ""}`}>{c.name}</span>
                      ))}
                    </div>
                    {Object.keys(p.ext).length > 0 && (
                      <div className="pod-row-containers">
                        {Object.entries(p.ext).map(([name, v]) => (
                          <span key={name} className={`ext-pill${name === metric ? " ext-on" : ""}`}>
                            {resourceMeta(name).short} {fmtValue(v, name, memUnit)}{resourceMeta(name).kind === "bytes" ? ` ${memUnit}` : ""}
                          </span>
                        ))}
                      </div>
                    )}
                    {window.k8sPriority.priorityLabel(p) && (
                      <div className="pod-row-containers">
                        <span className="ext-pill" title={p.preemptionPolicy === "Never"
                          ? "Pod priority; preemptionPolicy Never: it waits for room instead of evicting others"
                          : "Pod priority: it may evict pods of lower priority when it fits nowhere"}>
                          priority {window.k8sPriority.priorityLabel(p)}{p.preemptionPolicy === "Never" ? " · never preempts" : ""}
                        </span>
                      </div>
                    )}
                    {p.findings.length > 0 && (
                      <div className="pod-row-findings">
                        {p.findings.map(f => (
                          <span key={f} className={`audit-pill sev-${findingInfo(f).sev}`} title={findingInfo(f).why}>
                            <PodAuditBadge findings={[f]} size={10} />
                            {findingInfo(f).label}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="pod-row-stat">
                    <span className="pod-row-num">{(cpu / 1000).toFixed(2)}</span>
                    <span className="pod-row-unit">cores</span>
                  </div>
                  <div className="pod-row-stat">
                    <span className="pod-row-num">{fmtMem(mem, memUnit)}</span>
                    <span className="pod-row-unit">{memUnit}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>}
      </div>
    </div>
  );
}

/* ─────────── Icons ─────────── */

// View glyphs, sized to sit alongside MetricIcon in the segmented controls:
// a quartered rect for the treemap, an isometric cube for the 3D scene.
function ViewIcon({ kind }) {
  if (kind === "delta") return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none">
      {/* bars left and right of a center line */}
      <path d="M8 1.5 V14.5" stroke="currentColor" strokeWidth="1.2" />
      <path d="M2.5 4 H8 M5 8 H8 M8 12 H12.5" stroke="currentColor" strokeWidth="2" />
    </svg>
  );
  if (kind === "scatter") return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none">
      <path d="M1.5 1.5 V14.5 H14.5 M3 13 L14 2" stroke="currentColor" strokeWidth="1.1" />
      <circle cx="5" cy="6" r="1.4" fill="currentColor" /><circle cx="10" cy="10" r="1.4" fill="currentColor" />
      <circle cx="11" cy="4.5" r="1.4" fill="currentColor" />
    </svg>
  );
  if (kind === "rect") return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none">
      <rect x="1.5" y="1.5" width="13" height="13" rx="1" stroke="currentColor" strokeWidth="1.3" />
      <path d="M1.5 8 H14.5 M8 1.5 V14.5" stroke="currentColor" strokeWidth="1.1" />
    </svg>
  );
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none">
      {/* top face, then the left and right walls meeting at the near vertex */}
      <path d="M8 1.6 L14 5 L8 8.4 L2 5 Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M2 5 V11 L8 14.4 V8.4" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M14 5 V11 L8 14.4" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    </svg>
  );
}

function MetricIcon({ kind }) {
  if (kind === "chip") return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none">
      {/* accelerator card: board, die, and the edge connector */}
      <rect x="1.5" y="3.5" width="13" height="8" rx="1" stroke="currentColor" strokeWidth="1.3" />
      <rect x="5" y="5.5" width="4" height="4" stroke="currentColor" strokeWidth="1.1" />
      <path d="M11 6v3M4 11.5v2M6.5 11.5v2M9 11.5v2" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
    </svg>
  );
  if (kind === "disk") return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none">
      <ellipse cx="8" cy="4" rx="5.5" ry="2" stroke="currentColor" strokeWidth="1.3" />
      <path d="M2.5 4v8c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2V4M2.5 8c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  );
  if (kind === "cpu") return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none">
      <rect x="3.5" y="3.5" width="9" height="9" rx="1" stroke="currentColor" strokeWidth="1.3" />
      <rect x="5.5" y="5.5" width="5" height="5" stroke="currentColor" strokeWidth="1.3" />
      <path d="M6 1.5v2M8 1.5v2M10 1.5v2M6 12.5v2M8 12.5v2M10 12.5v2M1.5 6h2M1.5 8h2M1.5 10h2M12.5 6h2M12.5 8h2M12.5 10h2" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
    </svg>
  );
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none">
      <rect x="1.5" y="4.5" width="13" height="7" rx="0.8" stroke="currentColor" strokeWidth="1.3" />
      <path d="M4 4.5v7M6.5 4.5v7M9 4.5v7M11.5 4.5v7" stroke="currentColor" strokeWidth="1.1" />
    </svg>
  );
}

/* ─────────── Utils ─────────── */

// Traffic-light colour for a 0..1 utilisation, as in the header stats.
function utilColor(u) {
  return u > 0.85 ? "#ef4444" : u > 0.6 ? "#f59e0b" : u > 0.3 ? "#10b981" : "#60a5fa";
}

function pct(u) {
  return `${Math.round((u || 0) * 100)}%`;
}

// "m5.large · us-east-1a · general · spot ·" — only the facts the node is
// labelled with, each followed by the separator the status pill expects.
function topologyLine(node) {
  const t = node.topology || {};
  return [t.instanceType, t.zone || t.region, t.nodePool, t.capacityType]
    .filter(Boolean).map(v => `${v} · `).join("");
}

// navigator.clipboard exists only in secure contexts (https, localhost), so
// plain http on a LAN address falls back to the legacy copy command.
async function copyText(s) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(s);
  const ta = document.createElement("textarea");
  ta.value = s;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand("copy");
  ta.remove();
  if (!ok) throw new Error("the clipboard is unavailable; copy the address bar instead");
}

function shortContext(ctx) {
  const last = ctx.split("/").pop();
  const region = ctx.match(/(us|eu|ap)-[a-z]+-\d+/);
  return region ? `${last} · ${region[0]}` : last;
}

function timeAgo(ts) {
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return `${Math.floor(s / 3600)}h ago`;
}

ReactDOM.createRoot(document.getElementById("root")).render(<App />);
