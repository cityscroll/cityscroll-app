import pages from "./pages_edge.mjs";

export default {
  async fetch(request, env, context) {
    return pages.fetch(request, env, context);
  },
};
