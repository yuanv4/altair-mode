import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runBuildTool, parseBuildParams, BUILD_ACTION_ARGS } from '../../src/build/build-runner.mjs';
import { createUE427Service } from '../../src/core/index.js';
import { BUILD_ID, OPERATION_CAPABILITIES } from '../../src/contract/wire.mjs';
import { createRequest, isRequest } from '../../src/request.mjs';
import { makeReceipt, parseWith } from '../fixtures/support.mjs';

const approve = { assertWritable: () => true, authorize: () => true };

function makeProject(t, withStaticBug = false, prefix = 'ue427 build runner-') {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'Source', 'Demo'), { recursive: true });
  writeFileSync(join(dir, 'Demo.uproject'), JSON.stringify({
    FileVersion: 3,
    EngineAssociation: '{TEST-427}',
    Modules: [{ Name: 'Demo', Type: 'Runtime' }],
  }));
  writeFileSync(join(dir, 'Source', 'Demo.Target.cs'), 'public class DemoTarget : TargetRules { public DemoTarget(TargetInfo T) : base(T) { Type = TargetType.Game; } }');
  writeFileSync(join(dir, 'Source', 'DemoEditor.Target.cs'), 'public class DemoEditorTarget : TargetRules { public DemoEditorTarget(TargetInfo T) : base(T) { Type = TargetType.Editor; } }');
  writeFileSync(join(dir, 'Source', 'Demo', 'Demo.Build.cs'), 'public class Demo : ModuleRules { public Demo(ReadOnlyTargetRules T) : base(T) { PublicDependencyModuleNames.Add("Core"); } }');
  writeFileSync(join(dir, 'Source', 'Demo', 'Actor.h'), withStaticBug
    ? '#include "Actor.generated.h"\n#include "CoreMinimal.h"\nTObjectPtr<AActor> X;'
    : '#include "CoreMinimal.h"\n#include "Actor.generated.h"\nUCLASS() class ADemoActor : public AActor {};');
  return { dir, project: join(dir, 'Demo.uproject') };
}

test('parseBuildParams rejects unknown fields and relative paths', () => {
  assert.throws(() => parseBuildParams({ action: 'plan', project: 'Demo.uproject' }), /absolute/);
  assert.throws(() => parseBuildParams({ action: 'diagnose_log', logPath: 'ubt.log' }), /absolute/);
  assert.throws(() => parseBuildParams({ action: 'plan', project: 'C:\\Demo.uproject', extra: 1 }), /Unsupported/);
});

test('build actions reject unrelated fields before authorization or side effects', async t => {
  const { dir, project } = makeProject(t);
  const logPath = join(dir, 'build.log');
  writeFileSync(logPath, 'Build succeeded\n');
  const unexpected = t.mock.fn(() => assert.fail('Unexpected authorization or side effect'));
  const service = createUE427Service({
    policy: { authorize: unexpected, assertWritable: unexpected },
    buildDependencies: { registryEngine: unexpected, findEditorPids: unexpected, closeEditor: unexpected, reopenEditor: unexpected, runProcess: unexpected },
  });

  // Positive: valid minimal args pass parseBuildParams.
  assert.deepEqual(parseBuildParams({ action: 'check', project }), { action: 'check', project });
  assert.deepEqual(parseBuildParams({ action: 'diagnose_log', logPath }), { action: 'diagnose_log', logPath });
  assert.equal(parseBuildParams({ action: 'plan', project, mode: 'ubt', headerChanged: true, closeEditor: true }).closeEditor, true);
  assert.equal(parseBuildParams({ action: 'compile', project, session: 's', skipStaticCheck: true, reopenEditor: true, timeoutMs: 10000 }).timeoutMs, 10000);

  // Negative: every cross-action field is rejected before authorize/assertWritable/deps run.
  const baseByAction = {
    check: { project },
    diagnose_log: { logPath },
    plan: { project },
    compile: { project },
  };
  const extraValues = {
    project,
    session: 'sess-1',
    target: 'DemoEditor',
    platform: 'Win64',
    configuration: 'Development',
    mode: 'ubt',
    headerChanged: true,
    skipStaticCheck: true,
    closeEditor: true,
    reopenEditor: true,
    engineRoot: dir,
    logPath,
    timeoutMs: 10000,
  };
  for (const [action, base] of Object.entries(baseByAction)) {
    const allowed = new Set(BUILD_ACTION_ARGS[action]);
    for (const [key, value] of Object.entries(extraValues)) {
      if (allowed.has(key)) continue;
      const args = { action, ...base, [key]: value };
      assert.throws(() => parseBuildParams(args), new RegExp(`Unsupported build argument for ${action}: ${key}`));
      await assert.rejects(
        () => service.run(`build.${action}`, args),
        new RegExp(`Unsupported build argument for ${action}: ${key}`),
        `service.run build.${action} must reject ${key}`
      );
    }
  }
  // Explicitly confirm check rejects false/default values of unrelated flags too.
  await assert.rejects(() => service.run('build.check', { action: 'check', project, closeEditor: false }), /Unsupported build argument for check: closeEditor/);
  await assert.rejects(() => service.run('build.diagnose_log', { action: 'diagnose_log', logPath, mode: 'ubt' }), /Unsupported build argument for diagnose_log: mode/);
  assert.equal(unexpected.mock.callCount(), 0);

  // Positive: plan keeps closeEditor routing semantics and check/diagnose_log stay read-only.
  const okService = createUE427Service({
    policy: { authorize: req => req.viewOnly === true, assertWritable: unexpected },
    buildDependencies: { registryEngine: async () => dir, findEditorPids: async () => [4242] },
  });
  const blockedPlan = await okService.run('build.plan', { action: 'plan', project, mode: 'ubt', closeEditor: false });
  assert.equal(blockedPlan.route, 'blocked');
  assert.equal(blockedPlan.blockedReason, 'editor_running_requires_ubt');
  const closePlan = await okService.run('build.plan', { action: 'plan', project, mode: 'ubt', closeEditor: true });
  assert.equal(closePlan.route, 'ubt_after_close_editor');
  assert.equal((await okService.run('build.check', { action: 'check', project })).action, 'check');
  assert.equal((await okService.run('build.diagnose_log', { action: 'diagnose_log', logPath })).succeeded, true);
  assert.equal(unexpected.mock.callCount(), 0);
});

