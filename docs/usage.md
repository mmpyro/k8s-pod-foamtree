# Requests vs usage

By default k8sfoams draws **resource requests**: what the scheduler reserves. The **Delta** and **Scatter** views in
the sidebar compare them with the live CPU and memory usage of every pod, read from
[metrics-server](https://github.com/kubernetes-sigs/metrics-server). The 2D map and 3D cubes always show requests only.

## What you see

**Usage strip**

- A strip above both tabs sums the pods on screen for the selected resource: the share of requested capacity in use,
  and a bar of **in use**, **reserved but idle** and **free** capacity. A solid
  dark segment appears for capacity held by **other pods**: those the query hides, or with no usage reported yet.
  Hover a segment for its value.
- Pods fall into bands by *usage ÷ request*: **low** under 20 %, **ok** up to 85 %, **tight** up to 100 %, **over**
  above the request. A pod that requests nothing and uses something counts as over. A pod with no usage reported yet
  (a new pod, or metrics-server has not scraped it) is not counted as zero.
- The strip's chips count the pods per band. Click one to show only those pods; click it again, or *All*, to clear.
  The band filter is not kept in [shareable links](shareable-links.md).

**Delta tab**

[Try it in the demo](demo/index.html#view=delta){ .k8s-try target=_blank }

- Three cards sum the pods on screen: **Idle reservation** (request minus usage, where usage is lower), **Over
  request** (usage minus request, where usage is higher) and **Used / requested**. With no query, scope or band
  filter, the numbers match the strip.
- One row per pod. A vertical line marks the request. The dashed bar to its left is the idle request; the solid bar
  to its right is the overrun. The two sides have their own scales, both rounded up from the largest bar on screen
  and labelled in the header, so a small overrun stays visible next to a large idle reservation.
- *Used / req* shows a small bar of usage within the request (a solid bar for a pod that requests nothing) and both
  numbers. *Ratio* prints usage ÷ request and its band, or `no req`.
- Sort by idle (the default), overrun, ratio or name. *Scope* narrows the list to one node. Pods without a sample
  are always last. The first 200 rows are drawn; *Show all* draws the rest.

**Scatter tab**

[Try it in the demo](demo/index.html#view=scatter){ .k8s-try target=_blank }

- Each pod is a dot at *requested* (x) and *used* (y). Both axes are logarithmic with the same length per decade, so
  the line used = requested is a 45° diagonal and the 20 % and 85 % lines run parallel to it. The shaded areas between
  them are the bands. Above the diagonal a pod uses more than it requests.
- A log axis has no zero, so the frame keeps a **0** column on the left and a **0** row at the bottom, past a dashed
  line. Pods that request nothing sit in the column; pods with zero or no reported usage sit in the row. A hollow dot
  has no sample.
- Hover a dot for its name, namespace, node, numbers and ratio. Click it, or focus it and press Enter, to select it.
  The arrow keys move between dots.
- The panel shows the selected pod, and the pods per band. Click a band to show only those pods.
- The plot fills the space next to the panel and redraws when the window or sidebar changes size. Dots and labels keep
  their size.

**Both tabs**

- They compare requests with live usage for CPU or memory.
- They draw only the pods the [query](filtering.md) matches, and the strip above them sums those pods too. Its band
  chips filter the tabs, like the band rows in the Scatter panel.
- A click pins the pod's workload, as on the map, so the selection carries over between tabs and back to the map.

## Requirements

- metrics-server must run in the cluster (`kubectl top pods` works).
- Your kubeconfig user needs `get` and `list` on `pods` in the `metrics.k8s.io` API group.

When the server cannot read the metrics API, both tabs say why:

| Answer | Reason |
| --- | --- |
| `404` | metrics-server is not installed |
| `503` | metrics-server is installed but not ready |
| `403` | RBAC does not let your user list `metrics.k8s.io` pods |

The rest of the dashboard works as before.

## Limits

- metrics-server reports CPU and memory only. With an [extended resource](extended-resources.md) selected, the tabs
  show nothing to compare.
- Usage is read every 30 seconds while Delta or Scatter is open. metrics-server itself
  refreshes about every 15 seconds.
- Snapshots and snapshot comparisons carry no usage, so the tabs are empty while one is open. The JSON/CSV and image
  exports show requests only.
- Image exports from the Delta and Scatter tabs draw the 2D map.
- In [synthetic mode](synthetic-mode.md) and the demo, usage is generated: each workload uses a random share of
  its request, about one workload in ten goes over it, and the numbers move a little with every churn.
- The tabs show the current usage only. For peaks, see
  [What if requests matched usage?](simulators.md#what-if-requests-matched-usage).
