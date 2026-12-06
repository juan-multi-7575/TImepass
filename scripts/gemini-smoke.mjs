#!/usr/bin/env node
// Opt-in live check. Run `npm run build` first and load the extension in a
// logged-in Chrome session. With no --send, this never submits a prompt.
import { performance } from 'node:perf_hooks';
import { GeminiAdapter } from '../dist/index.js';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('Usage: node scripts/gemini-smoke.mjs [--send "prompt"] [--pdf]');
  process.exit(0);
}
let prompt;
let pdf = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--send' && args[i + 1] && !args[i + 1].startsWith('--')) prompt = args[++i];
  else if (args[i] === '--pdf') pdf = true;
  else throw new Error(`Invalid argument: ${args[i]}`);
}
const adapter = new GeminiAdapter();
const ms = start => Math.round(performance.now() - start);
try {
  let start = performance.now();
  await adapter.connect();
  const result = { connectMs: ms(start) };
  if (prompt) {
    start = performance.now();
    let firstDeltaMs;
    const answer = await adapter.stream(prompt, { onChunk: () => { firstDeltaMs ??= ms(start); } });
    result.turnMs = ms(start);
    result.firstDeltaMs = firstDeltaMs ?? null;
    result.partial = answer.partial;
    result.answerCharacters = answer.text.length;
  }
  start = performance.now();
  const capture = await adapter.captureResponse();
  result.captureMs = ms(start);
  result.nodes = capture.nodeCount;
  result.markdownCharacters = capture.markdown.length;
  result.generating = capture.generating;
  result.warnings = capture.warnings;
  if (pdf) {
    start = performance.now();
    const output = await adapter.captureResponsePdf();
    result.pdfMs = ms(start);
    result.pdfBytes = output.pdf.length;
    result.pdfWarnings = output.warnings;
  }
  // Never print the prompt, conversation URL, response text or PDF bytes.
  console.log(JSON.stringify(result, null, 2));
} finally {
  await adapter.close();
}