test('compile compares the approved engine under the project lock before any Editor or UBT action', async t => {
  const { dir, project } = makeProject(t);
  const a = join(dir, 'engine-A'), b = join(dir, 'engine-B');
  mkdirSync(a);
  mkdirSync(b);
  const lock = project + '.ue427-build.lock';
  for (const [first, second] of [[a, b], [a, null], [null, b]]) {
    const steps = [];
    const result = await runBuildTool({ action: 'compile', project, mode: 'ubt', closeEditor: true }, {
      registryEngine() {
        const locked = existsSync(lock);
        steps.push(locked ? 'locked' : 'preview');
        return locked ? second : first;
      },
      findEditorPids() { steps.push('probe'); return [4242]; },
      closeEditor() { steps.push('close'); },
      runProcess() { steps.push('launch'); },
    }, {
      assertWritable() { steps.push('writable'); return true; },
      authorize(context) {
        steps.push('authorize');
        assert.equal(context.resolvedEngineRoot, first);
        assert.equal(context.buildBat, first && join(first, 'Engine', 'Build', 'BatchFiles', 'Build.bat'));
        return true;
      },
    });
    assert.deepEqual(steps, ['writable', 'preview', 'authorize', 'locked']);
    const { message, ...outcome } = result;
    assert.match(message, /changed after approval/);
    assert.deepEqual(outcome, { action: 'compile', ok: false, stage: 'preflight', route: 'blocked', errorCode: 'engine_changed' });
    assert.equal(existsSync(lock), false);
  }
});

test('compile hooks fail closed and reject redirected Build.bat paths and C1 characters before approval', async t => {
  const { dir, project } = makeProject(t);
  const args = { action: 'compile', project, engineRoot: dir };
  const unexpected = t.mock.fn(() => []);
  const deps = { registryEngine: unexpected, findEditorPids: unexpected, runProcess: unexpected };
  for (const decision of [false, undefined]) {
    for (const target of [project, join(dir, 'absent.uproject')]) {
      await assert.rejects(runBuildTool({ action: 'compile', project: target }, deps,
        { assertWritable: () => decision, authorize: unexpected }), { code: 'approval_denied' });
    }
    await assert.rejects(runBuildTool(args, deps, { assertWritable: () => decision, authorize: unexpected }), { code: 'approval_denied' });
    await assert.rejects(runBuildTool(args, deps, { authorize: () => decision }), { code: 'approval_denied' });
  }
  // Missing both callbacks, missing either callback, or non-function callbacks must fail closed before engine/file probes.
  for (const hooks of [
    undefined,
    {},
    { assertWritable: () => true },
    { authorize: () => true },
    { assertWritable: true, authorize: () => true },
    { assertWritable: () => true, authorize: null },
    { assertWritable: null, authorize: true },
  ]) {
    await assert.rejects(runBuildTool(args, deps, hooks), { code: 'approval_denied' });
  }
  // Standalone compile defaults toolName to ue427_compile (never the merged ue427_build name).
  const seenToolNames = [];
  const positive = await runBuildTool(args, {
    findEditorPids: async () => [],
    logDir: dir,
    runProcess: async () => ({ exitCode: 0, timedOut: false, output: 'Build succeeded\n' }),
  }, {
    assertWritable: ctx => { seenToolNames.push(['writable', ctx.toolName]); return true; },
    authorize: ctx => { seenToolNames.push(['authorize', ctx.toolName]); return true; },
  });
  assert.equal(positive.ok, true);
  assert.deepEqual(seenToolNames, [['writable', 'ue427_compile'], ['authorize', 'ue427_compile']]);
  symlinkSync(join(dir, 'Source'), join(dir, 'Engine'), 'junction');
  const hooks = { assertWritable: () => true, authorize: unexpected };
  assert.equal((await runBuildTool(args, deps, hooks)).errorCode, 'unsafe_path');
  const registryEngine = () => join(dir, 'UE\x85');
  assert.equal((await runBuildTool({ action: 'compile', project }, { ...deps, registryEngine }, hooks)).errorCode, 'unsafe_path');
  assert.equal(unexpected.mock.callCount(), 0);
});

