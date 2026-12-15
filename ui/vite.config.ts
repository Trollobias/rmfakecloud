import { defineConfig} from 'vite'
import react from '@vitejs/plugin-react-swc'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  css: {
    preprocessorOptions: {
      scss: {
        silenceDeprecations: [
          "mixed-decls",
          "color-functions",
          "global-builtin",
          "import",
        ],
      },
    },
  },
  server: {
    open: false,
    host: "0.0.0.0",
    port: 3000,
    hmr: false,
    ws: false,
    allowedHosts: true,
    proxy: {
      "/ui/api": {
        target: "http://localhost:3000",
        changeOrigin: true,
      },
    },
  },
});
