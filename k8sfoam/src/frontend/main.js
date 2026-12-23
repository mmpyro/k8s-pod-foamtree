// esbuild entry for bundle.js. The .jsx files share code through window.*, so
// they are imported in the order index.html used to load them.
import "./globals.js";
import "./api.jsx";
import "./usage.js";
import "./resources.jsx";
import "./snapshot.js";
import "./snapdiff.js";
import "./nodestatus.jsx";
import "./podaudit.jsx";
import "./priority.js";
import "./qos.jsx";
import "./cost.jsx";
import "./workload.jsx";
import "./podcost.js";
import "./savings.js";
import "./simulate.jsx";
import "./topology.jsx";
import "./query.jsx";
import "./tweaks-panel.jsx";
import "./treemap.jsx";
import "./export.jsx";
import "./scene3d.jsx";
import "./delta.jsx";
import "./scatter.jsx";
import "./urlstate.jsx";
import "./advisor.jsx";
import "./app.jsx";
