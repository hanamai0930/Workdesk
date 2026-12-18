import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath, URL } from 'node:url';

const launch = fileURLToPath(new URL('./frontend/core/launch.ts', import.meta.url));

export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss(), {
    name: 'workdesk-early-reads',
    apply: 'build',
    transformIndexHtml: { order: 'post', handler: (_, context) => {
      const early=Object.values(context.bundle ?? {}).find(chunk=>chunk.type==='chunk'&&chunk.isEntry&&chunk.name==='launch');
      if(!early) throw new Error('Missing Workdesk launch bundle');
      return [{tag:'script',attrs:{type:'module',async:true,crossorigin:true,src:'./'+early.fileName},injectTo:'head-prepend' as const}];
    } },
  }, {
    name: 'workdesk-shared-styles',
    transformIndexHtml: { order: 'post', handler: () => ['style.css','workbench.css','settings.css'].map(href => ({tag:'link',attrs:{rel:'stylesheet',href},injectTo:'head' as const})) },
  }],
  resolve: { alias: { '@': fileURLToPath(new URL('./frontend', import.meta.url)) } },
  build: { outDir: 'dist', emptyOutDir: true, manifest: true,
    rollupOptions: { input: {index:fileURLToPath(new URL('./index.html',import.meta.url)),launch}, output: {
      assetFileNames: asset => asset.names.includes('pdf.worker.min.mjs') ? 'assets/pdf-worker-[hash].js' : 'assets/[name]-[hash][extname]',
      manualChunks: { assistant: ['@assistant-ui/react'] },
    } },
  },
});
