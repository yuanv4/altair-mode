import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, call


MODULE = Path(__file__).resolve().parents[2] / 'scripts/performance/standalone_session.py'
SPEC = importlib.util.spec_from_file_location('standalone_session', MODULE)
standalone = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(standalone)


class StandaloneSessionTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.now = 0
        self.client = Mock(remote_nodes=[self.node('old')])
        self.client.run_command.side_effect = self.command
        remote = SimpleNamespace(RemoteExecutionConfig=SimpleNamespace, MODE_EVAL_STATEMENT='eval',
                                 RemoteExecution=Mock(return_value=self.client))
        self.loader = Mock(return_value=remote)
        self.process = Mock(pid=42, returncode=None)
        self.process.poll.side_effect = lambda: self.process.returncode
        self.process.wait.side_effect = self.wait
        self.process.terminate.side_effect = lambda: setattr(self.process, 'returncode', 1)
        self.popen = Mock(return_value=self.process)
        self.nodes = [self.node('owned')]
        self.world = '/Game/Map.Map'
        self.session = standalone.StandaloneSession(
            self.root, self.root / 'Demo.uproject', self.root, map_path='/Game/Map',
            remote_loader=self.loader, popen=self.launch, sleep=self.sleep, monotonic=lambda: self.now)

    def node(self, name, root=None):
        return {'node_id': name, 'project_root': str(root or self.root)}

    def sleep(self, seconds):
        self.now += seconds

    def launch(self, args, **kwargs):
        self.settings = Path(self.session.temporary.name) / 'GameUserSettings.ini'
        self.assertEqual(self.settings.read_bytes(), (self.root / 'launch-game-user-settings.ini').read_bytes())
        self.assertIn('GameUserSettingsINI=' + str(self.settings), args)
        self.client.remote_nodes = self.nodes
        return self.popen(args, **kwargs)

    def command(self, script, *, exec_mode=None, raise_on_failure):
        if exec_mode == 'eval':
            node = self.client.open_command_connection.call_args.args[0]
            identity = {'pid': 99 if node == 'other' else 42, 'is_editor': node == 'editor'}
            if "'world'" in script:
                identity['world'] = self.world
            return {'result': repr(json.dumps(identity))}
        if "'quit'" in script:
            self.process.returncode = 0
        return {}

    def wait(self, timeout):
        if self.process.returncode is None:
            raise subprocess.TimeoutExpired('UE4Editor', timeout)
        return self.process.returncode

    def assert_closed(self):
        self.client.stop.assert_called_once_with()
        self.assertFalse(self.session.connected)
        self.assertFalse(self.settings.parent.exists())

    def test_context_owns_only_new_game_node_with_matching_project_and_pid(self):
        self.nodes = [self.node('old'), self.node('unrelated', self.root / 'Other'),
                      self.node('other'), self.node('editor'), self.node('owned')]
        with self.session as session:
            self.assertIs(session, self.session)
            self.assertEqual(session.start()['world'], self.world)
            self.assertEqual(session.node['node_id'], 'owned')
            self.assertEqual(self.client.open_command_connection.call_args_list,
                             [call('other'), call('editor'), call('owned')])
            self.assertEqual(self.client.close_command_connection.call_count, 2)
            self.assertTrue(session.connected)
            self.assertTrue(self.settings.exists())
        self.assert_closed()
        self.assertEqual(self.process.returncode, 0)
        self.process.terminate.assert_not_called()

    def test_context_closes_without_suppressing_body_exception(self):
        with self.assertRaisesRegex(ValueError, 'capture failed'):
            with self.session as session:
                session.start()
                raise ValueError('capture failed')
        self.assert_closed()

    def test_timeout_terminates_owned_process_and_cleans_up_without_context(self):
        self.nodes = [self.node('other'), self.node('editor')]
        with self.assertRaisesRegex(standalone.CaptureError, 'No remote node'):
            self.session.start(timeout=1)
        self.assertEqual(self.client.open_command_connection.call_args_list, [call('other'), call('editor')])
        self.process.terminate.assert_called_once_with()
        self.assert_closed()

    def test_connection_error_during_start_cleans_up_once_even_inside_context(self):
        self.client.open_command_connection.side_effect = OSError('connection lost')
        with self.assertRaisesRegex(OSError, 'connection lost'):
            with self.session as session:
                session.start()
        self.process.terminate.assert_called_once_with()
        self.assert_closed()

    def test_failed_client_start_stops_client_before_launch(self):
        self.client.start.side_effect = OSError('bind failed')
        with self.assertRaisesRegex(OSError, 'bind failed'):
            self.session.start()
        self.client.stop.assert_called_once_with()
        self.assertIsNone(self.session.process)
        self.assertIsNone(self.session.temporary)

    def test_launch_failure_removes_settings_before_a_process_exists(self):
        self.popen.side_effect = OSError('launch failed')
        with self.assertRaisesRegex(OSError, 'launch failed'):
            self.session.start()
        self.assertIsNone(self.session.process)
        self.assert_closed()

    def test_wrong_map_after_connection_requests_quit_and_releases_resources(self):
        self.world = '/Game/Other.Other'
        with self.assertRaisesRegex(standalone.CaptureError, 'map is not resident'):
            self.session.start()
        self.assert_closed()
        self.assertEqual(self.process.returncode, 0)
