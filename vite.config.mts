import { defineConfig } from 'vite'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  root: 'src/ui',
  base: './',
  // Resolve character references with a table, not a detached HTML element.
  resolve: {
    alias: [
      {
        find: /^decode-named-character-reference$/,
        replacement: fileURLToPath(import.meta.resolve('decode-named-character-reference')),
      },
    ],
  },
  build: { outDir: '../../dist/ui', emptyOutDir: true },
})
