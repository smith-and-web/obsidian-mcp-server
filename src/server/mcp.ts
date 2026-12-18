/**
 * MCP Server setup and handlers
 */

import fs from 'fs';
import { randomUUID } from 'crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { getToolDefinitions } from '../tools/index.js';
import type { VaultManager } from '../vault/VaultManager.js';
import type { SearchService } from '../index/SearchService.js';
import type { CallContext, LearnLog } from '../learn/log.js';
import type { Request, Response } from 'express';
import { FULL, type Principal } from '../agent/keys.js';
import { scopeDefinitions } from '../agent/scope.js';
import { callTool, type ToolRuntime } from '../agent/tools.js';
import { readAgentConfig, type AgentDeps } from '../agent/writes.js';
import { principalOfResponse } from './middleware.js';

const serverVersion = JSON.parse(
  fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
).version as string;

interface MCPRequest {
  method: string;
  id?: number | string | null;
  params?: {
    name: string;
    arguments: Record<string, unknown>;
    clientInfo?: { name?: string; version?: string };
  };
}

/** Streamable HTTP session header: issued on initialize, echoed by the client afterwards. */
const SESSION_HEADER = 'mcp-session-id';
/** mcp-remote's throwaway connection test; it never makes a tool call. */
const PROBE_CLIENT = 'mcp-remote-fallback-test';
/** POST sessions are kept in memory up to this many; older ones fall back to the database. */
const MAX_POST_SESSIONS = 1000;

interface MCPServerHandlers {
  handleSSEConnection: (req: Request, res: Response) => Promise<void>;
  handleMessagePost: (req: Request, res: Response) => Promise<void>;
  handlePostRequest: (req: Request, res: Response) => Promise<Response | void>;
  handleSessionDelete: (req: Request, res: Response) => Promise<void>;
}

/**
 * Create and configure an MCP server instance
 */
