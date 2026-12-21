// Runs before the app: if one of its files does not arrive (a hiccup of the network or of the host), the page would
// stay on "loading" for ever. It tries again by itself three times, then says what to do.
(() => {
  const KEY = 'boot-retries', tries = Number(sessionStorage.getItem(KEY) ?? 0);
  addEventListener('error', (e) => {
    if (e.target?.tagName !== 'SCRIPT') return;
    const text = document.querySelector('.loading');
    if (tries < 3) { sessionStorage.setItem(KEY, tries + 1); setTimeout(() => location.reload(), 1500); return; }
    sessionStorage.removeItem(KEY);
    if (text) text.textContent = 'لم يكتمل تحميل التطبيق. تأكد من الإنترنت، ثم أغلق التطبيق وافتحه مرة أخرى.';
  }, true);
  addEventListener('load', () => setTimeout(() => { if (!document.querySelector('.loading')) sessionStorage.removeItem(KEY); }, 3000));
})();
