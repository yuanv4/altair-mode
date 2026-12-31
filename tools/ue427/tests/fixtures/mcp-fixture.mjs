import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPERATION_CAPABILITIES, BASE_CAPABILITIES, BUILD_ID } from '../../src/contract/wire.mjs';
import { OPS_ABI, OPS_DOMAINS } from '../../src/ops/ops-contract.mjs';
import { callTool } from '../../mcp/ue427/run.mjs';

const fixtureSha = value => createHash('sha256').update(value).digest('hex');
const fixtureOpsModules = () => Object.fromEntries(Object.entries(OPS_DOMAINS).map(([domain, spec]) => [
  domain,
  { dllSha256: fixtureSha(domain), generation: 1, operations: [...spec.operations], capabilities: [...spec.capabilities] },
]));

export function fixture(t, defaults) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ue427-工具 ')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = join(dir, '模拟工程.uproject').replaceAll('\\', '/');
  writeFileSync(project, '{}');
  const disk = { outcome: 'checked', installed: 'current_unverified', pluginEnabled: true, editorCount: 1, conflicts: [] };
  const ready = {
    status: 'ready', build_id: BUILD_ID, project, session: 's',
    capabilities: [...BASE_CAPABILITIES, 'cpp_query_v1', ...Object.values(OPERATION_CAPABILITIES)],
    ops_pack: {
      epoch: 'a'.repeat(32), abiVersion: OPS_ABI, bridgeBuildId: BUILD_ID,
      activeManifestSha256: fixtureSha('fixture-manifest'), modules: fixtureOpsModules(), diagnostics: {},
    },
  };
  const calls = [];
  const deps = {
    manageBridge(args) { calls.push(args.action); return disk; },
    editorRequest(request) {
      calls.push(request.operation);
      const report = request.operation === 'status' ? ready : { status: 'ok', session: 's', project, request_id: 'r' };
      return { report, receiptPath: 'simulated.json', elapsedMs: 1 };
    },
  };
  async function invoke(name, args, status = 'ok', options) {
    const { json, category } = await callTool(name, { project, ...args }, { root: dir, ...defaults, ...deps, ...options });
    assert.equal(category, status, `${name} ${json.slice(0, 500)}`);
    const body = JSON.parse(json);
    assert.equal(body.ok, status === 'ok');
    return body;
  }
  return { project, dir, disk, ready, deps, calls, invoke };
}
