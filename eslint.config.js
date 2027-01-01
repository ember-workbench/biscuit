import js from '@eslint/js'
import emberTemplates from 'eslint-plugin-ember/configs/template-lint-migration'
import ember from 'eslint-plugin-ember/recommended'
import globals from 'globals'
import tseslint from 'typescript-eslint'

// The Ember packages and apps.
const emberFiles = [
  'packages/ember',
  'packages/marquetry',
  'test-app',
  'docs-app/app',
  'docs-app/tests',
].map(folder => `${folder}/**/*.{ts,gts}`)

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/declarations/**',
      '**/.generated/**',
      // The registry of the copy CLI: build output, copies of packages/*/src.
      'packages/cli/registry/**',
      // Ember build tooling, kept as ember-cli generates it.
      'test-app/config/**',
      'test-app/*.{mjs,cjs}',
      'docs-app/config/**',
      'docs-app/*.{mjs,cjs}',
      '**/*.d.ts',
      '.claude/**',
      'docs/**',
      // The site assembled for a local preview (CONTRIBUTING.md, The website).
      '_site/**',
      'scripts/release-kit/**',
      // The shared Ember Workbench footer, written by scripts/workbench-footer/footer.mjs.
      'scripts/workbench-footer/**',
      'docs-app/app/components/workbench-footer.gts',
      'docs-app/app/components/workbench-header.gts',
      // The Rails and Django clients: no JavaScript of ours, and the installed gems and the venv.
      'ruby/**',
      'python/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    files: ['packages/*/src/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "BinaryExpression > UnaryExpression[operator='typeof']",
          message: 'Check types with @sindresorhus/is (isString, isFunction, …), not typeof.',
        },
      ],
    },
  },
  {
    // Tests and build tooling are outside the publishable projects on purpose, so type-aware
    // linting is pointed at a project that includes them.
    files: [
      '*.config.ts',
      'eslint.config.js',
      'packages/*/tsup.config.ts',
      'packages/*/vitest.config.ts',
      'packages/*/rollup.config.mjs',
      'packages/*/tests/**/*.ts',
      'scripts/*.mjs',
      // The Ember addon's entry point: plain JS that Ember's build loads.
      'packages/*/addon-main.cjs',
      // The committed bin files: plain JS that imports the built output.
      'packages/*/bin/*.js',
      // The copy CLI: plain Node ESM, with no build.
      'packages/cli/**/*.mjs',
    ],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: './tsconfig.tools.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    // ember-cli loads addon-main.cjs with require(), so it is CommonJS.
    files: ['packages/*/addon-main.cjs'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: { require: 'readonly', module: 'writable', __dirname: 'readonly' },
    },
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  {
    files: ['scripts/*.mjs', 'packages/cli/**/*.mjs'],
    languageOptions: {
      globals: { console: 'readonly', fetch: 'readonly', process: 'readonly' },
    },
  },
  // The Ember packages: `.gts` needs the Ember parser. These rules do not use type information.
  ...[ember.configs.base, ember.configs.gts].map(config => ({ ...config, files: emberFiles })),
  // The rules of ember-template-lint, as rules of eslint-plugin-ember.
  ...emberTemplates.map(config => ({ ...config, files: emberFiles })),
  {
    files: emberFiles,
    languageOptions: {
      parser: ember.parser,
      parserOptions: { projectService: false, project: null },
      globals: globals.browser,
    },
  },
  {
    // The code sample in `<pre>` aligns its comments with spaces. They are not the layout of the page.
    files: ['docs-app/app/templates/{quick-start,write-a-connector}.gts'],
    rules: { 'ember/template-no-whitespace-for-layout': 'off' },
  },
)
