import { defineTool } from '@deepseek-ai/dsh-tools'
import { createBridge } from './bridge.js'
import { Config, normalizeConfig } from './config.js'
import { readJsonFile, writeArtifact } from './lib/artifacts.js'
import { artifactPath, resolveOutputPath, slugify } from './lib/paths.js'
import { boundText, formatBytes, summarize } from './lib/text.js'
import { countNodes, countVisibleNodes, pruneTree } from './lib/tree.js'
import { sessionGuidance, sessionKind, conversationIdFromUrl, sessionOk } from './lib/session.js'

/**
 * The timepass Gemini bridge as model-facing harness tools.
 *
 * One plugin fiber owns one `gemini_*` tool family plus the `/gemini` command,
 * and exactly one WebSocket bridge between them: the browser is a single
 * shared resource, so every tool goes through {@link createBridge} rather than
 * opening its own connection.
 * @module dsh-timepass-gemini/tools
 */

export { Config }

export const name = 'timepass-gemini'
export const inject = ['tools', 'commands']

/** Domain used when a cookie tool is called without one. */
const DEFAULT_COOKIE_DOMAIN = 'gemini.google.com'

/** Page used when the bridge opens a tab of its own. */
const DEFAULT_GEMINI_URL = 'https://gemini.google.com/app'

// Re-export the pure session helpers so callers that already import this module
// can reach them; the definitions and their tests live in lib/session.js.
export { sessionGuidance, sessionKind, conversationIdFromUrl, sessionOk }

/**
 * Drop keys whose value is `undefined`, so an optional canonical field is
 * absent rather than present-and-empty.
 *
 * @param {Record<string, unknown>} value - The object to compact.
 * @returns {Record<string, unknown>} A copy without the undefined entries.
 */
function compact(value) {
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) out[key] = item
  }
  return out
}

/**
 * Reject a blank string the schema is happy with but the browser is not.
 *
 * @param {unknown} value - The model-supplied string.
 * @param {string} field - The field name, for the error message.
 * @returns {string} The trimmed value.
 */
function requireText(value, field) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text.length === 0) throw new Error(field + ' must not be empty')
  return text
}

/**
 * Reject a model-supplied list that holds no usable path.
 *
 * @param {unknown} value - The model-supplied array.
 * @param {string} field - The field name, for the error message.
 * @returns {string[]} The list, with every entry trimmed.
 */
function requireList(value, field) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(field + ' must list at least one file path')
  }
  return value.map((entry, index) => requireText(entry, field + '[' + index + ']'))
}

/**
 * The canonical `gemini_status` value, shared by the tool and the command so
 * both report the same facts in the same shape.
 *
 * @param {Record<string, any>} snapshot - The bridge snapshot.
 * @param {boolean} probed - Whether a real round trip refreshed the snapshot.
 * @returns {Record<string, unknown>} The canonical status value.
 */
function statusValue(snapshot, probed) {
  return compact({
    state: snapshot.state,
    extension: snapshot.extensionConnected === true
      ? 'connected'
      : snapshot.extensionConnected === false ? 'disconnected' : 'unknown',
    port: snapshot.port,
    model: snapshot.model,
    probed,
    connectedAt: snapshot.connectedAt ?? undefined,
    adapterFrom: snapshot.adapterFrom ?? undefined,
    lastError: snapshot.lastError ?? undefined,
    screenshotDir: snapshot.screenshotDir,
    transcriptDir: snapshot.transcriptDir,
    cookieToolsEnabled: snapshot.cookieToolsEnabled,
  })
}

/**
 * Render a status value as the lines a human or a model can act on.
 *
 * @param {Record<string, any>} value - The canonical status value.
 * @returns {string[]} One line per fact.
 */
function statusLines(value) {
  const lines = [
    'bridge: ' + value.state + ' on ws://127.0.0.1:' + value.port,
    'chrome extension: ' + value.extension + (value.connectedAt ? ' (since ' + value.connectedAt + ')' : ''),
    'default model: ' + value.model,
    'artifacts: screenshots to ' + value.screenshotDir + ', transcripts to ' + value.transcriptDir,
  ]
  if (value.lastError) {
    lines.push('last error: ' + value.lastError)
  } else if (value.state === 'ready' && value.extension !== 'connected') {
    lines.push('The bridge is listening on port ' + value.port + ' but no extension has connected. Load '
      + 'timepass/extension in chrome://extensions, open a gemini.google.com tab, then re-check with probe=true.')
  } else if (value.state === 'idle') {
    lines.push('The bridge has not been used yet; it starts on the first gemini_* call that needs the browser.')
  }
  if (value.cookieToolsEnabled) lines.push('cookie tools: enabled')
  return lines
}

/**
 * Build every tool this plugin registers, in the order the model should try them.
 *
 * @param {ReturnType<typeof createBridge>} bridge - The shared bridge.
 * @param {Record<string, any>} config - Normalized plugin configuration.
 * @returns {object[]} Tool definitions ready for `defineTool`.
 */
