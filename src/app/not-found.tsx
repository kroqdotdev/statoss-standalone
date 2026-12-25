import Link from "next/link";
import { SiteFrame } from "@/components/site/SiteFrame";

// Built once, so an address nobody serves is answered without a render.
export default function NotFound() {
  return (
    <SiteFrame>
      <main className="mx-auto w-full max-w-[74rem] px-5 py-16 sm:px-8 sm:py-24">
        <h1 className="display-sm text-[2.4rem] sm:text-[3rem]">
          Nothing at this address.
        </h1>
        <p className="text-muted mt-4 max-w-[36rem] text-[16px] leading-relaxed">
          Check the address. If you followed a link to a status page, its owner
          may have renamed or removed it.
        </p>
        <p className="mt-8 flex flex-wrap gap-x-6 gap-y-2 text-[15px]">
          <Link href="/app" className="link">
            Dashboard
          </Link>
          <Link href="/docs" className="link">
            Docs
          </Link>
        </p>
      </main>
    </SiteFrame>
  );
}