test('plan stays offline with zero IPC and rejects session, while approved compile verifies Live Coding', async t => {
  const { dir, project } = makeProject(t);
  const unexpected = t.mock.fn(() => assert.fail('Unexpected IPC or write approval'));
  const offlinePlan = await runBuildTool(
    { action: 'plan', project },
    { registryEngine: async () => 'C:\\UE_4.27', findEditorPids: async () => [4242], editorRequest: unexpected },
    { authorize: () => true, assertWritable: unexpected }
  );
  assert.equal(offlinePlan.target, 'DemoEditor');
  assert.equal(offlinePlan.route, 'blocked');
  assert.equal(offlinePlan.blockedReason, 'live_coding_unavailable');
  assert.equal(unexpected.mock.callCount(), 0);

  await assert.rejects(
    () => runBuildTool(
      { action: 'plan', project, session: 'sess-1' },
      { registryEngine: unexpected, findEditorPids: unexpected, editorRequest: unexpected, closeEditor: unexpected, runProcess: unexpected },
      { authorize: unexpected, assertWritable: unexpected }
    ),
    /Unsupported build argument for plan: session/
  );
  assert.equal(unexpected.mock.callCount(), 0);

  const requests = [];
  const res = await runBuildTool(
    { action: 'compile', project, session: 'sess-1' },
    {
      registryEngine: async () => dir,
      findEditorPids: async () => [4242],
      editorRequest: async (req) => {
        requests.push(req);
        if (req.operation === 'status') {
          return { report: { status: 'ready', session: 'sess-1', build_id: BUILD_ID, capabilities: [OPERATION_CAPABILITIES.live_coding] } };
        }
        if (req.liveCoding.action === 'status') {
          return { report: { status: 'ok', action: 'status', available: true, enabled_for_session: true, has_started: true, compiling: false, pie_active: false } };
        }
        return { report: { status: 'ok', action: 'compile', invoked: true, compiling: false, compile_supported: true, compile_result: 'success' } };
      },
    },
    approve
  );
  assert.equal(res.ok, true);
  assert.equal(res.route, 'live_coding');
  assert.equal(res.hotReloadFallback, false);
  assert.equal(res.plan.target, 'DemoEditor');
  assert.deepEqual(requests.map(r => r.liveCoding?.action ?? r.operation), ['status', 'status', 'compile']);
});

test('unavailable Live Coding results block approved compiles without side effects and plan rejects session', async t => {
  const { project } = makeProject(t);
  const request = { operation: 'live_coding', project, session: 'sess-1' };
  assert.throws(() => createRequest({ ...request, liveCoding: { action: 'other' } }), /live.coding/i);
  const compile = createRequest({ ...request, liveCoding: { action: 'compile' } });
  assert.ok(isRequest(compile) && Object.isFrozen(compile.liveCoding));
  const requests = [];
  const effects = [];
  const deps = {
    registryEngine: async () => 'C:\\UE_4.27',
    findEditorPids: async () => [4242],
    closeEditor: async () => effects.push('close'),
    runProcess: async () => effects.push('ubt'),
    editorRequest: async req => {
      requests.push(req);
      if (req.operation === 'status') return { report: { status: 'ready', session: 'sess-1', build_id: BUILD_ID, capabilities: [OPERATION_CAPABILITIES.live_coding] } };
      const receipt = makeReceipt({ project, session: 'sess-1', build_id: BUILD_ID, capabilities: ['live_coding_v1'], action: 'status', available: true, enabled_for_session: true, has_started: true, compiling: false, pie_active: false, compile_supported: false });
      return { report: parseWith(receipt, req) };
    },
  };
  await assert.rejects(
    () => runBuildTool({ action: 'plan', project, session: 'sess-1', closeEditor: true }, deps, { authorize: () => assert.fail('Unexpected authorize') }),
    /Unsupported build argument for plan: session/
  );
  assert.deepEqual(requests, []);
  const result = await runBuildTool({ action: 'compile', project, session: 'sess-1', closeEditor: true }, deps, approve);
  assert.equal(result.plan.route, 'blocked');
  assert.equal(result.plan.blockedReason, 'live_coding_result_unavailable');
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'live_coding_result_unavailable');
  assert.deepEqual(effects, []);
  assert.ok(requests.every(isRequest));
  assert.equal(requests.filter(req => req.liveCoding?.action === 'compile').length, 0);
});