export function createMCPServer(
  vaultManager: VaultManager,
  search: SearchService | null = null,
  instructions?: string,
  learn: LearnLog | null = null,
  options: { keepaliveSeconds?: number; agent?: AgentDeps } = {}
): MCPServerHandlers {
  const keepaliveMs = (options.keepaliveSeconds ?? 0) * 1000;
  const agent: AgentDeps = options.agent ?? {
    vault: vaultManager,
    vaultPath: '',
    ledger: null,
    config: readAgentConfig({}),
  };
  const toolDefinitions = getToolDefinitions({
    semantic: search !== null,
    learn: learn !== null,
    ledger: agent.ledger !== null,
  });
  const runtime: ToolRuntime = {
    vault: vaultManager,
    search,
    learn,
    agent,
    offered: toolDefinitions.map(t => t.name),
  };
  /** The tool list a principal sees (all tools when no auth middleware ran). */
  const toolsFor = (principal: Principal | undefined) =>
    scopeDefinitions(toolDefinitions, principal ?? FULL);
  /**
   * Who is calling, for the learn log. Added only when the auth middleware resolved a principal,
   * so calls made without it log exactly as before 1.19.
   */
  const who = (principal: Principal | undefined): Partial<CallContext> =>
    principal ? { actor: principal.name, learn: principal.key?.learn ?? true } : {};
  // SSE sessions keep the principal they connected with; /message posts must present the same.
  const sessionPrincipals = new Map<string, Principal | undefined>();
  // Track active SSE transports by sessionId so /message POSTs can be routed
  // back to the correct stream. Required by the standard MCP-over-SSE flow:
  // the SSE stream emits an `endpoint` event pointing at /message?sessionId=...,
  // and the client POSTs JSON-RPC messages there. We must hand those off to
  // transport.handlePostMessage() so responses are streamed back over SSE.
  const transports = new Map<string, SSEServerTransport>();
  const clientNames = new Map<string, string | null>();
  // POST /sse sessions: Mcp-Session-Id → client name, for the learn log's call context.
  const postSessions = new Map<string, string | null>();

  function rememberPostSession(sessionId: string, clientName: string | null): void {
    postSessions.delete(sessionId);
    postSessions.set(sessionId, clientName);
    if (postSessions.size > MAX_POST_SESSIONS) {
      postSessions.delete(postSessions.keys().next().value!);
    }
  }

  /**
   * Call context for a POST /sse request. Without an Mcp-Session-Id header it is the
   * stateless context used before 1.10.1; with one, the session and its client name.
   */
  async function postContext(req: Request): Promise<CallContext> {
    const sessionId = req.get(SESSION_HEADER);
    if (!sessionId) return { sessionId: null, clientName: 'post' };
    if (!postSessions.has(sessionId)) {
      // Not seen since this process started: look it up, so sessions survive a restart.
      // Unknown sessions (or a failed lookup) keep the stateless client name.
      let recorded: string | null | undefined;
      try {
        recorded = learn ? await learn.sessionClient(sessionId) : undefined;
      } catch (err) {
        console.error('learn-log: ' + (err as Error).message);
      }
      rememberPostSession(sessionId, recorded === undefined ? 'post' : recorded);
    }
    return { sessionId, clientName: postSessions.get(sessionId) ?? null };
  }

  /**
   * Handle SSE connection (GET /sse)
   */
  async function handleSSEConnection(req: Request, res: Response): Promise<void> {
    const transport = new SSEServerTransport('/message', res);
    const principal = principalOfResponse(res);
    transports.set(transport.sessionId, transport);
    sessionPrincipals.set(transport.sessionId, principal);
    let keepalive: NodeJS.Timeout | undefined;
    req.on('close', () => {
      clearInterval(keepalive);
      transports.delete(transport.sessionId);
      sessionPrincipals.delete(transport.sessionId);
      learn?.sessionClosed(transport.sessionId);
      clientNames.delete(transport.sessionId);
    });

    const server = new Server(
      {
        name: 'obsidian-mcp',
        version: serverVersion,
      },
      {
        capabilities: {
          tools: {},
        },
        ...(instructions ? { instructions } : {}),
      }
    );

    // Register tool list handler
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolsFor(principal) }));

    // Register tool execution handler
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const { name, arguments: args } = request.params;

      try {
        const result = await callTool(
          name,
          args as Record<string, unknown>,
          principal,
          {
            sessionId: extra.sessionId ?? null,
            clientName: clientNames.get(extra.sessionId ?? '') ?? null,
            ...who(principal),
          },
          runtime
        );
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Error: ${(error as Error).message}`,
            },
          ],
          isError: true,
        };
      }
    });

    server.oninitialized = () => {
      const v = server.getClientVersion();
      clientNames.set(transport.sessionId, v?.name ?? null);
      if (principal) learn?.sessionStarted(transport.sessionId, v, 'sse', who(principal));
      else learn?.sessionStarted(transport.sessionId, v);
    };
    await server.connect(transport);
    if (keepaliveMs > 0) {
      // An SSE comment: ignored by every client parser, but it keeps the stream from looking idle.
      keepalive = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n');
      }, keepaliveMs);
      keepalive.unref();
    }
    console.log(`MCP server connected via SSE (session: ${transport.sessionId})`);
  }

  /**
   * Handle POST /message — the standard MCP-over-SSE message channel.
   * Routes JSON-RPC requests to the SSEServerTransport for the matching
   * sessionId; responses are streamed back over the SSE connection.
   */
  async function handleMessagePost(req: Request, res: Response): Promise<void> {
    const sessionId = req.query.sessionId as string | undefined;
    if (!sessionId) {
      res.status(400).json({ error: 'Missing sessionId query parameter' });
      return;
    }
    const transport = transports.get(sessionId);
    if (!transport) {
      res.status(404).json({ error: `No active SSE session for ${sessionId}` });
      return;
    }
    // A session belongs to the key that opened it: another key cannot drive it.
    const opened = sessionPrincipals.get(sessionId);
    const presented = principalOfResponse(res);
    if (opened && presented && opened.name !== presented.name) {
      res.status(403).json({ error: 'This session belongs to a different key' });
      return;
    }
    // Pass parsed body since global express.json() already consumed the stream.
    await transport.handlePostMessage(req, res, req.body);
  }

  /**
   * Handle direct POST requests (POST /sse)
   */
  async function handlePostRequest(req: Request, res: Response): Promise<Response | void> {
    const { method, id, params } = req.body as MCPRequest;
    const principal = principalOfResponse(res);

    // A message without an id is a notification (or a client's response): Streamable HTTP
    // answers it with 202 and no body. A JSON-RPC body here reads as a second reply to the
    // last request, which rmcp clients (Goose) reject during initialize.
    if (id === undefined || id === null) {
      return res.status(202).end();
    }

    if (method === 'initialize') {
      const sessionId = randomUUID();
      const clientInfo = params?.clientInfo;
      if (clientInfo?.name !== PROBE_CLIENT) {
        rememberPostSession(sessionId, clientInfo?.name ?? null);
        if (principal) learn?.sessionStarted(sessionId, clientInfo, 'post', who(principal));
        else learn?.sessionStarted(sessionId, clientInfo, 'post');
      }
      res.setHeader(SESSION_HEADER, sessionId);
      return res.json({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: 'obsidian-mcp',
            version: serverVersion,
          },
          ...(instructions ? { instructions } : {}),
        },
      });
    }

    if (method === 'tools/list') {
      return res.json({
        jsonrpc: '2.0',
        id,
        result: {
          tools: toolsFor(principal),
        },
      });
    }

    if (method === 'tools/call') {
      const { name, arguments: args } = params!;

      try {
        const result = await callTool(
          name,
          args,
          principal,
          { ...(await postContext(req)), ...who(principal) },
          runtime
        );
        return res.json({
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify(result, null, 2),
              },
            ],
          },
        });
      } catch (error) {
        return res.json({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32000,
            message: (error as Error).message,
          },
        });
      }
    }

    if (method === 'resources/list') {
      return res.json({
        jsonrpc: '2.0',
        id,
        result: {
          resources: [],
        },
      });
    }

    if (method === 'resources/templates/list') {
      return res.json({
        jsonrpc: '2.0',
        id,
        result: {
          resourceTemplates: [],
        },
      });
    }

    if (method === 'prompts/list') {
      return res.json({
        jsonrpc: '2.0',
        id,
        result: {
          prompts: [],
        },
      });
    }

    if (method === 'ping') {
      return res.json({ jsonrpc: '2.0', id, result: {} });
    }

    // Anything else is a method this server does not implement. Clients on newer protocol
    // versions (Goose: 2026-07-28) open with server/discover and fall back to initialize
    // only on Method not found; an empty result reads as a broken discover reply.
    return res.json({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }

  /**
   * Handle DELETE /sse — the client ending a session it started with POST /sse initialize.
   */
  async function handleSessionDelete(req: Request, res: Response): Promise<void> {
    const sessionId = req.get(SESSION_HEADER);
    if (!sessionId) {
      res.status(400).json({ error: 'Missing Mcp-Session-Id header' });
      return;
    }
    postSessions.delete(sessionId);
    learn?.sessionClosed(sessionId);
    res.status(204).end();
  }

  return {
    handleSSEConnection,
    handleMessagePost,
    handlePostRequest,
    handleSessionDelete,
  };
}
