import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { inventoryAssets } from '../../src/asset-inventory.mjs';
import { createUE427Service, OPERATIONS } from '../../src/core/index.js';
import { toolDefinitions as mcpToolDefinitions } from '../../mcp/ue427/run.mjs';

const forbidden = () => assert.fail('offline inventory must not authorize or contact the Editor');

test('public inventory export, core and renderer stay offline', async () => {
  const project = path.resolve('Inventory.uproject');
  const args = { project, roots: [{ directory: path.resolve('Content'), mountPath: '/Game' }] };
  const listDirectory = async () => ({ entries: [{ name: 'A.uasset', type: 'file' }], skipped: {} });
  const core = createUE427Service({ editorRequest: forbidden, manageBridge: forbidden,
    policy: { authorize: forbidden, assertWritable: forbidden }, listDirectory });
  const result = await core.run('search.inventory', args);
  assert.deepEqual(result, await inventoryAssets(args, { listDirectory }));
  assert.equal(OPERATIONS['search.inventory'].effect, 'offline');
  assert.equal(mcpToolDefinitions.find(def => def.name === 'ue427_search').annotations.readOnlyHint, true);
  assert.equal(result.entries[0].packagePath, '/Game/A');
});
