// Query-bar grammar: parser + matchers. Pure data in, pure data out — no React,
// no DOM — so the filter semantics can be reasoned about on their own.
//
// Whitespace-separated tokens, all ANDed together:
//   ns:<name>              pod namespace
//   workload:<glob>        owning workload as namespace/Kind/name (workload.jsx)
//   node:<glob>            node name, "*" matches any run of characters
//   qos:<class>            Guaranteed | Burstable | BestEffort (case-insensitive)
//   priority:<class glob>  PriorityClass name; or priority:>=1000, :>, :<, :<=, :0 on the number
//   has:init-containers    pod declares at least one init container
//   audit:<finding>        pod breaks a best-practice rule (see AUDIT_FIELDS)
//   health:<warning>       node carries a health warning (see HEALTH_FIELDS)
//   zone:/region:/pool:/type:<glob>  node topology label (see TOPOLOGY_FIELDS)
//   capacity:<type>        spot | on-demand
//   diff:<change>          added | removed | resized | moved, while comparing snapshots
//   key=value              label equality
//   key!=value             label inequality (a missing label counts as unequal)
//   <text>                 case-insensitive substring of the pod name
//
// Double quotes keep whitespace inside a value (app="my app") and force a whole
// token to be read as literal text ("web:1"). A malformed token is reported in
// `errors` instead of throwing, so a half-typed query can never blank the view.

const { workloadKey } = window.k8sWorkload;

const QOS_CLASSES = ["guaranteed", "burstable", "besteffort"];
const HAS_FIELDS = ["init-containers"];
// Pod finding slugs, owned by podaudit.jsx so the audit panel and the grammar
// can't drift apart.
const AUDIT_FIELDS = window.k8sPodAudit.FINDING_ORDER;
// Node warning slugs, owned by nodestatus.jsx so the sidebar legend and the
// grammar can't drift apart.
const HEALTH_FIELDS = window.k8sNodeStatus.WARNING_ORDER;
// Topology prefix → node.topology field. Globs, like node:, so zone:us-east-1*
// selects a whole region's zones.
const TOPOLOGY_FIELDS = { zone: "zone", region: "region", pool: "nodePool", type: "instanceType" };
// Mirrors the values the backend normalises capacity types to.
const CAPACITY_TYPES = ["spot", "on-demand"];
// Change kinds, owned by snapdiff.js, which marks each pod of a comparison.
const DIFF_FIELDS = window.k8sSnapDiff.DIFF_KINDS;
const FILTER_PREFIXES = ["ns", "workload", "node", "qos", "priority", "has", "audit", "health", ...Object.keys(TOPOLOGY_FIELDS), "capacity", "diff"];

// Shown by the query bar's hint popover — kept next to the grammar it documents.
const TOKEN_HINTS = [
  { form: "ns:kube-system", desc: "namespace" },
  { form: "workload:shop/*/web", desc: "workload glob, namespace/Kind/name" },
  { form: "node:worker-*", desc: "node name glob" },
  { form: "qos:BestEffort", desc: "QoS class" },
  { form: "priority:>=1000", desc: "pod priority (also <, <=, >), or a class: priority:system-*" },
  { form: "has:init-containers", desc: "pods with init containers" },
  { form: "audit:spof-node", desc: "pods breaking an audit rule" },
  { form: "health:not-ready", desc: "nodes with a health warning" },
  { form: "zone:us-east-1a", desc: "nodes in a zone (also region:, pool:, type:)" },
  { form: "capacity:spot", desc: "spot or on-demand nodes" },
  { form: "diff:added", desc: "changed pods when comparing (removed, resized, moved)" },
  { form: "app=frontend", desc: "label equals" },
  { form: "env!=prod", desc: "label differs" },
  { form: "nginx", desc: "pod name contains" },
];

