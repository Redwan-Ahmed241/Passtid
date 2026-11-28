import type { Metadata } from "next";
import { HomeJsonLd } from "@/components/home-jsonld";
import { HomeView } from "@/components/home-view";
import { baseOpenGraph, homeAlternates } from "@/lib/seo";
import { formatPrice, planFor } from "@/lib/plans";

// The words people search with: "book appointment swedish embassy london".
const description =
  "Need to book a Swedish embassy appointment in London? Passtid watches passport, ID card and samordningsnummer slots 24/7, then alerts you or books for you.";

export const metadata: Metadata = {
  title: { absolute: "Swedish Embassy London Appointment Booking & Alerts · Passtid" },
  description,
  alternates: { canonical: "/", languages: homeAlternates },
  openGraph: { ...baseOpenGraph, url: "/" },
};

export default function Home() {
  return (
    <>
      <HomeJsonLd lang="en" path="/" description={description} />
      <HomeView
        prices={{ notify: formatPrice(planFor("notify")), autobook: formatPrice(planFor("autobook")) }}
        monthly={{ notify: planFor("notify").interval === "month", autobook: planFor("autobook").interval === "month" }}
      />
    </>
  );
}
