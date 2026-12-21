import type { Metadata } from "next";
import { Fraunces, IBM_Plex_Mono, Inter } from "next/font/google";
import "./globals.css";
import { SiteHeader } from "@/components/site-header";
import { getLocale } from "@/lib/i18n/get-locale";
import { dictionaries } from "@/lib/i18n/dictionaries";

// Fonts are downloaded at build time and served from this site: no request to
// Google at runtime (those hosts are blocked in some countries).
const fraunces = Fraunces({ subsets: ["latin", "latin-ext"], axes: ["opsz"], display: "swap", variable: "--font-fraunces" });
const inter = Inter({ subsets: ["latin", "latin-ext"], display: "swap", variable: "--font-inter" });
const plexMono = IBM_Plex_Mono({ subsets: ["latin", "latin-ext"], weight: ["400", "500"], display: "swap", variable: "--font-plex-mono" });

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getLocale();
  const t = dictionaries[locale];
  return {
    // Production domain: relative canonical and Open Graph URLs resolve
    // against it. NEXT_PUBLIC_SITE_URL overrides it (e.g. a staging domain).
    metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL || "https://register.niaraglobal.com"),
    title: t.meta.title,
    description: t.meta.description,
    // Tab icons: transparent mark, dark for light tab bars and light for dark ones.
    // Source: public/icons (see public/icons/README.md).
    icons: {
      icon: [
        { url: "/icons/icon-dark-mark-16.png", sizes: "16x16", type: "image/png", media: "(prefers-color-scheme: light)" },
        { url: "/icons/icon-dark-mark-32.png", sizes: "32x32", type: "image/png", media: "(prefers-color-scheme: light)" },
        { url: "/icons/icon-light-mark-16.png", sizes: "16x16", type: "image/png", media: "(prefers-color-scheme: dark)" },
        { url: "/icons/icon-light-mark-32.png", sizes: "32x32", type: "image/png", media: "(prefers-color-scheme: dark)" },
      ],
      apple: [{ url: "/icons/apple-icon.png", sizes: "180x180", type: "image/png" }],
    },
    openGraph: {
      type: "website",
      siteName: t.meta.title,
      title: t.meta.title,
      description: t.meta.description,
      locale: locale === "pt" ? "pt_BR" : "en_US",
    },
  };
}

export default async function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  const locale = await getLocale();

  return (
    <html lang={locale === "pt" ? "pt-BR" : "en"} className={`${fraunces.variable} ${inter.variable} ${plexMono.variable}`}>
      <body className="antialiased">
        <SiteHeader locale={locale} />
        <main>{children}</main>
      </body>
    </html>
  );
}
