import pages from "./pages_edge.mjs";
import { startPreviewRequest, startPreviewResponse, startRedirectResponse } from "./start/response.mjs";
import { handleBookPage, oculusRedirectResponse } from "./book/response.mjs";

export default {
  async fetch(request, env, context) {
    const { hostname, pathname, search } = new URL(request.url);
    if (hostname === "cityscroll.org" && (request.method === "GET" || request.method === "HEAD") &&
        (pathname === "/start" || pathname === "/start/")) {
      return startRedirectResponse(search);
    }
    if (hostname === "cityscroll.org" && (request.method === "GET" || request.method === "HEAD") &&
        (pathname === "/oculus" || pathname === "/oculus/")) {
      return oculusRedirectResponse();
    }
    if (hostname === "cityscroll.org" && (request.method === "GET" || request.method === "HEAD") &&
        (pathname === "/book" || pathname === "/book/")) {
      return handleBookPage(request);
    }
    if (hostname !== "cityscroll.org" || request.method !== "GET" ||
        !/^\/browse(?:\/|$)/.test(pathname)) {
      return pages.fetch(request, env, context);
    }
    const response = await pages.fetch(startPreviewRequest(request), env, context);
    return startPreviewResponse(response);
  },
};
