import { ssoClient } from "@better-auth/sso/client";
import {
  inferAdditionalFields,
  twoFactorClient,
} from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

export const authClient = createAuthClient({
  plugins: [
    twoFactorClient(),
    ssoClient(),
    // The sign-up form's optional answers (user.additionalFields in auth.ts).
    inferAdditionalFields({
      user: {
        hearAbout: { type: "string", required: false },
        news: { type: "boolean", required: false },
      },
    }),
  ],
});

export const { signIn, signUp, signOut, useSession, twoFactor } = authClient;
