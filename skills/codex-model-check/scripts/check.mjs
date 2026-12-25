import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const required = ['preToolUse', 'sessionStart', 'userPromptSubmit', 'postToolUse'];

export function inspectHooks(hooks) {
  return required.map(event => {
    const hook = hooks.find(h => h.eventName === event && h.pluginId === 'modeltrace-guard@modeltrace');
    return {
      event,
      trust: hook?.trustStatus ?? 'missing',
      enabled: hook?.enabled === true,
      modeOK: hook?.async === (event !== 'preToolUse')
    };
  });
}

export function eligibility(task, models, state, verified) {
  const supported = models.some(m => m.id === task.model);
  const busy = Boolean(state.enabled || state.taskHalt || state.pendingNotifications);
  return { supported, busy, canRun: Boolean(verified && supported && !busy) };
}

// 只输出可用于判断的字段，不传出会话名称、请求正文或探针数组。
export function describeSample(sample) {
  const { at, expected, prediction, closedSetWeight, outcome, requestedCount, actualCount,
    language, top3, fork } = sample;
  return {
    time: new Date(at).toISOString(), expected, prediction, closedSetWeight, outcome,
    requestedCount, actualCount, language, top3,
    mode: fork.mode, effort: fork.effective?.effort, usage: fork.usage ?? null,
    forkClosed: fork.cleanedUp === true
  };
}

// 每次手动检查独占一个数据目录。即使原任务随后开始监测，也不会被这里的 stop 关闭。
export async function sampleOnce(call, name) {
  let result;
  try {
    const start = await call('start', ...(name ? ['--name', name] : []));
    if (!start.pending?.id || start.taskHalt) throw new Error('Guard 未建立可用的检测任务。');
    const receipt = await call('probe', '--challenge', start.pending.id);
    if (receipt.accepted && receipt.sample?.fork?.mode === 'ephemeral_fork') {
      result = { accepted: true, sample: describeSample(receipt.sample) };
    } else {
      result = { accepted: false, stage: receipt.diagnostic?.stage, code: receipt.diagnostic?.code };
    }
    if (receipt.notification) result.alert = receipt.notification.id;
    if (receipt.taskHalt) result.halted = true;
  } finally {
    const stopped = await call('stop');
    if (stopped.enabled) throw new Error('未能确认本次检测已停止，请检查 Guard 状态。');
  }
  return result;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || !['--check', '--run'].includes(args[0] ?? '--check')) {
    throw new Error('用法：node check.mjs [--check | --run]');
  }
  const id = process.env.CODEX_THREAD_ID;
  if (!id) throw new Error('请在目标 Codex 会话中调用。未找到 CODEX_THREAD_ID。');
  const home = process.env.CODEX_HOME || path.join(homedir(), '.codex');
  const folder = path.join(home, 'plugins', 'cache', 'modeltrace', 'modeltrace-guard', '0.1.8', 'scripts');
  if (!existsSync(path.join(folder, 'guard.mjs'))) throw new Error('未找到 ModelTrace Guard 0.1.8，请核对插件版本及 CODEX_HOME。');
  const load = name => import(pathToFileURL(path.join(folder, name + '.mjs')).href);
  const { run } = await load('guard');
  const { openAppServer } = await load('app-server-client');
  const { sourceSettings, dispatchQueuedCleanups } = await load('fork-snapshot');
  const { requireTrustedGuard } = await load('fork-runner');
  const { dataDirectory } = await load('state');
  const doctor = await run(['doctor']);
  const models = await run(['models']);
  const client = await openAppServer(process.env);
  let task, hooks, ready = false;
  try {
    task = await sourceSettings(client, id);
    const list = await client.request('hooks/list', { cwds: [task.cwd] });
    hooks = inspectHooks(list.data.flatMap(row => row.hooks || []));
    // 最终判断交给插件，保留其对钩子版本、命令、执行模式及信任状态的核验。
    await requireTrustedGuard(client, task.cwd);
    ready = true;
  } catch (error) {
    if (!hooks) throw error;
  } finally {
    await client.close();
  }
  const state = await run(['status']);
  const { supported, busy, canRun } = eligibility(task, models, state, ready && doctor.assetsVerified);
  const report = {
    model: task.model, provider: task.provider, effort: task.effort, hooks,
    guardReady: ready, supported, busy, canRun, bankBuiltAt: doctor.bank.bankBuiltAt
  };
  if (!canRun) process.exitCode = 2;
  if (args[0] === '--run' && canRun) {
    const dir = path.join(dataDirectory(undefined, process.env), 'manual', randomUUID());
    const call = (...parts) => run([...parts, '--data-dir', dir]);
    try {
      report.result = await sampleOnce(call, task.sourceTaskName);
    } finally {
      dispatchQueuedCleanups();
    }
    // 只核对临时基准的删除回执，不重复调用模型。
    for (let i = 0; i < 10; i++) {
      await delay(500);
      const status = await call('status');
      report.cleanup = status.forkCleanup?.status ?? 'unconfirmed';
      if (['deleted', 'blocked'].includes(report.cleanup)) break;
    }
    if (report.result.alert || report.cleanup !== 'deleted') report.localRun = path.basename(dir);
    if (!report.result.accepted || report.cleanup !== 'deleted') process.exitCode = 3;
  }
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
