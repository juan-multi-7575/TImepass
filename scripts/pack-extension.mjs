#!/usr/bin/env node
// Package the unpacked extension as a zip for a Chrome Web Store upload or a
// hand-off to a tester.
//
// Only files the extension actually ships go in: the test specs, the side-panel
// stylesheet's sources and the packaging script itself are excluded, and the
// list is derived from manifest.json plus the files background.js imports, so a
// new helper cannot be forgotten.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const ext = join(root, 'extension');
const manifest = JSON.parse(readFileSync(join(ext, 'manifest.json'), 'utf8'));

/** Files that exist in extension/ but must never ship. */
const EXCLUDE = [/\.test\.js$/, /^skills\//, /^pack-extension/, /\.map$/];

/** Resolve a manifest path (relative to extension/) into the file list. */
const files = new Set(['manifest.json']);

const addReference = (reference) => {
  if (typeof reference !== 'string' || !reference) return;
  if (/^https?:/.test(reference)) return; // remote, not packaged
  const clean = reference.split('#')[0].split('?')[0];
  if (!clean || EXCLUDE.some((pattern) => pattern.test(clean))) return;
  const absolute = join(ext, clean);
  try {
    statSync(absolute);
    files.add(clean);
  } catch {
    // A manifest entry may point at a directory (web_accessible_resources do);
    // expand it rather than silently dropping it.
    try {
      for (const entry of readdirSync(absolute)) files.add(join(clean, entry));
    } catch {
      // Not a real path: the manifest is the source of truth, so report it.
      console.warn(`warning: manifest references a missing file: ${clean}`);
    }
  }
};

for (const script of manifest.content_scripts || []) {
  for (const js of script.js || []) addReference(js);
  for (const css of script.css || []) addReference(css);
}
for (const resource of manifest.web_accessible_resources || []) {
  for (const item of resource.resources || []) addReference(item);
}
for (const entry of Object.values(manifest.icons || {})) addReference(entry);
addReference(manifest.background && manifest.background.service_worker);
if (manifest.side_panel) addReference(manifest.side_panel.default_path);
addReference(manifest.action && manifest.action.default_popup);
addReference(manifest.options_page);
addReference(manifest.options_ui && manifest.options_ui.page);

/** Follow importScripts() and ES module imports inside the packaged scripts. */
const followImports = () => {
  for (const file of [...files]) {
    if (!file.endsWith('.js')) continue;
    const body = readFileSync(join(ext, file), 'utf8');
    for (const match of body.matchAll(/importScripts\(([^)]*)\)/g)) {
      for (const quoted of match[1].matchAll(/["']([^"']+)["']/g)) addReference(quoted[1]);
    }
    for (const match of body.matchAll(/from\s+["']\.\/([^"']+)["']/g)) addReference(match[1]);
    for (const match of body.matchAll(/<script[^>]+src=["']([^"']+)["']/g)) addReference(match[1]);
    // Programmatic injection: chrome.scripting.executeScript({ files: [...] }).
    // These are never named in the manifest, so they are easy to forget.
    for (const match of body.matchAll(/files:\s*\[([^\]]*)\]/g)) {
      for (const quoted of match[1].matchAll(/["']([^"']+)["']/g)) addReference(quoted[1]);
    }
  }
};
followImports();
// HTML pages pull scripts and styles; resolve those too.
for (const file of [...files]) {
  if (!file.endsWith('.html')) continue;
  const body = readFileSync(join(ext, file), 'utf8');
  for (const match of body.matchAll(/(?:src|href)=["']([^"'#?]+)["']/g)) addReference(match[1]);
}

const list = [...files].sort();
const version = manifest.version || '0.0.0';
const out = join(root, `timepass-extension-${version}.zip`);
execFileSync('zip', ['-q', '-X', out, ...list], { cwd: ext });
const bytes = statSync(out).size;
console.log(`packed ${list.length} files -> ${out} (${(bytes / 1024).toFixed(1)} KiB)`);
for (const file of list) console.log('  ' + file);
