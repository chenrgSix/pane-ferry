"""Capture recovery regressions. The hooks live only on wayland_smoke's private bus."""
import base64
import json
import subprocess
import time
from contextlib import closing
from pathlib import Path


def install_fixture(ext):
    path = ext / 'extension.js'
    source = path.read_text()
    marker = 'const r = JSON.parse(encoded);'
    assert source.count(marker) == 1
    path.write_text(source.replace(marker, marker + """
            if (r.op === 'test_capture_state') {
                const w = this.windows().find(win => win.get_pid() === r.pid);
                if (!w) throw new Error('window_unavailable');
                if (r.focus) { Main.overview.hide(); Main.activateWindow(w); }
                if (r.size) w.move_resize_frame(true, 0, 32, ...r.size);
                if (typeof r.busy === 'boolean') this.localPointer.localActive = () => r.busy;
                if (r.slow) global.fixtureDelayNextOutput = true;
                if (r.fail) global.fixtureFailNextOutput = true;
                if (r.grow) this.fixtureRace = {w, envelopes: [], grew: false};
                const result = {window: this.describe(w), monitor: w.get_monitor(),
                    focused: global.display.focus_window === w, delayed: global.fixtureDelayedOutputs ?? 0,
                    envelopes: this.fixtureRace?.envelopes, grew: this.fixtureRace?.grew};
                invocation.return_value(new GLib.Variant('(s)', [JSON.stringify({result})])); return;
            }
            const race = this.fixtureRace;
            if (r.op === 'scope' && race && this.leases.get(r.token)?.root === race.w) {
                if (r.capture_lookup) {
                    const size = this.describe(race.w).capture_size;
                    if (race.envelopes.at(-1)?.[0] !== size[0]) race.envelopes.push(size);
                } else if (race.envelopes.length && !race.grew) {
                    race.grew = true;
                    race.w.move_resize_frame(true, 0, 32, 1600, 760);
                    for (let n = 0; n < 25 && race.w.get_frame_rect().width !== 1600; n++) await delay(10);
                }
            }"""))
    path = ext / 'virtualOutput.js'
    source = path.read_text()
    marker = "            [this.path] = await call(PATH, BUS, 'CreateSession'"
    assert source.count(marker) == 1
    path.write_text(source.replace(marker, """            if (global.fixtureDelayNextOutput) {
                global.fixtureDelayNextOutput = false;
                global.fixtureDelayedOutputs = (global.fixtureDelayedOutputs ?? 0) + 1;
                await delay(2300);
            }
            if (global.fixtureFailNextOutput) {
                global.fixtureFailNextOutput = false;
                throw new Error('resolution_limited');
            }
""" + marker))


