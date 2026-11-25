#!/usr/bin/env python3
"""Recovery semantics without a desktop, account, or debug server."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

root = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('page_scale', root/'apps/linux-agent/src/electron_page_scale.py')
helper = importlib.util.module_from_spec(spec); spec.loader.exec_module(helper)


class TargetTests(unittest.TestCase):
    def test_parking_bounds_and_monitor_changes(self):
        output = helper.ParkingOutput.__new__(helper.ParkingOutput)
        output.connector = 'Meta-0'; output.position = (1920, 0, 1, 0, False)
        self.assertTrue(output.contains([1968, 48, 4096, 2160]))
        self.assertFalse(output.contains([240, 90, 2940, 1610]))
        self.assertFalse(output.contains([1968, 48, 4352, 2432]))
        state = (1, [], [(1920, 0, 1, 0, False, [('Meta-0', 'MetaVendor', '', '')], {})], {})
        output.state = lambda: state
        output.check()
        state = (2, [], [], {})
        with self.assertRaisesRegex(ValueError, 'page_scale_parking_lost'): output.check()

    def test_parking_pointer_registration_and_fallback(self):
        class BusError(Exception):
            pass

        desktop = ('DP-2', 'Fixture', 'Desktop', 'desktop-serial')
        virtual = ('Meta-0', 'MetaVendor', 'Virtual remote monitor', 'virtual-serial')
        desk_state = (1, [(desktop, [], {})], [(0, 0, 1, 0, True, [desktop], {})], {})
        mode = ('4352x2432', 4352, 2432, 60, 1, [1], {'is-current': True})
        added_state = (2, desk_state[1] + [(virtual, [mode], {})],
                       desk_state[2] + [(1920, 0, 1, 0, False, [virtual], {})], {})
        for bridge in ('ready', 'old', 'unavailable', 'stop-error'):
            with self.subTest(bridge=bridge), tempfile.TemporaryFile() as lock:
                output = helper.ParkingOutput.__new__(helper.ParkingOutput)
                output.GLib = SimpleNamespace(Error=BusError, Variant=lambda _signature, value: value)
                output.path = output.connector = None
                output.pointer_prepared = False
                states = iter([desk_state, added_state, desk_state])
                output.state = lambda: next(states)
                events = []

                def call(bus, path, interface, method, args=None, timeout=2000):
                    if bus == output.BRIDGE:
                        self.assertLess(timeout, 2000)
                        request = json.loads(args[0])
                        events.append(request)
                        if bridge == 'unavailable':
                            raise BusError()
                        return (json.dumps({'error': 'window_unavailable'} if bridge == 'old' else {'result': {}}),)
                    events.append(method)
                    if method == 'Stop' and bridge == 'stop-error':
                        raise BusError()
                    return ('/fixture/session',)

                output.call = call
                with patch.object(helper.os, 'open', return_value=os.dup(lock.fileno())):
                    self.assertEqual(output.open(), (1968, 48))
                if bridge == 'stop-error':
                    with self.assertRaises(BusError):
                        output.close()
                else:
                    output.close()
                output.close()
                expected = [{'op': 'prepare_pointer_output'}, 'CreateSession', 'RecordVirtual', 'Start']
                if bridge in ('ready', 'stop-error'):
                    expected.append({'op': 'guard_output', 'connector': 'Meta-0', 'serial': 'virtual-serial'})
                expected.append('Stop')
                if bridge in ('ready', 'stop-error'):
                    expected.append({'op': 'unguard_output'})
                self.assertEqual(events, expected)

    def test_output_teardown_follows_geometry_restore_even_if_renderer_is_lost(self):
        events = []
        class CDP:
            def js(self, _): events.append('css'); raise OSError('renderer gone')
            def close(self): events.append('cdp-close')
        class Window:
            def restore(self, clear_owner=True): events.append('restore-final' if clear_owner else 'restore-before-unplug')
            def close(self): events.append('x-close')
        class Output:
            def close(self): events.append('unplug')
        lease = helper.Lease.__new__(helper.Lease)
        lease.pid = 123; lease.started = 456; lease.cdp = CDP(); lease.key = 'fixture'
        lease.x = Window(); lease.parking = Output()
        with patch.object(helper, 'identity', return_value=456):
            self.assertFalse(lease.restore())
        self.assertEqual(events, ['css', 'cdp-close', 'restore-before-unplug', 'unplug', 'restore-final', 'x-close'])

    def test_multiple_matching_pages_are_rejected_before_mutation(self):
        class Response:
            def __enter__(self): return self
            def __exit__(self, *_): pass
            def read(self, _): return json.dumps([dict(type='page', url='app://-/index.html', id='A'), dict(type='page', url='app://-/index.html', id='B')]).encode()
        class Opener:
            def open(self, *_args, **_kw): return Response()
        class CDP:
            def __init__(self, *_): pass
            def js(self, _): return dict(bounds=[1, 2, 900, 600], dpr=1, top=True, url='app://-/index.html')
            def close(self): pass
        with patch.object(helper.urllib.request, 'build_opener', return_value=Opener()), patch.object(helper, 'CDP', CDP):
            with self.assertRaisesRegex(ValueError, 'page_scale_target_ambiguous'):
                helper.select_target(12345, [1, 2, 900, 600])

    def test_helper_restores_on_eof_and_systemd_termination(self):
        code = """
