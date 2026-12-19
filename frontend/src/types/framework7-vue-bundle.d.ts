// framework7-vue 9.4.0 exports registerComponents from its "bundle" entry at
// runtime (framework7-vue-bundle.js), but the bundle entry reuses the main
// typings, which don't declare it.
import type { App } from 'vue'

declare module 'framework7-vue/bundle' {
  export function registerComponents(app: App): void
}