def verify(case, observer, sock, env, scratch, app, log, start, wait, Peer, Bridge, monitor_layout):
    layout = monitor_layout()
    content = json.loads((scratch / 'state.json').read_text())['text']
    with closing(Bridge(env)) as bridge:
        def state(process=app, **changes):
            return bridge.call(op='test_capture_state', pid=process.pid, **changes).get('result')

        initial = wait(state)
        source = initial['monitor']
        wid = initial['window']['window_id']
        target = next(w for w in observer.request('window.list')['windows']
                      if w['id'].startswith(f'wayland-{app.pid}-') and w['window_id'] == wid)

        def frame(remote, width, height):
            deadline = time.monotonic() + 12
            while time.monotonic() < deadline:
                message = remote.until('frame')
                if (message['window_id'], message['width'], message['height']) != (wid, width, height):
                    continue
                if not message['key_frame']:
                    remote.send(type='video.keyframe', window_id=wid)
                    continue
                data = base64.b64decode(message['data'], validate=True)
                assert message['codec'] == 'h264' and data.startswith((b'\0\0\1', b'\0\0\0\1'))
                encoded = subprocess.check_output(
                    ['ffprobe', '-v', 'error', '-f', 'h264', '-show_entries', 'stream=width,height',
                     '-of', 'csv=p=0:s=x', 'pipe:0'], input=data)
                assert encoded.strip() == f'{width + width % 2}x{height + height % 2}'.encode(), encoded
                return
            raise AssertionError(f'missing {width}x{height} H.264 for {wid}')

        def start_session(remote):
            return remote.request('app.launch', 'session.started', app_id=target['id'], request_id=case,
                                  backend='native', attach=True, scale_factor=1)['session_id']

        def controlled():
            return next(s['controlled'] for s in observer.request('session.list')['sessions'] if s['session_id'] == sid)

        def resume(remote):
            snap = remote.request('session.resume', 'session.snapshot', session_id=sid)
            assert any(w['window_id'] == wid for w in snap['windows'])

        def size(width, height, **changes):
            state(size=[width, height], **changes)
            return wait(lambda: (w := state()['window']) and (w['width'], w['height']) == (width, height) and w)

        def restored(expected):
            wait(lambda: monitor_layout() == layout and state()['monitor'] == source)
            keys = ('x', 'y', 'width', 'height')
            def geometry_matches():
                window = state()['window']
                return all(window[k] == expected[k] for k in keys)
            wait(geometry_matches)

        if case == 'tall-window':
            original = size(1440, 2370, focus=True, busy=True)
            assert original['capture_size'] == [1440, 2560] and original['buffer_height'] <= 2432
            with closing(Peer(sock)) as remote:
                sid = start_session(remote)
                assert controlled() and state()['focused'] and monitor_layout() == layout
                state(busy=False)
                frame(remote, 1440, 2370)
                assert state()['window']['height'] == 2370 and state()['monitor'] != source
            restored(original)
            print('PASS: 1440x2370 original, decoded H.264 and restored frame match', flush=True)
        elif case == 'first-frame':
            state(grow=True, busy=False)
            with closing(Peer(sock)) as remote:
                sid = start_session(remote)
                frame(remote, 1600, 760)
                actual = state()
                assert actual['grew'] and actual['envelopes'] == [[1600, 900], [4352, 2432]], actual
            print('PASS: root grew with first RecordWindow pending; decoded 1600x760 on the same window', flush=True)
        else:
            with closing(Peer(sock)) as remote:
                sid = start_session(remote)
                frame(remote, initial['window']['width'], initial['window']['height'])
            wait(lambda: not controlled())
            original = size(1600, 760, focus=True, busy=case == 'reconnect', slow=case == 'slow-output')
            with closing(Peer(sock)) as remote:
                started = time.monotonic()
                resume(remote)
                if case == 'reconnect':
                    time.sleep(.6)
                    assert controlled() and state()['focused'] and monitor_layout() == layout
                    other_file = scratch / 'foreground.json'
                    other = start(['/usr/bin/python3', str(Path(__file__).with_name('wayland_fixture.py')),
                                   str(other_file), '--other'], env, log)
                    wait(other_file.exists)
                    wait(lambda: state(other, focus=True)['focused'])
                frame(remote, 1600, 760)
                assert controlled() and state()['monitor'] != source
                if case == 'reconnect':
                    assert state(other)['focused']
                else:
                    elapsed = time.monotonic() - started
                    assert state()['delayed'] == 1 and elapsed >= 2.3
                    print(f'PASS: 2.3s setup delay; controller received 1600x760 in {elapsed:.2f}s', flush=True)
            restored(original)
            if case == 'reconnect':
                size(720, 510, focus=True, busy=True)
                with closing(Peer(sock)) as remote:
                    resume(remote)
                    frame(remote, 720, 510)
                    assert state()['focused'] and state()['monitor'] == source and monitor_layout() == layout
                print('PASS: second resume kept the focused 720x510 original on its source monitor', flush=True)
            else:
                state(slow=True)
                with closing(Peer(sock)) as remote:
                    resume(remote)
                    wait(lambda: state()['delayed'] == 2)
                wait(lambda: not controlled())
                deadline = time.monotonic() + 4.1
                while time.monotonic() < deadline:
                    assert state()['monitor'] == source, 'queued setup moved a detached window'
                    time.sleep(.05)
                restored(original)
                print('PASS: disconnect during 2.3s setup kept the window on its source and reclaimed the output', flush=True)

                size(720, 510, busy=False)
                with closing(Peer(sock)) as remote:
                    resume(remote)
                    frame(remote, 720, 510)
                    state(slow=True)
                    remote.send(type='window.configure', window_id=wid, width=1900, height=760)
                    wait(lambda: state()['delayed'] == 3)
                wait(lambda: not controlled())
                with closing(Peer(sock)) as remote:
                    resume(remote)
                    frame(remote, 720, 510)
                    deadline = time.monotonic() + 3.8
                    while time.monotonic() < deadline:
                        assert state()['monitor'] == source and state()['window']['width'] == 720
                        time.sleep(.1)
                    wait(lambda: monitor_layout() == layout)
                    state(fail=True)
                    remote.send(type='window.configure', window_id=wid, width=1900, height=760)
                    error = remote.until('error')
                    assert (error['code'], error['window_id']) == ('resolution_limited', wid), error
                    assert controlled()
                    remote.send(type='video.keyframe', window_id=wid)
                    frame(remote, 720, 510)
                print('PASS: reconnect discards the old resize; rejected configure keeps the current picture and controller', flush=True)
        assert app.poll() is None and json.loads((scratch / 'state.json').read_text())['text'] == content
