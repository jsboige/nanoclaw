import globals from 'globals'
import pluginJs from '@eslint/js'
import tseslint from 'typescript-eslint'
import noCatchAll from 'eslint-plugin-no-catch-all'

export default [
  { ignores: ['node_modules/', 'dist/', 'container/', 'groups/'] },
  { files: ['src/**/*.{js,ts}'] },
  {
    languageOptions: {
      globals: globals.node,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  pluginJs.configs.recommended,
  ...tseslint.configs.recommended,
  {
    plugins: { 'no-catch-all': noCatchAll },
    rules: {
      'preserve-caught-error': ['error', { requireCatchParameter: true }],
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          args: 'all',
          argsIgnorePattern: '^_',
          caughtErrors: 'all',
          caughtErrorsIgnorePattern: '^_',
          destructuredArrayIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          ignoreRestSiblings: true,
        },
      ],
      'no-catch-all/no-catch-all': 'warn',
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
    },
  },
  {
    // [PATCH-myia #61] Paths the fork does not own: the channel adapters that
    // `/add-<channel>` copies from the registry branch, and the OneCLI
    // provider payload that `/add-onecli` copies. A fix written into those
    // files is overwritten by the next skill refresh, so the promise rules
    // are reported as warnings there instead of blocking CI. The findings
    // themselves are upstream's to fix in the registry branch — see PATCHES.md
    // for the one that is a real bug (`hasAnyOwner()` awaited as a boolean in
    // the Telegram pairing interceptor: the owner promotion never fires).
    files: [
      'src/channels/telegram.ts',
      'src/channels/telegram-pairing.test.ts',
      'src/gateway-providers/onecli-files.ts',
    ],
    rules: {
      '@typescript-eslint/no-floating-promises': 'warn',
      '@typescript-eslint/no-misused-promises': 'warn',
      'no-unsafe-finally': 'warn',
    },
  },
]
