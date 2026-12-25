import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import {
  noContent,
  removeDestinationFor,
  updateDestinationFor,
} from "@/lib/api-account";

export const dynamic = "force-dynamic";

type Ctx = RouteContext<"/api/v1/alert-destinations/[destinationId]">;

/** Points a destination elsewhere or changes the pages that send to it; what is left out stays. */
export function PATCH(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { destinationId } = await props.params;
    const body = await readJson(request);
    return apiJson(
      updateDestinationFor(getDrizzle(), caller, request, destinationId, body),
    );
  });
}

/** Removes it from the account and from every page that sent to it. */
export function DELETE(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { destinationId } = await props.params;
    removeDestinationFor(getDrizzle(), caller, request, destinationId);
    return noContent();
  });
}
