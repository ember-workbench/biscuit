// Prism has no grammar for a .gts file, and it does not know npx. The guide loads this file
// after Prism: a <template> in TypeScript, and npx and the flags in a shell command.
if (window.Prism) {
  const { languages } = window.Prism
  languages.insertBefore('typescript', 'comment', {
    template: {
      pattern: /<template>[\s\S]*?<\/template>/,
      greedy: true,
      inside: {
        mustache: {
          pattern: /\{\{[\s\S]*?\}\}/,
          inside: {
            string: /"[^"]*"|'[^']*'/,
            keyword: /[#/](?:if|each|let|in-element)\b|\b(?:else|if|unless|yield|as)\b/,
            boolean: /\b(?:true|false)\b/,
            function: { pattern: /(\{\{|\()[\w-]+/, lookbehind: true },
          },
        },
        tag: /<\/?[\w:.-]+|\/?>/,
        'attr-name': /@?[\w-]+(?==)/,
        string: /"[^"]*"/,
      },
    },
  })
  languages.insertBefore('bash', 'function', {
    npx: { pattern: /(^|[\s;|&])npx\b/, lookbehind: true, alias: 'function' },
    flag: { pattern: /(\s)--?[a-zA-Z][\w-]*/, lookbehind: true, alias: 'number' },
  })
}
