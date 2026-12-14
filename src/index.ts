export { GeminiAdapter } from './adapter/gemini-adapter.js';
export { GeminiOptions, GeminiResponse, GeminiRichResponse, StreamChunk } from './adapter/types.js';
export { BrowserDriver, ActionPayload, ActionResult } from './driver/driver.interface.js';
export { ExtensionDriver } from './driver/extension-driver.js';
export { CdpDriver } from './driver/cdp-driver.js';
export { ComponentRegistry } from './components/registry.js';
export { ComponentHandler } from './components/component.interface.js';
export { BrowserClient, PageActionError } from './browser/client.js';
export type { PageActionName } from './browser/client.js';
export type {
  PageActInput,
  PageActResult,
  PageActionKind,
  PageAgentMode,
  PageAttachInput,
  PageAttachResult,
  PageCapabilitiesResult,
  PageConsoleEntry,
  PageConsoleInput,
  PageConsoleResult,
  PageError,
  PageErrorCode,
  PageEvalInput,
  PageEvalResult,
  PageFail,
  PageNavInput,
  PageNavKind,
  PageNavResult,
  PageNetEntry,
  PageNetInput,
  PageNetResult,
  PageOk,
  PageOpenInput,
  PageOpenResult,
  PageReadInput,
  PageReadResult,
  PageRef,
  PageReply,
  PageSnapshotResult,
  PageTabInfo,
  PageTabsInput,
  PageTabsResult,
  PageTier,
  ReadFormat,
  ActStrategy,
  EvalWorld,
  WaitUntil,
} from './browser/types.js';
