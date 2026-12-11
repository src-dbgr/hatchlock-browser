import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/', 'node_modules/', 'coverage/'] },
  js.configs.recommended,
  {
    files: ['scripts/**/*.mjs', 'eslint.config.js'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['**/*.ts'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
      globals: { ...globals.browser },
    },
    rules: {
      // the extension logs nothing (concept 8): no message content, URL, title or username ever reaches a console
      'no-console': 'error',
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      'no-restricted-properties': ['error',
        { object: 'document', property: 'write', message: 'Never write markup.' },
        { property: 'innerHTML', message: 'Use textContent: vault and page text is never markup.' },
        { property: 'outerHTML', message: 'Use textContent: vault and page text is never markup.' },
        { property: 'insertAdjacentHTML', message: 'Use textContent: vault and page text is never markup.' },
      ],
      'no-restricted-globals': ['error',
        { name: 'localStorage', message: 'Secrets and candidates are never stored.' },
        { name: 'sessionStorage', message: 'Secrets and candidates are never stored.' },
        { name: 'fetch', message: 'The extension makes no network requests.' },
        { name: 'XMLHttpRequest', message: 'The extension makes no network requests.' },
        { name: 'WebSocket', message: 'The extension makes no network requests.' },
      ],
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
    },
  },
  {
    // the page scripts take methods and accessors from the prototypes on purpose and call them with .call
    // (DOM clobbering, concept 7.2)
    files: ['src/page/inject.ts', 'src/page/fields.ts', 'src/page/dom.ts'],
    rules: { '@typescript-eslint/unbound-method': 'off' },
  },
  {
    files: ['test/**/*.ts'],
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-floating-promises': 'off',
      '@typescript-eslint/require-await': 'off',
      '@typescript-eslint/unbound-method': 'off',
      '@typescript-eslint/no-unnecessary-condition': 'off',
      'no-restricted-properties': 'off',
      // the self-containment test of the injected functions evaluates their serialised source, as the browser does
      'no-new-func': 'off',
      '@typescript-eslint/no-implied-eval': 'off',
    },
  },
);
