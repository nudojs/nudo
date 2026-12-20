---
"@nudojs/env": minor
---

Model the browser global object in the web env: `window` and `self` are now the same `Window` host object sharing already-modeled globals (`document`, `navigator`, `location`, `history`, `localStorage`, `sessionStorage`, `console`, timers, `crypto`, `performance`, `screen`, `fetch`, …), so reads like `window.document.title` / `self.navigator.userAgent` no longer fall back to unknown and `window === self` folds true. Model `document.documentElement` / `body` / `head` as `HTMLElement` host objects and `style` / `getComputedStyle()` as `CSSStyleDeclaration`, with host-surface closure keeping unmodeled DOM members unknown (including Blink/WebKit `Webkit*` vendor aliases such as `WebkitAppearance`, added to the generated host surface) while typos stay exact `undefined`. Non-DOM names such as Electron's `window.process` remain absent under the pure browser web env; mixed hosts need a custom env or mock.
