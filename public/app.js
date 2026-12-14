// Progressive enhancement only: copy buttons, live weighted counters (server re-validates on save), confirms.
(function () {
  function weight(text) {
    // Client-side estimate of X weighted length (URLs = 23, CJK/emoji = 2). The server's twitter-text check is authoritative.
    let t = String(text || '').normalize('NFC');
    let n = 0;
    t = t.replace(/(?:https?:\/\/)?(?:[\w-]+\.)+[a-z]{2,}(?:\/[^\s]*)?/gi, function () { n += 23; return ''; });
    for (const ch of t) {
      const c = ch.codePointAt(0);
      n += (c <= 4351 || (c >= 8192 && c <= 8205) || (c >= 8208 && c <= 8223) || (c >= 8242 && c <= 8247)) ? 1 : 2;
    }
    return n;
  }
  document.addEventListener('click', function (e) {
    const b = e.target.closest('[data-copy]');
    if (!b) return;
    const el = document.getElementById(b.getAttribute('data-copy'));
    const val = el.value !== undefined ? el.value : el.textContent;
    navigator.clipboard.writeText(val).then(function () { const o = b.textContent; b.textContent = 'Copied'; setTimeout(function () { b.textContent = o; }, 1400); });
  });
  document.addEventListener('submit', function (e) {
    const f = e.target;
    if (f.hasAttribute('data-confirm') && !window.confirm(f.getAttribute('data-confirm'))) e.preventDefault();
  });
  // "Other…" in a dropdown reveals its free-text box (and makes it required when the dropdown is required).
  document.querySelectorAll('select[data-other]').forEach(function (sel) {
    const box = document.getElementById(sel.getAttribute('data-other'));
    if (!box) return;
    const sync = function () {
      const other = sel.value === '__other';
      box.classList.toggle('hide', !other);
      box.required = other && sel.required;
      if (other && document.activeElement === sel) box.focus();
    };
    sel.addEventListener('change', sync); sync();
  });
  document.querySelectorAll('[data-autosubmit]').forEach(function (s) { s.addEventListener('change', function () { s.form.submit(); }); });
  document.querySelectorAll('[data-count]').forEach(function (ta) {
    const out = document.getElementById(ta.getAttribute('data-count'));
    const max = Number(ta.getAttribute('data-max') || 280);
    const upd = function () { const w = ta.hasAttribute('data-plain') ? [...ta.value].length : weight(ta.value); out.textContent = w + ' / ' + max; out.classList.toggle('over', w > max); };
    ta.addEventListener('input', upd); upd();
  });
})();
