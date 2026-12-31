import { transform } from 'esbuild'
import { defineConfig } from 'vitest/config'

// Vite 8 leaves TC39 decorators in place, and Node cannot parse them. So esbuild lowers each
// file that uses a decorator first. (Copied from the Switchyard core package.)
export default defineConfig({
  plugins: [
    {
      name: 'lower-decorators',
      enforce: 'pre',
      async transform(code, id) {
        if (!/\.ts$/.test(id) || !/^\s*@\w/m.test(code)) return null
        const out = await transform(code, {
          loader: 'ts',
          target: 'es2022',
          sourcefile: id,
          sourcemap: true,
          tsconfigRaw: {
            compilerOptions: { experimentalDecorators: false, useDefineForClassFields: true },
          },
        })
        return { code: out.code, map: out.map }
      },
    },
  ],
  test: { include: ['tests/**/*.test.ts'] },
})