test('runBuildTool compile blocks before UBT when static check catches UE5 symbol or header order', async t => {
  const { dir, project } = makeProject(t, true);
  let ranProcess = false;
  const res = await runBuildTool(
    { action: 'compile', project, engineRoot: join(dir, 'UE 4.27') },
    {
      findEditorPids: async () => [],
      runProcess: async () => { ranProcess = true; return { exitCode: 0, output: '', timedOut: false }; },
    },
    approve
  );
  assert.equal(res.ok, false);
  assert.equal(res.stage, 'static_check');
  assert.equal(res.errorCode, 'static_check_failed');
  assert.equal(ranProcess, false);
});

test('runBuildTool compile refuses silent Hot Reload when Editor runs and headerChanged=true without closeEditor', async t => {
  const { dir, project } = makeProject(t);
  const res = await runBuildTool(
    { action: 'compile', project, engineRoot: join(dir, 'UE 4.27'), headerChanged: true },
    { findEditorPids: async () => [1001] },
    approve
  );
  assert.equal(res.ok, false);
  assert.equal(res.errorCode, 'header_change_requires_editor_restart');
  assert.equal(res.hotReloadFallback, false);
});

test('Windows batch launch preserves paths with spaces and propagates the exit code', { skip: process.platform !== 'win32' }, async t => {
  const { dir, project } = makeProject(t);
  const engineRoot = join(dir, 'UE 4.27');
  const batch = join(engineRoot, 'Engine', 'Build', 'BatchFiles');
  mkdirSync(batch, { recursive: true });
  writeFileSync(join(batch, 'Build.bat'), '@echo off\r\necho ERROR: %~4\r\nexit /b 6\r\n');
  const result = await runBuildTool({ action: 'compile', engineRoot, project }, { logDir: dir, findEditorPids: async () => [] }, approve);
  assert.equal(result.exitCode, 6);
  assert.equal(result.firstCausalError.message, `-Project=${project}`);
});

test('Windows batch launch keeps metacharacters literal without spaces', { skip: process.platform !== 'win32' }, async t => {
  const { dir, project } = makeProject(t, false, 'R&injected.cmd&D(1)^-');
  const batch = join(dir, 'Engine', 'Build', 'BatchFiles');
  mkdirSync(batch, { recursive: true });
  writeFileSync(join(dir, 'injected.cmd'), '@echo injected>marker.txt\r\n');
  writeFileSync(join(batch, 'Build.bat'), '@echo off\r\nset "received=%~4"\r\nset received>received.txt\r\nexit /b 6\r\n');
  const result = await runBuildTool({ action: 'compile', engineRoot: dir, project }, { logDir: dir, findEditorPids: async () => [] }, approve);
  assert.equal(existsSync(join(dir, 'marker.txt')), false);
  assert.equal(readFileSync(join(dir, 'received.txt'), 'utf8').trim(), `received=-Project=${project}`);
  assert.equal(result.exitCode, 6);
});

test('unsafe batch expansion characters block UBT before closing the editor', async t => {
  const { dir, project } = makeProject(t);
  for (const name of ['UE%PATH%', 'UE!']) {
    const engineRoot = join(dir, name);
    const batch = join(engineRoot, 'Engine', 'Build', 'BatchFiles');
    mkdirSync(batch, { recursive: true });
    writeFileSync(join(batch, 'Build.bat'), 'exit /b 0\r\n');
    const result = await runBuildTool({ action: 'compile', engineRoot, project, mode: 'ubt', closeEditor: true },
      { findEditorPids: async () => [123], closeEditor: () => assert.fail('closed editor') }, approve);
    assert.equal(result.errorCode, 'unsafe_path');
  }
});

