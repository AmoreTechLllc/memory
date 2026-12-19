# Memory Frontend: Native Architecture and Plan

Status: current plan, replaces the two June drafts in PR #70
Checked against: `AmoreTechLllc/memory` master `210b8ba` (December 19, 2026)
Scope: `frontend/` (Vue 3 web app, installed PWA, and Capacitor iOS and Android apps)

> `docs/internal/` is in `.gitignore` so local working notes stay out of Git. This file is committed on purpose with `git add -f`; a committed file stays tracked. Keep secrets, private hosts and unreleased business details out of it.

## 1. Where things stand

The move to Framework7 has happened. The June drafts planned it; this document starts from what is in the code now.

| Area | Today | Where |
| --- | --- | --- |
| UI framework | Framework7 9.4.0, full bundle: every core component and every Vue component, registered globally (`<f7-...>` works in any template) | `src/main.ts`, `frontend/package.json` |
| Framework7 CSS and icon fonts | Full CSS bundle, Framework7 Icons 5.0.5 (iOS theme), Material Icons filled set (Material theme), all bundled locally | `src/main.ts` |
| App shell | `AppRoot` wraps the app in `<f7App>` with one `<f7View>`; pages are still driven by Vue Router, not Framework7's router | `src/design/semantic/AppRoot.vue`, `src/App.vue` |
| Theme | iOS or Material picked per platform by the native UI profile | `src/platform/nativeUiProfile.ts` |
| Semantic layer | 22 wrappers (lists, sheets, actions, dialogs, inputs, navbar, toolbar, virtual list, pull to refresh, segmented control) plus `confirmDestructive()` | `src/design/semantic/` |
| Platform layer | Capacitor app, keyboard, network, haptics, safe areas | `src/platform/` |
| Architecture check | `bun run check:frontend-architecture`: no Konsta, raw Framework7 only in `design/semantic/`, raw Capacitor only in `platform/`. Passes: 241 files, 0 violations | `scripts/check-frontend-architecture.mjs` |
| Styling | Tailwind CSS 4 for tokens and layout | `src/assets/theme.css` |
| Offline | Service worker caches static files only; PGlite holds posts, follows, bookmarks, sync state and unsent writes | `src/sw.ts`, `src/db/localDb.ts` |
| Konsta | Removed | |

## 2. Gaps found while checking

1. **Most screens don't use the semantic layer yet.** 14 of 92 Vue files in `views/`, `components/` and `features/` import from `@/design/semantic`. About 60 of them still build their own controls with Tailwind classes. This is the main remaining work.
2. **Icons come from five places.** `AppIcon` uses bundled Ionicons SVGs on iOS and web, and on Android it loads Material Symbols from Google Fonts at runtime. Framework7 brings its own icon fonts (Framework7 Icons, Material Icons). `@lucide/vue` is used for one spinner. The June drafts and `frontend-architecture-contract.md` name Iconoir, which isn't a dependency. The owner's rule is Framework7 Icons on web and PWA and native icons in native apps (section 5).
3. **A runtime font download.** The Android Google Fonts request breaks the rule "no remote icon or font loading" (section 9). It fails offline, and it tells Google which devices open the app. It goes away when `AppIcon` moves to Framework7 Icons on web and PWA (section 5).
4. **An unused UI library.** `vuesax-alpha` is in `dependencies` and imported nowhere.
5. **Two routers.** Vue Router owns navigation, so Framework7's page transitions, swipe-back and navbar animations don't run. `<f7View main url="/">` only gives components their Framework7 context.
6. **Checks that fail today.** The type check reports 148 errors in `src/` and Vitest reports 17 failing test files (87 tests) on master. Both came over with the Framework7 work, mostly in the messages and platform code. New work should not add to either number.
7. **Docs that disagree with the code.** `frontend-architecture-contract.md` (Iconoir as the primary icon set) and the architecture check's Iconoir rules describe a library the app doesn't use.

