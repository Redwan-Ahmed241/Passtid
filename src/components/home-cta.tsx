"use client";

import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { useI18n } from "@/lib/i18n";

/**
 * Primary call to action. One wording for everyone: the page is built before anyone's sign-in is
 * known, so a label that depended on it would visibly change after loading.
 */
export function HeroActions() {
  const { c, t } = useI18n();
  return (
    <div className="mt-8 flex flex-wrap gap-3">
      <Link href="/booking" className="btn btn-primary group h-12 px-6 text-base">
        {c.home.openBooking}
        <ArrowRight className="size-4 transition-transform duration-150 group-hover:translate-x-0.5" aria-hidden="true" />
      </Link>
      <Link href="#how" className="btn btn-ghost h-12 px-6 text-base">
        {t("navHow")}
      </Link>
    </div>
  );
}

export function BottomCta() {
  const { c } = useI18n();
  return (
    <Link href="/booking" className="btn btn-primary group h-12 px-6 text-base">
      {c.home.openBooking}
      <ArrowRight className="size-4 transition-transform duration-150 group-hover:translate-x-0.5" aria-hidden="true" />
    </Link>
  );
}