import importlib.util, pathlib, sys
spec=importlib.util.spec_from_file_location('helper',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
class Lease:
    def __init__(self,_): self.size=[800,600]
    def tick(self): pass
    def restore(self): pathlib.Path(sys.argv[2]).write_text('restored');return True
m.Lease=Lease;m.serve()
"""
        with tempfile.TemporaryDirectory() as directory:
            for stop in ('eof', 'sigterm'):
                marker = Path(directory)/stop
                child = subprocess.Popen([sys.executable, '-c', code, str(root/'apps/linux-agent/src/electron_page_scale.py'), str(marker)],
                                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                try:
                    child.stdin.write(b'{"op":"start"}\n');child.stdin.flush()
                    self.assertEqual(json.loads(child.stdout.readline()), {'size':[800,600]})
                    if stop == 'eof': child.stdin.close()
                    else: child.terminate()
                    self.assertEqual(child.wait(timeout=5), 0)
                    self.assertEqual(marker.read_text(), 'restored')
                finally:
                    if child.poll() is None: child.kill();child.wait()
                    for pipe in (child.stdin,child.stdout,child.stderr): pipe.close()

    def test_dom_restore_expiry_renewal_and_frame_scope(self):
        script = '''const vm=require('node:vm'), assert=require('node:assert/strict');
const install=INSTALL;
function page(value='', priority='') {
 const saved={value,priority}; let now=0, timer;
 const sheet={isConnected:false,remove(){this.isConnected=false}};
 const style={getPropertyValue:()=>saved.value,getPropertyPriority:()=>saved.priority,
   setProperty:(_n,v,p)=>Object.assign(saved,{value:v,priority:p}),removeProperty:()=>Object.assign(saved,{value:'',priority:''})};
 const p={document:{documentElement:{style},querySelector:()=>({}),querySelectorAll:()=>[],createElement:()=>sheet,head:{append:s=>{s.isConnected=true}}},location:{origin:'app://-',pathname:'/index.html'},
 performance:{now:()=>now},getComputedStyle:()=>({getPropertyValue:()=>saved.value||'1'}),setInterval:f=>(timer=f,1),clearInterval:()=>{timer=null}};
 p.top=p.self=p;vm.createContext(p);
 return {p,saved,sheet,run:()=>vm.runInContext(install,p),expire:()=>{now+=5000;timer?.()}};
}
for(const original of [['',''],['0.8','important']]) {
 const t=page(...original); assert.equal(t.run(),true);
 assert.equal(Number(t.saved.value),Number(original[0]||1)*2);
 t.run(); assert.equal(Number(t.saved.value),Number(original[0]||1)*2,'renewal must not compound zoom');
 t.expire();assert.equal(t.sheet.isConnected,false,'expiry removes browser layout adaptation');assert.deepEqual([t.saved.value,t.saved.priority],original,'expiry restores absence/priority exactly');
 t.run();t.p.testLease.restore();assert.deepEqual([t.saved.value,t.saved.priority],original);
 t.run();t.saved.value='3';assert.equal(t.run(),false,'external change must end the lease');t.p.testLease.restore();
}
let t=page();t.p.document.querySelector=()=>null;assert.equal(t.run(),false,'unknown layout must not be changed');
t=page();t.p.document.querySelectorAll=()=>[{getBoundingClientRect:()=>({width:300,height:200}),matches:()=>false}];assert.equal(t.run(),false,'unknown visible embedded views are rejected');
t=page();t.p.top={};assert.equal(t.run(),false);assert.equal(t.saved.value,'');
t=page();t.p.location.origin='https://example.test';assert.equal(t.run(),false);assert.equal(t.saved.value,'');
console.log('PASS: CSS renewal, expiry, exact restore, top frame and application origin scope');
'''.replace('INSTALL', json.dumps(helper.installation('testLease')))
        subprocess.run(['node', '-e', script], check=True)


if __name__ == '__main__': unittest.main()
