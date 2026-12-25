import { apiJson, authenticate, handle } from "@/lib/api";
import { putPageAsset, removePageAsset } from "@/lib/api-pages";

export const dynamic = "force-dynamic";

type Ctx = RouteContext<"/api/v1/pages/[pageId]/favicon">;

/**
 * Sets the page's favicon from the image in the request body, its type in
 * Content-Type: PNG, JPEG, WebP, GIF, SVG or ICO, up to 512 KB. Without one
 * the page's logo is used.
 */
export function PUT(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId } = await props.params;
    return apiJson({
      asset: await putPageAsset(caller, request, pageId, "favicon"),
    });
  });
}

/** Takes the favicon off the page. */
export function DELETE(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId } = await props.params;
    removePageAsset(caller, request, pageId, "favicon");
    return new Response(null, {
      status: 204,
      headers: { "cache-control": "no-store" },
    });
  });
}
