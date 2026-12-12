---
"@tian.zuo/pi-beautify-style": patch
---

Support Pi 1.10 main-screen rendering. The scrollback-preserving prefix and the pinned input dock now hook `TuiMainScreen.prepareFrame`, because Pi 1.10 no longer calls `applyLineResets` from `doRender`. On older Pi versions the patch is not installed.
