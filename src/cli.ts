#!/usr/bin/env node
import fs from 'fs';
import { GeminiAdapter, GeminiResponse, BrowserClient, PageActionError } from './index.js';

const VALID_MODELS = ['flash', 'pro', 'thinking'] as const;
type Model = (typeof VALID_MODELS)[number];

interface CliOptions {
  model?: Model;
  newChat?: boolean;
  newTab?: boolean;
  timeoutMs?: number;
  ref?: string;
  selector?: string;
  chars?: number;
  page?: number;
}

function printUsage(): void {
  console.log(`
Usage: timepass <command> [arguments]

Commands:
  ask <prompt>                   Send a prompt to Gemini and print the response.
  stream <prompt>                Send a prompt and stream the response as it arrives.
  history                        List conversation history.
  select-history <title>         Open a specific conversation from history.
  screenshot                     Capture a PNG screenshot of the active tab.
  dom-dump [selector]            Dump DOM subtree as indented text.
  capture-response [format] [file] Capture latest response: json (default), html, markdown, text, pdf.
  cookies-get <domain>           Read cookies for a domain.
  cookies-restore <domain> <file> Restore cookies from a JSON file.
  ask-with-files <query> <file1> [file2...]  Ask with file attachments.
  file-upload <file>             Upload a file to Gemini.
  tab-list                       List all open tabs.
  tab-create <url>               Create a new tab.
  tab-close <tabId>              Close a tab.
  tab-switch <tabId>             Switch to a tab.
  tab-groups                     List tab groups.
  click-button <selector>        Click a button by selector.
  get-page-info                  Get page title, URL, and domain.

Universal site control (opt-in; enable "Universal mode" in the extension side
panel and grant the origin once):
  site open <url>                Open a URL in an agent tab and attach it.
  site read [url]                Print the page as Markdown (paginate with --page).
  site snapshot [url]            Print the indexed interactive DOM with refs.
  site click --ref eN            Click an element from a snapshot.
  site click --selector s        Click by CSS selector instead of a ref.
  site type --ref eN <text>      Type into an element.
  site press <key>               Press a key: Enter, Tab, Escape, ArrowDown, ...
  site nav <url>                 Navigate the attached tab (destination is gated).
  site eval <expression>         Evaluate JS in the page (isolated world).
  site tabs [attached|all|mine]  List tabs with attach and grant state.
  site attach <tabId>            Attach an existing tab.
  site detach [tabId]            Detach one tab, or all of them.
  site status                    Show universal-mode state and grants.

Options (place before or after arguments):
  --model <flash|pro|thinking>   Select Gemini model variant (default: flash).
  --new-chat                     Open a fresh Gemini conversation.
  --timeout <ms>                 Timeout budget for a turn (default: 60000).
  --ref <eN>                     Element ref from a snapshot.
  --selector <css>               CSS selector, when no ref is known.
  --new-tab                      Open in a fresh tab instead of reusing one.
  --chars <n>                    Character budget for site read (default 20000).
  --page <n>                     Continuation offset for site read.
  --help, -h, help               Show this help message.

Examples:
  timepass ask "What is the capital of France?"
  timepass ask --model pro --new-chat "Write a haiku about the ocean"
  timepass stream "Count from one to ten slowly"
  timepass ask-with-files "Summarize this file" report.pdf
  timepass screenshot
`.trim());
}

