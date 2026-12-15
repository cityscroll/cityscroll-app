// Public, bounded projection of published property evidence. A process count
// measures distinct connected layers in the materializations, not proceedings
// or everything that has happened on the lot.

export const PROPERTY_BROWSE_CAPABILITY_REFERENCE = "property.browse@1";
export const PROPERTY_BROWSE_SCHEMA = "cityscroll.property_browse.v1";
export const PROPERTY_BROWSE_ROUTE = "/browse/property/";
export const PROPERTY_PAGE_SIZE = 15;
export const PROPERTY_QUERY_LIMIT = 120;

export const PROPERTY_LAYERS = Object.freeze({
  disposition: "Disposition",
  zap: "ZAP",
  ll48: "LL48",
  cofo: "CofO",
  "tax-lien": "Tax Lien",
});
