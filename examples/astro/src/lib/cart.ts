// Runs in the browser only: import it from a component's <script>, never from frontmatter.
import { configureCartEndpoint, createCartStore, type CartGetData } from "@shopify/hydrogen";

import { CART_ENDPOINT } from "./cart-view";

// The /cart page renders the cart on the server and puts the cart handler's data on <body>, so the
// store starts with that cart. Other pages leave it out, and the store loads the cart itself.
const initialCart = document.body.dataset.initialCart;
const initialData: CartGetData | undefined = initialCart ? JSON.parse(initialCart) : undefined;

configureCartEndpoint(CART_ENDPOINT);

/** The page's one cart store. Every cart view and cart form on the page reads and changes it. */
export const cartStore = createCartStore({ initialData });
cartStore.connect();
