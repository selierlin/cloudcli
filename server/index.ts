#!/usr/bin/env node
// Load environment variables before other imports execute.
import './load-env.js';
import fs, { promises as fsPromises } from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';

import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';

import { AppError, findApplicationRoot, getModuleDirectory, IS_PLATFORM, redactSensitiveQuery, terminalTextStyles } from '@/shared/utils.js';
import { createEnvironmentDescriptor } from '@/shared/protocol.js';
import type { LLMProvider } from '@/shared/types.js';
import {
    closeEphemeralCleanup,
    closeSessionsWatcher,
    initializeEphemeralCleanup,
    initializeSessionsWatcher,
    mcpCatalogService,
    providerRuntimeService,
    reapOrphanedOpenCodeServers,
} from '@/modules/providers/index.js';
import { chatRunRegistry, createWebSocketServer } from '@/modules/websocket/index.js';

import { getConnectableHost } from '../shared/networkHosts.js';

import { createGitModule } from './modules/git/index.js';
import {
    authenticateToken,
    authenticateWebSocket,
    authRoutes,
    validateApiKey,
} from './modules/auth/index.js';
import { taskmasterRoutes } from './modules/taskmaster/index.js';
import { commandsRoutes } from './modules/commands/index.js';
import { settingsRoutes } from './modules/settings/index.js';
import { createSystemModule, keepAwakeService } from './modules/system/index.js';
import { createAgentModule } from './modules/agent/index.js';
import projectModuleRoutes from './modules/projects/projects.routes.js';
import notificationRoutes from './modules/notifications/notifications.routes.js';
import { userRoutes } from './modules/user/index.js';
import {
    getPluginPort,
    pluginsRoutes,
    startEnabledPluginServers,
    stopAllPlugins,
} from './modules/plugins/index.js';
import providerRoutes from './modules/providers/provider.routes.js';
import {
    initializeSessionTitleGeneration,
    sessionTitleRoutes,
} from './modules/session-titles/index.js';
// The shell service resolves the claude settings source per launch so terminal
// runs match the chat-side relay/auth configuration.
import {
    providerSettingsSourceService,
    recoverOrphanedCodexRuns,
    stopAllClaudeQueries,
    stopAllCodexAppServerPoolConnections,
    stopAllPiRpcConnections,
} from '@/modules/providers/index.js';
import { voiceRoutes } from './modules/voice/index.js';
import {
    closeScheduledMessageDispatcher,
    initializeScheduledMessageDispatcher,
    scheduledMessagesRoutes,
} from './modules/scheduled-messages/index.js';
import {
    closeScheduledTaskDispatcher,
    createScheduledTasksRouter,
    initializeScheduledTaskDispatcher,
} from './modules/scheduled-tasks/index.js';
import browserUseRoutes from './modules/browser-use/browser-use.routes.js';
import { assetsRoutes, closeAssetCleanup, initializeAssetCleanup } from './modules/assets/index.js';
import { publicSharesRoutes, sharesRoutes, sweepExpiredShares } from './modules/shares/index.js';
import { themesRoutes } from './modules/themes/index.js';
import { fileTreeRoutes } from './modules/file-tree/index.js';
import { worktreesRoutes } from './modules/worktrees/index.js';
import browserUseMcpRoutes from './modules/browser-use/browser-use-mcp.routes.js';
import { browserUseService } from './modules/browser-use/browser-use.service.js';
import { getAgentMcpModule, syncAgentMcpCatalogEntry } from './modules/agent-mcp/index.js';
import { authEventsDb, closeOrphanReclaim, initializeDatabase, initializeOrphanReclaim, sessionsDb } from './modules/database/index.js';
import { applyProxyToProcessEnv, networkRoutes } from './modules/network/index.js';
import { configureWebPush } from './modules/notifications/index.js';

