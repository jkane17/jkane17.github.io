// Run in the head before mdBook reads its saved theme, avoiding a theme flash.
// Leave mdBook's extra palettes available within the matching light/dark mode.
(() => {
    function syncBookTheme() {
        const theme = localStorage.getItem("theme");
        const bookTheme = localStorage.getItem("mdbook-theme");
        if (theme === "system") {
            localStorage.removeItem("mdbook-theme");
        } else if (theme === "light" && !["light", "rust"].includes(bookTheme)) {
            localStorage.setItem("mdbook-theme", "light");
        } else if (theme === "dark" && !["navy", "coal", "ayu"].includes(bookTheme)) {
            localStorage.setItem("mdbook-theme", "navy");
        }
    }

    try {
        syncBookTheme();
    } catch {
        // mdBook can still use its system default if storage is unavailable.
    }

    // Pages restored by Back/Forward do not rerun scripts. mdBook only reads its
    // theme while loading, so reload if another page has changed it since.
    window.addEventListener("pageshow", (event) => {
        if (!event.persisted) return;
        try {
            syncBookTheme();
            const isDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
            const expected = localStorage.getItem("mdbook-theme") ?? (isDark ? "navy" : "light");
            if (!document.documentElement.classList.contains(expected)) window.location.reload();
        } catch {
            // Keep the restored theme if storage is unavailable.
        }
    });
})();
