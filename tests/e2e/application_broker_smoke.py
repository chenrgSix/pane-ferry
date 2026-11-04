#!/usr/bin/env python3
"""Exercise the production broker worker with real private Darwin sockets."""
from pathlib import Path
import subprocess
import tempfile

root = Path(__file__).resolve().parents[2]
with tempfile.TemporaryDirectory(prefix='pf-broker-', dir='/tmp') as directory:
    scratch = Path(directory)
    binary = scratch / 'broker-smoke'
    subprocess.run([
        'swiftc', '-O', '-module-cache-path', '/tmp/paneferry-broker-test-modules',
        str(root / 'apps/mac-windowhost/Sources/PaneFerryWindowHost/ApplicationBroker.swift'),
        str(root / 'tests/swift/ApplicationBrokerSmoke.swift'), '-o', str(binary),
    ], check=True, timeout=60)
    result = subprocess.run([str(binary), str(scratch)], capture_output=True, text=True, timeout=25)
    print(result.stdout, end='', flush=True)
    assert result.returncode == 0, (result.returncode, result.stderr[-4000:])
