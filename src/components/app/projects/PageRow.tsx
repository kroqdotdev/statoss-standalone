"use client";

import type { ElementType, ReactNode } from "react";
import { ContextRow, type MenuItem } from "@/components/app/Menu";

/**
 * One status page in a list: what is in it comes drawn from the server,
 * the menu gets a Copy address item here, where the clipboard is.
 */
export function PageRow({
  items,
  label,
  address,
  as = "li",
  className,
  children,
}: {
  items: MenuItem[];
  label: string;
  address: string;
  as?: ElementType;
  className?: string;
  children: ReactNode;
}) {
  const all: MenuItem[] = [
    ...items,
    {
      label: "Copy address",
      onSelect: () => {
        navigator.clipboard.writeText(address).catch(() => {
          // Refused: the address is on the page's own screen.
        });
      },
    },
  ];
  return (
    <ContextRow as={as} items={all} label={label} className={className}>
      {children}
    </ContextRow>
  );
}
