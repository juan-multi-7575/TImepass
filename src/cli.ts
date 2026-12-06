#!/usr/bin/env node
import fs from 'fs';
import { GeminiAdapter, GeminiResponse } from './index.js';

const VALID_MODELS = ['flash', 'pro', 'thinking'] as const;
type Model = (typeof VALID_MODELS)[number];

interface CliOptions {
  model?: Model;
  newChat?: boolean;
  timeoutMs?: number;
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

Options (place before or after arguments):
  --model <flash|pro|thinking>   Select Gemini model variant (default: flash).
  --new-chat                     Open a fresh Gemini conversation.
  --timeout <ms>                 Timeout budget for a turn (default: 60000).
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
    } else if (arg === '--timeout') {
      const value = Number(args[++i]);
      if (!Number.isFinite(value) || value <= 0) {
        console.error('Invalid --timeout: expected a positive number of milliseconds.');
        process.exit(1);
      }
      options.timeoutMs = value;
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

    default:
      console.error(`Unknown command: ${command}`);
      printUsage();
      process.exit(1);
  }

  await adapter.close();
}

main().catch((error) => {
  console.error('Error:', error instanceof Error ? error.message : error);
  process.exit(1);
});
