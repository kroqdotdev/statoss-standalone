import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { clearPageDomain, setPageDomain } from "@/lib/api-pages";

export const dynamic = "force-dynamic";

type Ctx = RouteContext<"/api/v1/pages/[pageId]/domain">;

/** Sets the page's own hostname, which is served from then on. */
export function PUT(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId } = await props.params;
    const body = await readJson(request);
    return apiJson(await setPageDomain(caller, request, pageId, body));
  });
}

/** Takes the hostname off the page; another page may use it after. */
export function DELETE(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId } = await props.params;
    clearPageDomain(caller, request, pageId);
    return new Response(null, {
      status: 204,
      headers: { "cache-control": "no-store" },
    });
  });
}
