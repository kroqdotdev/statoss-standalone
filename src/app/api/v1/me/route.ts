import { apiJson, authenticate, handle } from "@/lib/api";

export const dynamic = "force-dynamic";

/**
 * What the key can do and which pages it reaches. Through an OAuth access
 * token, `key` stands for the grant, and `oauth` says who and for what.
 */
export function GET(request: Request) {
  return handle(() => {
    const caller = authenticate(request);
    return apiJson({
      key: {
        id: caller.key.id,
        name: caller.key.name,
        access: caller.key.access,
        pageId: caller.key.pageId,
        createdAt: caller.key.createdAt.toISOString(),
      },
      ...(caller.oauth
        ? {
            oauth: {
              client: caller.oauth.clientName,
              clientId: caller.oauth.clientId,
              person: caller.oauth.personEmail,
              teamId: caller.userId,
              scope: caller.oauth.scope,
              appId: caller.oauth.appId,
            },
          }
        : {}),
    });
  });
}