test('a failed, cancelled or unconfirmed editor close prevents UBT', async t => {
  const { dir, project } = makeProject(t);
  const args = { action: 'compile', project, engineRoot: dir, mode: 'ubt', closeEditor: true };
  const deps = { findEditorPids: async () => [4242], runProcess: () => assert.fail('UBT started') };
  const failedProbe = await runBuildTool(args, { ...deps, findEditorPids: async () => { throw new Error('probe failed'); } }, approve);
  assert.equal(failedProbe.errorCode, 'process_probe_failed');
  for (const closeEditor of [async () => false, async () => true, async () => { throw new Error('timeout'); }]) {
    const result = await runBuildTool(args, { ...deps, closeEditor }, approve);
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'preflight');
  }
  const controller = new AbortController();
  await assert.rejects(runBuildTool(args, { ...deps, closeEditor: () => controller.abort() }, { ...approve, signal: controller.signal }), { name: 'AbortError' });
});

test('runBuildTool compile executes UBT, parses first causal error, and supports closeEditor+reopenEditor', async t => {
  const { dir, project } = makeProject(t);
  const events = [];
  const failRes = await runBuildTool(
    { action: 'compile', project, engineRoot: join(dir, 'UE 4.27'), closeEditor: true, reopenEditor: true },
    {
      findEditorPids: async () => events.length ? [] : [2002],
      closeEditor: async (pids) => { events.push(['close', pids]); },
      reopenEditor: async () => { events.push(['reopen']); },
      logDir: join(dir, 'logs'),
      runProcess: async () => ({
        exitCode: 6,
        timedOut: false,
        output: 'D:\\Demo\\Source\\Demo\\Foo.cpp(19): error C2065: \'Bar\': undeclared identifier\n',
      }),
    },
    approve
  );
  assert.equal(failRes.ok, false);
  assert.equal(failRes.stage, 'compile');
  assert.equal(failRes.firstCausalError.code, 'C2065');
  assert.equal(failRes.closedEditor, true);
  assert.equal(failRes.reopenedEditor, false);
  assert.deepEqual(events, [['close', [2002]]]);
});

test('runBuildTool validates registry-resolved engineRoot, rejects absolute EngineAssociation bypass, and validates Build.bat', async t => {
  const { dir, project } = makeProject(t);
  const realEngine = join(dir, 'UE427Real');
  mkdirSync(realEngine);
  const linkEngine = join(dir, 'UE427Link');
  symlinkSync(realEngine, linkEngine, 'junction');
  const fileEngine = join(dir, 'engine.txt');
  writeFileSync(fileEngine, 'not a dir');

  // 1. Absolute path in EngineAssociation is not trusted directly without registry resolution.
  writeFileSync(project, JSON.stringify({ FileVersion: 3, EngineAssociation: realEngine, Modules: [{ Name: 'Demo', Type: 'Runtime' }] }));
  const planUnregistered = await runBuildTool({ action: 'plan', project }, { findEditorPids: async () => [] });
  assert.equal(planUnregistered.engineRoot, null);

  // 2. Registry returning junction, regular file, or UNC path is blocked.
  const badJunction = await runBuildTool({ action: 'plan', project }, { registryEngine: async () => linkEngine, findEditorPids: async () => [] });
  assert.equal(badJunction.ok, false);
  assert.equal(badJunction.errorCode, 'unsafe_path');
  const badFile = await runBuildTool({ action: 'plan', project }, { registryEngine: async () => fileEngine, findEditorPids: async () => [] });
  assert.equal(badFile.ok, false);
  assert.equal(badFile.errorCode, 'invalid_engine');
  if (process.platform === 'win32') {
    const badUnc = await runBuildTool({ action: 'plan', project }, { registryEngine: async () => '\\\\server\\share\\UE427', findEditorPids: async () => [] });
    assert.equal(badUnc.ok, false);
    assert.equal(badUnc.errorCode, 'unsafe_path');
  }

  // 3. Valid local engine directory from registry works in plan.
  const okPlan = await runBuildTool({ action: 'plan', project }, { registryEngine: async () => realEngine, findEditorPids: async () => [] });
  assert.equal(okPlan.engineRoot, realEngine);

  // 4. Real compile launcher checks Build.bat existence before editor close / UBT.
  const missingBat = await runBuildTool({ action: 'compile', project, engineRoot: realEngine }, { logDir: dir, findEditorPids: async () => [] }, approve);
  assert.equal(missingBat.ok, false);
  assert.equal(missingBat.errorCode, 'invalid_engine');
  assert.match(missingBat.message, /Build\.bat/);
});
