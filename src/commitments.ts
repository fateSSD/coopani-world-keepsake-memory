import { readQuietGates } from './adapters.ts';
import type { KeepsakeDb } from './db.ts';
import type { CommitmentItem } from './types.ts';

export interface CommitmentGateResult {
  candidate: CommitmentItem | null;
  expiredCount: number;
  blockedReason: string;
}

/**
 * 温柔承诺「三不打扰」调度门控：
 * 1) 处于承诺 softWindow 内且尚未提醒过（open 态）；
 * 2) 不处于用户睡眠窗（life-public.json）；
 * 3) 不处于游戏高专注危机期（pz 危险事件 20 分钟内）或 Handoff 冷静期；
 * 4) 距上次主动开口已超过设定冷却（默认 60 分钟）。
 * 注意：本函数只选出 candidate，不提前把状态标为 reminded_once，须等宿主结算 delivered 后才正式落盘。
 */
export function evaluateCommitments(
  db: KeepsakeDb,
  dataDir: string,
  opts: {
    nowMs?: number;
    lastProactiveAtMs: number;
    cooldownMin: number;
    handoffQuietUntilMs?: number;
    inFlightIds?: ReadonlySet<string>;
  },
): CommitmentGateResult {
  const nowMs = Math.floor(opts.nowMs ?? Date.now());
  const openList = db.listCommitments('open');
  const remindedList = db.listCommitments('reminded_once');
  let expiredCount = 0;

  for (const r of remindedList) {
    const windowEndMs = r.dueMs + (r.softWindowHours + 24) * 3600_000;
    if (nowMs > windowEndMs) {
      db.updateCommitmentStatus(r.id, 'gracefully_expired');
      expiredCount += 1;
    }
  }

  const readyCandidates: CommitmentItem[] = [];
  for (const c of openList) {
    const windowEndMs = c.dueMs + c.softWindowHours * 3600_000;
    if (nowMs > windowEndMs) {
      db.updateCommitmentStatus(c.id, 'gracefully_expired');
      expiredCount += 1;
    } else if (nowMs >= c.dueMs && !opts.inFlightIds?.has(c.id)) {
      readyCandidates.push(c);
    }
  }

  if (readyCandidates.length === 0) {
    return { candidate: null, expiredCount, blockedReason: '当前无到期承诺。' };
  }

  const gates = readQuietGates(dataDir, nowMs);
  if (gates.isSleeping) {
    return { candidate: null, expiredCount, blockedReason: `处于睡眠免打扰窗（至 ${gates.asleepUntil}）。` };
  }
  if (gates.pzDangerActive) {
    return { candidate: null, expiredCount, blockedReason: '处于僵毁危机高专注期，已挂起温柔提醒。' };
  }
  if (opts.handoffQuietUntilMs && opts.handoffQuietUntilMs > nowMs) {
    return { candidate: null, expiredCount, blockedReason: '处于原生会话交接静默保护期内。' };
  }

  const rawCooldown = Number(opts.cooldownMin);
  const safeCooldownMin = Number.isFinite(rawCooldown) ? Math.max(15, rawCooldown) : 60;
  const cooldownMs = safeCooldownMin * 60_000;
  if (opts.lastProactiveAtMs > 0 && nowMs - opts.lastProactiveAtMs < cooldownMs) {
    return { candidate: null, expiredCount, blockedReason: `距上次主动提醒未满 ${safeCooldownMin} 分钟冷却。` };
  }

  return { candidate: readyCandidates[0], expiredCount, blockedReason: '' };
}