const __dirname = getModuleDirectory(import.meta.url);
// The server source runs from /server, while the compiled output runs from /dist-server/server.
// Resolving the app root once keeps every repo-level lookup below aligned across both layouts.
const APP_ROOT = findApplicationRoot(__dirname);
const installMode = fs.existsSync(path.join(APP_ROOT, '.git')) ? 'git' : 'npm';
// Version of the code that is actually running, captured once at process
// startup. This intentionally does NOT re-read package.json per request: after
// an update replaces the files on disk, package.json reflects the NEW version
// while this long-lived process still runs the OLD code. The frontend bundle is
// rebuilt on update, so a mismatch between this value and the frontend's
// build-time version means the server was updated but not restarted.
const RUNNING_VERSION = (() => {
    try {
        return JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')).version || null;
    } catch {
        return null;
    }
})();
const systemRoutes = createSystemModule({
    appRoot: APP_ROOT,
    installMode,
    isPlatform: IS_PLATFORM,
});
console.log('SERVER_PORT from env:', process.env.SERVER_PORT);

const app = express();
// 反代（home211 nginx）透传 X-Forwarded-For；信任 192.168.0.0/16 私有网段的 XFF，其余来源忽略该头防伪造。
// The reverse proxy (nginx or frp) runs on loopback or the LAN, so only those
// hops may supply X-Forwarded-For. Trusting them makes `req.ip` the real client
// for login rate limiting and request logs; a direct public client cannot spoof
// the header because its own address is not trusted.
const TRUSTED_PROXY_ADDRESS = (ip: string): boolean =>
    ip === '::1'
    || ip.startsWith('127.')
    || ip.startsWith('::ffff:127.')
    || ip.startsWith('10.')
    || ip.startsWith('::ffff:10.')
    || ip.startsWith('192.168.')
    || ip.startsWith('::ffff:192.168.');
app.set('trust proxy', TRUSTED_PROXY_ADDRESS);
const server = http.createServer(app);
const queryClaude = providerRuntimeService.getRunner('claude');
const queryCursor = providerRuntimeService.getRunner('cursor');
const queryCodex = providerRuntimeService.getRunner('codex');
const queryOpenCode = providerRuntimeService.getRunner('opencode');
const queryDsh = providerRuntimeService.getRunner('dsh');
const queryWorkbuddy = providerRuntimeService.getRunner('workbuddy');
const queryPi = providerRuntimeService.getRunner('pi');
const queryZcode = providerRuntimeService.getRunner('zcode');
const queryOmp = providerRuntimeService.getRunner('omp');
const queryOpenclaw = providerRuntimeService.getRunner('openclaw');
const queryTraecli = providerRuntimeService.getRunner('traecli');
const queryAntigravity = providerRuntimeService.getRunner('antigravity');
const gitRoutes = createGitModule({
    queryClaude,
    queryCursor,
});
const agentRoutes = createAgentModule({
    queryClaude,
    queryCursor,
    queryCodex,
    queryOpenCode,
    queryDsh,
    queryWorkbuddy,
    queryPi,
    queryZcode,
    queryOmp,
    queryOpenclaw,
    queryTraecli,
    queryAntigravity,
});
const agentMcpModule = getAgentMcpModule();

// Single WebSocket server that handles chat, shell, and plugin proxy paths.
// A completed run stays subscribable while its session's background work
// (agents, workflows, backgrounded commands) is still reporting through it.
chatRunRegistry.setRetentionGuard((sessionId) => providerRuntimeService.hasBackgroundWork(sessionId));

const wss = createWebSocketServer(server, {
    verifyClient: {
        isPlatform: IS_PLATFORM,
        authenticateWebSocket,
    },
    chat: {
        runtime: providerRuntimeService,
    },
    shell: {
        resolveProviderSessionId: (sessionId, provider) => {
            const dbSession = sessionsDb.getSessionById(sessionId);
            if (dbSession) {
                return dbSession.provider_session_id ?? null;
            }

            return null;
        },
        resolveSessionModel: (sessionId) => {
            return sessionsDb.getSessionById(sessionId)?.model ?? null;
        },
        resolveActiveSettingsFile: (provider) => {
            return providerSettingsSourceService.resolveActiveSettingsFile(provider as LLMProvider);
        },
    },
    getPluginPort,
});