## 3. Architecture

```text
Views and features (src/views, src/features, src/components)
  use only semantic components, AppIcon, stores and composables
        │
Semantic layer (src/design/semantic)
  the only place that imports framework7-vue; adapts iOS, Material and desktop
        │
Platform layer (src/platform)
  the only place that imports @capacitor/*; detection, keyboard, haptics, safe areas
        │
Framework7 9.4 · Capacitor 7 · Vue 3 · Pinia · Vue Router · Tailwind 4 (tokens and layout)
```

Rules, enforced by `check:frontend-architecture` where marked:

- Raw `framework7-vue` and `framework7` imports only in `design/semantic/` (enforced; `main.ts` is the bootstrap exception).
- Raw `@capacitor/*` imports only in `platform/` (enforced).
- No Konsta (enforced).
- Icons only through `AppIcon` (to be enforced, section 5).
- Tailwind for spacing, layout and tokens, never to rebuild a list, sheet, dialog, search bar, tab bar or navbar that Framework7 already has.
- Framework7 inserts dialog and toast text as HTML: every string passed to `f7.dialog` or `f7.toast` is escaped (as `AppDestructiveAction` and `confirmDestructive` do).

## 4. Platform adaptation

The native UI profile (`nativeUiProfile.ts`) decides the theme and capabilities once at start-up:

| Platform | Framework7 theme | Notes |
| --- | --- | --- |
| iOS app (Capacitor) | `ios` | Haptics, keyboard and status bar through Capacitor |
| iOS Safari and installed PWA | `ios` | Safe areas from `env(safe-area-inset-*)` |
| Android app (Capacitor) | `md` | Back button through `@capacitor/app` |
| Android browser and installed PWA | `md` | |
| Desktop browser (macOS, Windows, Linux) | `auto` (Framework7 picks from the user agent) | Keyboard navigation and hover states |

