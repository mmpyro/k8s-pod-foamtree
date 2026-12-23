import os
import pytest

# The Kubernetes client reads it at import time. A test that forgets to patch the client then fails
# to load a config instead of calling the developer's current cluster.
os.environ['KUBECONFIG'] = os.devnull


@pytest.fixture(autouse=True)
def no_background_sampling(monkeypatch):
    """Sampler threads outlive the test that patched the Kubernetes client; asleep, they never read anything."""
    monkeypatch.setattr('k8sfoam.src.app.SAMPLE_INTERVAL', 24 * 3600.0)