// Make WebSocket server available to routes
app.locals.wss = wss;

// 请求日志：仅记录 /api/* 业务请求（HTTP 层 method/path/status/耗时，不含 body；
// WebSocket 是 upgrade 长连接，不走 res.on('finish')，不在此列）。
app.use((req: Request, res: Response, next: NextFunction) => {
    if (!req.originalUrl.startsWith('/api')) {
        next();
        return;
    }
    const start = process.hrtime.bigint();
    const clientIp = req.ip ?? req.socket.remoteAddress ?? '-';
    res.on('finish', () => {
        const ms = Number(process.hrtime.bigint() - start) / 1e6;
        const now = new Date();
        const pad = (n: number) => String(n).padStart(2, '0');
        const time = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
            + ` ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${String(now.getMilliseconds()).padStart(3, '0')}`;
        console.log(`[REQ] ${time}\t${clientIp}\t${req.method} ${redactSensitiveQuery(req.originalUrl)} ${res.statusCode} ${ms.toFixed(1)}ms`);
    });
    next();
});
// Empty CORS_ORIGINS means same-origin only: the web UI and the Capacitor shell
// both load the server origin directly, so they never need CORS. Set it only
// when a separate origin (another port, another proxy host) has to call the API.
// Exception: the mobile server picker (origin capacitor://localhost) probes
// each saved server's /health cross-origin, so /health adds that origin below.
const corsOrigins = (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

const healthCorsOrigins = new Set(['capacitor://localhost', ...corsOrigins]);

app.use(cors({
    exposedHeaders: ['X-Refreshed-Token', 'X-Auth-Error'],
    origin: corsOrigins.length > 0
        ? (origin, callback) => callback(null, !origin || corsOrigins.includes(origin))
        : false,
}));

function createBodyParsers(limit: string) {
    return [
        express.json({
            limit,
            type: (req) => {
                // Skip multipart/form-data requests (for file uploads like images)
                const contentType = req.headers['content-type'] || '';
                if (contentType.includes('multipart/form-data')) {
                    return false;
                }
                return contentType.includes('json');
            }
        }),
        express.urlencoded({ limit, extended: true }),
    ];
}

// Bodies are parsed only after a route's auth check, so an unauthenticated
// client cannot make the server buffer and parse a 50 MB payload. Routes that
// check credentials themselves get a small cap instead.
const parseAuthenticatedBody = createBodyParsers('50mb');
const parsePublicBody = createBodyParsers('1mb');

// Public health check endpoint (no authentication required).
// Cross-origin reads are allowed for the mobile picker's reachability/latency
// probe (and any configured CORS_ORIGINS); the endpoint carries no credentials.
app.get('/health', cors({
    origin: (origin, callback) => callback(null, !origin || healthCorsOrigins.has(origin)),
}), (req, res) => {
    res.json({
        status: 'ok',
        timestamp: new Date().toISOString(),
        installMode,
        version: RUNNING_VERSION
    });
});

// Agent MCP bridge API (managed local token protected; must mount before the
// global API-key middleware so it works with or without API_KEY configured).
app.use('/api/agent-mcp', parsePublicBody, agentMcpModule.router);

// Optional API key validation (if configured)
app.use('/api', validateApiKey);

// Wire protocol and capability descriptor for clients that negotiate before
// opening a long-lived socket or gate UI on what this server implements.
app.get('/api/environment', authenticateToken, (_request, response) => {
    response.json(createEnvironmentDescriptor(RUNNING_VERSION));
});

// Authentication routes (public)
app.use('/api/auth', parsePublicBody, authRoutes);

// Published transcript links. Public by design: the random token in the URL is
// the only credential a recipient has, and it is checked per request.
app.use('/s', publicSharesRoutes);

// Publishing and revoking those links (protected)
app.use('/api/shares', authenticateToken, parseAuthenticatedBody, sharesRoutes);

// File Tree API Routes (protected)
app.use('/api/file-tree', authenticateToken, parseAuthenticatedBody, fileTreeRoutes);

// Projects API Routes (protected)
app.use('/api/projects', authenticateToken, parseAuthenticatedBody, projectModuleRoutes);

// Chat attachment upload/serving (global ~/.cloudcli/assets store, protected)
app.use('/api/assets', authenticateToken, parseAuthenticatedBody, assetsRoutes);

// User theme files (global ~/.cloudcli/themes store, protected)
app.use('/api/themes', authenticateToken, themesRoutes);

// Git API Routes (protected)
app.use('/api/git', authenticateToken, parseAuthenticatedBody, gitRoutes);

// Git worktree management (protected)
app.use('/api/worktrees', authenticateToken, parseAuthenticatedBody, worktreesRoutes);

// TaskMaster API Routes (protected)
app.use('/api/taskmaster', authenticateToken, parseAuthenticatedBody, taskmasterRoutes);

// Commands API Routes (protected)
app.use('/api/commands', authenticateToken, parseAuthenticatedBody, commandsRoutes);

// Settings API Routes (protected)
app.use('/api/settings', authenticateToken, parseAuthenticatedBody, settingsRoutes);

app.use('/api/system', authenticateToken, parseAuthenticatedBody, systemRoutes);

app.use('/api/notifications', authenticateToken, parseAuthenticatedBody, notificationRoutes);

// User API Routes (protected)
app.use('/api/user', authenticateToken, parseAuthenticatedBody, userRoutes);

// Plugins API Routes (protected)
app.use('/api/plugins', authenticateToken, parseAuthenticatedBody, pluginsRoutes);

// Browser MCP bridge API (local token protected)
app.use('/api/browser-use-mcp', parsePublicBody, browserUseMcpRoutes);

// Browser API Routes (protected)
app.use('/api/browser-use', authenticateToken, parseAuthenticatedBody, browserUseRoutes);

// Unified provider MCP routes (protected)
app.use('/api/providers', authenticateToken, parseAuthenticatedBody, providerRoutes);
// Manual "regenerate session title" action (protected).
app.use('/api/session-titles', authenticateToken, parseAuthenticatedBody, sessionTitleRoutes);
app.use('/api/scheduled-messages', authenticateToken, parseAuthenticatedBody, scheduledMessagesRoutes);
// Scheduled tasks start a provider turn on demand, so the router receives the
// same runtime gateway the chat websocket uses.
app.use('/api/scheduled-tasks', authenticateToken, parseAuthenticatedBody, createScheduledTasksRouter(providerRuntimeService));

// Global network proxy (protected)
app.use('/api/network', authenticateToken, parseAuthenticatedBody, networkRoutes);

// Agent API Routes (uses API key authentication)
app.use('/api/agent', parsePublicBody, agentRoutes);

app.use('/api/voice', authenticateToken, parseAuthenticatedBody, voiceRoutes);

// Serve public files (like api-docs.html)
app.use(express.static(path.join(APP_ROOT, 'public')));

// Static files served after API routes
// Add cache control: HTML files should not be cached, but assets can be cached
app.use(express.static(path.join(APP_ROOT, 'dist'), {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
            // Prevent HTML caching to avoid service worker issues after builds
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        } else if (filePath.match(/\.(js|css|woff2?|ttf|eot|svg|png|jpg|jpeg|gif|ico)$/)) {
            // Cache static assets for 1 year (they have hashed names)
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
    }
}));

