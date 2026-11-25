"""Verify both launch paths from the same entry on a private GNOME desktop."""


def verify(peer, env, state, Bridge, monitor_layout):
    bridge = Bridge(env)
    layout = monitor_layout()
    try:
        apps = peer.request('app.list')['apps']
        app = next(entry for entry in apps if entry['name'] == 'Wayland fixture')
        assert app['launch_modes'] == ['desktop', 'isolated'], app
        assert not state.exists(), 'fixture must be started through the published desktop entry'

        def launch(mode, request_id, response='session.started'):
            return peer.request('app.launch', response, app_id=app['id'], request_id=request_id,
                                backend='native', launch_mode=mode, attach=False)

        original = launch('desktop', 'desktop-test')
        assert original['display'] == 0 and state.exists()
        window = next(w for w in peer.request('window.list')['windows'] if w.get('app_id') == app['id'])
        source = next(w for w in bridge.call(op='list')['result'] if w['window_id'] == window['window_id'])
        assert source['native'] and source['bridge_version'] >= 11
        assert monitor_layout() == layout

        isolated = launch('isolated', 'isolated-test')
        assert isolated['display'] >= 100 and isolated['session_id'] != original['session_id']
        assert launch('desktop', 'desktop-test')['session_id'] == original['session_id']
        assert launch('desktop', 'desktop-again')['session_id'] == original['session_id']
        assert launch('isolated', 'isolated-again')['session_id'] == isolated['session_id']
        assert launch('isolated', 'desktop-test', 'error')['code'] == 'request_id_conflict'
        listed = {s['session_id']: s['launch_mode'] for s in peer.request('session.list')['sessions']}
        assert listed[original['session_id']] == 'desktop' and listed[isolated['session_id']] == 'isolated'
        same_source = next(w for w in bridge.call(op='list')['result'] if w['window_id'] == window['window_id'])
        assert same_source['pid'] == source['pid'] and same_source['id'] == source['id']
        assert monitor_layout() == layout
        peer.request('session.resume', 'session.snapshot', session_id=original['session_id'])
        peer.send(type='window.close.request', window_id=window['window_id'])
        peer.until('session.exited')
        print('PASS: normal GNOME launch and explicit independent Xvfb launch coexist; identities, reuse and request IDs remain mode-specific', flush=True)
    finally:
        bridge.close()