function parseCliOptions(args: string[]): { options: CliOptions; positionals: string[] } {
  const options: CliOptions = {};
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--model') {
      const value = args[++i];
      if (!value || !VALID_MODELS.includes(value as Model)) {
        console.error(`Invalid model "${value ?? ''}". Valid models: ${VALID_MODELS.join(', ')}`);
        process.exit(1);
      }
      options.model = value as Model;
    } else if (arg === '--new-chat') {
      options.newChat = true;
    } else if (arg === '--new-tab') {
      options.newTab = true;
    } else if (arg === '--timeout') {
      const value = Number(args[++i]);
      if (!Number.isFinite(value) || value <= 0) {
        console.error('Invalid --timeout: expected a positive number of milliseconds.');
        process.exit(1);
      }
      options.timeoutMs = value;
    } else if (arg === '--ref') {
      const value = args[++i];
      if (!value) {
        console.error('Invalid --ref: expected an element ref such as e12.');
        process.exit(1);
      }
      options.ref = value;
    } else if (arg === '--selector') {
      const value = args[++i];
      if (!value) {
        console.error('Invalid --selector: expected a CSS selector.');
        process.exit(1);
      }
      options.selector = value;
    } else if (arg === '--chars') {
      const value = Number(args[++i]);
      if (!Number.isFinite(value) || value <= 0) {
        console.error('Invalid --chars: expected a positive number.');
        process.exit(1);
      }
      options.chars = value;
    } else if (arg === '--page') {
      const value = Number(args[++i]);
      if (!Number.isFinite(value) || value < 0) {
        console.error('Invalid --page: expected a non-negative offset.');
        process.exit(1);
      }
      options.page = value;
    } else if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else if (arg.startsWith('--')) {
      console.error(`Unknown option: ${arg}`);
      printUsage();
      process.exit(1);
    } else {
      positionals.push(arg);
    }
  }

  return { options, positionals };
}

function reportPartial(response: GeminiResponse): void {
  if (response.partial) {
    console.error(
      '[timepass CLI] Warning: response is partial — the observer timed out before Gemini finished.',
    );
  }
}

