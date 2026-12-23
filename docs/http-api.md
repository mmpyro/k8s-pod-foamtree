# HTTP API

Every route reads the cluster. No route changes it. `?context=<name>` picks a kubeconfig context (a synthetic cluster
with `--synthetic`). Without it, the server uses the active context.

| Route | Returns |
| --- | --- |
| `GET /` | the dashboard |
| `GET /healthcheck` | `{"status": "ok"}` |
| `GET /resources` | what the dashboard fetches on each refresh; optional `?context=<name>`. `{"resources": [...], "nodes": [...]}`: `resources` lists `cpu`, `memory` and every extended resource some node allocates. Each node carries `cpu`, `memory`, `extended`, the [node health](node-health.md) fields, `topology`, `price` and its `pods`. `price` is `{hourly, source}` in USD, with `source` `live` or `snapshot`, or `null` when unknown (see [Cost](cost.md)). Each pod carries `cpu`, `memory`, `extended`, `namespace`, `labels`, `qos`, `findings`, `owner`, `priority`, `priorityClass`, `preemptionPolicy` and its `containers` (`name`, `init`, `cpu`, `memory`, `extended`). `owner` is the `{kind, name}` of the pod's controlling workload, with a Deployment's ReplicaSet resolved to the Deployment. It is `null` for a naked pod. `priority` is 0 when the pod has none. `priorityClass` and `preemptionPolicy` can be `null`. `pendingPods` counts the pods not bound to a node and not held by `schedulingGates`. `pricing` is `{generated, liveErrors, missing}`: the snapshot date, the providers whose live fetch failed with why, and `[{provider, region, instanceType, count}]` of cloud nodes without a price. Same units as below. Nodes and pods are listed once per request |
| `GET /usage` | live usage from metrics-server for the [requests vs usage](usage.md) mode; optional `?context=<name>`. `{"available": bool, "reason": "..." or null, "nodes": {name: {cpu, memory}}, "pods": {"namespace/name": {cpu, memory}}}`, in the units below; a pod sums its containers. When the metrics API answers an error (`404` no metrics-server, `503` not ready, `403` RBAC), `available` is `false`, `reason` says why, and the maps are empty. Generated usage with `--synthetic` |
| `GET /resources/cpu`, `GET /resources/memory` | treemap JSON; optional `?context=<name>`. CPU in millicores, memory in decimal kB. Each node group also carries `unschedulable`, `taints`, `conditions` and a render-ready `warnings` list (see [Node health](node-health.md)). Each pod group carries a `findings` list (see [Audit & hygiene](audit.md)). Node, pod and container groups carry an `extended` map of every other resource (count, or decimal kB when byte-sized). A synthetic `empty` child per node stands for its free capacity |
| `GET /resources/<extended>` | the same treemap JSON for an extended resource some node allocates, e.g. `/resources/nvidia.com/gpu` or `/resources/ephemeral-storage`. Any other name returns `400`, listing the supported ones |
| `POST /simulate/fit` | per-node fit verdict for a hypothetical pod (see [Scheduling simulators](simulators.md)). Body `{"cpu": "4", "memory": "16Gi", "extended": {"nvidia.com/gpu": "1"}, "nodeSelector": {...}, "nodeAffinity": [{"matchExpressions": [{"key": "zone", "operator": "In", "values": ["a", "b"]}]}], "tolerations": [...], "priority": 1000}`. `priority` is an int32, 0 by default. `nodeAffinity` holds the required `nodeSelectorTerms`. The terms are ORed. Each term takes `matchExpressions` only, which are ANDed, with the operators `In`, `NotIn`, `Exists`, `DoesNotExist`, `Gt` and `Lt`. An optional `extraNodes` adds [hypothetical nodes](#hypothetical-nodes). Each node verdict then carries `hypothetical`. `fits` counts the nodes with room. When it is 0, `preemption` says where the pod fits by [evicting others](#evicted-pods): `{node, hypothetical, evicts}`, or `null` when nowhere. `400` on a malformed spec |
| `GET /simulate/drain/<node>`, `POST /simulate/drain/<node>` | where the node's evictable pods would land, and which would go `Pending`. `blocked` lists the pods that a PodDisruptionBudget keeps on the node (`[{pod, namespace, pdb, disruptionsAllowed, multiplePdbs}]`). With `multiplePdbs`, `pdb` lists every budget that selects the pod, a case the eviction API refuses. `pdbsChecked` is `false` when the server may not list PDBs. Each placement and pending pod carries its `priority`, and each placement its [`evicts`](#evicted-pods). `displaced` counts the evicted pods. `fits` is `true` only when nothing stays `Pending` and nothing is displaced. `POST` takes `{"extraNodes": [...]}` ([hypothetical nodes](#hypothetical-nodes)). Each placement then carries `hypothetical`. `404` for an unknown node |
| `GET /simulate/outage?by=<field>&value=<value>` | what happens if every node of a topology group vanishes at once (see [Scheduling simulators](simulators.md#what-if-we-lose-a-zone-or-node-pool)). `by` is `zone`, `region`, `instanceType`, `nodePool` or `capacityType`, and `value` is the node's `topology` value from `/resources`. Optional `?context=<name>`. `{"by": "...", "value": "...", "nodes": [...], "remainingNodes": n, "fits": bool, "displaced": n, "pdbsChecked": bool, "placements": [{pod, namespace, cpu, memory, priority, from, to, evicts}], "pending": [{pod, namespace, cpu, memory, priority, from, reasons}], "skipped": [{pod, namespace, from, reason}], "lost": [{pod, namespace, cpu, memory, from}]}`: `nodes` names the lost nodes and `from` is the node a pod was on. `fits` is `true` only when nothing stays `Pending` and nothing is displaced. `displaced` counts the pods in all [`evicts`](#evicted-pods). `reasons` is the scheduler-style tally (`[{slug, nodes}]`), empty when no node remains. `skipped` lists DaemonSet and static pods (`reason` is `daemonset` or `static`). `lost` lists naked pods, which nothing recreates. PodDisruptionBudgets do not hold back the pods that go down. They only rank the pods to evict, and `pdbsChecked` is `false` when the server may not list them. Pods that were already `Pending` are left out. `400` for an unknown `by` or a missing `value`, `404` when no node is in the group |
| `POST /simulate/pending` | where the pods waiting for a node would go (see [Scheduling simulators](simulators.md#do-the-pending-pods-fit)). Optional body `{"extraNodes": [...]}`. `{"fits": bool, "displaced": n, "pdbsChecked": bool, "total": n, "nodes": n, "placements": [{pod, namespace, cpu, memory, priority, to, hypothetical, evicts}], "pending": [{pod, namespace, cpu, memory, priority, reasons}], "gated": [{pod, namespace, gates}], "hypotheticalNodes": [...]}`: `fits` is `true` only when nothing stays `Pending` and nothing is displaced, `displaced` counts the pods in all [`evicts`](#evicted-pods), `total` counts the simulated pods, `nodes` the nodes they were tried on, `reasons` is the scheduler-style tally (`[{slug, nodes}]`), and `gated` lists the pods held by `schedulingGates`, which are not simulated |
| `GET /simulate/consolidation` | which nodes could be removed (see [Scheduling simulators](simulators.md#which-nodes-could-be-removed)). `{"total": n, "nodes": [...], "plan": [...], "freed": {...}, "pdbsChecked": bool}`: each node carries `removable` (alone), `blockers` (`[{slug, pods}]` with slug `control-plane`, `pending`, `pdb` or `unmanaged`), `inPlan`, `conflictWith` (the planned nodes removed before it, when it is removable alone but not together), `evictable`, `cpu`/`memory` of the pods a drain would move, `utilisation` and `allocatable`. `plan` lists the removals in order, each with its `placements` and `skipped` pods like a drain. `freed` sums the planned nodes' allocatable (`nodes`, `cpu`, `memory`, `extended`) |
| `GET /simulate/rightsizing?margin=20` | what the consolidation would be if requests matched peak usage (see [Scheduling simulators](simulators.md#what-if-requests-matched-usage)). `margin` is the percent on top of the peak, 0 to 500, 20 by default. Optional `&context=<name>`. `{"available": bool, "reason": "..." or null, "margin": 20, "window": {...}, "workloads": [...], "unsampled": n, "overcommittedNodes": [names], "before": {...}, "after": {...}}`: `window` is `{firstSample, lastSample, samples, watchedSeconds}`, with ISO 8601 UTC times. `watchedSeconds` leaves out pauses in sampling. Each workload is `{namespace, kind, name, pods, current, peak, suggested, changed, window}`, with `{cpu, memory}` per pod. `kind` is `null` for a naked pod. `peak` and `window` are `null` without a sample, and `suggested` then equals `current`. `unsampled` counts these workloads. `overcommittedNodes` could not hold today's pods with the raised requests. `before` and `after` are `GET /simulate/consolidation` results with the current and the suggested requests. When usage was never sampled and the metrics API answers an error, `available` is `false`, `reason` says why, `window`, `before` and `after` are `null`, and the lists are empty. `400` for a bad `margin` |
| `GET /simulate/replicas/<namespace>/<kind>/<name>?count=N` | where `N` (1 to 100) more copies of a workload's pod would land (see [Scheduling simulators](simulators.md#can-i-scale-this-workload)). `<kind>` and `<name>` are the pod `owner` from `/resources`. `{"workload": {...}, "template": {...}, "requested": N, "placed": k, "fits": bool, "displaced": n, "pdbsChecked": bool, "total": n, "placements": [...], "evicts": [[...]], "nodes": [...], "pending": [...]}`: `template` is the copied pod (`pod`, `cpu`, `memory`, `extended`, `nodeSelector`, `tolerations`, `nodeAffinity`, `podAffinity`, `podAntiAffinity`, `topologySpread`, `priority`, `priorityClass`). `placements` is the node of each placed copy, in order. `evicts` holds, at the same index, the [pods evicted](#evicted-pods) for that copy. `fits` is `true` only when every copy is placed and nothing is displaced. Each node carries how many copies it took (`replicas`) and why it could not take one more (`reasons`). `pending` is the scheduler-style tally (`[{slug, nodes}]`) for the first copy that fits nowhere. `400` for a bad `count` or a DaemonSet / static pod (`Node`) workload, `404` for an unknown workload |
| `GET /events` | Server-Sent Events: `ready` once, then `changed` whenever the context's data changes (see [Live updates](concepts.md#live-updates)). `404` under `--no-watch` |
| `GET /contexts` | `[{"context": "...", "active": true}]` |
| `GET /advisor/status` | `{"enabled": bool, "model": "..."}`: whether the [AI advisor](advisor.md) is configured. The API key is never returned |
| `GET` / `POST /advisor/preview` | the exact chat messages `POST /advisor` would send for the context: `{"model": "...", "messages": [{role, content}]}`. Optional `?context=<name>`. `GET` takes `&redact=false`. Without it, the server redacts names. `POST` takes the same JSON body as `POST /advisor`, including `scope`. `400` on a bad body or a `scope` that matches no pods, `415` when a `POST` body is not JSON, `404` when the advisor is off |
| `POST /advisor` | asks the model. Optional `?context=<name>`. JSON body `{"redact": true, "scope": ["namespace/pod", ...]}` with `Content-Type: application/json`. The optional `scope` (at most 20000 names) narrows the summary to those pods and the nodes they run on. A `scope` that matches no pods is a `400`. Returns `{"model": "...", "cached": bool, "usage": {"prompt", "completion", "total"} or null, "recommendations": [{title, severity, category, rationale, affected: [{kind, namespace, name}], suggestedChange}]}`, most severe first, with real names restored. `severity` is `high`, `medium` or `low`; `category` is `requests/limits`, `resilience`, `scheduling`, `node health` or `cost`. `cached` is `true` when the server reused the last answer for an identical summary. `usage` is the token count that the provider reported for the answer, or `null` when it reported none. `400` on a bad body, `415` when the body is not JSON, `404` when the advisor is off, `401` / `429` / `504` / `502` for an invalid key, a rate limit, a timeout, or an unreachable provider or malformed model output |
| `POST /assistant` | answers a question with the same model. Optional `?context=<name>`. Body `{"question": "...", "history": [{"role": "user" or "assistant", "content": "..."}], "redact": true, "stream": false}` (question up to 2000 characters, at most 20 history turns). `{"model": "...", "answer": "...", "sources": ["Filtering › Token reference", ...], "usage": {...} or null}`: `answer` is markdown with real names restored. `sources` lists the docs sections that the server sent. With `"stream": true` the answer comes as `application/x-ndjson`: one `{"delta": "..."}` line per piece, then `{"done": true, "model", "answer", "sources", "usage"}`, or `{"error": "..."}` when the model fails after the stream started. `400` on a bad body, `404` when the advisor is off, and the same provider errors as `POST /advisor` (see [Ask a question](advisor.md#ask-a-question)) |

Errors other than `400` and `404` return `500` with the reason as plain text, e.g. when the API server cannot be
reached.

## Authentication

k8sfoams runs with a token with any non-loopback `--host`, or with `--token` (see
[Network access](cli.md#network-access)). Then every route except `/`, the static files and `/healthcheck` needs
`Authorization: Bearer <token>`. Without it, the route answers `401`. `GET /events` also takes `?token=<token>`,
because a browser `EventSource` cannot set headers. No other route takes it. The server log shows it as
`token=<redacted>`.

Regardless of the token, a `Host` header the server was not told about returns `403`, and so does a `POST` whose `Origin`
is another site. `/healthcheck` answers any `Host`, so probes can reach it by IP.

```bash
curl -H "Authorization: Bearer $TOKEN" -H "Host: dash.internal:8080" http://10.0.0.5:8080/contexts
```

## Evicted pods

A pod that no node has room for may evict pods of lower priority (see
[Scheduling simulators](simulators.md#pods-that-fit-only-by-evicting-others)). `evicts` lists them, highest priority
first, and is empty for a normal fit:

```json
{"evicts": [{"namespace": "batch", "pod": "report-1", "priority": -100, "violatesPdb": false}]}
```

`violatesPdb` is `true` when the eviction goes past a PodDisruptionBudget, and `null` when the server could not read
them (`pdbsChecked` is then `false`). The simulation does not place evicted pods again. `GET /simulate/consolidation`
and `GET /simulate/rightsizing` never evict, so their `evicts` are always empty.

## Hypothetical nodes

`extraNodes` lists nodes to add for one simulation, at most 50 in all:

```json
{"extraNodes": [
  {"template": "ip-10-0-22-132.eu-west-1.compute.internal", "count": 3},
  {"shape": {"cpu": "16", "memory": "64Gi", "extended": {"nvidia.com/gpu": "4"}, "pods": 58,
             "labels": {"node.kubernetes.io/instance-type": "g5.4xlarge"},
             "taints": [{"key": "nvidia.com/gpu", "value": "present", "effect": "NoSchedule"}]},
   "count": 1}
]}
```

A `template` copies an existing node's allocatable, labels (with a fresh `kubernetes.io/hostname`) and taints, minus
the taints a new node would not carry yet. A `shape` needs `cpu` and `memory`. `pods` defaults to 110. Taint effects are
`NoSchedule`, `PreferNoSchedule` or `NoExecute`. `count` defaults to 1.

Each node gets the name
`hypothetical-<instance-type>-<n>`, or `hypothetical-custom-<n>` without an instance-type label. It runs the DaemonSet
pods that a node of its kind would run.

The result gains `hypotheticalNodes`: `[{name, template, cpu, memory, pods, extended, labels, taints, topology,
daemonPods}]`, with `template` `null` for a shape and `daemonPods` the DaemonSet pods bound to it (`[{pod, namespace,
cpu, memory, extended}]`). An unknown template or a malformed entry returns `400`.
