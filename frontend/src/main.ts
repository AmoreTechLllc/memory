import { createApp } from 'vue'
import { createPinia } from 'pinia'
// The full Framework7 bundle: every core component (dialogs, sheets, popups,
// pickers, swipers, virtual lists, ...) and every Vue component.
import Framework7 from 'framework7/bundle'
import Framework7Vue, { registerComponents } from 'framework7-vue/bundle'
import App from './App.vue'
import router from './router'
import { initLocalDb } from './db/localDb'
import { initializeLocale } from './i18n'
import { applyPlatformCapabilities } from './platform/nativeUiProfile'
import { logSessionPolicyConfig } from './utils/sessionPolicy'

// Styles
// Framework7's full CSS bundle, plus its icon fonts: Framework7 Icons (iOS
// theme) and Material Icons, the filled set Framework7 uses (Material theme)
import 'framework7/css/bundle'
import 'framework7-icons/css/framework7-icons.css'
import 'material-icons/iconfont/filled.css'
import './assets/theme.css'
import './assets/style.scss'

Framework7.use(Framework7Vue)

// Register service worker for offline caching and background sync relay
if ('serviceWorker' in navigator) {
  navigator.serviceWorker
    .register('/sw.js', { scope: '/' })
    .catch(err => console.warn('[SW] Registration failed:', err))
}

// Bootstrap local PGlite database (non-blocking — sync store waits for it)
initLocalDb().catch(err => console.error('[PGlite] init failed:', err))

initializeLocale()
applyPlatformCapabilities()

// Log effective session policy once for environment-level verification.
logSessionPolicyConfig()

const app = createApp(App).use(createPinia()).use(router)
// Every Framework7 Vue component is available as <f7-...> in any template
registerComponents(app)

app.mount('#app')
