import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

// Tesseract 7 builds the model filenames from the language codes. Serve the
// same allowlist in dev and production. The service worker only precaches the
// top level of assets/, so opening the editor never downloads the OCR models.
function localOcr(): Plugin {
  const resolve = createRequire(import.meta.url).resolve
  const files = new Map<string, string>([
    ['worker.min.js', 'tesseract.js/dist/worker.min.js'],
    ['tesseract-core-lstm.wasm.js', 'tesseract.js-core/tesseract-core-lstm.wasm.js'],
    ...['chi_sim', 'eng'].map(code => [
      code + '.traineddata.gz', '@tesseract.js-data/' + code + '/4.0.0_best_int/' + code + '.traineddata.gz',
    ] as const),
  ] as const)
  return {
    name: 'local-ocr',
    configureServer(server) {
      server.middlewares.use('/assets/ocr/', (req, res, next) => {
        const name = req.url?.slice(1) || ''
        const path = files.get(name)
        if (!path) return next()
        res.setHeader('Content-Type', name.endsWith('.js') ? 'application/javascript' : 'application/gzip')
        res.end(readFileSync(resolve(path)))
      })
    },
    generateBundle() {
      for (const [name, path] of files) {
        this.emitFile({type:'asset', fileName:'assets/ocr/' + name, source:readFileSync(resolve(path))})
      }
    },
  }
}

export default defineConfig({
  plugins: [react(), localOcr()],
  build: {manifest: 'manifest.json'},
  server: {proxy: {'/api': {target: 'http://127.0.0.1:8923', ws: true}}},
})