async function main() {
  const args = process.argv.slice(2);

  if (args.length === 0 || args[0] === '--help' || args[0] === '-h' || args[0] === 'help') {
    printUsage();
    process.exit(args.length === 0 ? 1 : 0);
  }

  const command = args[0];
  const { options, positionals } = parseCliOptions(args.slice(1));
  const argument = positionals[0];

  // Validate before connecting: a typo should fail instantly, not after the
  // bridge's 10s extension-wait.
  const COMMANDS = new Set([
    'ask', 'stream', 'history', 'select-history', 'screenshot', 'dom-dump', 'capture-response',
    'cookies-get', 'cookies-restore', 'ask-with-files', 'file-upload',
    'tab-list', 'tab-create', 'tab-close', 'tab-switch', 'tab-groups',
    'click-button', 'get-page-info',
    'site',
  ]);
  if (!COMMANDS.has(command)) {
    console.error(`Unknown command: ${command}`);
    printUsage();
    process.exit(1);
  }

  const adapter = new GeminiAdapter({
    model: options.model ?? 'flash',
    newChat: options.newChat ?? false,
    timeoutMs: options.timeoutMs,
  });

  console.log('Connecting to Gemini extension...');
  await adapter.connect();

  switch (command) {
    case 'ask': {
      if (!argument) {
        console.error('Error: please provide a prompt. Example: timepass ask "What is TypeScript?"');
        process.exit(1);
      }

      const response = await adapter.ask(argument);
      reportPartial(response);
      console.log(response.text);
      fs.writeFileSync('response.md', response.text, 'utf-8');
      break;
    }

    case 'stream': {
      if (!argument) {
        console.error('Error: please provide a prompt. Example: timepass stream "Write a poem"');
        process.exit(1);
      }

      const response = await adapter.stream(argument, {
        onChunk: (chunk) => process.stdout.write(chunk.delta),
      });
      process.stdout.write('\n');
      reportPartial(response);
      fs.writeFileSync('response.md', response.text, 'utf-8');
      break;
    }

    case 'history': {
      const history = await adapter.listHistory();
      console.log('\nRecent conversations:');
      history.forEach((item, index) => {
        console.log(`${index + 1}. ${item.title} - ${item.url}`);
      });
      if (history.length === 0) {
        console.log('(No conversations found in sidebar)');
      }
      fs.writeFileSync('history.json', JSON.stringify(history, null, 2), 'utf-8');
      break;
    }

    case 'select-history': {
      if (!argument) {
        console.error('Error: please provide a conversation title to select.');
        console.log('Example: timepass select-history "My Conversation Title"');
        process.exit(1);
      }
      await adapter.selectHistory({ title: argument });
      console.log(`Selected conversation: "${argument}"`);
      break;
    }

    case 'screenshot': {
      const dataUrl = await adapter.captureScreenshot();
      const outputPath = 'screenshot.png';
      const base64Data = dataUrl.replace(/^data:image\/png;base64,/, '');
      fs.writeFileSync(outputPath, base64Data, 'base64');
      console.log(`Screenshot saved: ${outputPath}`);
      break;
    }

    case 'dom-dump': {
      const outline = await adapter.dumpDom(argument);
      console.log(JSON.stringify(outline, null, 2));
      fs.writeFileSync('dom-tree.json', JSON.stringify(outline, null, 2), 'utf-8');
      break;
    }

    case 'capture-response': {
      const format = argument || 'json';
      const extensions: Record<string, string> = { json: 'json', html: 'html', markdown: 'md', text: 'txt', pdf: 'pdf' };
      if (!extensions[format]) throw new Error('Invalid format; use json, html, markdown, text, or pdf.');
      const outputPath = positionals[1] || `response-capture.${extensions[format]}`;
      if (format === 'pdf') {
        const { pdf, warnings } = await adapter.captureResponsePdf();
        fs.writeFileSync(outputPath, pdf, { mode: 0o600 });
        for (const warning of warnings) console.error(`[timepass CLI] Warning: ${warning}`);
      } else {
        const result = await adapter.captureResponse();
        const content = format === 'json' ? JSON.stringify(result, null, 2) : result[format as 'html' | 'markdown' | 'text'];
        fs.writeFileSync(outputPath, content, { encoding: 'utf-8', mode: 0o600 });
        for (const warning of result.warnings) console.error(`[timepass CLI] Warning: ${warning}`);
      }
      console.log(`Response capture saved: ${outputPath}`);
      break;
    }

    case 'cookies-get': {
      if (!argument) {
        console.error('Error: please provide a domain. Example: timepass cookies-get gemini.google.com');
        process.exit(1);
      }
      const cookies = await adapter.getCookies(argument);
      const outputPath = 'cookies.json';
      fs.writeFileSync(outputPath, JSON.stringify(cookies, null, 2), {
        encoding: 'utf-8',
        mode: 0o600,
      });
      console.log(`Cookies for ${argument} saved to ${outputPath} (contains secrets — file created with mode 600).`);
      break;
    }

    case 'cookies-restore': {
      const domain = positionals[0];
      const filePath = positionals[1];
      if (!domain || !filePath) {
        console.error('Error: please provide a domain and a cookie file path.');
        console.log('Example: timepass cookies-restore gemini.google.com cookies.json');
        process.exit(1);
      }
      await adapter.restoreCookies(domain, JSON.parse(fs.readFileSync(filePath, 'utf-8')));
      console.log(`Cookies restored for ${domain}.`);
      break;
    }

    case 'ask-with-files': {
      const query = positionals[0];
      const filePaths = positionals.slice(1);

      if (!query || filePaths.length === 0) {
        console.error('Error: please provide a query and at least one file path.');
        console.log('Example: timepass ask-with-files "What is in this file?" test.txt');
        process.exit(1);
      }

      const response = await adapter.askWithFiles(query, filePaths);
      reportPartial(response);
      console.log(response.text);
      fs.writeFileSync('response.md', response.text, 'utf-8');
      break;
    }

    case 'file-upload': {
      if (!argument) {
        console.error('Error: please provide a file path.');
        process.exit(1);
      }
      await adapter.uploadFile({ filePath: argument });
      console.log('File uploaded successfully.');
      break;
    }

    case 'tab-list': {
      const tabs = await adapter.listTabs();
      console.log('\nOpen tabs:');
      tabs.forEach((tab, index) => {
        console.log(`${index + 1}. [${tab.tabId}] ${tab.title} - ${tab.url}`);
      });
      break;
    }

    case 'tab-create': {
      if (!argument) {
        console.error('Error: please provide a URL to open.');
        process.exit(1);
      }
      const tab = await adapter.createTab(argument);
      console.log(`Tab created: [${tab.tabId}] ${tab.url}`);
      break;
    }

    case 'tab-close': {
      if (!argument || isNaN(Number(argument))) {
        console.error('Error: please provide a valid tab ID.');
        process.exit(1);
      }
      await adapter.closeTab(Number(argument));
      console.log(`Tab ${argument} closed.`);
      break;
    }

    case 'tab-switch': {
      if (!argument || isNaN(Number(argument))) {
        console.error('Error: please provide a valid tab ID.');
        process.exit(1);
      }
      await adapter.switchTab(Number(argument));
      console.log(`Switched to tab ${argument}.`);
      break;
    }

    case 'tab-groups': {
      const groups = await adapter.listGroups();
      console.log('\nTab groups:');
      groups.forEach((group, index) => {
        console.log(`${index + 1}. [${group.groupId}] ${group.title} (${group.tabCount} tabs, ${group.color})`);
      });
      break;
    }

    case 'click-button': {
      if (!argument) {
        console.error('Error: please provide a CSS selector.');
        console.log('Example: timepass click-button "button[aria-label="Send"]"');
        process.exit(1);
      }
      const result = await adapter.clickButton(argument);
      console.log(`Clicked button successfully:`, JSON.stringify(result));
      break;
    }

    case 'get-page-info': {
      const info = await adapter.getPageInfo();
      console.log(`Title: ${info.title}`);
      console.log(`URL: ${info.url}`);
      console.log(`Domain: ${info.domain}`);
      break;
    }

    case 'site': {
      // Universal site control shares the same bridge and driver as the Gemini
      // tools: BrowserClient is a typed facade over executeAction, so nothing
      // here needs a second connection.
      const client: BrowserClient = adapter.browser();
      const sub = positionals[0];
      const rest = positionals.slice(1);

      if (!sub) {
        console.error('Error: site needs a subcommand. Try: site open <url>, site read, site snapshot, site click --ref eN');
        process.exit(1);
      }

      switch (sub) {
        case 'status': {
          const caps = await client.capabilities();
          console.log(`universal mode: ${caps.universalEnabled ? 'on' : 'off'}`);
          console.log(`extension: v${caps.version}, tiers: ${caps.tiers.join(', ') || '(none)'}`);
          console.log(`cdp: ${caps.cdpAvailable ? 'available' : 'unavailable'}`);
          console.log(`attached tabs: ${caps.attachedTabs.join(', ') || '(none)'}`);
          console.log(`granted origins: ${caps.grantedOrigins.join(', ') || '(none)'}`);
          break;
        }

        case 'open': {
          const url = rest[0];
          if (!url) {
            console.error('Error: site open needs a URL.');
            process.exit(1);
          }
          const opened = await client.open({ url, newTab: options.newTab === true, waitUntil: 'dom' });
          console.log(`Opened ${opened.url} in tab ${opened.tabId} (${opened.status}, ${opened.readyMs}ms)`);
          if (opened.title) console.log(opened.title);
          break;
        }

        case 'read': {
          const url = rest[0] && /^https?:\/\//.test(rest[0]) ? rest[0] : undefined;
          if (url) await client.open({ url });
          const result = await client.read({ selector: options.selector, maxChars: options.chars, offset: options.page });
          console.log(result.markdown);
          if (result.nextOffset !== null) {
            console.error(`[timepass CLI] truncated at ${result.chars}/${result.totalChars} chars; continue with --page ${result.nextOffset}`);
          }
          break;
        }

        case 'nav': {
          const url = rest[0];
          if (!url) {
            console.error('Error: site nav needs a URL.');
            process.exit(1);
          }
          // The destination is gated by the worker too: a granted site cannot be
          // used to drive an ungranted one.
          const result = await client.nav({ url, waitUntil: 'dom' });
          console.log(`Navigated to ${result.url} (tab ${result.tabId}, ${result.status})`);
          if (result.title) console.log(result.title);
          break;
        }

        case 'snapshot': {
          const url = rest[0] && /^https?:\/\//.test(rest[0]) ? rest[0] : undefined;
          if (url) await client.open({ url });
          const snapshot = await client.snapshot({ selector: options.selector });
          console.log(`# ${snapshot.title} — ${snapshot.url} (generation ${snapshot.generation})`);
          for (const ref of snapshot.refs) {
            const state = ref.state ? ` ${Object.entries(ref.state).map(([k, v]) => `[${k}=${v}]`).join('')}` : '';
            const value = ref.value ? ` value="${ref.value}"` : '';
            console.log(`[ref=${ref.ref}] ${ref.role}${ref.name ? ` "${ref.name}"` : ''}${state}${value}`);
          }
          if (snapshot.refs.length === 0) console.log('(no interactive elements)');
          for (const gap of snapshot.gaps || []) console.error(`[timepass CLI] gap: ${gap}`);
          if (snapshot.truncated) console.error(`[timepass CLI] truncated after ${snapshot.visited} nodes`);
          break;
        }

        case 'click': {
          if (!options.ref && !options.selector) {
            console.error('Error: site click needs --ref eN (from site snapshot) or --selector css.');
            process.exit(1);
          }
          const result = await client.click({ ref: options.ref, selector: options.selector });
          console.log(`clicked (tier=${result.tier}, native=${result.native}, changed=${result.changed}) on ${result.url}`);
          break;
        }

        case 'type': {
          const text = rest.join(' ');
          if (!options.ref && !options.selector) {
            console.error('Error: site type needs --ref eN or --selector css.');
            process.exit(1);
          }
          if (!text) {
            console.error('Error: site type needs the text to type.');
            process.exit(1);
          }
          const result = await client.type({ text, ref: options.ref, selector: options.selector });
          console.log(`typed (tier=${result.tier}, changed=${result.changed})`);
          break;
        }

        case 'press': {
          const key = rest[0];
          if (!key) {
            console.error('Error: site press needs a key, e.g. Enter.');
            process.exit(1);
          }
          const result = await client.press({ key, ref: options.ref, selector: options.selector });
          console.log(`pressed ${key} (changed=${result.changed})`);
          break;
        }

        case 'eval': {
          const expression = rest.join(' ');
          if (!expression) {
            console.error('Error: site eval needs a JavaScript expression.');
            process.exit(1);
          }
          const result = await client.eval({ expression });
          console.log(JSON.stringify(result.value, null, 2));
          break;
        }

        case 'tabs': {
          const scope = (rest[0] as 'attached' | 'all' | 'mine') || 'attached';
          const { tabs } = await client.tabs({ scope });
          if (tabs.length === 0) console.log(`(no ${scope} tabs)`);
          for (const tab of tabs) {
            const marks = [tab.attached ? 'attached' : 'detached', tab.granted ? 'granted' : 'no-grant', tab.mine ? 'agent' : 'user'];
            console.log(`[${tab.id}] ${tab.title || tab.url} — ${tab.url} (${marks.join(', ')})`);
          }
          break;
        }

        case 'attach': {
          const tabId = rest[0] ? Number(rest[0]) : undefined;
          if (rest[0] && !Number.isFinite(tabId)) {
            console.error('Error: site attach needs a numeric tab id or a URL.');
            process.exit(1);
          }
          const result = await client.attach({ tabId, url: tabId ? undefined : rest[0] });
          console.log(`attached: ${result.attached.join(', ') || '(none)'}`);
          break;
        }

        case 'detach': {
          const tabId = rest[0] ? Number(rest[0]) : undefined;
          const result = await client.detach(tabId);
          console.log(`attached: ${result.attached.join(', ') || '(none)'}`);
          break;
        }

        default:
          console.error(`Unknown site subcommand: ${sub}`);
          printUsage();
          process.exit(1);
      }
      break;
    }

    default:
      console.error(`Unknown command: ${command}`);
      printUsage();
      process.exit(1);
  }

  await adapter.close();
}

main().catch((error) => {
  if (error instanceof PageActionError) {
    // Typed page failures get an actionable line, not a stack-trace message.
    const { code, message, hint, origin } = error;
    console.error(`Error (${code}): ${message}`);
    if (origin) console.error(`  origin: ${origin}`);
    if (hint) console.error(`  hint: ${hint}`);
    process.exit(1);
  }
  console.error('Error:', error instanceof Error ? error.message : error);
  process.exit(1);
});
