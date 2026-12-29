import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "ShimShimma",
  description:
    "Self-contained MCP-first studio and runtime supporting AWS Amplify Gen 3 (Postgres + S3) and Google AI Studio (Firestore) modes with optional OAuth.",
  openGraph: {
    title: "ShimShimma",
    description:
      "Self-contained MCP-first studio and runtime supporting AWS Amplify Gen 3 (Postgres + S3) and Google AI Studio (Firestore) modes with optional OAuth.",
  },
};

const THEME_INIT_SCRIPT = `(function(){try{var t=localStorage.getItem("shimshimma-theme");if(t==="dark"||t==="light"){document.documentElement.dataset.theme=t;}}catch(e){}})();`;

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
