const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  {
    files: ['extension/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: {
        ...globals.browser,
        ...globals.webextensions,
        chrome: 'readonly',
        process: 'readonly',
        Buffer: 'readonly',
        __dirname: 'readonly',
        __filename: 'readonly',
        require: 'readonly',
        module: 'readonly',
        console: 'readonly',
        setTimeout: 'readonly',
        setInterval: 'readonly',
        clearTimeout: 'readonly',
        clearInterval: 'readonly',
        Promise: 'readonly',
        JSON: 'readonly',
        Math: 'readonly',
        String: 'readonly',
        Number: 'readonly',
        Array: 'readonly',
        Object: 'readonly',
        Error: 'readonly',
        TypeError: 'readonly',
        Blob: 'readonly',
        File: 'readonly',
        DataTransfer: 'readonly',
        DragEvent: 'readonly',
        MouseEvent: 'readonly',
        KeyboardEvent: 'readonly',
        Event: 'readonly',
        InputEvent: 'readonly',
        document: 'readonly',
        window: 'readonly',
        WebSocket: 'readonly',
        importScripts: 'readonly',
        fetch: 'readonly',
        AbortController: 'readonly',
        atob: 'readonly',
        btoa: 'readonly',
        TextEncoder: 'readonly',
        TextDecoder: 'readonly',
        Uint8Array: 'readonly',
        ArrayBuffer: 'readonly',
        isNaN: 'readonly',
        parseInt: 'readonly',
        parseFloat: 'readonly',
      },
    },
    rules: {
      ...js.configs.recommended.rules,
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      'no-redeclare': 'error',
      'no-dupe-keys': 'error',
      'no-undef': 'error',
      'prefer-const': 'warn',
      'no-var': 'error',
      'no-throw-literal': 'error',
      'prefer-promise-reject-errors': 'error',
    },
  },
  {
    // Co-located vitest specs are ES modules even though the extension files
    // they cover are classic scripts.
    files: ['extension/**/*.test.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.node,
      },
    },
  },
];

// --- TypeScript sources (src/**) -------------------------------------------
// Type-aware rules are intentionally NOT enabled here: tsc --noEmit already
// provides full type checking, and duplicating it in lint doubles the cost.
// These blocks add syntax-level safety net + unused-variable detection.
const tseslint = require('typescript-eslint');

module.exports.push(
  {
    files: ['src/**/*.ts'],
    plugins: { '@typescript-eslint': tseslint.plugin },
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { ecmaVersion: 2022, sourceType: 'module' },
      globals: { ...globals.node },
    },
    rules: {
      ...js.configs.recommended.rules,
      // The TS-aware variant replaces the base rule (which misfires on types).
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      'no-undef': 'off', // tsc already flags undefined identifiers
      'no-redeclare': 'off',
      'prefer-const': 'warn',
      'no-var': 'error',
      'no-throw-literal': 'error',
    },
  },
  {
    // dsh-plugin runs on plain Node ESM — no DOM, module sourceType.
    files: ['dsh-plugin/src/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: {
      ...js.configs.recommended.rules,
      // ignoreRestSiblings: the `const { a, ...rest } = obj` omit idiom.
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', ignoreRestSiblings: true }],
      'no-undef': 'error',
      'prefer-const': 'warn',
      'no-var': 'error',
      'no-throw-literal': 'error',
    },
  },
);
