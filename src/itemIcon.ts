import { Repository, Goods, Item, Fluid, OreDict, RecipeObject } from "./repository.js";
import { NeiSelect, ShowNei, ShowNeiContext, ShowNeiMode } from "./nei.js";
import { ShowTooltip, HideTooltip, IsHovered } from "./tooltip.js";

// Global cycling state
let globalIndex = 0;
let oredictElements: IconBox[] = [];

// Global actions map
export const actions: { [key: string]: string } = {
    "item_icon_click": "Left/Right click to add recipe • Middle click to add as product",
    "select": "Click to select",
    "toggle_link_ignore": "Click to toggle link ignore",
    "crafter_click": "Click to select another crafter"
};

// Start global cycle once
window.setInterval(() => {
    globalIndex++;
    for (const element of oredictElements) {
        element.UpdateIconId();
    }
}, 500);

let highlightStyle: HTMLStyleElement = document.getElementById('item-icon-highlight-style') as HTMLStyleElement;

export class IconBox extends HTMLElement
{
    public obj:RecipeObject | null = null;

    constructor()
    {
        super();
        
        this.addEventListener("mouseenter", () => this.ShowItemTooltip());
        
        this.addEventListener("mouseleave", () => {
            highlightStyle.textContent = '';
        });
        
        this.addEventListener('contextmenu', this.RightClick);
        this.addEventListener('click', this.LeftClick);
        this.UpdateIconId();
    }

    ShowItemTooltip() {
        const obj = this.GetDisplayObject();
        if (obj) {
            const actionType = this.getAttribute('data-action');
            const actionText = actionType ? actions[actionType] : undefined;
            ShowTooltip(this, {
                goods: obj,
                action: actionText ?? "Left/Right click to view Production/Consumption for this item"
            });

            this.UpdateHighlightStyle();
        }
    }

    private StartOredictCycle(oredict: OreDict) {
        if (!oredict || oredict.items.length === 0) return;
        
        this.UpdateIconId();
        
        // Add to global cycle if not already there
        if (!oredictElements.includes(this)) {
            oredictElements.push(this);
        }
    }

    private StopOredictCycle() {
        const index = oredictElements.indexOf(this);
        if (index > -1) {
            oredictElements.splice(index, 1);
        }
    }

    private UpdateHighlightStyle() {
        const currentIconId = this.obj?.id;
        if (currentIconId && !this.classList.contains('item-icon-grid')) {
            highlightStyle.textContent = `
                item-icon[data-id="${currentIconId}"] {
                    box-shadow: 0 0 0 2px #4CAF50;
                    background-color: #4CAF5020;
                }
            `;
        }
    }

    UpdateIconId() {
        const obj = this.GetDisplayObject();
        if (obj) {
            const iconId = obj.iconId;
            const ix = iconId % 256;
            const iy = Math.floor(iconId / 256);
            this.style.setProperty('--pos-x', `${ix * -32}px`);
            this.style.setProperty('--pos-y', `${iy * -32}px`);
            
            // Update tooltip if this element is currently being hovered
            if (IsHovered(this)) {
                ShowTooltip(this, { goods: obj });
                this.UpdateHighlightStyle();
            }
        }
    }

    static get observedAttributes() {
        return ['data-id'];
    }

    attributeChangedCallback(name: string, oldValue: string, newValue: string) {
        if (name === 'data-id') {
            this.StopOredictCycle();
            this.obj = Repository.current.GetById<RecipeObject>(newValue);
            if (this.obj instanceof OreDict) {
                this.StartOredictCycle(this.obj);
            } else {
                this.UpdateIconId();
            }
        }
    }

    GetDisplayObject():Goods | null
    {
        if (this.obj instanceof Goods) {
            return this.obj;
        }

        if (this.obj instanceof OreDict) {
            return this.obj.items[globalIndex % this.obj.items.length];
        }

        return null;
    }

    disconnectedCallback()
    {
        this.StopOredictCycle();
        HideTooltip(this);
        if (IsHovered(this)) {
            highlightStyle.textContent = '';
        }
    }

    private CustomAction():string | null
    {
        return this.getAttribute('data-action');
    }

    RightClick(event:any)
    {
        if (this.CustomAction())
            return;
        if (event.ctrlKey || event.metaKey)
            return;
        event.preventDefault();
        ShowNei(this.obj, ShowNeiMode.Consumption, null);
    }

    LeftClick()
    {
        let action = this.CustomAction();
        if (action === "select")
            NeiSelect(this.GetDisplayObject() as Goods);
        if (action)
            return;
        ShowNei(this.obj, ShowNeiMode.Production, null);
    }
}

customElements.define("item-icon", IconBox);

// Touch input for item icons (mouse input is unchanged):
// - tap on an icon whose tooltip is not shown: show the tooltip (acts as hover)
// - tap on an icon whose tooltip is already shown: normal click
// - long tap: right click
// Listeners run in the capture phase so they come before the icon's own and the page-wide handlers.
const LONG_TAP_MS = 500;
let tooltipWasOnIcon = false;    // tooltip state at pointerdown, before the browser's emulated mouseenter
let longTapTimer = 0;
let longTapFired = false;

function IconOf(target: EventTarget | null): IconBox | null {
    return target instanceof Element ? target.closest("item-icon") as IconBox | null : null;
}

function CancelLongTap() {
    window.clearTimeout(longTapTimer);
    longTapTimer = 0;
}

document.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "touch")
        return;
    const icon = IconOf(e.target);
    longTapFired = false;
    CancelLongTap();
    if (!icon)
        return;
    tooltipWasOnIcon = IsHovered(icon);
    // Android fires a native contextmenu on long press; iOS Safari does not, so emulate it.
    longTapTimer = window.setTimeout(() => {
        longTapTimer = 0;
        longTapFired = true;
        icon.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: e.clientX, clientY: e.clientY }));
    }, LONG_TAP_MS);
}, true);

document.addEventListener("pointerup", CancelLongTap, true);
document.addEventListener("pointercancel", CancelLongTap, true);

document.addEventListener("contextmenu", (e) => {
    if (!e.isTrusted || !IconOf(e.target))
        return;
    if (longTapFired) {
        // Native long-press menu after our emulated one: drop the duplicate.
        e.preventDefault();
        e.stopImmediatePropagation();
    } else if (longTapTimer) {
        // Native long-press arrived first: use it instead of the emulated one.
        CancelLongTap();
        longTapFired = true;
    }
}, true);

document.addEventListener("click", (e) => {
    if ((e as PointerEvent).pointerType !== "touch")
        return;
    const icon = IconOf(e.target);
    if (!icon)
        return;
    if (longTapFired || !tooltipWasOnIcon) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!longTapFired && !IsHovered(icon))
            icon.ShowItemTooltip();
    }
}, true);
console.log("Registered custom element: item-icon");