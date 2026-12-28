// Only mirror artwork already visible to this seat. Never look up private card data.
(() => {

  const viewer = document.createElement("dialog");
  viewer.className = "art-zoom";
  viewer.setAttribute("aria-label", "カード拡大");
  viewer.innerHTML = '<img alt=""><button type="button">閉じる</button>';
  document.body.append(viewer);
  viewer.onclick = () => viewer.close();
  viewer.onclose = () => viewer.firstChild.removeAttribute("src");
  function enlarge(image) {
    if (!image?.naturalWidth) return;
    viewer.firstChild.src = image.currentSrc;
    viewer.firstChild.alt = image.alt;
    viewer.showModal();
  }
  document.addEventListener("click", event => {
    if (event.target.matches(".builder-card-thumb,.gallery-modal-thumb")) enlarge(event.target);
  });
  const sheet = document.querySelector("#cardSheet");
  if (sheet) {
    new MutationObserver(() => {
      const figure = sheet.querySelector(".card-sheet-figure");
      if (!figure || figure.querySelector("button")) return;
      const button = document.createElement("button");
      button.className = "zoom-trigger";
      button.type = "button";
      button.textContent = "拡大";
      figure.append(button);
      figure.onclick = () => enlarge(figure.querySelector("img"));
    }).observe(sheet, {childList:true, subtree:true});
  }

  // Counts come from the public status strip, never the contents of the piles.
  for (const seat of document.querySelectorAll(".arena .player-zone")) {
    // The face-down pile keeps the original actions when present.
    const pileButton = seat.querySelector(".buddyzone-pile");
    const buddy = document.createElement("button");
    buddy.className = "mat-buddy";
    buddy.type = "button";
    seat.append(buddy);
    const player = () => typeof state !== "undefined" && state?.players?.[Number(pileButton.dataset.owner)];
    function syncBuddy() {
      const owner = player();
      const card = owner?.buddy;
      buddy.hidden = !card || pileButton.dataset.count !== "0" || isFaceHiddenCard(card);
      seat.classList.toggle("show-buddy", !buddy.hidden);
      if (buddy.hidden) return;
      buddy.classList.toggle("called", Boolean(owner.partnerCalled));
      buddy.title = card.name;
      if (buddy.dataset.card === card.id) return;
      buddy.dataset.card = card.id;
      buddy.replaceChildren(createCardImageElement(card), "バディ");
    }
    buddy.onclick = () => openReadOnlyCardSheet(player().buddy);
    new MutationObserver(syncBuddy).observe(pileButton,{childList:true});
    syncBuddy();

    for (const name of ["Gauge","Deck"]) {
      const source = seat.querySelector('[id$="' + name + '"]');
      const pile = document.createElement("div");
      pile.className = "mat-counter mat-" + name.toLowerCase();
      seat.append(pile);
      function sync() {
        const n = Number(source.dataset.n || 0);
        const count = document.createElement("strong");
        count.textContent = n;
        pile.replaceChildren(name === "Gauge" ? "ゲージ" : "デッキ",count);
        if (name === "Gauge") {
          for (let i=0; i<Math.min(n,4); i++) pile.append(document.createElement("i"));
        }
      }
      new MutationObserver(sync).observe(source,{attributes:true,attributeFilter:["data-n"]});
      sync();
    }
  }

  const panel = document.querySelector(".art-view");
  if (!panel) return;
  const hand = document.querySelector("#handList");
  const preview = panel.querySelector("img");
  const label = panel.querySelector("span");
  const wide = matchMedia("(min-width:641px)");
  panel.onclick = () => enlarge(preview);
  function inspect(card) {
    if (!wide.matches || !card) return;
    const image = card.querySelector("img.card-img");
    if (!image?.naturalWidth || !image.getClientRects().length) return;
    if (image.currentSrc !== preview.src) preview.src = image.currentSrc;
    preview.hidden = panel.disabled = false;
    label.textContent = card.querySelector(".card-name")?.textContent || image.alt;
    preview.alt = label.textContent;
  }
  function reset() {
    preview.hidden = panel.disabled = true;
    preview.removeAttribute("src");
    label.textContent = "";
    if (viewer.open) viewer.close();
    inspect(hand.querySelector(".selected") || hand.firstElementChild);
  }
  for (const type of ["pointerover", "focusin"]) {
    document.addEventListener(type, event => inspect(event.target.closest(".hand-list .card,.board-grid .zone,.mat-buddy")));
  }
  hand.addEventListener("load", () => { if (panel.disabled) reset(); }, true);
  new MutationObserver(reset).observe(hand,{childList:true});
  wide.addEventListener("change",reset);
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && !document.querySelector("dialog[open]") && document.body.classList.contains("nav-open")) {
      bfToggleBodyClass("nav-open", ".nav-toggle");
    }
  });
  reset();
})();
