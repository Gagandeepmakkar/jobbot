// Faithful vanilla clone of react-select's DOM + event contract, built from the
// real DOM captured on a Greenhouse form. Used to test Jobbot's dropdown logic
// without pulling in React. It reproduces the parts Jobbot depends on:
//   - <input role="combobox" class="select__input"> inside .select__control
//   - opens the menu on control mousedown / ArrowDown
//   - options are .select__option elements
//   - an option is chosen on MOUSEDOWN (not click)
//   - selected value shows in .select__single-value
window.makeSelect = function (mount, { id, label, options, value = "" }) {
  const wrap = document.createElement("div");
  wrap.className = "rs";
  wrap.innerHTML = `
    <label id="${id}-label" class="rs-label">${label}</label>
    <div class="select__control">
      <div class="select__value-container ${value ? "select__value-container--has-value" : ""}">
        ${value ? `<div class="select__single-value">${value}</div>` : `<div class="select__placeholder">No Selection</div>`}
        <div class="select__input-container" data-value="${value}">
          <input class="select__input" id="${id}" type="text" role="combobox"
                 autocomplete="off" aria-autocomplete="list" aria-haspopup="true"
                 aria-expanded="false" aria-labelledby="${id}-label" value="">
        </div>
      </div>
      <div class="select__indicators">
        <button type="button" class="icon-button" aria-label="Toggle flyout" tabindex="-1">▾</button>
      </div>
    </div>`;
  mount.appendChild(wrap);

  const control = wrap.querySelector(".select__control");
  const valueContainer = wrap.querySelector(".select__value-container");
  const input = wrap.querySelector(".select__input");
  const chevron = wrap.querySelector(".icon-button");
  let selected = value;
  let menu = null;

  function renderValue() {
    valueContainer.querySelector(".select__single-value, .select__placeholder")?.remove();
    const node = document.createElement("div");
    if (selected) {
      node.className = "select__single-value";
      node.textContent = selected;
      valueContainer.classList.add("select__value-container--has-value");
    } else {
      node.className = "select__placeholder";
      node.textContent = "No Selection";
    }
    valueContainer.insertBefore(node, valueContainer.firstChild);
    wrap.querySelector(".select__input-container").dataset.value = selected;
  }

  function openMenu() {
    if (menu) return;
    input.setAttribute("aria-expanded", "true");
    menu = document.createElement("div");
    menu.className = "select__menu";
    const list = document.createElement("div");
    list.className = "select__menu-list";
    options.forEach((opt, i) => {
      const o = document.createElement("div");
      o.className = "select__option";
      o.id = `react-select-${id}-option-${i}`;
      o.tabIndex = -1;
      o.textContent = opt;
      // react-select selects on mousedown (and preventDefault)
      o.addEventListener("mousedown", (e) => {
        e.preventDefault();
        selected = opt;
        renderValue();
        closeMenu();
      });
      list.appendChild(o);
    });
    menu.appendChild(list);
    control.parentElement.appendChild(menu);
  }

  function closeMenu() {
    if (menu) menu.remove();
    menu = null;
    input.setAttribute("aria-expanded", "false");
  }

  control.addEventListener("mousedown", (e) => {
    if (menu) closeMenu();
    else openMenu();
  });
  chevron.addEventListener("mousedown", (e) => e.stopPropagation());
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") openMenu();
    if (e.key === "Escape") closeMenu();
  });
  document.addEventListener("mousedown", (e) => {
    if (menu && !wrap.contains(e.target)) closeMenu();
  });

  renderValue();
  return wrap;
};
