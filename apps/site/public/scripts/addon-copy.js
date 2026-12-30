(() => {
  let timerId;

  document.addEventListener("click", event => {
    const target = event.target;

    if (!(target instanceof Element)) return;

    const button = target.closest("[data-copy-url]");

    if (!button) return;

    const url = button.getAttribute("data-copy-url");

    if (!url || !navigator.clipboard?.writeText) return;

    const original = button.getAttribute("data-copy-label") ?? button.textContent ?? "";

    button.setAttribute("data-copy-label", original);

    navigator.clipboard.writeText(url).then(() => {
      button.textContent = "Link copied";
      clearTimeout(timerId);
      timerId = setTimeout(() => {
        button.textContent = original;
      }, 2000);
    }, () => {});
  });
})();
