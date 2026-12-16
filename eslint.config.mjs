import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const sourceFiles = [
  'apps/backend/server/**/*.{js,mjs}',
  'apps/backend/scripts/**/*.{js,mjs}',
  'apps/frontend/app/**/*.{ts,tsx}',
  'apps/frontend/src/**/*.{ts,tsx}',
  'apps/frontend/scripts/**/*.{js,mjs}',
  'packages/api-contract/src/**/*.{js,mjs}',
  'scripts/**/*.{js,mjs}'
];

export default tseslint.config(
  {
    ignores: [
      '**/.next/**',
      '**/dist/**',
      '**/node_modules/**',
      '**/coverage/**',
      '**/data/**'
    ]
  },
  {
    files: sourceFiles.filter((pattern) => pattern.includes('{js,mjs}')),
    ...js.configs.recommended,
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: globals.node
    },
    rules: {
      ...js.configs.recommended.rules,
      'no-console': 'off',
      'no-unused-vars': 'off'
    }
  },
  ...tseslint.configs.recommended.map((config) => ({
    ...config,
    files: sourceFiles.filter((pattern) => pattern.includes('{ts,tsx}'))
  })),
  {
    files: sourceFiles.filter((pattern) => pattern.includes('{ts,tsx}')),
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node
      }
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': 'off'
    }
  }
);
