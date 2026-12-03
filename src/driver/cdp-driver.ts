import { BrowserDriver, ActionPayload, ActionResult } from './driver.interface.js';

/**
 * Placeholder for the headless CDP driver promised by ADR-0001.
 *
 * It deliberately FAILS LOUDLY instead of reporting fake success: a stub that
 * answers `{ success: true }` for every action would make callers believe a
 * headless run worked when nothing happened.
 */
export class CdpDriver implements BrowserDriver {
  private cdpUrl: string;

  constructor(cdpUrl = 'http://127.0.0.1:9222') {
    this.cdpUrl = cdpUrl;
  }

  async connect(): Promise<void> {
    throw new Error(
      `CdpDriver is not implemented (endpoint: ${this.cdpUrl}). ` +
      `Use driver: 'extension' with the Timepass Chrome extension loaded.`
    );
  }

  async executeAction<T>(_payload: ActionPayload): Promise<ActionResult<T>> {
    throw new Error(
      'CdpDriver is not implemented. Use driver: \'extension\' with the Timepass Chrome extension loaded.'
    );
  }

  onEvent(_event: string, _callback: (data: any) => void): void {
    // No CDP event stream until the driver is implemented.
  }

  offEvent(_event: string, _callback: (data: any) => void): void {
    // No CDP event stream until the driver is implemented.
  }

  async close(): Promise<void> {
    // Nothing to tear down.
  }
}
