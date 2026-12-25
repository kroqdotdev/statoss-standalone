import { Wordmark } from "@/components/Wordmark";
import { AuthAside } from "@/components/auth/AuthAside";

// The aside draws the front page's first monitor as it is now, so these
// screens are drawn on each request, never from the build's empty database.
export const dynamic = "force-dynamic";

export default function AuthLayout({ children }: LayoutProps<"/">) {
  return (
    <div className="grid min-h-full flex-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <main className="flex flex-col px-5 py-8 sm:px-10 sm:py-10">
        <Wordmark />
        {/* Centred beside the aside; on a phone the form starts under the wordmark. */}
        <div className="mx-auto flex w-full max-w-[24rem] flex-1 flex-col pt-10 pb-8 lg:justify-center lg:py-12">
          {children}
        </div>
      </main>
      <AuthAside />
    </div>
  );
}
