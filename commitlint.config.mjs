export default {
  extends: ['@commitlint/config-conventional'],
  rules: {
    // Room for a scope plus a readable subject, without turning the log into
    // an essay.
    'header-max-length': [2, 'always', 90],
    // Prose in commit bodies follows the same rule as the docs: no em dash.
    'body-max-line-length': [2, 'always', 100],
  },
};