// API Routes (protected)
// /api/config endpoint removed - no longer needed
// Frontend now uses window.location for WebSocket URLs

// Chat uploads live under /api/assets (server/modules/assets), which stores
// images and general files in the global ~/.cloudcli/assets folder.

// Serve React app for all other routes (excluding static files)
app.get('*', (req, res) => {
    // Skip requests for static assets (files with extensions)
    if (path.extname(req.path)) {
        return res.status(404).send('Not found');
    }

    // Only serve index.html for HTML routes, not for static assets
    // Static assets should already be handled by express.static middleware above
    const indexPath = path.join(APP_ROOT, 'dist', 'index.html');

    // Check if dist/index.html exists (production build available)
    if (fs.existsSync(indexPath)) {
        // Set no-cache headers for HTML to prevent service worker issues
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.sendFile(indexPath);
    } else {
        // In development, redirect to Vite dev server only if dist doesn't exist
        const redirectHost = getConnectableHost(req.hostname);
        res.redirect(`${req.protocol}://${redirectHost}:${VITE_PORT}`);
    }
});

// global error middleware must be last
app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      success: false,
      error: {
        code: err.code,
        message: err.message,
        details: err.details,
      },
    });
  }

  // body-parser rejects oversized or malformed bodies with a client-safe http-error.
  if (
    typeof err === 'object' && err !== null
    && 'expose' in err && err.expose === true
    && 'status' in err && typeof err.status === 'number' && err.status >= 400 && err.status < 500
    && 'type' in err && typeof err.type === 'string'
  ) {
    return res.status(err.status).json({
      success: false,
      error: {
        code: err.type === 'entity.too.large' ? 'PAYLOAD_TOO_LARGE' : 'INVALID_REQUEST_BODY',
        message: err.type === 'entity.too.large' ? 'Request body is too large' : 'Request body could not be parsed',
      },
    });
  }

  console.error(err);

  return res.status(500).json({
    success: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
    },
  });
});

