import { WebSocketServer, WebSocket } from 'ws';
import { BrowserDriver, ActionPayload, ActionResult } from './driver.interface.js';

/** Extra time a request may outlive the caller's own budget, in milliseconds. */
const GRACE_MS = 15000;

/** How long connect() waits for the extension to dial in, in milliseconds. */
const CONNECT_WAIT_MS = 10000;

export class ExtensionDriver implements BrowserDriver {
  private wss: WebSocketServer | null = null;
  private clientSocket: WebSocket | null = null;
  private pendingRequests = new Map<string, (result: ActionResult<any>) => void>();
  private requestTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private eventListeners = new Map<string, ((data: any) => void)[]>();
  private port: number;
  private connectSettled = false;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(port = 9876) {
    this.port = port;
  }

  async connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        const expectedToken = process.env.TIMEPASS_WS_TOKEN;
        this.wss = new WebSocketServer({
          port: this.port,
          host: '127.0.0.1',
          // Bridge authentication: a web page the user visits must never drive
          // the browser or read cookies (CSWSH). Node clients (CLI, dsh) send
          // no Origin; the MV3 extension sends chrome-extension:// — both are
          // allowed. An optional shared secret hardens the local-process case.
          verifyClient: ({ origin, req }: { origin?: string; req?: { url?: string } }) => {
            if (origin && /^https?:\/\//i.test(origin)) {
              console.warn(`[ExtensionDriver] Rejected WS connection from web origin: ${origin}`);
              return false;
            }
            if (expectedToken) {
              const url = new URL(req?.url || '/', 'http://localhost');
              if (url.searchParams.get('token') !== expectedToken) {
                console.warn('[ExtensionDriver] Rejected WS connection: missing or wrong TIMEPASS_WS_TOKEN.');
                return false;
              }
            }
            return true;
          },
        });

        this.wss.on('connection', (ws) => {
          console.error('[ExtensionDriver] Chrome extension connected over WebSocket.');
          this.clientSocket = ws;

          ws.on('message', (data) => {
            try {
              const msg = JSON.parse(data.toString());

              if (msg.type === 'ping') return; // Ignore heartbeats

              if (msg.type === 'extension_log') {
                const source = msg.source === 'background' ? 'Background' : 'Content';
                const prefix = `[Extension:${source}:${msg.level.toUpperCase()}]`;
                if (msg.level === 'error') {
                  console.error(`\x1b[31m${prefix} ${msg.text}\x1b[0m`);
                } else if (msg.level === 'warn') {
                  console.warn(`\x1b[33m${prefix} ${msg.text}\x1b[0m`);
                } else {
                  console.error(`\x1b[90m${prefix} ${msg.text}\x1b[0m`);
                }
                return;
              }

              if (msg.id && this.pendingRequests.has(msg.id)) {
                const resolver = this.pendingRequests.get(msg.id)!;
                this.pendingRequests.delete(msg.id);
                resolver({ success: msg.success !== false, data: msg.response, error: msg.error });
                return;
              }

              if (msg.type) {
                const listeners = this.eventListeners.get(msg.type) || [];
                for (const fn of listeners) fn(msg);
              }
            } catch (err) {
              console.error('[ExtensionDriver] Error handling WS message:', err);
            }
          });

          ws.on('close', () => {
            console.error('[ExtensionDriver] Chrome extension disconnected.');
            if (this.clientSocket === ws) {
              this.clientSocket = null;
            }
          });

          if (!this.connectSettled) {
            this.connectSettled = true;
            if (this.connectTimer) {
              clearTimeout(this.connectTimer);
              this.connectTimer = null;
            }
            resolve();
          }
        });

        this.wss.on('listening', () => {
          console.error(`[ExtensionDriver] WebSocket server listening on ws://127.0.0.1:${this.port}`);
          console.error('[ExtensionDriver] Waiting for Chrome extension connection...');

          // Fail loudly if the extension never dials in: resolving here made
          // callers believe they were connected and deferred the error to the
          // first action. The server keeps listening after the rejection so a
          // late extension still attaches (the MCP server relies on this);
          // CLI/dsh close the driver on failure, releasing the port.
          this.connectTimer = setTimeout(() => {
            if (!this.connectSettled) {
              this.connectSettled = true;
              reject(new Error(
                `Extension not connected within timeout: no Chrome extension dialed into ` +
                `ws://127.0.0.1:${this.port} within ${CONNECT_WAIT_MS}ms. ` +
                `Load the Timepass extension (chrome://extensions -> Load unpacked -> extension/) ` +
                `and keep a gemini.google.com tab open.`
              ));
            }
          }, CONNECT_WAIT_MS);
        });

        this.wss.on('error', (err) => {
          if (!this.connectSettled) {
            this.connectSettled = true;
            reject(err);
          }
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  async executeAction<T>(payload: ActionPayload): Promise<ActionResult<T>> {
    if (!this.clientSocket || this.clientSocket.readyState !== WebSocket.OPEN) {
      return { success: false, error: 'Extension not connected over WebSocket bridge.' };
    }

    const id = payload.id || `act_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    // The caller's own budget plus a grace window: a late reply is the tail of
    // a healthy turn, not a failure, so we never abandon before budget+grace.
    const budget = typeof payload.timeoutMs === 'number' && payload.timeoutMs > 0 ? payload.timeoutMs : 60000;
    const totalMs = budget + GRACE_MS;

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingRequests.has(id)) {
          this.pendingRequests.delete(id);
          this.requestTimers.delete(id);
          resolve({
            success: false,
            error: `Action execution timed out after ${totalMs}ms (budget ${budget}ms + ${GRACE_MS}ms grace) waiting for extension.`,
          });
        }
      }, totalMs);

      this.requestTimers.set(id, timer);
      this.pendingRequests.set(id, (result) => {
        // Settle the moment the reply lands — and take the timer with us so a
        // long-lived process doesn't accumulate timers forever.
        clearTimeout(timer);
        this.requestTimers.delete(id);
        resolve(result);
      });
      this.clientSocket!.send(JSON.stringify({ id, ...payload }));
    });
  }

  onEvent(event: string, callback: (data: any) => void): void {
    if (!this.eventListeners.has(event)) {
      this.eventListeners.set(event, []);
    }
    this.eventListeners.get(event)!.push(callback);
  }

  offEvent(event: string, callback: (data: any) => void): void {
    const listeners = this.eventListeners.get(event);
    if (!listeners) return;
    this.eventListeners.set(event, listeners.filter((fn) => fn !== callback));
  }

  async close(): Promise<void> {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    for (const timer of this.requestTimers.values()) {
      clearTimeout(timer);
    }
    this.requestTimers.clear();
    for (const [, resolve] of this.pendingRequests) {
      resolve({ success: false, error: 'Driver closed before the extension replied.' });
    }
    this.pendingRequests.clear();
    if (this.clientSocket) {
      this.clientSocket.close();
      this.clientSocket = null;
    }
    if (this.wss) {
      await new Promise<void>((resolve) => this.wss!.close(() => resolve()));
      this.wss = null;
    }
  }
}
