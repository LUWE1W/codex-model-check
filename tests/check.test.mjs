import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectHooks, eligibility, sampleOnce } from '../skills/codex-model-check/scripts/check.mjs';

test('区分未信任、未启用、缺失和错误的执行模式', () => {
  const base = { pluginId: 'modeltrace-guard@modeltrace', enabled: true, async: true, trustStatus: 'trusted' };
  const [pre, session, prompt, post] = inspectHooks([
    { ...base, eventName: 'preToolUse' },
    { ...base, eventName: 'sessionStart', trustStatus: 'untrusted' },
    { ...base, eventName: 'userPromptSubmit', enabled: false },
    { ...base, eventName: 'postToolUse', pluginId: 'other' }
  ]);
  assert.equal(pre.modeOK, false);
  assert.equal(session.trust, 'untrusted');
  assert.equal(prompt.trust, 'trusted');
  assert.equal(prompt.enabled, false);
  assert.equal(post.trust, 'missing');
});

test('已开启监测、任务暂停、未读提醒或未知模型时不采样', () => {
  const task = { model: 'alpha' };
  const models = [{ id: 'alpha' }];
  assert.equal(eligibility(task, models, {}, true).canRun, true);
  assert.equal(eligibility(task, models, {}, false).canRun, false);
  assert.equal(eligibility(task, [], {}, true).canRun, false);
  for (const state of [{ enabled: true }, { taskHalt: {} }, { pendingNotifications: 1 }]) {
    assert.equal(eligibility(task, models, state, true).canRun, false);
  }
});

function fixture(probe) {
  const calls = [];
  const call = async (command, ...args) => {
    calls.push(command);
    if (command === 'start') return { pending: { id: 'ticket' } };
    if (command === 'probe') {
      assert.deepEqual(args, ['--challenge', 'ticket']);
      return probe();
    }
    if (command === 'stop') return { enabled: false };
    throw new Error('Unexpected call');
  };
  return { calls, call };
}

test('只请求一次，保留差异提醒，过滤原始数据', async () => {
  const { call, calls } = fixture(() => ({
    accepted: true,
    sample: {
      at: 1, expected: 'alpha', prediction: 'beta', outcome: 'inconclusive',
      numbers: ['private'], fork: { mode: 'ephemeral_fork', effective: { cwd: 'private' } }
    },
    notification: { id: 'notice' }
  }));
  const result = await sampleOnce(call);
  assert.deepEqual(calls, ['start', 'probe', 'stop']);
  assert.equal(result.alert, 'notice');
  assert.equal(result.sample.outcome, 'inconclusive');
  assert.ok(!JSON.stringify(result).includes('private'));
});

test('无效或非分支结果不能充当成功样本', async () => {
  for (const response of [{ accepted: false }, { accepted: true, sample: { fork: {} } }]) {
    const { call, calls } = fixture(() => response);
    assert.equal((await sampleOnce(call)).accepted, false);
    assert.equal(calls.at(-1), 'stop');
  }
});

test('推理失败后停止本次检测，不自动重试', async () => {
  const { call, calls } = fixture(() => { throw new Error('timeout'); });
  await assert.rejects(sampleOnce(call), /timeout/);
  assert.deepEqual(calls, ['start', 'probe', 'stop']);
});