const SERVER_PORT = Number.parseInt(process.env.SERVER_PORT || '3001', 10);
// Loopback by default: the public entry point is a reverse proxy, so an
// unset HOST must not put the server on the network. Containers and LAN
// exposure opt in explicitly (docker/shared/start-cloudcli.sh sets 0.0.0.0).
const HOST = process.env.HOST || '127.0.0.1';
const DISPLAY_HOST = getConnectableHost(HOST);
const VITE_PORT = process.env.VITE_PORT || 5173;
const LOCAL_SERVER_MARKER_PATH = path.join(os.homedir(), '.cloudcli', 'local-server.json');

function getErrorCode(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null || !('code' in error)) {
        return undefined;
    }
    return String(error.code);
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

async function writeLocalServerMarker() {
    const marker = {
        pid: process.pid,
        host: HOST,
        port: Number.parseInt(String(SERVER_PORT), 10),
        url: `http://${DISPLAY_HOST}:${SERVER_PORT}`,
        installMode,
        appRoot: APP_ROOT,
        updatedAt: new Date().toISOString(),
    };

    await fsPromises.mkdir(path.dirname(LOCAL_SERVER_MARKER_PATH), { recursive: true });
    await fsPromises.writeFile(LOCAL_SERVER_MARKER_PATH, JSON.stringify(marker, null, 2), 'utf8');
}

async function removeLocalServerMarker() {
    try {
        const raw = await fsPromises.readFile(LOCAL_SERVER_MARKER_PATH, 'utf8');
        const marker = JSON.parse(raw);
        if (marker.pid && marker.pid !== process.pid) return;
    } catch (error) {
        if (getErrorCode(error) === 'ENOENT') return;
    }

    try {
        await fsPromises.unlink(LOCAL_SERVER_MARKER_PATH);
    } catch (error) {
        if (getErrorCode(error) !== 'ENOENT') {
            console.warn('[WARN] Could not remove local server marker:', getErrorMessage(error));
        }
    }
}