function createTools(bridge, config) {
  const tools = []

  // ---------------------------------------------------------------- status --

  tools.push({
    name: 'gemini_status',
    description:
      'Check the timepass Gemini browser bridge: whether the local WebSocket server and the Chrome extension '
      + 'are connected, and where screenshots and transcripts are written. Call this with probe=true when a '
      + 'gemini_* tool reported the extension as missing, or before the first ask in a session.',
    parameters: {
      probe: {
        type: 'boolean',
        description: 'Send a real round trip to the extension to refresh the answer (default false reports only what this host already knows).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          state: {
            type: 'string',
            required: true,
            enum: ['idle', 'connecting', 'ready', 'error', 'disposed'],
            description: 'Bridge lifecycle state: idle (never used), connecting, ready, error, disposed.',
          },
          extension: {
            type: 'string',
            required: true,
            enum: ['connected', 'disconnected', 'unknown'],
            description: 'Whether the Chrome extension is on the bridge right now.',
          },
          port: { type: 'integer', required: true, description: 'Local WebSocket port the bridge listens on.' },
          model: { type: 'string', required: true, description: 'Default Gemini model id used by gemini_ask.' },
          probed: { type: 'boolean', required: true, description: 'Whether this answer came from a real round trip.' },
          connectedAt: { type: 'string', description: 'ISO instant the extension connected.' },
          adapterFrom: { type: 'string', description: 'Module the timepass adapter was imported from.' },
          lastError: { type: 'string', description: 'Most recent bridge failure, already rewritten to be actionable.' },
          screenshotDir: { type: 'string', required: true, description: 'Directory gemini_screenshot writes PNGs to.' },
          transcriptDir: { type: 'string', required: true, description: 'Directory long answers and outlines are written to.' },
          cookieToolsEnabled: { type: 'boolean', required: true, description: 'Whether the cookie tools are registered.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: statusLines(value).join('\n') }],
    },
    async execute(args) {
      const probed = args.probe === true
      const snapshot = probed ? await bridge.probe() : bridge.status()
      return statusValue(snapshot, probed)
    },
    presentCall: args => ({
      card: 'generic',
      title: args.probe === true ? 'Probe timepass bridge' : 'Check timepass bridge',
      kind: 'other',
    }),
  })

  // ------------------------------------------------------------ session --

  /**
   * Inspect, and if asked, open, the Gemini session the agent will work in.
   *
   * The agent routinely skips this check and then asks into the wrong tab:
   * a sign-in page returns no answer, a different conversation returns a reply
   * that looks right but answers the wrong thread. This tool exists so that
   * check is one call, and so its verdict is recorded on every ask result.
   *
   * It does NOT ask Gemini anything — it only reports which conversation is
   * open and, when `ensure` is set, opens one if none is.
   */
  tools.push({
    name: 'gemini_session',
    description:
      'Inspect the Gemini session: which tab is open, whether it is a real conversation or a sign-in/consent '
      + 'page, and which conversation it is. Use this before any ask when the user named a conversation, or when '
      + 'you are unsure which tab is active. With ensure: true, opens a Gemini tab if none is open.',
    parameters: {
      ensure: {
        type: 'boolean',
        description: 'Open a Gemini tab if none is open (default false, so this never opens a tab unless asked).',
      },
      wantNew: {
        type: 'boolean',
        description: 'True when the user asked for a fresh conversation. Opens a dedicated new tab so the ask '
          + 'lands in a fresh thread (gemini_ask with newChat: true also navigates the open tab).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: {
            type: 'string',
            required: true,
            enum: ['none', 'nonChat', 'new', 'existing'],
            description: 'none = no Gemini tab; nonChat = a sign-in or consent page; new = a fresh empty chat; '
              + 'existing = a conversation with an id.',
          },
          url: { type: 'string', required: true, description: 'The open tab URL, or empty when none.' },
          conversationId: { type: 'string', required: true, description: 'The conversation id from the URL, or empty.' },
          tabCount: { type: 'integer', required: true, description: 'How many Gemini tabs are open.' },
          opened: { type: 'boolean', required: true, description: 'Whether this call opened a tab.' },
          ok: { type: 'boolean', required: true, description: 'Whether an ask may proceed into this session.' },
          guidance: { type: 'string', required: true, description: 'What to do next, in plain terms.' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.guidance + (value.tabCount > 1
          ? '\n' + value.tabCount + ' Gemini tabs are open; gemini_ask will drive the first one.'
          : ''),
      }],
    },
    async execute(args, exec) {
      const ensure = args.ensure === true
      const wantNew = args.wantNew === true
      const tabs = await bridge.call('gemini_session', adapter => adapter.listTabs(), exec.signal)
      const list = Array.isArray(tabs) ? tabs : []

      let opened = false
      let url = list.length ? (typeof list[0]?.url === 'string' ? list[0].url : '') : ''

      if (list.length === 0) {
        if (ensure) {
          await bridge.call('gemini_session', adapter => adapter.createTab(DEFAULT_GEMINI_URL), exec.signal)
          const again = await bridge.call('gemini_session', adapter => adapter.listTabs(), exec.signal)
          const second = Array.isArray(again) ? again : []
          url = second.length ? (typeof second[0]?.url === 'string' ? second[0].url : '') : DEFAULT_GEMINI_URL
          opened = true
        }
      } else if (wantNew) {
        // wantNew: give the ask its own fresh tab to land in.
        await bridge.call('gemini_session', adapter => adapter.createTab(DEFAULT_GEMINI_URL), exec.signal)
        const again = await bridge.call('gemini_session', adapter => adapter.listTabs(), exec.signal)
        const second = Array.isArray(again) ? again : []
        url = second.length ? (typeof second[0]?.url === 'string' ? second[0].url : '') : DEFAULT_GEMINI_URL
        opened = true
      }

      const kind = sessionKind(url)
      const ok = kind === 'new' || kind === 'existing'
      return {
        kind,
        url,
        conversationId: conversationIdFromUrl(url),
        tabCount: list.length,
        opened,
        ok,
        guidance: sessionGuidance({ kind, url, wantNew, opened }),
      }
    },
    presentCall: args => ({
      card: 'generic',
      title: args.ensure === true ? 'Open Gemini session' : 'Inspect Gemini session',
      kind: 'other',
      rawInput: args,
    }),
  })

  /**
   * Shared body of the two ask tools: one adapter call, then bound the answer
   * to the configured inline budget and spill the rest to disk.
   *
   * @param {Record<string, any>} args - The validated model arguments.
   * @param {any} exec - The tool run context (cancellation signal).
   * @param {string} label - The tool name, for bridge error text.
   * @param {string[]} [files] - Files to attach before asking.
   * @returns {Promise<Record<string, unknown>>} The canonical answer value.
   */
  async function runAsk(args, exec, label, files) {
    const query = requireText(args.query, 'query')
    if (files) requireList(files, 'files')

    const model = typeof args.model === 'string' && args.model.length > 0 ? args.model : config.model
    const options = {
      model,
      newChat: args.newChat === true,
      timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : config.timeoutMs,
    }
    const startedAt = Date.now()

    // Which conversation are we about to speak into? The ask result carries
    // the answer, so it carries this too — otherwise the check is invisible
    // once the reply is in hand and the agent cannot tell it answered the
    // wrong thread.
    const preTabs = await bridge.call(label, adapter => adapter.listTabs(), exec.signal)
    const preUrl = Array.isArray(preTabs) && preTabs.length
      ? (typeof preTabs[0]?.url === 'string' ? preTabs[0].url : '')
      : ''
    const preKind = sessionKind(preUrl)

    const response = files
      ? await bridge.call(label, adapter => adapter.askWithFiles(query, files, options), exec.signal)
      : await bridge.call(label, adapter => adapter.ask(query, options), exec.signal)

    const full = typeof response?.text === 'string' ? response.text : ''
    const bound = boundText(full, config.maxResponseChars)

    // An explicit saveTo always stores the full answer; otherwise a bounded
    // answer spills to the transcript directory so nothing is lost silently.
    const requested = resolveOutputPath(config.projectRoot, args.saveTo)
    const target = requested
      ?? (bound.truncated
        ? artifactPath(config.transcriptDir, slugify(query, 'answer'), { ext: 'md' })
        : null)
    const savedTo = target ? (await writeArtifact(target, full)).path : undefined

    return compact({
      chatId: typeof response?.chatId === 'string' ? response.chatId : '',
      text: bound.text,
      chars: bound.originalChars,
      truncated: bound.truncated,
      partial: response?.partial === true,
      recovered: response?.recovered === true,
      model,
      elapsedMs: Date.now() - startedAt,
      savedTo,
      files: files ? [...files] : undefined,
      // Session identity — recorded so the agent cannot lose it between the
      // preflight check and the reply.
      sessionKind: preKind,
      sessionUrl: preUrl || undefined,
      sessionConversationId: conversationIdFromUrl(preUrl) || undefined,
    })
  }

  /**
   * Render an ask result: the answer first, then the provenance footer.
   *
   * @param {Record<string, any>} value - The canonical answer value.
   * @returns {object[]} One text block.
   */
  function renderAnswer(value) {
    const body = value.text.trim().length > 0 ? value.text : '(Gemini returned no text for this prompt.)'
    // An unfinished answer has to say so *above* the text, not in the footer:
    // a reader has to know the content is a fragment before relying on it.
    // `chars` is the length before display bounding, which for a partial answer
    // is exactly the length of the fragment.
    const banner = value.partial
      ? '[INCOMPLETE ANSWER] Gemini had not finished when the wait timed out. Only '
        + value.chars
        + ' characters were captured and the response continues past this point. '
        + 'Do not present this as the full answer — re-ask with a larger timeoutMs if you need the rest.\n\n'
      : ''
    const footer = ['chat ' + (value.chatId || 'unknown'), 'model ' + value.model, (value.elapsedMs / 1000).toFixed(1) + 's']
    if (value.recovered) {
      footer.push('tab froze mid-answer, reloaded and re-read the saved response')
    }
    if (value.partial) {
      footer.push('INCOMPLETE: timed out mid-answer')
    }
    if (value.truncated) {
      footer.push('showing ' + value.text.length + ' of ' + value.chars + ' characters, full answer at ' + value.savedTo)
    } else if (value.savedTo) {
      footer.push('saved to ' + value.savedTo)
    }
    if (value.files) footer.push(value.files.length + ' file(s) attached')
    if (value.sessionKind === 'nonChat') {
      footer.push('WARNING: this tab is not a conversation page (' + (value.sessionUrl || '?') + ')')
    } else if (value.sessionKind === 'new') {
      footer.push('session: new chat')
    } else if (value.sessionKind === 'existing') {
      footer.push('session: conversation ' + (value.sessionConversationId || '?'))
    }
    return [{ type: 'text', text: banner + body + '\n\n— ' + footer.join(' · ') }]
  }

  /**
   * The canonical schema of an ask result, shared by both ask tools.
   *
   * @param {boolean} withFiles - Whether the value also carries the attached file list.
   * @returns {Record<string, unknown>} The output schema.
   */
  function answerSchema(withFiles) {
    return {
      type: 'object',
      additionalProperties: false,
      properties: compact({
        chatId: { type: 'string', required: true, description: 'URL of the Gemini conversation that answered.' },
        text: { type: 'string', required: true, description: 'The answer, bounded to the configured inline budget.' },
        chars: { type: 'integer', required: true, description: 'Length of the complete answer before bounding.' },
        truncated: { type: 'boolean', required: true, description: 'Whether text holds only the head of the answer.' },
        partial: {
          type: 'boolean',
          required: true,
          description: 'Whether the wait timed out mid-answer, making every character above an unfinished fragment.',
        },
        recovered: {
          type: 'boolean',
          required: true,
          description: 'Whether the answer was re-read from the saved conversation after a tab freeze.',
        },
        model: { type: 'string', required: true, description: 'Model id this ask used.' },
        elapsedMs: { type: 'integer', required: true, description: 'Wall-clock duration of the browser round trip.' },
        savedTo: { type: 'string', description: 'Absolute path the complete answer was written to.' },
        files: withFiles
          ? { type: 'array', required: true, items: { type: 'string' }, description: 'Files that were attached.' }
          : undefined,
        sessionKind: {
          type: 'string',
          required: true,
          enum: ['none', 'nonChat', 'new', 'existing'],
          description: 'Which session the ask was sent into: none = no Gemini tab (the ask opens one); '
            + 'nonChat = a sign-in or consent page; new = a fresh empty chat; existing = a conversation with an id.',
        },
        sessionUrl: { type: 'string', description: 'URL of the tab the ask was sent into.' },
        sessionConversationId: { type: 'string', description: 'The conversation id from that URL, or empty for a fresh chat.' },
      }),
    }
  }

  tools.push({
    name: 'gemini_ask',
    description:
      'Send a prompt to Gemini in the operator\'s real Chrome tab and wait for the complete answer. This drives a '
      + 'human-visible browser session, so it is slower and more observable than a web search: use it for prompts '
      + 'that need the user\'s logged-in Gemini session, long-form answers, or analysis of a document the user '
      + 'has open. Returns the answer text.',
    parameters: {
      query: { type: 'string', required: true, description: 'The prompt to type into Gemini.' },
      model: { type: 'string', description: 'Model id to request (default: the configured model, currently flash).' },
      newChat: { type: 'boolean', description: 'Start a fresh conversation instead of continuing the open one.' },
      timeoutMs: { type: 'number', description: 'How long to wait for the turn to complete (default: the configured timeout).' },
      saveTo: { type: 'string', description: 'Write the complete answer to this path as well as returning it.' },
    },
    output: { schema: answerSchema(false), render: (_args, value) => renderAnswer(value) },
    async execute(args, exec) {
      return runAsk(args, exec, 'gemini_ask')
    },
    presentCall: args => ({
      card: 'generic',
      title: 'Ask Gemini',
      kind: 'other',
      rawInput: summarize(args.query, 120),
    }),
  })

  tools.push({
    name: 'gemini_ask_with_files',
    description:
      'Attach local files to the Gemini tab, then send a prompt in one atomic call. Use it to ask questions about '
      + 'a document, image, PDF, or CSV that Gemini must read. The files are uploaded one at a time and verified '
      + 'before the prompt is sent, so a silent partial upload fails the call instead of producing a bad answer.',
    parameters: {
      query: { type: 'string', required: true, description: 'The prompt to send once the files are attached.' },
      files: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: 'Absolute or project-relative paths of the files to attach.',
      },
      model: { type: 'string', description: 'Model id to request (default: the configured model, currently flash).' },
      newChat: { type: 'boolean', description: 'Start a fresh conversation instead of continuing the open one.' },
      timeoutMs: { type: 'number', description: 'How long to wait for the turn to complete (default: the configured timeout).' },
      saveTo: { type: 'string', description: 'Write the complete answer to this path as well as returning it.' },
    },
    output: { schema: answerSchema(true), render: (_args, value) => renderAnswer(value) },
    async execute(args, exec) {
      return runAsk(args, exec, 'gemini_ask_with_files', requireList(args.files, 'files'))
    },
    presentCall: args => ({
      card: 'generic',
      title: 'Ask Gemini with files',
      kind: 'other',
      rawInput: summarize(args.query, 100) + ' (' + (Array.isArray(args.files) ? args.files.length : 0) + ' file(s))',
    }),
  })

  // ------------------------------------------------------------ screenshot --

  tools.push({
    name: 'gemini_screenshot',
    description:
      'Capture a PNG of the Gemini viewport. The window is maximized and the Gemini tab focused first, so the '
      + 'image shows what the user sees. Use it to show the user the current state, or to read something visible '
      + 'that the DOM tools cannot describe. Writes a PNG and returns its path.',
    parameters: {
      label: { type: 'string', description: 'Short label for the file name (default: gemini).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true, description: 'Absolute path of the written PNG.' },
          bytes: { type: 'integer', required: true, description: 'Size of the PNG in bytes.' },
          capturedAt: { type: 'string', required: true, description: 'ISO instant of the capture.' },
          label: { type: 'string', required: true, description: 'Label used in the file name.' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: 'Captured the Gemini viewport (' + formatBytes(value.bytes) + ').\n\n!['
          + value.label + '](<' + value.path + '>)',
      }],
      // The path is the one replayable fact a UI card needs: the model-facing
      // text already embeds the image, so the card does not re-read the file.
      presentationMeta: (_args, value) => ({ path: value.path, bytes: value.bytes }),
    },
    async execute(args, exec) {
      const label = typeof args.label === 'string' && args.label.trim().length > 0 ? args.label.trim() : 'gemini'
      const dataUrl = await bridge.call('gemini_screenshot', adapter => adapter.captureScreenshot(), exec.signal)
      const base64 = String(dataUrl ?? '').replace(/^data:image\/png;base64,/, '')
      if (base64.length === 0) throw new Error('The extension returned an empty screenshot payload')
      const written = await writeArtifact(artifactPath(config.screenshotDir, label, { ext: 'png' }), Buffer.from(base64, 'base64'))
      return {
        path: written.path,
        bytes: written.bytes,
        capturedAt: new Date().toISOString(),
        label: slugify(label, 'gemini'),
      }
    },
    presentCall: args => ({
      card: 'generic',
      title: 'Capture Gemini screenshot',
      kind: 'fetch',
      rawInput: args.label,
    }),
    presentResult: (_args, result) => {
      const path = typeof result.meta?.path === 'string' ? result.meta.path : ''
      return {
        card: 'generic',
        title: 'Gemini screenshot',
        content: [{ type: 'text', text: path ? 'Saved to ' + path : '' }],
      }
    },
  })

  // ----------------------------------------------------------- dom snapshot --

  tools.push({
    name: 'gemini_dom_snapshot',
    description:
      'Read a serialized outline of the Gemini page: every element with its tag, classes, attributes, visibility '
      + 'and geometry, computed in the page. Use it to discover the real selectors for a control before clicking '
      + 'or typing, and to see what the page currently shows when a screenshot is not enough. Returns JSON.',
    parameters: {
      selector: { type: 'string', description: 'CSS selector to outline from (default: the whole body).' },
      maxDepth: { type: 'integer', description: 'Levels of children to keep below the match (default 6, 0 keeps only the match).' },
      saveTo: { type: 'string', description: 'Write the complete outline to this path as well as returning it.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          selector: { type: 'string', required: true, description: 'Selector the outline was taken from.' },
          url: { type: 'string', required: true, description: 'Page URL at capture time.' },
          title: { type: 'string', required: true, description: 'Page title at capture time.' },
          maxDepth: { type: 'integer', required: true, description: 'Depth bound applied to the returned outline.' },
          nodeCount: { type: 'integer', required: true, description: 'Nodes in the returned outline.' },
          totalNodeCount: { type: 'integer', required: true, description: 'Nodes in the full outline before the depth bound.' },
          visibleNodeCount: { type: 'integer', required: true, description: 'Nodes in the returned outline marked visible.' },
          json: { type: 'string', required: true, description: 'The outline as pretty-printed JSON, bounded in length.' },
          truncated: { type: 'boolean', required: true, description: 'Whether json holds only the head of the outline.' },
          savedTo: { type: 'string', description: 'Absolute path the complete outline was written to.' },
        },
      },
      render: (_args, value) => {
        const head = 'Outline of ' + value.selector + ' on ' + value.url + ' — ' + value.nodeCount + ' of '
          + value.totalNodeCount + ' nodes at maxDepth ' + value.maxDepth + ' (' + value.visibleNodeCount + ' visible).'
        const tail = value.truncated
          ? 'Showing the first ' + value.json.length + ' characters; the complete outline is at ' + value.savedTo + '.'
          : ''
        return [{ type: 'text', text: head + (tail ? '\n' + tail : '') + '\n\n' + value.json }]
      },
    },
    async execute(args, exec) {
      const selector = typeof args.selector === 'string' && args.selector.trim().length > 0
        ? args.selector.trim()
        : null
      const maxDepth = typeof args.maxDepth === 'number' && args.maxDepth >= 0 ? Math.floor(args.maxDepth) : 6

      const dump = await bridge.call('gemini_dom_snapshot', adapter => adapter.dumpDom(selector ?? undefined), exec.signal)
      if (!dump || typeof dump !== 'object') {
        throw new Error('The extension returned no DOM payload. Confirm the content script is loaded by reloading the Gemini tab.')
      }
      if (dump.ok === false) {
        throw new Error('The page could not be outlined: ' + (dump.error ?? 'unknown reason'))
      }

      const pruned = pruneTree(dump.tree, maxDepth)
      const totalNodeCount = countNodes(dump.tree)
      const fullJson = JSON.stringify(pruned, null, 2)
      const json = boundText(fullJson, config.maxJsonChars)
      const requested = resolveOutputPath(config.projectRoot, args.saveTo)
      const target = requested
        ?? (json.truncated ? artifactPath(config.transcriptDir, 'dom-' + slugify(selector, 'body'), { ext: 'json' }) : null)
      const savedTo = target ? (await writeArtifact(target, fullJson)).path : undefined

      return compact({
        selector: selector ?? 'body',
        url: typeof dump.url === 'string' ? dump.url : '',
        title: typeof dump.title === 'string' ? dump.title : '',
        maxDepth,
        nodeCount: countNodes(pruned),
        totalNodeCount,
        visibleNodeCount: countVisibleNodes(pruned),
        json: json.text,
        truncated: json.truncated,
        savedTo,
      })
    },
    presentCall: args => ({
      card: 'generic',
      title: 'Snapshot Gemini DOM',
      kind: 'read',
      rawInput: (typeof args.selector === 'string' && args.selector) || 'body',
    }),
  })

  // -------------------------------------------------------------- page info --

  tools.push({
    name: 'gemini_page_info',
    description:
      'Read the current Gemini page: URL, title, how many file inputs the composer has, how many drop zones are '
      + 'present, and how many buttons exist. It is the cheapest way to tell whether the page is in a usable state '
      + 'before a longer operation, and which of the click and upload tools can work.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', required: true, description: 'Current page URL.' },
          title: { type: 'string', required: true, description: 'Current page title.' },
          fileInputs: { type: 'integer', required: true, description: 'Number of file inputs in the document.' },
          dropzones: { type: 'integer', required: true, description: 'Number of file drop zones in the document.' },
          buttons: { type: 'integer', required: true, description: 'Number of buttons in the document.' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: [
          'url: ' + value.url,
          'title: ' + value.title,
          'file inputs: ' + value.fileInputs,
          'drop zones: ' + value.dropzones,
          'buttons: ' + value.buttons,
        ].join('\n'),
      }],
    },
    async execute(_args, exec) {
      const info = await bridge.call('gemini_page_info', adapter => adapter.getPageInfo(), exec.signal)
      if (!info || info.success === false) {
        throw new Error('The page did not report its state: ' + (info?.error ?? 'no response from the content script'))
      }
      return {
        url: typeof info.url === 'string' ? info.url : '',
        title: typeof info.title === 'string' ? info.title : '',
        fileInputs: Number(info.fileInputs) || 0,
        dropzones: Number(info.dropzones) || 0,
        buttons: Number(info.buttons) || 0,
      }
    },
    presentCall: () => ({ card: 'generic', title: 'Read Gemini page info', kind: 'read' }),
  })

  // ------------------------------------------------------------------ tabs --

  tools.push({
    name: 'gemini_tabs',
    description:
      'List the open Gemini tabs in the browser: id, title, URL, whether the tab is active, and its tab group. Use '
      + 'it to find the tab to work in, or to confirm that a conversation the user mentioned is already open.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          tabs: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'integer', required: true, description: 'Chrome tab id.' },
                title: { type: 'string', required: true, description: 'Tab title, empty when Chrome has not resolved it.' },
                url: { type: 'string', required: true, description: 'Tab URL.' },
                active: { type: 'boolean', required: true, description: 'Whether this is the active tab in its window.' },
                groupName: { type: 'string', required: true, description: 'Tab group title, empty when ungrouped.' },
              },
            },
            description: 'Every open Gemini tab.',
          },
          count: { type: 'integer', required: true, description: 'Number of tabs returned.' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.count === 0
          ? 'No Gemini tabs are open.'
          : value.tabs
            .map(tab => '#' + tab.id + ' ' + (tab.active ? '[active] ' : '') + (tab.title || '(untitled)')
              + ' — ' + tab.url + (tab.groupName ? ' (group: ' + tab.groupName + ')' : ''))
            .join('\n'),
      }],
    },
    async execute(_args, exec) {
      const tabs = await bridge.call('gemini_tabs', adapter => adapter.listTabs(), exec.signal)
      const list = Array.isArray(tabs) ? tabs : []
      return {
        tabs: list.map(tab => ({
          id: Number(tab?.id) || 0,
          title: typeof tab?.title === 'string' ? tab.title : '',
          url: typeof tab?.url === 'string' ? tab.url : '',
          active: tab?.active === true,
          groupName: typeof tab?.groupName === 'string' ? tab.groupName : '',
        })),
        count: list.length,
      }
    },
    presentCall: () => ({ card: 'generic', title: 'List Gemini tabs', kind: 'search' }),
  })

  // --------------------------------------------------------------- history --

  tools.push({
    name: 'gemini_history',
    description:
      'List recent Gemini conversations from the sidebar, newest first as the sidebar shows them. Use it to find '
      + 'the title or URL of an earlier conversation, then pass that to gemini_open_chat to return to it.',
    parameters: {
      limit: { type: 'integer', description: 'How many conversations to return (default 20).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          conversations: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                title: { type: 'string', required: true, description: 'Conversation title from the sidebar.' },
                url: { type: 'string', required: true, description: 'Conversation URL.' },
              },
            },
            description: 'Conversations, bounded by limit.',
          },
          count: { type: 'integer', required: true, description: 'Number of conversations returned.' },
          total: { type: 'integer', required: true, description: 'Number of conversations found in the sidebar.' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.total === 0
          ? 'The Gemini sidebar has no conversations.'
          : value.conversations
            .map((chat, index) => (index + 1) + '. ' + (chat.title || '(untitled)') + ' — ' + chat.url)
            .join('\n'),
      }],
    },
    async execute(args, exec) {
      const history = await bridge.call('gemini_history', adapter => adapter.listHistory(), exec.signal)
      const list = Array.isArray(history) ? history : []
      const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 20
      const conversations = list
        .slice(0, limit)
        .map(chat => ({
          title: typeof chat?.title === 'string' ? chat.title : '',
          url: typeof chat?.url === 'string' ? chat.url : '',
        }))
      return { conversations, count: conversations.length, total: list.length }
    },
    presentCall: () => ({ card: 'generic', title: 'List Gemini chats', kind: 'search' }),
  })

  // ------------------------------------------------------------- open chat --

  tools.push({
    name: 'gemini_open_chat',
    description:
      'Switch the browser back to an existing Gemini conversation, matched by title or URL fragment. Use it after '
      + 'gemini_history to continue an earlier thread, or when the user refers to a conversation by name.',
    parameters: {
      match: { type: 'string', required: true, description: 'Title text or URL fragment identifying the conversation.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          match: { type: 'string', required: true, description: 'The match that was requested.' },
          url: { type: 'string', required: true, description: 'URL of the conversation now open.' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: 'Switched to the conversation matching "' + value.match + '": ' + value.url,
      }],
    },
    async execute(args, exec) {
      const match = requireText(args.match, 'match')
      const result = await bridge.call(
        'gemini_open_chat',
        adapter => adapter.selectHistory({ title: match, url: match }),
        exec.signal,
      )
      return { match, url: typeof result?.url === 'string' ? result.url : '' }
    },
    presentCall: args => ({ card: 'generic', title: 'Open Gemini chat', kind: 'other', rawInput: args.match }),
  })

  // ----------------------------------------------------------------- click --

  tools.push({
    name: 'gemini_click',
    description:
      'Click one element in the Gemini page by CSS selector. Prefer gemini_dom_snapshot first to learn the real '
      + 'selector: Gemini rebuilds its DOM often, so a selector taken from a fresh outline is the one that works. '
      + 'Use this for controls the tools do not cover, such as a menu or a consent dialog.',
    parameters: {
      selector: { type: 'string', required: true, description: 'CSS selector of the element to click.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          selector: { type: 'string', required: true, description: 'The selector that was clicked.' },
          detail: { type: 'string', required: true, description: 'What the page reported after the click.' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: 'Clicked ' + value.selector + ': ' + value.detail,
      }],
    },
    async execute(args, exec) {
      const selector = requireText(args.selector, 'selector')
      const result = await bridge.call('gemini_click', adapter => adapter.clickButton(selector), exec.signal)
      if (result?.success === false) {
        throw new Error('The page refused the click: ' + (result?.error ?? 'unknown reason'))
      }
      return { selector, detail: typeof result?.result === 'string' ? result.result : 'clicked' }
    },
    presentCall: args => ({ card: 'generic', title: 'Click in Gemini page', kind: 'other', rawInput: args.selector }),
  })

  // ------------------------------------------------------ universal site control --
  //
  // Same bridge, same driver, different action family: `page_*` rather than the
  // Gemini component actions. Universal mode is opt-in per origin, so a refusal
  // arrives as a typed not_implemented / permission_required reply that the
  // model can act on instead of a mystery failure.

  tools.push({
    name: 'site_status',
    description:
      'Report universal site-control state: whether the feature flag is on, which origins are granted, which tabs '
      + 'are attached to the agent, and whether the CDP tier is available. Call this first when a site_* tool is '
      + 'refused.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          report: { type: 'string', required: true, description: 'Human-readable state, already formatted.' },
          universalEnabled: { type: 'boolean', required: true, description: 'Whether universal mode is on.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.report }],
    },
    async execute(_args, exec) {
      const data = await bridge.call('site_status', adapter => adapter.browser().capabilities(), exec.signal)
      const lines = [
        'universal mode: ' + (data.universalEnabled ? 'on' : 'off'),
        'extension: v' + data.version + ', tiers: ' + ((data.tiers || []).join(', ') || '(none)'),
        'cdp: ' + (data.cdpAvailable ? 'available' : 'unavailable'),
        'attached tabs: ' + ((data.attachedTabs || []).join(', ') || '(none)'),
        'granted origins: ' + ((data.grantedOrigins || []).join(', ') || '(none)'),
      ]
      if (!data.universalEnabled) {
        lines.push('Click the Timepass extension icon, tick "Universal site control", then "Allow this site".')
      }
      return { report: lines.join('\n'), universalEnabled: data.universalEnabled === true }
    },
    presentCall: () => ({ card: 'generic', title: 'Universal site control status', kind: 'other', rawInput: 'status' }),
  })

  tools.push({
    name: 'site_open',
    description:
      'Open a URL in an agent tab and attach it, so site_read / site_snapshot / site_act may act on it. The first '
      + 'call against a new origin is refused with permission_required until the user clicks the Timepass '
      + 'extension icon and grants that site.',
    parameters: {
      url: { type: 'string', required: true, description: 'Absolute http(s) URL.' },
      newTab: { type: 'boolean', description: 'Open a fresh tab instead of reusing the agent tab (default false).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          tabId: { type: 'number', required: true, description: 'The attached tab id.' },
          url: { type: 'string', required: true, description: 'The committed URL.' },
          title: { type: 'string', required: true, description: 'The page title.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: 'Opened ' + value.url + ' in tab ' + value.tabId + ': ' + value.title }],
    },
    async execute(args, exec) {
      const url = requireText(args.url, 'url')
      const opened = await bridge.call('site_open', adapter => adapter.browser().open({ url, newTab: args.newTab === true }), exec.signal)
      return { tabId: opened.tabId, url: opened.url, title: opened.title || '' }
    },
    presentCall: args => ({ card: 'generic', title: 'Open site', kind: 'other', rawInput: args.url }),
  })

  tools.push({
    name: 'site_read',
    description:
      'Read the attached tab as pruned Markdown. Cheap and high-recall: use it for "what does this page say". '
      + 'Precise interaction needs site_snapshot instead, because only the snapshot issues refs.',
    parameters: {
      tabId: { type: 'number', description: 'Target tab id (default: the single attached tab).' },
      selector: { type: 'string', description: 'CSS selector scoping the read.' },
      maxChars: { type: 'number', description: 'Character budget (default 20000, max 100000).' },
      offset: { type: 'number', description: 'Continuation offset from a previous truncated read.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          markdown: { type: 'string', required: true, description: 'The page content as Markdown.' },
          url: { type: 'string', required: true, description: 'The page URL.' },
          truncated: { type: 'boolean', required: true, description: 'Whether more content remains.' },
          nextOffset: { type: 'number', description: 'Offset to continue from, when truncated.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.markdown }],
    },
    async execute(args, exec) {
      const result = await bridge.call('site_read', adapter => adapter.browser().read({
        tabId: args.tabId,
        selector: args.selector,
        maxChars: args.maxChars,
        offset: args.offset,
      }), exec.signal)
      return {
        markdown: result.markdown,
        url: result.url,
        truncated: result.truncated === true,
        nextOffset: result.nextOffset === null ? undefined : result.nextOffset,
      }
    },
    presentCall: () => ({ card: 'generic', title: 'Read page', kind: 'other', rawInput: 'read' }),
  })

  tools.push({
    name: 'site_snapshot',
    description:
      'Snapshot the attached tab as an indexed interactive DOM: every actionable element gets a [ref=eN] handle '
      + 'with role, accessible name, state and value. This is the precision view for acting; refs go stale when '
      + 'the page changes, in which case the tool fails with stale_ref and you snapshot again.',
    parameters: {
      tabId: { type: 'number', description: 'Target tab id.' },
      selector: { type: 'string', description: 'Scope the snapshot to a subtree.' },
      maxRefs: { type: 'number', description: 'Ref budget (default 300).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true, description: 'One line per ref: [ref=eN] role "name" [state].' },
          count: { type: 'number', required: true, description: 'Number of refs returned.' },
          generation: { type: 'number', required: true, description: 'Snapshot generation; refs are valid for it.' },
          url: { type: 'string', required: true, description: 'The page URL.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const snap = await bridge.call('site_snapshot', adapter => adapter.browser().snapshot({
        tabId: args.tabId,
        selector: args.selector,
        maxRefs: args.maxRefs,
      }), exec.signal)
      const lines = (snap.refs || []).map(ref => {
        const state = ref.state ? ' ' + Object.entries(ref.state).map(([k, v]) => '[' + k + '=' + v + ']').join('') : ''
        const value = ref.value ? ' value="' + ref.value + '"' : ''
        return '[ref=' + ref.ref + '] ' + ref.role + (ref.name ? ' "' + ref.name + '"' : '') + state + value
      })
      const header = '# ' + snap.title + ' - ' + snap.url + ' (generation ' + snap.generation + ')'
      return {
        text: [header, '', lines.join('\n') || '(no interactive elements)'].join('\n'),
        count: (snap.refs || []).length,
        generation: snap.generation,
        url: snap.url,
      }
    },
    presentCall: () => ({ card: 'generic', title: 'Snapshot page', kind: 'other', rawInput: 'snapshot' }),
  })

  tools.push({
    name: 'site_act',
    description:
      'Act on the attached tab: click, type, press, scroll, hover, focus, select or wait. Target elements by ref '
      + 'from site_snapshot (preferred) or by CSS selector. The reply reports which tier ran (dom/pointer/cdp) and '
      + 'whether the page changed, so a click that did nothing is visible rather than assumed.',
    parameters: {
      tabId: { type: 'number', description: 'Target tab id.' },
      action: {
        type: 'string',
        required: true,
        description: 'One of click, type, press, scroll, hover, focus, select, wait.',
      },
      ref: { type: 'string', description: 'Ref from the latest snapshot, e.g. e12.' },
      selector: { type: 'string', description: 'CSS selector, when no ref is known.' },
      text: { type: 'string', description: 'Text to type, or the option to select.' },
      key: { type: 'string', description: 'Key for press: Enter, Tab, Escape, ArrowDown.' },
      dy: { type: 'number', description: 'Scroll delta in CSS pixels.' },
      strategy: { type: 'string', description: 'auto (default), dom, pointer or cdp (trusted input, shows a debugger banner).' },
      timeoutMs: { type: 'number', description: 'Action budget in ms.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          summary: { type: 'string', required: true, description: 'What ran and whether the page changed.' },
          tier: { type: 'string', required: true, description: 'Execution tier that performed the action.' },
          changed: { type: 'boolean', required: true, description: 'Whether a DOM mutation or navigation followed.' },
          generation: { type: 'number', required: true, description: 'Ref generation after the action.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    async execute(args, exec) {
      const action = requireText(args.action, 'action')
      const result = await bridge.call('site_act', adapter => adapter.browser().act({
        tabId: args.tabId,
        action,
        ref: args.ref,
        selector: args.selector,
        text: args.text,
        key: args.key,
        dy: args.dy,
        strategy: args.strategy,
        timeoutMs: args.timeoutMs,
      }), exec.signal)
      const flags = [
        result.changed ? 'page changed' : 'no observable change',
        'tier=' + result.tier,
        'native=' + result.native,
      ]
      return {
        summary: action + ' ok on ' + result.url + ' (' + flags.join(', ') + '). Re-snapshot before the next ref-based action.',
        tier: result.tier,
        changed: result.changed === true,
        generation: result.generation,
      }
    },
    presentCall: args => ({ card: 'generic', title: 'Act on page', kind: 'other', rawInput: args.action + ' ' + (args.ref || args.selector || '') }),
  })

  tools.push({
    name: 'site_tabs',
    description:
      'List browser tabs with attach state and whether the extension holds a host grant for each origin. Use it '
      + 'to find a tab id to attach, or to explain why an action was refused.',
    parameters: {
      scope: { type: 'string', description: 'attached (default), all, or mine.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true, description: 'One line per tab.' },
          count: { type: 'number', required: true, description: 'Number of tabs listed.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const result = await bridge.call('site_tabs', adapter => adapter.browser().tabs({ scope: args.scope || 'attached' }), exec.signal)
      const lines = (result.tabs || []).map(tab => {
        const marks = [tab.attached ? 'attached' : 'detached', tab.granted ? 'granted' : 'no-grant', tab.mine ? 'agent' : 'user']
        return '[' + tab.id + '] ' + (tab.title || tab.url) + ' - ' + tab.url + ' (' + marks.join(', ') + ')'
      })
      return { text: lines.join('\n') || '(no tabs)', count: lines.length }
    },
    presentCall: () => ({ card: 'generic', title: 'List tabs', kind: 'other', rawInput: 'tabs' }),
  })

  // ------------------------------------------------- cookies (opt-in only) --

  if (config.enableCookieTools === true) {
    tools.push({
      name: 'gemini_cookies_backup',
      description:
        'Back up the live session cookies for a domain to a JSON file. The values are written to disk and are '
        + 'NOT returned: treat the file as a credential. Registered only when the plugin is configured with '
        + 'enableCookieTools.',
      parameters: {
        domain: { type: 'string', description: 'Domain to back up (default: gemini.google.com).' },
        saveTo: { type: 'string', description: 'Path to write the backup to instead of the transcript directory.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            domain: { type: 'string', required: true, description: 'Domain that was backed up.' },
            count: { type: 'integer', required: true, description: 'Number of cookies written.' },
            savedTo: { type: 'string', required: true, description: 'Absolute path of the backup file.' },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: 'Backed up ' + value.count + ' cookies for ' + value.domain + ' to ' + value.savedTo
            + '. Cookie values were not returned; treat that file as a credential.',
        }],
        presentationMeta: (_args, value) => ({ path: value.savedTo, count: value.count }),
      },
      async execute(args, exec) {
        const domain = typeof args.domain === 'string' && args.domain.trim().length > 0
          ? args.domain.trim()
          : DEFAULT_COOKIE_DOMAIN
        const cookies = await bridge.call('gemini_cookies_backup', adapter => adapter.getCookies(domain), exec.signal)
        const list = Array.isArray(cookies) ? cookies : []
        const target = resolveOutputPath(config.projectRoot, args.saveTo)
          ?? artifactPath(config.transcriptDir, 'cookies-' + slugify(domain, 'cookies'), { ext: 'json' })
        const written = await writeArtifact(target, JSON.stringify(list, null, 2))
        return { domain, count: list.length, savedTo: written.path }
      },
      presentCall: args => ({
        card: 'generic',
        title: 'Back up cookies',
        kind: 'other',
        rawInput: args.domain,
      }),
    })

    tools.push({
      name: 'gemini_cookies_restore',
      description:
        'Clear a domain\'s cookies and restore a previous backup, which signs the browser back into that site. This '
        + 'DESTROYS the current session for the domain, so confirm with the user first. Registered only when the '
        + 'plugin is configured with enableCookieTools.',
      parameters: {
        file: { type: 'string', required: true, description: 'Path of the JSON backup to restore.' },
        domain: { type: 'string', description: 'Domain to restore (default: gemini.google.com).' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            domain: { type: 'string', required: true, description: 'Domain that was restored.' },
            count: { type: 'integer', required: true, description: 'Number of cookies restored.' },
            savedTo: { type: 'string', required: true, description: 'The backup file that was read.' },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: 'Restored ' + value.count + ' cookies for ' + value.domain + ' from ' + value.savedTo
            + '. The previous session for that domain was cleared first.',
        }],
      },
      async execute(args, exec) {
        const file = resolveOutputPath(config.projectRoot, requireText(args.file, 'file'))
        if (!file) throw new Error('file must be an absolute or project-relative path')
        const domain = typeof args.domain === 'string' && args.domain.trim().length > 0
          ? args.domain.trim()
          : DEFAULT_COOKIE_DOMAIN
        const cookies = await readJsonFile(file)
        if (!Array.isArray(cookies)) {
          throw new Error(file + ' does not contain a cookie array')
        }
        await bridge.call('gemini_cookies_restore', adapter => adapter.restoreCookies(domain, cookies), exec.signal)
        return { domain, count: cookies.length, savedTo: file }
      },
      presentCall: args => ({ card: 'generic', title: 'Restore cookies', kind: 'other', rawInput: args.file }),
    })
  }

  return tools
}

/**
 * The `/gemini` command: the same status the tool reports, without spending a
 * model turn, plus the one-line map of what else the bridge can do.
 *
 * @param {ReturnType<typeof createBridge>} bridge - The shared bridge.
 * @param {Record<string, any>} config - Normalized plugin configuration.
 * @returns {object} A command definition.
 */
function createCommand(bridge, config) {
  return {
    name: 'gemini',
    description: 'Report the timepass Gemini bridge status (add "probe" to re-check the extension)',
    async handler(invocation) {
      const wants = typeof invocation?.rawInput === 'string' ? invocation.rawInput.trim().toLowerCase() : ''
      const probed = wants.includes('probe')
      const snapshot = probed ? await bridge.probe() : bridge.status()
      const lines = statusLines(statusValue(snapshot, probed))
      lines.push('')
      lines.push('tools: gemini_ask, gemini_ask_with_files, gemini_screenshot, gemini_dom_snapshot, '
        + 'gemini_page_info, gemini_tabs, gemini_session, gemini_history, gemini_open_chat, gemini_click'
        + (config.enableCookieTools ? ', gemini_cookies_backup, gemini_cookies_restore' : ''))
      return { kind: 'success', text: lines.join('\n') }
    },
  }
}

/**
 * Mount the plugin: one bridge, the `gemini_*` tools, and the `/gemini`
 * command.
 *
 * @param {any} ctx - The Cordis context carrying the tool and command registries.
 * @param {Record<string, any>} rawConfig - The profile's configuration for this row.
 * @returns {void}
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig ?? {})
  const bridge = createBridge(config)

  for (const tool of createTools(bridge, config)) {
    ctx.tools.register(defineTool(tool))
  }
  ctx.commands.register(createCommand(bridge, config))

  // The WebSocket port outlives a single tool call, so it is owned by the fiber:
  // disposing the plugin (a hot reload, or the host shutting down) releases it.
  ctx.effect(() => () => {
    void bridge.dispose()
  }, 'timepass-gemini: bridge')
}
