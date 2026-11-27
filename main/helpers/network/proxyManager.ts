import * as net from 'net';
import * as tls from 'tls';
import http from 'http';
import https from 'https';
import { once } from 'events';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { HttpProxyAgent } from 'http-proxy-agent';
import { store } from '../store';
import { logMessage } from '../storeManager';
import { resolveProxyEnv, type ProxySettings } from './proxyEnv';

export type { ProxySettings, ProxyEnv } from './proxyEnv';
export { resolveProxyEnv } from './proxyEnv';

// Original (direct) globalAgent, restored when switching back to none
const ORIGINAL_HTTP_AGENT = http.globalAgent;
const ORIGINAL_HTTPS_AGENT = https.globalAgent;

/** Whether host matches the NO_PROXY list (exact or subdomain match); if matched, bypass proxy and connect directly. */
function hostInNoProxy(host: string | undefined, noProxy: string): boolean {
  if (!host || !noProxy) return false;
  const list = noProxy
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const h = String(host).toLowerCase();
  return list.some((e) => h === e || h.endsWith('.' + e));
}

// Reuse exact library types to keep override signatures aligned with the superclass
type HttpsConnect = HttpsProxyAgent<string>['connect'];
type HttpsConnectReq = Parameters<HttpsConnect>[0];
type HttpsConnectOpts = Parameters<HttpsConnect>[1];
type HttpConnect = HttpProxyAgent<string>['connect'];
type HttpAddReq = Parameters<HttpProxyAgent<string>['addRequest']>[0];

interface ConnectTarget {
  host?: string;
  port?: number;
  servername?: string;
  secureEndpoint?: boolean;
}

/**
 * Proxy agent for https targets: subclasses HttpsProxyAgent and connects directly
 * only on NO_PROXY hits; otherwise reuses the library's CONNECT tunnel + TLS upgrade
 * logic (avoiding reimplementing error-prone tunneling).
 */
class NoProxyHttpsAgent extends HttpsProxyAgent<string> {
  private noProxy: string;
  constructor(proxy: string, noProxy: string) {
    super(proxy);
    this.noProxy = noProxy;
  }
  async connect(
    req: HttpsConnectReq,
    opts: HttpsConnectOpts,
  ): Promise<Awaited<ReturnType<HttpsConnect>>> {
    const t = opts as ConnectTarget;
    if (hostInNoProxy(t.host, this.noProxy)) {
      if (t.secureEndpoint) {
        const servername =
          t.servername || (net.isIP(t.host || '') ? undefined : t.host);
        return tls.connect({ host: t.host, port: t.port, servername });
      }
      return net.connect({ host: t.host, port: t.port });
    }
    return super.connect(req, opts);
  }
}

/**
 * Proxy agent for http targets: subclasses HttpProxyAgent. On NO_PROXY hits, falls
 * back to standard http.Agent behavior (does not rewrite req.path to an absolute URL;
 * connects directly).
 */
class NoProxyHttpAgent extends HttpProxyAgent<string> {
  private noProxy: string;
  constructor(proxy: string, noProxy: string) {
    super(proxy);
    this.noProxy = noProxy;
  }
  addRequest(
    req: HttpAddReq,
    opts: Parameters<HttpProxyAgent<string>['addRequest']>[1],
  ): void {
    const t = opts as ConnectTarget;
    if (hostInNoProxy(t.host, this.noProxy)) {
      (
        http.Agent.prototype as http.Agent & {
          addRequest: HttpProxyAgent<string>['addRequest'];
        }
      ).addRequest.call(this, req, opts);
      return;
    }
    super.addRequest(req, opts);
  }
  async connect(
    req: Parameters<HttpConnect>[0],
    opts: Parameters<HttpConnect>[1],
  ): Promise<Awaited<ReturnType<HttpConnect>>> {
    const t = opts as ConnectTarget;
    if (hostInNoProxy(t.host, this.noProxy)) {
      const socket = net.connect({ host: t.host, port: t.port });
      await once(socket, 'connect');
      return socket;
    }
    return super.connect(req, opts);
  }
}

let activeProxyUrl = '';

/** Currently active proxy URL (empty string = direct connection). Used for diagnostics/logging. */
export function getActiveProxyUrl(): string {
  return activeProxyUrl;
}

/**
 * Rebuild and install global agents according to current settings.
 * - custom with url: switch http/https.globalAgent to proxy agents with NO_PROXY bypass.
 * - none/empty: restore original direct agents.
 * Takes effect immediately (next request reads globalAgent).
 */
export function applyProxyFromSettings(): void {
  const settings = store.get('settings') as ProxySettings | undefined;
  const { httpProxy, noProxy } = resolveProxyEnv(settings || {});

  if (httpProxy) {
    http.globalAgent = new NoProxyHttpAgent(
      httpProxy,
      noProxy,
    ) as unknown as http.Agent;
    https.globalAgent = new NoProxyHttpsAgent(
      httpProxy,
      noProxy,
    ) as unknown as https.Agent;
  } else {
    http.globalAgent = ORIGINAL_HTTP_AGENT;
    https.globalAgent = ORIGINAL_HTTPS_AGENT;
  }

  activeProxyUrl = httpProxy;
  logMessage(
    `proxy applied: ${httpProxy ? `custom ${httpProxy}` : 'none (direct)'}`,
    'info',
  );
}

export interface ProxyTestResult {
  ok: boolean;
  ms: number;
  status?: number;
  error?: string;
}

/** Send a request to a lightweight endpoint via the current global agent and report connectivity. */
export function testProxyConnectivity(
  testUrl = 'https://www.gstatic.com/generate_204',
): Promise<ProxyTestResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const req = https.get(
      testUrl,
      { headers: { 'User-Agent': 'VideoDubbing-Electron' }, timeout: 8000 },
      (res) => {
        const ms = Date.now() - startedAt;
        res.resume(); // Release socket
        resolve({ ok: true, ms, status: res.statusCode });
      },
    );
    req.on('error', (err) => {
      resolve({
        ok: false,
        ms: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, ms: Date.now() - startedAt, error: 'timeout' });
    });
  });
}
