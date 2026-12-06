import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { seoPlugin } from './scripts/seo/vite-plugin.mjs'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), seoPlugin()],
  build: {
    // The SEO release hook emits only reviewed public files; never copy this tree.
    copyPublicDir: false,
  },
  server: {
    // Development tunnel only. Production is served by Cloudflare Pages and
    // never uses the Vite development server.
    allowedHosts: ['.serveousercontent.com'],
    proxy: {
      '/api': {
        target: process.env.VITE_DEV_API_TARGET || 'http://localhost:8080',
        changeOrigin: true,
      },
    },
  },
})