// Initialize database and start server
async function startServer() {
    try {
        // Initialize authentication database
        await initializeDatabase();

        // Best-effort auth audit retention: drop rows older than 90 days. Runs
        // once per boot (there is no background timer); a failure only skips
        // this boot's cleanup.
        try {
            authEventsDb.pruneOlderThan(90);
        } catch (error) {
            console.warn('[WARN] Could not prune auth_events:', getErrorMessage(error));
        }

        // Best-effort share retention: expired snapshots are also swept on
        // every listing and on every open, but a link nobody touches would keep
        // its HTML on disk past its stated expiry. Runs once per boot.
        try {
            await sweepExpiredShares();
        } catch (error) {
            console.warn('[WARN] Could not sweep expired shares:', getErrorMessage(error));
        }

        // Seed the app-side MCP catalog from the harnesses' existing user-scope
        // servers. The service guards this with an app_config flag, so it runs
        // once ever; a failure only skips this boot's seed.
        try {
            const seeded = await mcpCatalogService.seedCatalogOnce();
            if (seeded.conflicts.length > 0) {
                console.warn(
                    '[WARN] MCP catalog seed found conflicting definitions for:',
                    seeded.conflicts.join(', '),
                );
            }
        } catch (error) {
            console.warn('[WARN] Could not seed the MCP catalog:', getErrorMessage(error));
        }

        // Migrate the old per-harness direct-write Browser layout into the MCP
        // catalog. Requires the catalog seed above; guarded by an app_config flag
        // so it runs once ever; a failure only skips this boot's migration and is
        // retried by the first getStatus (which keeps ensureReconciled as the
        // safety net rather than the trigger).
        try {
            await browserUseService.reconcileMcp();
        } catch (error) {
            console.warn('[WARN] Could not reconcile the Browser MCP layout:', getErrorMessage(error));
        }

        // Upsert the CloudCLI Agent MCP definition and repair any enabled
        // harness projection. The entry starts disabled for every harness and
        // is turned on by the user in the MCP matrix.
        try {
            await syncAgentMcpCatalogEntry();
        } catch (error) {
            console.warn('[WARN] Could not sync the Agent MCP catalog entry:', getErrorMessage(error));
        }

        // Apply the stored global proxy to process.env before any session can
        // spawn, so every harness inherits the same decision.
        applyProxyToProcessEnv();

        // Reads the saved "keep this computer awake while agents work" choice
        // before any run can start.
        keepAwakeService.initialize();

        // Configure Web Push (VAPID keys)
        configureWebPush();

        // Automatic session titles: a provider-independent run-settled listener
        // plus a delayed backfill for sessions the app did not run itself.
        initializeSessionTitleGeneration();

        // Check if running in production mode (dist folder exists)
        const distIndexPath = path.join(APP_ROOT, 'dist', 'index.html');
        const isProduction = fs.existsSync(distIndexPath);

        // Log Claude implementation mode
        console.log(`${terminalTextStyles.info('[INFO]')} Using Claude Agents SDK for Claude integration`);
        console.log('');

        if (isProduction) {
            console.log(`${terminalTextStyles.info('[INFO]')} To run in production mode, go to http://${DISPLAY_HOST}:${SERVER_PORT}`);
        }

        console.log(`${terminalTextStyles.info('[INFO]')} To run in development mode with hot-module replacement, go to http://${DISPLAY_HOST}:${VITE_PORT}`);
   
        if (IS_PLATFORM) {
            console.warn(
                '[SECURITY] VITE_IS_PLATFORM=true: HTTP and WebSocket authentication are bypassed, '
                + 'so every request is treated as the first database user. Never expose this mode publicly.'
            );
        }

        server.listen(SERVER_PORT, HOST, async () => {
            const appInstallPath = APP_ROOT;
            await writeLocalServerMarker().catch((error) => {
                console.warn('[WARN] Could not write local server marker:', error.message);
            });

            console.log('');
            console.log(terminalTextStyles.dim('═'.repeat(63)));
            console.log(`  ${terminalTextStyles.bright('CloudCLI Server - Ready')}`);
            console.log(terminalTextStyles.dim('═'.repeat(63)));
            console.log('');
            console.log(`${terminalTextStyles.info('[INFO]')} Server URL:  ${terminalTextStyles.bright('http://' + DISPLAY_HOST + ':' + SERVER_PORT)}`);
            console.log(`${terminalTextStyles.info('[INFO]')} Installed at: ${terminalTextStyles.dim(appInstallPath)}`);
            console.log(`${terminalTextStyles.tip('[TIP]')}  Run "cloudcli status" for full configuration details`);
            console.log('');

            // OpenCode turn servers a killed CloudCLI process left behind keep
            // running until stopped; this is the first chance to do so.
            void reapOrphanedOpenCodeServers()
                .then((count) => {
                    if (count > 0) {
                        console.log(`${terminalTextStyles.info('[INFO]')} Stopped ${count} OpenCode server(s) left running by an earlier CloudCLI process`);
                    }
                })
                .catch((error) => {
                    console.warn('[WARN] Could not check for leftover OpenCode servers:', getErrorMessage(error));
                });
            // Codex app-server children outlive a killed CloudCLI the same way;
            // reap them and keep their interrupted turns addressable for resume.
            try {
                const recovered = recoverOrphanedCodexRuns();
                if (recovered.reaped > 0) {
                    console.log(`${terminalTextStyles.info('[INFO]')} Stopped ${recovered.reaped} Codex app-server(s) left running by an earlier CloudCLI process`);
                }
            } catch (error) {
                console.warn('[WARN] Could not recover leftover Codex app-server runs:', getErrorMessage(error));
            }

            // Start watching the projects folder for changes
            await initializeSessionsWatcher();
            // Reclaim btw copies whose drawer never closed (refresh, crash),
            // then keep sweeping long-idle ones.
            await initializeEphemeralCleanup();
            // Reclaim uploads nobody will send (removed before send, abandoned
            // drafts), then keep sweeping old ones.
            await initializeAssetCleanup();
            // Reclaim rows whose session or project is gone (read watermarks,
            // composer drafts) and project rows whose directory was deleted.
            // Runs after the watcher's first synchronization pass, so a project
            // whose sessions are still being indexed is not read as empty.
            await initializeOrphanReclaim();
            // Sends anything that came due while the server was not running,
            // then keeps polling.
            initializeScheduledMessageDispatcher(providerRuntimeService);
            // Runs the user's scheduled tasks, which build on the same
            // detached-turn path but start a fresh conversation per run.
            initializeScheduledTaskDispatcher(providerRuntimeService);

            // Start server-side plugin processes for enabled plugins
            startEnabledPluginServers().catch(err => {
                console.error('[Plugins] Error during startup:', err.message);
            });
        });

        await closeSessionsWatcher();
        closeEphemeralCleanup();
        closeAssetCleanup();
        closeOrphanReclaim();
        closeScheduledMessageDispatcher();
        closeScheduledTaskDispatcher();
        // Clean up plugin processes on shutdown
        const shutdownRuntimeServices = async () => {
            keepAwakeService.shutdown();
            try {
                await browserUseService.stopAllSessions();
            } catch (err) {
                console.error('[Browser] Error stopping sessions during shutdown:', getErrorMessage(err));
            }
            try {
                await stopAllPlugins();
            } catch (err) {
                console.error('[Plugins] Error stopping plugins during shutdown:', getErrorMessage(err));
            }
            try {
                await stopAllCodexAppServerPoolConnections();
            } catch (err) {
                console.error('[Codex] Error stopping pooled app-server connections during shutdown:', getErrorMessage(err));
            }
            try {
                await stopAllClaudeQueries();
            } catch (err) {
                console.error('[Claude] Error stopping pooled query connections during shutdown:', getErrorMessage(err));
            }
            try {
                await stopAllPiRpcConnections();
            } catch (err) {
                console.error('[Pi] Error stopping pooled rpc connections during shutdown:', getErrorMessage(err));
            }
            try {
                await removeLocalServerMarker();
            } catch (err) {
                console.error('[Local Server] Error removing server marker during shutdown:', getErrorMessage(err));
            }
            process.exit(0);
        };
        process.on('SIGTERM', () => void shutdownRuntimeServices());
        process.on('SIGINT', () => void shutdownRuntimeServices());
    } catch (error) {
        console.error('[ERROR] Failed to start server:', error);
        process.exit(1);
    }
}

startServer();
