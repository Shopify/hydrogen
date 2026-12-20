export {
  createShopifyRouteTemplates,
  defineShopifyRouteTemplates,
  getStandardRoute,
} from "./build";
export {
  getStandardRouteTarget,
  isStandardRouteSelfRedirect,
  resolveStandardRouteUrl,
} from "./redirects";
export { matchStandardRouteUrl } from "./match";
export type {
  ShopifyRouteTemplates,
  ShopifyStandardRouteMatch,
  StandardRouteHandles,
  StandardRouteName,
  StandardRouteOptions,
} from "./types";
