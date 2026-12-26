import js from '@eslint/js'
import tseslint from 'typescript-eslint'

export default [
  {
    ignores: [
      '.cache/**',
      'experiments/preview-02/.cache/**',
      'experiments/preview-02/node_modules/**',
      'dist/**',
      'release/**',
      'coverage/**',
      'test-results/**',
      'playwright-report/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['experiments/preview-02/**/*.{js,mjs,cjs,jsx}'],
    languageOptions: {
      parserOptions: { ecmaFeatures: { jsx: true } },
      globals: Object.fromEntries(
        [
          'URL',
          'TextEncoder',
          'TextDecoder',
          'AbortSignal',
          'AbortController',
          'Response',
          'Headers',
          'fetch',
          'crypto',
          'structuredClone',
          'console',
          'setTimeout',
          'clearTimeout',
          'setInterval',
          'clearInterval',
        ].map((name) => [name, 'readonly']),
      ),
    },
    rules: { 'no-eval': 'error', 'no-new-func': 'error' },
  },
  {
    files: [
      'experiments/preview-02/{ui,markdown}/**/*.{jsx,mjs}',
      'experiments/preview-02/tests/ui.mjs',
    ],
    languageOptions: {
      globals: { document: 'readonly', window: 'readonly', innerWidth: 'readonly' },
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-require-imports': 'error',
      'no-eval': 'error',
    },
  },
]
