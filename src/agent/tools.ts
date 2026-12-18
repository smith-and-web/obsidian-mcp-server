/**
 * One entry point for every tool call: applies the caller's scope, runs agent writes through
 * their policy, serves the ledger tools, and filters a scoped key's results.
 */

import type { SearchService } from '../index/SearchService.js';
import type { CallContext, LearnLog } from '../learn/log.js';
import { undoChange } from '../maintain/undo.js';
import { executeToolCall, type ToolArguments } from '../tools/handlers.js';
import type { VaultManager } from '../vault/VaultManager.js';
import type { Principal } from './keys.js';
import { AGENT_WRITE_TOOLS, allowedTools, checkArgs, filterResult } from './scope.js';
import { agentWrite, type AgentDeps } from './writes.js';

export interface ToolRuntime {
  vault: VaultManager;
  search: SearchService | null;
  learn: LearnLog | null;
  agent: AgentDeps;
  /** Names of the tools this server offers (its unscoped tool list). */
  offered: string[];
}

/**
 * Run a tool for a principal. `principal` is undefined only when no auth middleware ran (direct
 * handler calls in tests); that behaves as the full key.
 */
export async function callTool(
  name: string,
  args: Record<string, unknown>,
  principal: Principal | undefined,
  ctx: CallContext,
  rt: ToolRuntime
): Promise<unknown> {
  const key = principal?.key ?? null;
  const allowed = principal ? allowedTools(principal, rt.offered) : null;
  if (allowed && !allowed.has(name)) throw new Error(`Tool ${name} is not available to this key`);

  if (name === 'list-changes' || name === 'undo-change')
    return ledgerTool(name, args ?? {}, key?.name ?? null, rt);

  if (!key) return executeToolCall(name, args as ToolArguments, rt.vault, rt.search, ctx, rt.learn);

  args = args ?? {};
  checkArgs(key, args);
  if (AGENT_WRITE_TOOLS.has(name)) return agentWrite(name, args, key, rt.agent);
  if (name === 'list-tags') {
    // Tag counts would reveal notes outside the scope: count only the visible files.
    const result = (await executeToolCall(
      name,
      { ...args, includeFiles: true } as ToolArguments,
      rt.vault,
      rt.search,
      ctx,
      rt.learn
    )) as { tags: Array<{ files?: string[] }> };
    const filtered = filterResult(key, result) as { tags: Array<{ files?: string[] }> };
    if (args.includeFiles !== true) for (const tag of filtered.tags) delete tag.files;
    return filtered;
  }
  return filterResult(
    key,
    await executeToolCall(name, args as ToolArguments, rt.vault, rt.search, ctx, rt.learn)
  );
}

/** list-changes and undo-change. A scoped key sees and undoes only its own changes. */
async function ledgerTool(
  name: string,
  args: Record<string, unknown>,
  ownActor: string | null,
  rt: ToolRuntime
): Promise<unknown> {
  const ledger = rt.agent.ledger;
  if (!ledger) throw new Error(`${name} needs the change ledger (DATABASE_URL)`);

  if (name === 'list-changes') {
    const now = rt.agent.now?.() ?? new Date();
    let since = new Date(now.getTime() - 86400000);
    if (args.since !== undefined) {
      since = new Date(String(args.since));
      if (typeof args.since !== 'string' || Number.isNaN(since.getTime()))
        throw new Error('Invalid since: expected an ISO 8601 time');
    }
    const limit = args.limit === undefined ? 100 : args.limit;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 500)
      throw new Error('Invalid limit: expected an integer from 1 to 500');
    for (const field of ['actor', 'class'])
      if (args[field] !== undefined && typeof args[field] !== 'string')
        throw new Error(`Invalid ${field}: expected a string`);
    const changes = await ledger.listChanges({
      since,
      actor: ownActor ?? (args.actor as string | undefined),
      class: args.class as string | undefined,
      limit,
    });
    return { since: since.toISOString(), count: changes.length, changes };
  }

  const id = typeof args.changeId === 'string' ? Number(args.changeId) : args.changeId;
  if (typeof id !== 'number' || !Number.isInteger(id) || id < 1)
    throw new Error('Invalid changeId: expected a positive integer');
  const dry = args.dry === true;
  const log: string[] = [];
  const outcome = await undoChange(ledger, rt.agent.vaultPath, id, {
    dry,
    log: line => log.push(line),
    ...(ownActor !== null ? { onlyActor: ownActor } : {}),
    now: rt.agent.now?.(),
  });
  return {
    changeId: id,
    dry,
    undone: outcome.code === 0 && !dry,
    ...(outcome.code === 0 ? { action: outcome.action ?? 'restored' } : {}),
    ...(outcome.trashedTo ? { trashedTo: outcome.trashedTo } : {}),
    ...(outcome.message ? { message: outcome.message } : {}),
    log,
  };
}
