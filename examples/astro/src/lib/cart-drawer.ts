// Runs in the browser, except CART_DRAWER_ID, which the server renders too.
export const CART_DRAWER_ID = "cart-drawer";

let openCartActionConfigured = false;

function getCartDrawer() {
  const drawer = document.getElementById(CART_DRAWER_ID);
  return drawer instanceof HTMLDialogElement ? drawer : null;
}

export function openCartDrawer() {
  const drawer = getCartDrawer();
  if (!drawer || drawer.open) return;

  try {
    drawer.showModal();
  } catch {
    // Opening the drawer is progressive enhancement; cart changes must still go through.
  }
}

export function closeCartDrawer() {
  getCartDrawer()?.close();
}

/** Lets other scripts open the drawer with `window.Shopify.actions.openCart()`. */
export function configureOpenCartAction() {
  if (openCartActionConfigured) return;

  const openCart = window.Shopify?.actions?.openCart;
  if (openCart) {
    openCart.configure({ handler: async () => openCartDrawer() });
    openCartActionConfigured = true;
  } else if (document.readyState === "loading") {
    // Shopify's scripts can run after this module. Try once more when the document is parsed.
    document.addEventListener("DOMContentLoaded", configureOpenCartAction, { once: true });
  }
}