// Split on whitespace, honouring double-quoted runs. `quoted` marks tokens that
// opened with a quote — those bypass the grammar and match as literal text.
function tokenize(input) {
  const tokens = [];
  let value = "";
  let started = false;
  let quoted = false;
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '"') {
      if (!started) quoted = true;
      started = true;
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && /\s/.test(ch)) {
      if (started) tokens.push({ text: value, quoted });
      value = ""; started = false; quoted = false;
      continue;
    }
    value += ch;
    started = true;
  }
  if (started) tokens.push({ text: value, quoted });
  return { tokens, unterminated: inQuotes };
}

// Glob → anchored regexp. Everything but "*" is escaped, so a node name with a
// dot (ip-10-0-1-5.ec2.internal) can't act as a wildcard.
function globToRegExp(glob) {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

function parseFilter(prefix, value, raw) {
  if (!value) return { error: { token: raw, message: `${prefix}: needs a value` } };
  if (prefix === "ns") return { term: { kind: "ns", value: value.toLowerCase() } };
  if (prefix === "workload") return { term: { kind: "workload", value, regex: globToRegExp(value) } };
  if (prefix === "node") return { term: { kind: "node", value, regex: globToRegExp(value) } };
  if (TOPOLOGY_FIELDS[prefix]) {
    return { term: { kind: "topology", field: TOPOLOGY_FIELDS[prefix], value, regex: globToRegExp(value) } };
  }
  if (prefix === "capacity") {
    const capacity = value.toLowerCase();
    if (CAPACITY_TYPES.indexOf(capacity) === -1) {
      return { error: { token: raw, message: `unknown capacity type — use ${CAPACITY_TYPES.join(" or ")}` } };
    }
    return { term: { kind: "topology", field: "capacityType", value: capacity, regex: globToRegExp(capacity) } };
  }
  if (prefix === "qos") {
    const qos = value.toLowerCase();
    if (QOS_CLASSES.indexOf(qos) === -1) {
      return { error: { token: raw, message: "unknown QoS class — use Guaranteed, Burstable or BestEffort" } };
    }
    return { term: { kind: "qos", value: qos } };
  }
  if (prefix === "priority") {
    const compare = window.k8sPriority.parseComparison(value);
    if (compare && compare.error) return { error: { token: raw, message: compare.error } };
    return { term: { kind: "priority", value, compare, regex: compare ? null : globToRegExp(value) } };
  }
  if (prefix === "audit") {
    const finding = value.toLowerCase();
    if (AUDIT_FIELDS.indexOf(finding) === -1) {
      return { error: { token: raw, message: `unknown audit: rule — use ${AUDIT_FIELDS.join(", ")}` } };
    }
    return { term: { kind: "audit", value: finding } };
  }
  if (prefix === "diff") {
    const change = value.toLowerCase();
    if (DIFF_FIELDS.indexOf(change) === -1) {
      return { error: { token: raw, message: `unknown diff: change — use ${DIFF_FIELDS.join(", ")}` } };
    }
    return { term: { kind: "diff", value: change } };
  }
  if (prefix === "health") {
    const warning = value.toLowerCase();
    if (HEALTH_FIELDS.indexOf(warning) === -1) {
      return { error: { token: raw, message: `unknown health: warning — use ${HEALTH_FIELDS.join(", ")}` } };
    }
    return { term: { kind: "health", value: warning } };
  }
  const field = value.toLowerCase();
  if (HAS_FIELDS.indexOf(field) === -1) {
    return { error: { token: raw, message: `unknown has: field — use ${HAS_FIELDS.join(", ")}` } };
  }
  return { term: { kind: "has", value: field } };
}

function parseToken(token) {
  const raw = token.text;
  if (token.quoted) {
    // An empty literal ("") would substring-match every pod name and glow the
    // whole cluster — report it like any other malformed token instead.
    if (!raw) return { error: { token: '""', message: "empty quoted value" } };
    return { term: { kind: "text", value: raw.toLowerCase() } };
  }

  // "!=" first: it also contains "=", so a later "=" split would mangle it.
  const neq = raw.indexOf("!=");
  if (neq !== -1) return parseLabel(raw.slice(0, neq), raw.slice(neq + 2), raw, true);

  // A filter prefix is a bare word before ":" — "app=ns:x" can't match it.
  const filter = raw.match(/^([A-Za-z]+):([\s\S]*)$/);
  if (filter && FILTER_PREFIXES.indexOf(filter[1].toLowerCase()) !== -1) {
    return parseFilter(filter[1].toLowerCase(), filter[2], raw);
  }

  const eq = raw.indexOf("=");
  if (eq !== -1) return parseLabel(raw.slice(0, eq), raw.slice(eq + 1), raw, false);

  if (raw.indexOf(":") !== -1) {
    return { error: { token: raw, message: `unknown filter — use ${FILTER_PREFIXES.map(p => `${p}:`).join(", ")}` } };
  }
  return { term: { kind: "text", value: raw.toLowerCase() } };
}

function parseLabel(key, value, raw, negate) {
  if (!key) return { error: { token: raw, message: "label selector needs a key" } };
  if (!value) return { error: { token: raw, message: "label selector needs a value" } };
  return { term: { kind: "label", key, value, negate } };
}

// → { terms, errors }. Both are always arrays; errors never stops parsing the
// remaining tokens, so every problem in a query is reported at once.
function parseQuery(input) {
  const terms = [];
  const errors = [];
  const scanned = tokenize(input || "");

  if (scanned.unterminated) errors.push({ token: '"', message: "unterminated quoted value" });
  for (const token of scanned.tokens) {
    const parsed = parseToken(token);
    if (parsed.error) errors.push(parsed.error);
    else terms.push(parsed.term);
  }
  return { terms, errors };
}

function labelValue(pod, key) {
  const labels = pod.labels || {};
  return Object.prototype.hasOwnProperty.call(labels, key) ? labels[key] : undefined;
}

function nodeHasWarning(term, node) {
  return ((node && node.warnings) || []).indexOf(term.value) !== -1;
}

// A node missing the label never matches, whatever the glob.
function nodeHasTopology(term, node) {
  const value = node && node.topology && node.topology[term.field];
  return !!value && term.regex.test(value);
}

// The terms that describe the node rather than the pod. Each one rules a whole
// node in or out, so nodeMatches can dim it.
function nodeTerm(term, node) {
  if (term.kind === "node") return term.regex.test((node && node.name) || "");
  if (term.kind === "health") return nodeHasWarning(term, node);
  if (term.kind === "topology") return nodeHasTopology(term, node);
  return null;
}

function termMatchesPod(term, pod, node) {
  // A node-level fact: every pod on a matching node glows with it.
  const onNode = nodeTerm(term, node);
  if (onNode !== null) return onNode;
  if (term.kind === "ns") return String(pod.namespace || "").toLowerCase() === term.value;
  if (term.kind === "workload") return term.regex.test(workloadKey(pod));
  if (term.kind === "qos") return String(pod.qos || "").toLowerCase() === term.value;
  if (term.kind === "priority") {
    return term.compare ? window.k8sPriority.comparePriority(pod.priority, term.compare) : term.regex.test(pod.priorityClass || "");
  }
  if (term.kind === "has") return !!pod.hasInit;
  if (term.kind === "audit") return (pod.findings || []).indexOf(term.value) !== -1;
  // Pods carry `diff` only while two snapshots are compared; otherwise nothing matches.
  if (term.kind === "diff") return (pod.diff || []).indexOf(term.value) !== -1;
  if (term.kind === "label") {
    const value = labelValue(pod, term.key);
    return term.negate ? value !== term.value : value === term.value;
  }
  if (term.kind === "text") return String(pod.name || "").toLowerCase().indexOf(term.value) !== -1;
  return false;
}

// Every term must hold — an empty term list matches everything.
function podMatches(pod, parsed, node) {
  return parsed.terms.every(term => termMatchesPod(term, pod, node));
}

// Node-scoped view of the same query: only node: globs, health: warnings and
// topology filters can rule a node out, so a node keeps rendering (dimmed)
// rather than disappearing.
function nodeMatches(node, parsed) {
  return parsed.terms.every(term => nodeTerm(term, node) !== false);
}

window.k8sQuery = { parseQuery, podMatches, nodeMatches, tokenize, globToRegExp, TOKEN_HINTS };
