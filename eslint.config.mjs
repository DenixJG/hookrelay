import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', '**/coverage/**'] },
  js.configs.recommended,
  {
    // Type aware rules only for TypeScript. Pointing them at this config file
    // would fail, since it belongs to no tsconfig.
    files: ['**/*.ts'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    // Fastify's typed plugin contract is an async function, so a plugin that only
    // registers routes has nothing to await. The signature is imposed from
    // outside, not a mistake in the plugin.
    files: ['apps/*/src/routes/*.ts'],
    rules: { '@typescript-eslint/require-await': 'off' },
  },
  {
    // The whole point of steadyq is that it does not know about hookrelay.
    // If this rule ever needs an exception, the extraction was a fiction.
    files: ['packages/steadyq/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/apps/**', 'hookrelay', 'hookrelay/*'],
              message: 'steadyq must not depend on hookrelay.',
            },
          ],
        },
      ],
    },
  },
);