Emoji, keyboard types and share sheets stay native: plain `<input>` types with the right `inputmode`, `enterkeyhint` and `autocomplete`; the system emoji keyboard; the Web Share API (Capacitor Share isn't installed yet; add it in `platform/` when the native share sheet is needed). Haptics stay opt-in and light (`platform/hapticPolicy.ts`).

## 5. Icons

The owner's rule (Dec 19): the web app and the installed PWA use Framework7 Icons, and the native versions of the app use the platform's own icons. Not Iconoir. Once the owner's design file is in the repo, it decides which glyph goes where.

- **One entry point.** Screens show icons only through `AppIcon` and name each one once (`home`, `heart`, `bookmark` and so on). `AppIcon` picks the source for the platform.
- **Web and PWA.** `AppIcon` renders Framework7 Icons through `f7-icon`, from the bundled `framework7-icons` 5.0.5 font. Where the app runs Framework7's Material theme, `f7-icon` takes the Material Icons name from the bundled `material-icons` font, which is Framework7's own pairing. Nothing is downloaded at runtime.
- **Native apps.** The platform's own icons: SF Symbols on iOS and Material Symbols on Android. Native controls such as the tab bar, navigation bar, menus and share sheet take them in native code. An icon shown inside the web view needs a settled source first. Apple's licence allows SF Symbols only in apps for Apple platforms, and they don't ship as a web font. Material Symbols can be bundled under Apache 2.0.
- **Open question for the owner.** Whether the current Capacitor iOS and Android builds count as the native versions, or separate native apps are planned. The answer decides which build uses which source.
- **Name map.** Each of the 35 names in `AppIcon.types.ts` gets a Framework7 Icons name (and its Material Icons pair) for web and PWA, and an SF Symbols and a Material Symbols name for native.
- **What goes.** The Ionicons SVGs in `AppIcon.vue`, and then the `ionicons` package. The Android Google Fonts download. The Lucide spinner, replaced by Framework7's `f7-preloader`, and then `@lucide/vue`.
- **Framework7's own controls** keep their built-in icons.
- **Docs and checks.** The contract doc and the architecture check drop the Iconoir rules, and the check refuses icon imports outside `AppIcon` other than Framework7's own.

## 6. Plan

Each phase is its own PR, with the type-check and Vitest failure counts no higher than before it.

1. **Clean-up.** Remove `vuesax-alpha`. Move `AppIcon` to Framework7 Icons for web and PWA and drop the Google Fonts download (section 5). Update the contract doc and the architecture check. Small, the only visual change is the icons.
2. **Bring the checks back to green.** Fix the 148 type errors and 17 failing test files, then make `type-check` and Vitest required in CI so they can't drift again.
3. **Screens onto the semantic layer, by traffic.** Home feed, thread view, composer, notifications, profile, then settings and the remaining screens. A screen is done when it imports no hand-built list, sheet, dialog or bar and passes the semantic component checklist (`frontend-semantic-component-checklist.md`).
4. **Navigation.** Decide between Framework7's router (native transitions, swipe-back, navbar animation) and keeping Vue Router with Framework7 used for components only. This is a product decision with real cost either way; it needs its own short design before code.
5. **Dashboard.** Applications, Pods, Federation, Incidents, System configuration, Billing and Audit are unrouted until each reads real data from the API (PR #83); each one moves onto the semantic layer when it is wired up.

## 7. Testing

- Unit: semantic components with `@vue/test-utils`, Framework7 mocked where a test only checks our logic (as `appConfirm.spec.ts` does).
- Platform: the native UI profile, keyboard and safe-area policies already have specs; keep them.
- End to end: Playwright (`@playwright/test` 1.66) on WebKit and Chromium, with iPhone and Pixel viewports, for sign-in, posting, the feed and sign-out.
- Devices: `src/platform/DEVICE_VALIDATION_MATRIX.md` lists the manual checks per platform.
- Lean by default: one targeted spec per change locally, the full suite in CI.

## 8. Accessibility

- Every control has an accessible name; icon-only buttons take `aria-label`.
- Touch targets at least 44 by 44 points (iOS) and 48 by 48 dp (Android).
- Dynamic Type and Android font scaling: no fixed pixel heights on text containers.
- Respect `prefers-reduced-motion` for page and sheet transitions.
- Focus moves into dialogs and sheets and returns when they close; Framework7 dialogs do this already.
- `src/platform/ACCESSIBILITY_AUDIT.md` holds the open items.

## 9. Security and privacy

Carried over from the June drafts, still in force:

- No auth tokens in third-party UI or analytics code.
- No remote icon or font loading; bundle open-source assets (section 2, gap 3, is the one breach).
- External links keep `rel="noopener noreferrer"` and are validated.
- No clipboard reads; clipboard writes only on a user action.
- Permission prompts only from a user action and in context.
- Sensitive drafts are not kept in persistent storage unless reviewed; sign-out erases the account's device data (PR #87).
- Text given to Framework7 dialogs and toasts is escaped (section 3).

## 10. Dependency policy

Keep: `framework7`, `framework7-vue`, `framework7-icons`, `material-icons`, `@capacitor/*`, `tailwindcss`.

Remove: `vuesax-alpha` (unused), `@lucide/vue` (one spinner), `ionicons` (once `AppIcon` uses Framework7 Icons).

Review before adding: animation or gesture libraries, more icon sets, emoji pickers.

Avoid: a second UI kit beside Framework7, remote CDN fonts or icons at runtime, closed-source UI dependencies.

## 11. Done means

- `check:frontend-architecture`, `type-check` and Vitest all pass and are required in CI.
- Every routed screen uses the semantic layer for lists, sheets, dialogs, inputs and bars.
- One icon path (`AppIcon`): Framework7 Icons on web and PWA, the platform's own icons in native apps, all bundled, no runtime font or icon downloads.
- iOS screens look and behave like iOS, Android like Material, checked on the device matrix.
- The internal docs in `docs/internal/` describe the code as it is.
